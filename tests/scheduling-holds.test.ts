import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { isHoldTitle, stripHoldPrefix } from '../packages/shared/src/availability'
import {
  MAX_SCHEDULING_HOLD_SLOTS,
  buildConfirmedHoldTitle,
  collectHoldConfirmAttendees,
  detectMentionedHoldSlots,
  isHighConfidenceHoldThreadBind,
  matchHoldBatchesForThread,
  parseSchedulingHoldBatches,
  stripQuotedReplyText,
  type SchedulingHoldBatch
} from '../packages/shared/src/scheduling-holds'
import { GlassmailDB } from '../src/main/db/database'
import { CalendarManager } from '../src/main/calendar/calendar-manager'

const MIN = 60_000
const HOUR = 3_600_000

describe('Scheduling holds shared engine', () => {
  it('recognizes and strips [Hold] title prefixes safely without breaking bracketed text', () => {
    expect(isHoldTitle('[Hold] Q3 Planning')).toBe(true)
    expect(isHoldTitle('  [hold]  Sync')).toBe(true)
    expect(isHoldTitle('[Hold]')).toBe(true)
    expect(isHoldTitle('[Holder] Meeting')).toBe(false)
    expect(isHoldTitle('Design Review')).toBe(false)
    expect(stripHoldPrefix('[Hold] Q3 Planning')).toBe('Q3 Planning')
    expect(stripHoldPrefix('[Hold]')).toBe('Meeting')
  })

  it('strips quoted reply histories so echoed proposals do not trigger false matches', () => {
    const reply = [
      'Thursday at 2:30 PM works great for me!',
      '',
      'On Tue, Jan 5, 2027 at 10:00 AM Alex wrote:',
      '> Here are a few times that work for me:',
      '> • Wed, Jan 6 · 10:00 – 10:30 AM',
      '> • Thu, Jan 7 · 2:30 – 3:00 PM'
    ].join('\n')
    const stripped = stripQuotedReplyText(reply)
    expect(stripped).toContain('Thursday at 2:30 PM works great')
    expect(stripped).not.toContain('Wed, Jan 6')
  })

  it('matches active hold batches directly by threadId or fallback account+recipient+subject', () => {
    const now = Date.UTC(2027, 0, 5, 16, 0)
    const slotStart = now + 24 * HOUR
    const linkedBatch: SchedulingHoldBatch = {
      id: 'hold-linked',
      accountId: 'acc-work',
      threadId: 'thread-1',
      subject: 'Re: Design sync',
      recipients: ['maya@partner.example'],
      title: '[Hold] Design sync',
      timeZone: 'UTC',
      status: 'active',
      confirmedEventId: null,
      slots: [{ eventId: 'ev-1', startAt: slotStart, endAt: slotStart + 30 * MIN, status: 'held' }],
      createdAt: now - HOUR,
      updatedAt: now - HOUR
    }
    const unlinkedBatch: SchedulingHoldBatch = {
      ...linkedBatch,
      id: 'hold-unlinked',
      threadId: null,
      subject: 'Roadmap review'
    }
    const expiredBatch: SchedulingHoldBatch = {
      ...linkedBatch,
      id: 'hold-expired',
      slots: [{ eventId: 'ev-old', startAt: now - 48 * HOUR, endAt: now - 47 * HOUR, status: 'held' }]
    }

    const resLinked = matchHoldBatchesForThread(
      [linkedBatch, unlinkedBatch, expiredBatch],
      {
        threadId: 'thread-1',
        accountId: 'acc-work',
        subject: 'Design sync',
        participantEmails: ['maya@partner.example']
      },
      now
    )
    expect(resLinked.map((b) => b.id)).toEqual(['hold-linked'])

    const resUnlinked = matchHoldBatchesForThread(
      [linkedBatch, unlinkedBatch],
      {
        threadId: 'thread-new',
        accountId: 'acc-work',
        subject: 'Re: Fwd: Roadmap review',
        participantEmails: ['Maya <maya@partner.example>']
      },
      now
    )
    expect(resUnlinked.map((b) => b.id)).toEqual(['hold-unlinked'])
  })

  it('detects the slot picked in a reply while respecting negations, ranges, and ties', () => {
    // Wed Jan 6 2027 10:00 UTC, Thu Jan 7 2027 14:30 UTC, Fri Jan 8 2027 15:00 UTC
    const created = Date.UTC(2027, 0, 5, 15, 0)
    const wed10 = Date.UTC(2027, 0, 6, 10, 0)
    const thu1430 = Date.UTC(2027, 0, 7, 14, 30)
    const fri15 = Date.UTC(2027, 0, 8, 15, 0)

    const batch: SchedulingHoldBatch = {
      id: 'hold-reply-test',
      accountId: 'acc-work',
      threadId: 't-1',
      subject: 'Kickoff',
      recipients: ['sam@partner.example'],
      title: '[Hold] Kickoff',
      timeZone: 'UTC',
      status: 'active',
      confirmedEventId: null,
      slots: [
        { eventId: 'ev-wed', startAt: wed10, endAt: wed10 + 30 * MIN, status: 'held' },
        { eventId: 'ev-thu', startAt: thu1430, endAt: thu1430 + 30 * MIN, status: 'held' },
        { eventId: 'ev-fri', startAt: fri15, endAt: fri15 + 30 * MIN, status: 'held' }
      ],
      createdAt: created,
      updatedAt: created
    }

    // Negates Wed 10am and picks Thu 2:30pm (with em-dash separator & quoted proposal)
    const hit = detectMentionedHoldSlots(
      batch,
      [
        {
          id: 'm-1',
          fromEmail: 'sam@partner.example',
          date: created + 10 * MIN,
          bodyText:
            "Can't do Wednesday at 10am — Thursday 2:30 - 3:00 PM works great!\n\nOn Tue Jan 5 wrote:\n> Wed 10:00 AM\n> Fri 3:00 PM"
        }
      ],
      ['alex@northwind.example'],
      'UTC'
    )
    expect(hit?.eventId).toBe('ev-thu')
    expect(hit?.confidence).toBe('high')

    // 24-hour range end time (14:30 - 15:00) must not tie with Fri 15:00
    const hit24 = detectMentionedHoldSlots(
      batch,
      [
        {
          id: 'm-24',
          fromEmail: 'sam@partner.example',
          date: created + 12 * MIN,
          bodyText: '14:30 - 15:00 works for me.'
        }
      ],
      ['alex@northwind.example'],
      'UTC'
    )
    expect(hit24?.eventId).toBe('ev-thu')

    // Ambiguous tie returns null instead of guessing
    const tie = detectMentionedHoldSlots(
      batch,
      [
        {
          id: 'm-tie',
          fromEmail: 'sam@partner.example',
          date: created + 15 * MIN,
          bodyText: 'Either Wednesday at 10am or Friday at 3pm works!'
        }
      ],
      ['alex@northwind.example'],
      'UTC'
    )
    expect(tie).toBeNull()

    // Own message or draft must be ignored
    const selfOnly = detectMentionedHoldSlots(
      batch,
      [
        {
          id: 'm-self',
          fromEmail: 'alex@northwind.example',
          date: created + 20 * MIN,
          bodyText: 'Thursday at 2:30pm works'
        },
        {
          id: 'm-draft',
          fromEmail: 'sam@partner.example',
          date: created + 25 * MIN,
          isDraft: true,
          bodyText: 'Thursday at 2:30pm works'
        }
      ],
      ['alex@northwind.example'],
      'UTC'
    )
    expect(selfOnly).toBeNull()
  })

  it('builds confirmed titles, filters own/resource attendees, and validates JSON batches', () => {
    expect(buildConfirmedHoldTitle({ title: '[Hold] Partnership call', subject: 'Re: Partnership call' })).toBe(
      'Partnership call'
    )
    expect(buildConfirmedHoldTitle({ title: '[Hold]', subject: 'Re: Budget Review' })).toBe('Budget Review')

    const attendees = collectHoldConfirmAttendees(
      { recipients: ['Maya@Partner.example', 'room@resource.calendar.google.com'] },
      ['alex@northwind.example', 'sam@partner.example', 'maya@partner.example'],
      ['alex@northwind.example']
    )
    expect(attendees).toEqual(['maya@partner.example', 'sam@partner.example'])

    const parsed = parseSchedulingHoldBatches([
      { bad: true },
      {
        id: 'hold-1',
        accountId: 'acc-1',
        subject: 'Sync',
        recipients: ['a@b.com', 123],
        title: '[Hold] Sync',
        timeZone: 'UTC',
        status: 'active',
        slots: [
          { eventId: 'e1', startAt: 1000, endAt: 2000, status: 'held' },
          { eventId: 'e2', startAt: 2000, endAt: 1000, status: 'held' }
        ]
      }
    ])
    expect(parsed).toHaveLength(1)
    expect(parsed[0].slots).toHaveLength(1)
  })

  it('matches replies written in the recipient secondary time zone when dual-TZ availability was shared', () => {
    // Wed Jan 6 2027: 10:00 EST (15:00 UTC/London), Thu Jan 7 2027: 11:00 EST (16:00 UTC/London)
    const created = Date.UTC(2027, 0, 5, 14, 0)
    const wed15Utc = Date.UTC(2027, 0, 6, 15, 0)
    const thu16Utc = Date.UTC(2027, 0, 7, 16, 0)
    const batch: SchedulingHoldBatch = {
      id: 'hold-dual-tz',
      accountId: 'acc-work',
      threadId: 't-dual',
      subject: 'UK Launch Sync',
      recipients: ['claire@partner.example'],
      title: '[Hold] UK Launch Sync',
      timeZone: 'America/New_York',
      secondaryTimeZone: 'Europe/London',
      status: 'active',
      confirmedEventId: null,
      slots: [
        { eventId: 'ev-wed', startAt: wed15Utc, endAt: wed15Utc + 30 * MIN, status: 'held' },
        { eventId: 'ev-thu', startAt: thu16Utc, endAt: thu16Utc + 30 * MIN, status: 'held' }
      ],
      createdAt: created,
      updatedAt: created
    }

    // Recipient replies in London time (4pm = 16:00 UTC = 11:00 AM EST on Thursday)
    const hit = detectMentionedHoldSlots(
      batch,
      [
        {
          id: 'm-uk',
          fromEmail: 'claire@partner.example',
          date: created + 30 * MIN,
          bodyText: 'Thursday at 4pm London time works great for me!'
        }
      ],
      ['alex@northwind.example'],
      'America/New_York'
    )
    expect(hit?.eventId).toBe('ev-thu')
  })

  it('keeps unsent draft holds hidden from threads and prevents older unrelated threads from hijacking binds', () => {
    const now = Date.UTC(2027, 0, 5, 16, 0)
    const slotStart = now + 24 * HOUR
    const draftBatch: SchedulingHoldBatch = {
      id: 'hold-draft',
      accountId: 'acc-work',
      threadId: null,
      draftKey: 'new',
      sentAt: null,
      subject: 'Quarterly check-in',
      recipients: ['maya@partner.example'],
      title: '[Hold] Quarterly check-in',
      timeZone: 'UTC',
      status: 'active',
      confirmedEventId: null,
      slots: [{ eventId: 'ev-d1', startAt: slotStart, endAt: slotStart + 30 * MIN, status: 'held' }],
      createdAt: now,
      updatedAt: now
    }
    const target = {
      threadId: 'thread-q',
      accountId: 'acc-work',
      subject: 'Quarterly check-in',
      participantEmails: ['maya@partner.example'],
      lastMessageAt: now + 5 * MIN,
      outboundMessageDates: [now + 1000]
    }
    // Unsent draft must never match any thread
    expect(matchHoldBatchesForThread([draftBatch], target, now + 5 * MIN)).toEqual([])
    expect(isHighConfidenceHoldThreadBind(draftBatch, target)).toBe(false)

    // Once finalized on send, stale older thread must NOT match or bind
    const sentBatch: SchedulingHoldBatch = { ...draftBatch, draftKey: null, sentAt: now }
    const oldThread = {
      ...target,
      threadId: 'thread-old',
      lastMessageAt: now - 3 * HOUR,
      outboundMessageDates: [now - 3 * HOUR]
    }
    expect(matchHoldBatchesForThread([sentBatch], oldThread, now + 5 * MIN)).toEqual([])
    expect(isHighConfidenceHoldThreadBind(sentBatch, oldThread)).toBe(false)

    // Inbound-only thread without an outbound message from us must NOT permanently bind
    const inboundOnly = { ...target, outboundMessageDates: [] }
    expect(isHighConfidenceHoldThreadBind(sentBatch, inboundOnly)).toBe(false)

    // Fresh thread with our outbound send near sentAt DOES high-confidence bind
    expect(isHighConfidenceHoldThreadBind(sentBatch, target)).toBe(true)

    // Direct threadId match still enforces accountId isolation
    const boundBatch: SchedulingHoldBatch = { ...sentBatch, threadId: 'thread-q' }
    expect(
      matchHoldBatchesForThread([boundBatch], { ...target, accountId: 'acc-other' }, now + 5 * MIN)
    ).toEqual([])
  })

  it('handles DST tomorrow boundaries, dotted meridiem em-dash ranges, multi-week dates, retractions, and prose-safe TZ hints', () => {
    // 1) Fall-back DST (25-hour day in America/New_York: Nov 7 2027).
    // Reply arrives Sat Nov 6 2027 at 00:30 EDT (04:30 UTC). Naive +86_400_000 lands on Sat Nov 6 23:30 EST!
    const createdDst = Date.UTC(2027, 10, 5, 18, 0)
    const replySatEarlyEdt = Date.UTC(2027, 10, 6, 4, 30) // 2027-11-06 00:30 EDT
    const sunNov7_1400Est = Date.UTC(2027, 10, 7, 19, 0) // 2027-11-07 14:00 EST
    const monNov8_1400Est = Date.UTC(2027, 10, 8, 19, 0) // 2027-11-08 14:00 EST
    const dstBatch: SchedulingHoldBatch = {
      id: 'hold-dst-tomorrow',
      accountId: 'acc-work',
      threadId: 't-dst',
      subject: 'DST Check',
      recipients: ['maya@partner.example'],
      title: '[Hold] DST Check',
      timeZone: 'America/New_York',
      status: 'active',
      confirmedEventId: null,
      slots: [
        { eventId: 'ev-sun', startAt: sunNov7_1400Est, endAt: sunNov7_1400Est + 30 * MIN, status: 'held' },
        { eventId: 'ev-mon', startAt: monNov8_1400Est, endAt: monNov8_1400Est + 30 * MIN, status: 'held' }
      ],
      createdAt: createdDst,
      updatedAt: createdDst
    }
    const dstHit = detectMentionedHoldSlots(
      dstBatch,
      [
        {
          id: 'm-dst',
          fromEmail: 'maya@partner.example',
          date: replySatEarlyEdt,
          bodyText: 'Tomorrow at 2pm works for me!'
        }
      ],
      ['alex@northwind.example'],
      'America/New_York'
    )
    expect(dstHit?.eventId).toBe('ev-sun')

    // 2) Em-dash range + dotted meridiem ('2:00 — 2:30p.m.') must pick 2:00pm slot, not leak 2:30pm
    const thu1400 = Date.UTC(2027, 0, 7, 14, 0)
    const thu1430 = Date.UTC(2027, 0, 7, 14, 30)
    const createdRange = Date.UTC(2027, 0, 5, 12, 0)
    const rangeBatch: SchedulingHoldBatch = {
      id: 'hold-range',
      accountId: 'acc-work',
      threadId: 't-range',
      subject: 'Design sync',
      recipients: ['maya@partner.example'],
      title: '[Hold] Design sync',
      timeZone: 'UTC',
      status: 'active',
      confirmedEventId: null,
      slots: [
        { eventId: 'ev-1400', startAt: thu1400, endAt: thu1400 + 30 * MIN, status: 'held' },
        { eventId: 'ev-1430', startAt: thu1430, endAt: thu1430 + 30 * MIN, status: 'held' }
      ],
      createdAt: createdRange,
      updatedAt: createdRange
    }
    const rangeHit = detectMentionedHoldSlots(
      rangeBatch,
      [
        {
          id: 'm-range',
          fromEmail: 'maya@partner.example',
          date: createdRange + 30 * MIN,
          bodyText: '2:00 — 2:30p.m. works great!'
        }
      ],
      ['alex@northwind.example'],
      'UTC'
    )
    expect(rangeHit?.eventId).toBe('ev-1400')

    // 3) Multi-week weekday ambiguity vs explicit date
    const thuWk1 = Date.UTC(2027, 0, 7, 15, 0) // Thu Jan 7
    const thuWk2 = Date.UTC(2027, 0, 14, 15, 0) // Thu Jan 14
    const multiWeekBatch: SchedulingHoldBatch = {
      ...rangeBatch,
      id: 'hold-multiweek',
      slots: [
        { eventId: 'ev-wk1', startAt: thuWk1, endAt: thuWk1 + 30 * MIN, status: 'held' },
        { eventId: 'ev-wk2', startAt: thuWk2, endAt: thuWk2 + 30 * MIN, status: 'held' }
      ]
    }
    expect(
      detectMentionedHoldSlots(
        multiWeekBatch,
        [{ id: 'm-ambig', fromEmail: 'maya@partner.example', date: createdRange + 20 * MIN, bodyText: 'Thursday works!' }],
        ['alex@northwind.example'],
        'UTC'
      )
    ).toBeNull()
    expect(
      detectMentionedHoldSlots(
        multiWeekBatch,
        [{ id: 'm-exact', fromEmail: 'maya@partner.example', date: createdRange + 20 * MIN, bodyText: 'Jan 14 works!' }],
        ['alex@northwind.example'],
        'UTC'
      )?.eventId
    ).toBe('ev-wk2')

    // 4) Newer reply retracting prior acceptance must return null instead of falling back to older reply
    const retracted = detectMentionedHoldSlots(
      rangeBatch,
      [
        {
          id: 'm-old-yes',
          fromEmail: 'maya@partner.example',
          date: createdRange + 20 * MIN,
          bodyText: '2:00pm works great!'
        },
        {
          id: 'm-new-cancel',
          fromEmail: 'maya@partner.example',
          date: createdRange + 60 * MIN,
          bodyText: "Sorry, something came up and none of those times work anymore — let's reschedule."
        }
      ],
      ['alex@northwind.example'],
      'UTC'
    )
    expect(retracted).toBeNull()

    // 5) French 'est' / German 'ist' / English 'central' prose must NOT override the batch's timezone
    // Batch is in Europe/Berlin (CET = UTC+1 in Jan): slot is Thu Jan 7 14:00 CET = 13:00 UTC
    const berlin1400 = Date.UTC(2027, 0, 7, 13, 0)
    const berlin2000 = Date.UTC(2027, 0, 7, 19, 0) // 20:00 CET = 14:00 EST
    const euBatch: SchedulingHoldBatch = {
      ...rangeBatch,
      id: 'hold-eu-prose',
      timeZone: 'Europe/Berlin',
      slots: [
        { eventId: 'ev-cet-14', startAt: berlin1400, endAt: berlin1400 + 30 * MIN, status: 'held' },
        { eventId: 'ev-est-14', startAt: berlin2000, endAt: berlin2000 + 30 * MIN, status: 'held' }
      ]
    }
    // French prose with lowercase 'est' should stay in Europe/Berlin -> matches ev-cet-14, NOT ev-est-14
    expect(
      detectMentionedHoldSlots(
        euBatch,
        [
          {
            id: 'm-fr',
            fromEmail: 'maya@partner.example',
            date: createdRange + 20 * MIN,
            bodyText: "C'est parfait pour 2pm!"
          }
        ],
        ['alex@northwind.example'],
        'Europe/Berlin'
      )?.eventId
    ).toBe('ev-cet-14')
    // English prose with lowercase 'central' must not force America/Chicago
    expect(
      detectMentionedHoldSlots(
        euBatch,
        [
          {
            id: 'm-en',
            fromEmail: 'maya@partner.example',
            date: createdRange + 20 * MIN,
            bodyText: 'The central office team likes 2pm.'
          }
        ],
        ['alex@northwind.example'],
        'Europe/Berlin'
      )?.eventId
    ).toBe('ev-cet-14')
    // Explicit uppercase '2pm EST' DOES switch to America/New_York -> matches ev-est-14
    expect(
      detectMentionedHoldSlots(
        euBatch,
        [
          {
            id: 'm-est',
            fromEmail: 'maya@partner.example',
            date: createdRange + 20 * MIN,
            bodyText: '2pm EST works best for me.'
          }
        ],
        ['alex@northwind.example'],
        'Europe/Berlin'
      )?.eventId
    ).toBe('ev-est-14')
    // The code counts in any case right after a clock time, but lowercase prose such as 'est' does not
    for (const [bodyText, eventId] of [
      ['2 p.m. est works.', 'ev-est-14'],
      ['2pm works, c est bon.', 'ev-cet-14'],
      [`2pm${' '.repeat(50_000)}EST works.`, 'ev-est-14']
    ]) {
      expect(
        detectMentionedHoldSlots(
          euBatch,
          [{ id: 'm-code', fromEmail: 'maya@partner.example', date: createdRange + 20 * MIN, bodyText }],
          ['alex@northwind.example'],
          'Europe/Berlin'
        )?.eventId
      ).toBe(eventId)
    }

    // 6) DST-split batch (slot 0 in EST Fri Mar 12, slot 1 in EDT Mon Mar 15) recognizes 'EDT' on slot 1
    const createdSplit = Date.UTC(2027, 2, 11, 14, 0)
    const friEst14 = Date.UTC(2027, 2, 12, 19, 0) // Fri Mar 12 14:00 EST
    const monEdt14 = Date.UTC(2027, 2, 15, 18, 0) // Mon Mar 15 14:00 EDT
    const splitBatch: SchedulingHoldBatch = {
      ...rangeBatch,
      id: 'hold-dst-split',
      timeZone: 'America/New_York',
      secondaryTimeZone: 'Europe/London',
      slots: [
        { eventId: 'ev-fri-est', startAt: friEst14, endAt: friEst14 + 30 * MIN, status: 'held' },
        { eventId: 'ev-mon-edt', startAt: monEdt14, endAt: monEdt14 + 30 * MIN, status: 'held' }
      ],
      createdAt: createdSplit,
      updatedAt: createdSplit
    }
    expect(
      detectMentionedHoldSlots(
        splitBatch,
        [
          {
            id: 'm-edt',
            fromEmail: 'maya@partner.example',
            date: createdSplit + 30 * MIN,
            bodyText: 'Monday at 2pm EDT works!'
          }
        ],
        ['alex@northwind.example'],
        'America/New_York'
      )?.eventId
    ).toBe('ev-mon-edt')
  })
})

describe('Scheduling holds persistence and CalendarManager lifecycle', () => {
  let tmpDir: string
  let db: GlassmailDB
  let mgr: CalendarManager

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'everybox-holds-'))
    db = new GlassmailDB(join(tmpDir, 'test.sqlite'))
    db.upsertAccount({
      id: 'acc-work',
      provider: 'imap',
      name: 'Work',
      email: 'alex@northwind.example',
      color: '#3b82f6',
      isEnabled: true,
      calendarEnabled: true,
      syncStatus: 'idle'
    })
    const msgNow = Date.now()
    db.upsertMessageAndThread(
      {
        id: 'msg-sched-0',
        threadId: 'thread-sched-1',
        accountId: 'acc-work',
        remoteId: 'r-msg-sched-0',
        subject: 'Architecture review',
        snippet: 'Here are a few times that work for me:',
        bodyText: 'Here are a few times that work for me:',
        bodyHtml: '<p>Here are a few times that work for me:</p>',
        from: { name: 'Alex', email: 'alex@northwind.example' },
        to: [{ name: 'Maya', email: 'maya@partner.example' }],
        cc: [],
        bcc: [],
        date: msgNow,
        isRead: true,
        isStarred: false,
        isDraft: false,
        isSent: true,
        hasAttachments: false,
        category: 'primary',
        folderRole: 'sent',
        folderName: 'Sent',
        trackersBlocked: 0,
        labels: [],
        attachments: []
      },
      'r-sched-1'
    )
    db.upsertMessageAndThread(
      {
        id: 'msg-sched-1',
        threadId: 'thread-sched-1',
        accountId: 'acc-work',
        remoteId: 'r-msg-sched-1',
        subject: 'Architecture review',
        snippet: 'Thursday at 2pm works great!',
        bodyText: 'Thursday at 2pm works great!',
        bodyHtml: '<p>Thursday at 2pm works great!</p>',
        from: { name: 'Maya', email: 'maya@partner.example' },
        to: [{ name: 'Alex', email: 'alex@northwind.example' }],
        cc: [],
        bcc: [],
        date: msgNow + 60_000,
        isRead: false,
        isStarred: false,
        isDraft: false,
        isSent: false,
        hasAttachments: false,
        category: 'primary',
        folderRole: 'inbox',
        folderName: 'Inbox',
        trackersBlocked: 0,
        labels: [],
        attachments: []
      },
      'r-sched-1'
    )
    mgr = new CalendarManager(db, {} as never)
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('creates a thread-linked batch, confirms one hold with attendees, and atomically releases sibling holds', async () => {
    const base = Date.now() + 24 * HOUR
    const created = await mgr.createSchedulingHolds({
      accountId: 'acc-work',
      threadId: null, // Simulate new-message compose before thread exists
      subject: 'Architecture review',
      recipients: ['maya@partner.example'],
      title: '[Hold] Architecture review',
      timeZone: 'UTC',
      slots: [
        { startAt: base, endAt: base + 30 * MIN },
        { startAt: base + 2 * HOUR, endAt: base + 2 * HOUR + 30 * MIN },
        { startAt: base + 4 * HOUR, endAt: base + 4 * HOUR + 30 * MIN }
      ]
    })
    expect(created.ok).toBe(true)
    expect(created.created).toBe(3)
    expect(created.failed).toBe(0)
    const batch = created.batch!

    // Listing holds for the matching thread auto-links batch.threadId
    const listed = db.listSchedulingHoldsForThread('thread-sched-1')
    expect(listed).toHaveLength(1)
    expect(listed[0].threadId).toBe('thread-sched-1')
    expect(listed[0].slots).toHaveLength(3)

    // Confirm slot #2 -> strips [Hold], attaches attendees, deletes slots #1 and #3
    const chosenId = batch.slots[1].eventId
    const confirmRes = await mgr.confirmSchedulingHold({
      batchId: batch.id,
      eventId: chosenId,
      title: 'Architecture review',
      attendees: ['maya@partner.example'],
      sendUpdates: 'none'
    })
    expect(confirmRes.ok).toBe(true)
    expect(confirmRes.confirmedEventId).toBe(chosenId)
    expect(confirmRes.releasedCount).toBe(2)
    expect(confirmRes.failedReleaseCount).toBe(0)

    const confirmedEvent = db.getCalendarEventById(chosenId)
    expect(confirmedEvent?.title).toBe('Architecture review')
    expect(confirmedEvent?.attendees.map((a) => a.email)).toContain('maya@partner.example')
    expect(db.getCalendarEventById(batch.slots[0].eventId)).toBeNull()
    expect(db.getCalendarEventById(batch.slots[2].eventId)).toBeNull()

    // Banner now shows zero active holds for this thread
    expect(db.listSchedulingHoldsForThread('thread-sched-1')).toHaveLength(0)
  })

  it('preserves sibling holds if confirming the chosen event fails and never deletes a manually renamed meeting', async () => {
    const base = Date.now() + 24 * HOUR
    const created = await mgr.createSchedulingHolds({
      accountId: 'acc-work',
      threadId: 'thread-sched-1',
      subject: 'Architecture review',
      recipients: ['maya@partner.example'],
      title: '[Hold] Architecture review',
      timeZone: 'UTC',
      slots: [
        { startAt: base, endAt: base + 30 * MIN },
        { startAt: base + 2 * HOUR, endAt: base + 2 * HOUR + 30 * MIN }
      ]
    })
    const batch = created.batch!
    const [slotA, slotB] = batch.slots

    // Mark slotA read-only so updateEvent fails -> slotB must remain untouched!
    const evA = db.getCalendarEventById(slotA.eventId)!
    db.upsertCalendarEvent({ ...evA, readOnly: true })
    const failConfirm = await mgr.confirmSchedulingHold({
      batchId: batch.id,
      eventId: slotA.eventId,
      sendUpdates: 'none'
    })
    expect(failConfirm.ok).toBe(false)
    expect(db.getCalendarEventById(slotB.eventId)).not.toBeNull()
    expect(db.getSchedulingHoldBatch(batch.id)?.status).toBe('active')

    // Restore slotA, manually rename slotB off [Hold] -> Release all must NOT delete slotB!
    db.upsertCalendarEvent({ ...evA, readOnly: false })
    const evB = db.getCalendarEventById(slotB.eventId)!
    db.upsertCalendarEvent({ ...evB, title: 'Confirmed Client Call' })

    const releaseRes = await mgr.releaseSchedulingHolds(batch.id)
    expect(releaseRes.ok).toBe(true)
    expect(releaseRes.releasedCount).toBe(1)
    expect(db.getCalendarEventById(slotA.eventId)).toBeNull()
    expect(db.getCalendarEventById(slotB.eventId)?.title).toBe('Confirmed Client Call')
  })

  it('tracks draft holds across save/send, caps slots at MAX_SCHEDULING_HOLD_SLOTS, and purges holds on account deletion', async () => {
    const base = Date.now() + 24 * HOUR
    // Request 25 slots -> must cap at MAX_SCHEDULING_HOLD_SLOTS (20)
    const manySlots = Array.from({ length: MAX_SCHEDULING_HOLD_SLOTS + 5 }, (_, i) => ({
      startAt: base + i * HOUR,
      endAt: base + i * HOUR + 30 * MIN
    }))
    const created = await mgr.createSchedulingHolds({
      accountId: 'acc-work',
      threadId: null,
      draftKey: 'new',
      sentAt: null,
      subject: 'Architecture review',
      recipients: ['maya@partner.example'],
      title: '[Hold] Architecture review',
      timeZone: 'America/New_York',
      secondaryTimeZone: 'Europe/London',
      slots: manySlots
    })
    expect(created.ok).toBe(true)
    expect(created.created).toBe(MAX_SCHEDULING_HOLD_SLOTS)
    const batch = created.batch!
    expect(batch.slots).toHaveLength(MAX_SCHEDULING_HOLD_SLOTS)
    expect(batch.draftKey).toBe('new')
    expect(batch.sentAt).toBeNull()
    expect(batch.secondaryTimeZone).toBe('Europe/London')

    // Unsent draft holds are visible by draftKey, hidden from thread matching and active companion list
    expect(db.listSchedulingHoldsByDraftKey('new', 'acc-work').map((b) => b.id)).toEqual([batch.id])
    expect(db.listSchedulingHoldsForThread('thread-sched-1')).toHaveLength(0)
    expect(db.listActiveReconciledSchedulingHolds(['acc-work'])).toHaveLength(0)

    // Saving draft rebinds draftKey
    expect(db.rebindDraftSchedulingHolds([batch.id], 'acc-work', 'draft:t-draft-1')).toBe(1)
    expect(db.listSchedulingHoldsByDraftKey('new', 'acc-work')).toHaveLength(0)
    expect(db.listSchedulingHoldsByDraftKey('draft:t-draft-1', 'acc-work').map((b) => b.id)).toEqual([batch.id])

    // Sending finalizes the batch so it becomes active on the matching thread and companion state
    const finalized = db.finalizeSchedulingHoldsOnSend({
      batchIds: [batch.id],
      accountId: 'acc-work',
      threadId: null,
      subject: 'Architecture review',
      recipients: ['maya@partner.example'],
      sentAt: Date.now()
    })
    expect(finalized).toBe(1)
    expect(db.listActiveReconciledSchedulingHolds(['acc-work']).map((b) => b.id)).toEqual([batch.id])
    const forThread = db.listSchedulingHoldsForThread('thread-sched-1')
    expect(forThread).toHaveLength(1)
    expect(forThread[0].threadId).toBe('thread-sched-1')

    // Add a second account with its own hold batch, then delete acc-work via deleteAccountChunked
    db.upsertAccount({
      id: 'acc-personal',
      provider: 'imap',
      name: 'Personal',
      email: 'alex@home.example',
      color: '#10b981',
      isEnabled: true,
      calendarEnabled: true,
      syncStatus: 'idle'
    })
    const otherHold = await mgr.createSchedulingHolds({
      accountId: 'acc-personal',
      threadId: null,
      subject: 'Coffee',
      recipients: ['friend@example.com'],
      title: '[Hold] Coffee',
      timeZone: 'UTC',
      slots: [{ startAt: base, endAt: base + 30 * MIN }]
    })
    expect(otherHold.ok).toBe(true)

    // Confirming with >50 attendees or invalid email is rejected, while valid duplicates dedupe case-insensitively
    const tooManyRes = await mgr.confirmSchedulingHold({
      batchId: otherHold.batch!.id,
      eventId: otherHold.batch!.slots[0].eventId,
      attendees: Array.from({ length: 51 }, (_, i) => `u${i}@example.com`),
      sendUpdates: 'none'
    })
    expect(tooManyRes.ok).toBe(false)
    const badEmailRes = await mgr.confirmSchedulingHold({
      batchId: otherHold.batch!.id,
      eventId: otherHold.batch!.slots[0].eventId,
      attendees: ['not-an-email'],
      sendUpdates: 'none'
    })
    expect(badEmailRes.ok).toBe(false)
    const dedupeRes = await mgr.confirmSchedulingHold({
      batchId: otherHold.batch!.id,
      eventId: otherHold.batch!.slots[0].eventId,
      attendees: ['Friend@Example.com', 'friend@example.com'],
      sendUpdates: 'none'
    })
    expect(dedupeRes.ok).toBe(true)
    expect(db.getCalendarEventById(otherHold.batch!.slots[0].eventId)?.attendees.map((a) => a.email)).toEqual([
      'Friend@Example.com'
    ])

    await db.deleteAccountChunked('acc-work')
    expect(db.getSchedulingHoldBatch(batch.id)).toBeNull()
    expect(db.getSchedulingHoldBatch(otherHold.batch!.id)).not.toBeNull()
  })

  it('matches dynamic short timezone codes adjacent to clock times (e.g. EDT/BST) in reply detection', () => {
    // 2026-06-09 (Tuesday, summer DST): America/New_York = EDT (UTC-4), Europe/London = BST (UTC+1)
    const slot1Start = Date.UTC(2026, 5, 9, 14, 0) // 10:00 AM EDT / 3:00 PM BST
    const slot2Start = Date.UTC(2026, 5, 9, 18, 0) // 2:00 PM EDT / 7:00 PM BST
    const batch = {
      id: 'hold-tz-short',
      accountId: 'acc-work',
      threadId: 'thread-tz-short',
      subject: 'Roadmap Sync',
      recipients: ['maya@partner.example'],
      title: '[Hold] Roadmap Sync',
      timeZone: 'America/New_York',
      secondaryTimeZone: 'Europe/London',
      status: 'active' as const,
      createdAt: Date.UTC(2026, 5, 8, 12, 0),
      updatedAt: Date.UTC(2026, 5, 8, 12, 0),
      slots: [
        { eventId: 'ev-slot-1', startAt: slot1Start, endAt: slot1Start + 30 * MIN, status: 'held' as const },
        { eventId: 'ev-slot-2', startAt: slot2Start, endAt: slot2Start + 30 * MIN, status: 'held' as const }
      ]
    }
    const match = detectMentionedHoldSlots(
      batch,
      [
        {
          id: 'msg-tz-short',
          fromEmail: 'maya@partner.example',
          date: Date.UTC(2026, 5, 8, 15, 0),
          bodyText: '3pm bst works great for me!'
        }
      ],
      ['alex@northwind.example']
    )
    expect(match?.eventId).toBe('ev-slot-1')
  })

  it('rejects declines typed with curly apostrophes (U+2019 / U+2018) instead of suggesting them', () => {
    // Wed 2027-01-06 10:00 AM UTC & Thu 2027-01-07 2:00 PM UTC
    const wedStart = Date.UTC(2027, 0, 6, 10, 0)
    const thuStart = Date.UTC(2027, 0, 7, 14, 0)
    const batch: SchedulingHoldBatch = {
      id: 'hold-curly',
      accountId: 'acc-work',
      threadId: 'thread-curly',
      subject: 'Kickoff',
      recipients: ['maya@partner.example'],
      title: '[Hold] Kickoff',
      timeZone: 'UTC',
      status: 'active',
      createdAt: Date.UTC(2027, 0, 5, 10, 0),
      updatedAt: Date.UTC(2027, 0, 5, 10, 0),
      slots: [
        { eventId: 'ev-wed', startAt: wedStart, endAt: wedStart + 30 * MIN, status: 'held' },
        { eventId: 'ev-thu', startAt: thuStart, endAt: thuStart + 30 * MIN, status: 'held' }
      ]
    }
    const declinedReplies = [
      'I can\u2019t do Wednesday at 10am',
      'I can\u2018t do Wednesday at 10am',
      'Wednesday at 10am doesn\u2019t work for me',
      'Wednesday at 10am won\u2019t work unfortunately',
      'Sorry, I can\u2019t make any of those times'
    ]
    for (const [idx, bodyText] of declinedReplies.entries()) {
      const match = detectMentionedHoldSlots(
        batch,
        [
          {
            id: `msg-curly-${idx}`,
            fromEmail: 'maya@partner.example',
            date: Date.UTC(2027, 0, 5, 12, 0),
            bodyText
          }
        ],
        ['alex@northwind.example']
      )
      expect(match, `reply "${bodyText}" must not suggest a declined slot`).toBeNull()
    }
  })

  it('stores local holds as tentative, flips booked event to confirmed, keeps failed deletes reachable for retry, and ignores already-sent finalize calls', async () => {
    const base = Date.now() + 2 * 24 * HOUR
    const created = await mgr.createSchedulingHolds({
      accountId: 'acc-work',
      threadId: 'thread-sched-1',
      draftKey: 'new:1',
      sentAt: null,
      subject: 'Design Sync',
      recipients: ['maya@partner.example'],
      title: '[Hold] Design Sync',
      timeZone: 'UTC',
      slots: [
        { startAt: base, endAt: base + 30 * MIN },
        { startAt: base + 2 * HOUR, endAt: base + 2 * HOUR + 30 * MIN },
        { startAt: base + 4 * HOUR, endAt: base + 4 * HOUR + 30 * MIN }
      ]
    })
    expect(created.ok).toBe(true)
    const batch = created.batch!
    expect(batch.slots).toHaveLength(3)

    // Newly created local holds are stored as tentative
    for (const slot of batch.slots) {
      expect(db.getCalendarEventById(slot.eventId)?.status).toBe('tentative')
    }

    // First finalize succeeds; a second finalize on an already-sent batch must be ignored
    const sentAt1 = Date.now()
    expect(
      db.finalizeSchedulingHoldsOnSend({
        batchIds: [batch.id],
        accountId: 'acc-work',
        threadId: 'thread-sched-1',
        subject: 'Design Sync',
        recipients: ['maya@partner.example'],
        sentAt: sentAt1
      })
    ).toBe(1)
    expect(
      db.finalizeSchedulingHoldsOnSend({
        batchIds: [batch.id],
        accountId: 'acc-work',
        threadId: 'thread-other',
        subject: 'Wrong Email Subject',
        recipients: ['stranger@other.example'],
        sentAt: sentAt1 + 1000
      })
    ).toBe(0)
    const afterSecondFinalize = db.getSchedulingHoldBatch(batch.id)!
    expect(afterSecondFinalize.threadId).toBe('thread-sched-1')
    expect(afterSecondFinalize.subject).toBe('Design Sync')
    expect(afterSecondFinalize.recipients).toEqual(['maya@partner.example'])

    // Simulate one sibling delete failing during booking
    const realDelete = mgr.deleteEvent.bind(mgr)
    const failEventId = batch.slots[2].eventId
    const deleteSpy = vi.spyOn(mgr, 'deleteEvent').mockImplementation(async (eventId, onlyThisDate) => {
      if (eventId === failEventId) {
        return { ok: false, error: 'Provider temporarily unavailable' }
      }
      return realDelete(eventId, onlyThisDate)
    })

    const confirmRes = await mgr.confirmSchedulingHold({
      batchId: batch.id,
      eventId: batch.slots[0].eventId,
      title: 'Design Sync',
      attendees: ['maya@partner.example'],
      sendUpdates: 'none'
    })
    expect(confirmRes.ok).toBe(true)
    expect(confirmRes.releasedCount).toBe(1)
    expect(confirmRes.failedReleaseCount).toBe(1)

    // Chosen event is now confirmed (not tentative)
    expect(db.getCalendarEventById(batch.slots[0].eventId)?.status).toBe('confirmed')
    // Batch stays active with confirmedEventId recorded so the leftover hold remains reachable in the thread banner
    expect(confirmRes.batch?.status).toBe('active')
    expect(confirmRes.batch?.confirmedEventId).toBe(batch.slots[0].eventId)
    const reachable = db.listSchedulingHoldsForThread('thread-sched-1')
    expect(reachable).toHaveLength(1)
    expect(reachable[0].slots.filter((s) => s.status === 'held').map((s) => s.eventId)).toEqual([failEventId])

    // Cannot book a second slot from an already-confirmed cleanup batch
    const doubleBook = await mgr.confirmSchedulingHold({
      batchId: batch.id,
      eventId: failEventId,
      sendUpdates: 'none'
    })
    expect(doubleBook.ok).toBe(false)

    // Retrying release succeeds once provider recovers, transitioning the batch to confirmed
    deleteSpy.mockRestore()
    const retryRes = await mgr.releaseSchedulingHolds(batch.id)
    expect(retryRes.ok).toBe(true)
    expect(retryRes.releasedCount).toBe(1)
    expect(db.getCalendarEventById(failEventId)).toBeNull()
    expect(db.getSchedulingHoldBatch(batch.id)?.status).toBe('confirmed')
    expect(db.listSchedulingHoldsForThread('thread-sched-1')).toHaveLength(0)
  })
})
