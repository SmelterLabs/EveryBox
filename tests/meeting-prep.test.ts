import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildEmailAttendeesDraft,
  buildMeetingPrepBriefText,
  buildMeetingPrepDossier,
  collectExternalAttendeeEmails,
  extractMeetingTitleKeywords,
  isPrepThreadWaitingOnYou
} from '../packages/shared/src/meeting-prep'
import { GlassmailDB } from '../src/main/db/database'
import { seedDemoDataIfEmpty } from '../src/main/db/seed'
import { handleToolCall } from '../src/main/mcp/tools'

describe('meeting-prep shared engine', () => {
  it('collects unique external attendee emails while excluding own accounts and calendar resources', () => {
    const emails = collectExternalAttendeeEmails(
      {
        accountEmail: 'alex@work.example.com',
        organizer: { name: 'Maya', email: 'MAYA@northwind.example.org' },
        attendees: [
          { name: 'Alex', email: 'alex@work.example.com' },
          { name: 'Alex Personal', email: 'alex@personal.example.com' },
          { name: 'Maya', email: 'maya@northwind.example.org' },
          { name: 'Room 4B', email: 'room-4b@resource.calendar.google.com' },
          { name: 'Sam', email: 'Sam <sam@partner.example.org>' }
        ]
      },
      ['alex@work.example.com', 'alex@personal.example.com']
    )
    expect(emails).toEqual(['maya@northwind.example.org', 'sam@partner.example.org'])
  })

  it('extracts meaningful keywords for solo meetings and drops generic words', () => {
    expect(extractMeetingTitleKeywords('Weekly sync: Q4 Tax Review with Accountant')).toEqual([
      'tax',
      'accountant'
    ])
    expect(extractMeetingTitleKeywords('Dentist Appointment')).toEqual(['dentist'])
  })

  it('detects read-but-unanswered inbox emails as awaiting reply while skipping replied, archived, automated, and stale threads', () => {
    const now = Date.UTC(2027, 0, 10, 15, 0)
    const own = new Set(['me@work.example.com'])

    // Read inbox thread from external human 2 days ago -> awaiting reply
    expect(
      isPrepThreadWaitingOnYou(
        {
          folderRole: 'inbox',
          isRead: true,
          latestFrom: { name: 'Maya', email: 'maya@northwind.example.org' },
          accountEmail: 'me@work.example.com',
          lastMessageAt: now - 2 * 86_400_000
        },
        own,
        now
      )
    ).toBe(true)

    // Already replied by you -> false
    expect(
      isPrepThreadWaitingOnYou(
        {
          folderRole: 'inbox',
          isRead: true,
          latestFrom: { name: 'Me', email: 'me@work.example.com' },
          accountEmail: 'me@work.example.com',
          lastMessageAt: now - 3_600_000
        },
        own,
        now
      )
    ).toBe(false)

    // Archived -> false
    expect(
      isPrepThreadWaitingOnYou(
        {
          folderRole: 'archive',
          isRead: true,
          latestFrom: { name: 'Maya', email: 'maya@northwind.example.org' },
          accountEmail: 'me@work.example.com',
          lastMessageAt: now - 3_600_000
        },
        own,
        now
      )
    ).toBe(false)

    // Automated noreply sender -> false
    expect(
      isPrepThreadWaitingOnYou(
        {
          folderRole: 'inbox',
          isRead: false,
          latestFrom: { name: 'Updates', email: 'no-reply@service.example.org' },
          accountEmail: 'me@work.example.com',
          lastMessageAt: now - 3_600_000
        },
        own,
        now
      )
    ).toBe(false)

    // Stale read thread older than 21 days -> false
    expect(
      isPrepThreadWaitingOnYou(
        {
          folderRole: 'inbox',
          isRead: true,
          latestFrom: { name: 'Maya', email: 'maya@northwind.example.org' },
          accountEmail: 'me@work.example.com',
          lastMessageAt: now - 30 * 86_400_000
        },
        own,
        now
      )
    ).toBe(false)
  })

  it('prioritizes awaiting-reply and unread threads, deduplicates attachments, and links past meetings', () => {
    const now = Date.UTC(2027, 0, 2, 15, 0)
    const dossier = buildMeetingPrepDossier({
      nowMs: now,
      ownAccountEmails: ['me@work.example.com'],
      event: {
        id: 'ev-now',
        title: 'Roadmap Review',
        startAt: now + 3_600_000,
        endAt: now + 7_200_000,
        accountId: 'acc-1',
        accountEmail: 'me@work.example.com',
        attendees: [
          { name: 'Maya Okafor', email: 'maya@northwind.example.org', status: 'accepted' },
          { name: 'Daniel Reyes', email: 'daniel@studio.example.org', status: 'tentative' }
        ]
      },
      candidateThreads: [
        {
          id: 't-replied-recent',
          accountId: 'acc-1',
          accountColor: '#3B82F6',
          accountEmail: 'me@work.example.com',
          subject: 'Already replied note',
          snippet: 'Sounds good, see you Thursday',
          participants: [
            { name: 'Maya', email: 'maya@northwind.example.org' },
            { name: 'Me', email: 'me@work.example.com' }
          ],
          latestFrom: { name: 'Me', email: 'me@work.example.com' },
          lastMessageAt: now - 3_600_000,
          messageCount: 2,
          isRead: true,
          hasAttachments: false,
          folderRole: 'inbox'
        },
        {
          id: 't-unread-waiting',
          accountId: 'acc-2',
          accountColor: '#2DD4BF',
          accountEmail: 'me@studio.example.com',
          subject: 'Need sign-off before roadmap call',
          snippet: 'Can you confirm section 3?',
          participants: [
            { name: 'Maya', email: 'maya@northwind.example.org' },
            { name: 'Daniel', email: 'daniel@studio.example.org' }
          ],
          latestFrom: { name: 'Maya', email: 'maya@northwind.example.org' },
          lastMessageAt: now - 24 * 3_600_000,
          messageCount: 4,
          isRead: false,
          hasAttachments: true,
          folderRole: 'inbox'
        },
        {
          id: 't-trash',
          accountId: 'acc-1',
          accountColor: '#3B82F6',
          accountEmail: 'me@work.example.com',
          subject: 'Deleted spam',
          snippet: 'Should not appear',
          participants: [{ name: 'Maya', email: 'maya@northwind.example.org' }],
          latestFrom: { name: 'Maya', email: 'maya@northwind.example.org' },
          lastMessageAt: now - 1_000,
          messageCount: 1,
          isRead: false,
          hasAttachments: false,
          folderRole: 'trash'
        }
      ],
      candidateAttachments: [
        {
          id: 'a-1',
          messageId: 'm-1',
          threadId: 't-unread-waiting',
          accountId: 'acc-2',
          accountColor: '#2DD4BF',
          filename: 'Roadmap-Q1.pdf',
          mimeType: 'application/pdf',
          size: 420_000,
          date: now - 24 * 3_600_000,
          senderEmail: 'maya@northwind.example.org',
          senderName: 'Maya',
          threadSubject: 'Need sign-off before roadmap call'
        },
        {
          id: 'a-2-dup',
          messageId: 'm-2',
          threadId: 't-unread-waiting',
          accountId: 'acc-2',
          accountColor: '#2DD4BF',
          filename: 'roadmap-q1.pdf',
          mimeType: 'application/pdf',
          size: 420_000,
          date: now - 48 * 3_600_000,
          senderEmail: 'maya@northwind.example.org',
          senderName: 'Maya',
          threadSubject: 'Need sign-off before roadmap call'
        }
      ],
      candidatePastEvents: [
        {
          id: 'ev-past',
          title: 'Kickoff with Maya',
          startAt: now - 7 * 86_400_000,
          endAt: now - 7 * 86_400_000 + 3_600_000,
          accountId: 'acc-1',
          accountColor: '#3B82F6',
          calendarName: 'Work',
          attendees: [{ name: 'Maya', email: 'maya@northwind.example.org' }]
        }
      ]
    })

    expect(dossier.recentThreads.map((t) => t.id)).toEqual(['t-unread-waiting', 't-replied-recent'])
    expect(dossier.waitingOnYouCount).toBe(1)
    expect(dossier.unreadCount).toBe(1)
    expect(dossier.attachments).toHaveLength(1)
    expect(dossier.pastMeetings.map((m) => m.id)).toEqual(['ev-past'])
    expect(dossier.summaryLine).toContain('2 recent threads')
    expect(dossier.summaryLine).toContain('1 awaiting reply')

    const draft = buildEmailAttendeesDraft(
      {
        title: 'Roadmap Review',
        accountEmail: 'me@work.example.com',
        attendees: [{ name: 'Maya', email: 'maya@northwind.example.org' }]
      },
      ['me@work.example.com']
    )
    expect(draft).toEqual({
      to: 'maya@northwind.example.org',
      subject: 'Re: Roadmap Review',
      body: 'Hi everyone,\n\nAhead of Roadmap Review:\n\n'
    })

    const briefText = buildMeetingPrepBriefText(
      { title: 'Roadmap Review', startAt: now + 3_600_000, endAt: now + 7_200_000 },
      dossier,
      'en-US'
    )
    expect(briefText).toContain('Meeting Prep: Roadmap Review')
    expect(briefText).toContain('Roadmap-Q1.pdf')
  })
})

describe('GlassmailDB & MCP meeting prep integration', () => {
  let dir: string
  let db: GlassmailDB

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'everybox-meeting-prep-'))
    db = new GlassmailDB(dir)
    seedDemoDataIfEmpty(db)
  })

  afterEach(() => {
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('assembles a live cross-account meeting prep dossier and batch summaries from SQLite via FTS5', () => {
    const dossier = db.getMeetingPrep('ev-2')
    expect(dossier).not.toBeNull()
    expect(dossier!.attendeeEmails).toContain('maya@northwind.example.org')
    expect(dossier!.recentThreads.length).toBeGreaterThan(0)
    expect(dossier!.recentThreads[0].matchedAttendees).toContain('maya@northwind.example.org')

    const summaries = db.getMeetingPrepSummaries(['ev-1', 'ev-2', 'ev-4'])
    expect(summaries['ev-2']?.threadCount).toBeGreaterThan(0)
    expect(summaries['ev-4']?.threadCount).toBeGreaterThan(0)
  })

  it('finds quarterly past meetings across 180 days even with >100 intervening busy calendar events', () => {
    const target = db.getCalendarEventById('ev-2')!
    const quarterlyStart = target.startAt - 120 * 86_400_000
    db.upsertCalendarEvent({
      id: 'ev-quarterly-maya',
      accountId: target.accountId,
      calendarId: target.calendarId,
      calendarName: target.calendarName,
      remoteId: 'remote-q-maya',
      title: 'Quarterly Alignment with Maya',
      description: '',
      location: '',
      startAt: quarterlyStart,
      endAt: quarterlyStart + 3_600_000,
      allDay: false,
      status: 'confirmed',
      source: 'google',
      attendees: [{ name: 'Maya', email: 'maya@northwind.example.org', status: 'accepted' }]
    })
    // Insert 95 unrelated events more recent than the quarterly meeting
    for (let i = 1; i <= 95; i++) {
      const s = target.startAt - i * 86_400_000
      db.upsertCalendarEvent({
        id: `ev-filler-${i}`,
        accountId: target.accountId,
        calendarId: target.calendarId,
        calendarName: target.calendarName,
        remoteId: `remote-filler-${i}`,
        title: `Unrelated Standup ${i}`,
        description: '',
        location: '',
        startAt: s,
        endAt: s + 1_800_000,
        allDay: false,
        status: 'confirmed',
        source: 'google',
        attendees: []
      })
    }

    const dossier = db.getMeetingPrep('ev-2')
    expect(dossier?.pastMeetings.map((m) => m.id)).toContain('ev-quarterly-maya')
  })

  it('enforces airtight MCP privacy: mixed-folder attachments, visible-only metadata, and no event_id existence oracle', () => {
    const s = db.getSettings()
    db.saveSettings({
      ...s,
      mcp: { ...s.mcp, enabled: true, hiddenFolders: ['Vault', 'drafts'], hiddenSenders: [], hiddenAccountIds: [] }
    })

    // Non-existent event_id must return the exact same error as a hidden event (never fall back to next upcoming)
    const missing = handleToolCall(db, 'get_meeting_prep', { event_id: 'does-not-exist-999' }) as {
      error?: string
    }
    expect(missing.error).toBe('Event not found or hidden.')

    // Add a mixed-visibility thread with Maya: visible inbox message + hidden-folder message with secret attachment + draft attachment
    const now = Date.now()
    const visibleDate = now - 7_200_000
    const hiddenDate = now - 60_000
    const workAcc = db.listAccounts()[0]!
    const threadId = `${workAcc.id}|thread-mixed-prep`
    db.upsertMessageAndThread(
      {
        id: 'msg-mixed-visible',
        accountId: workAcc.id,
        threadId,
        remoteId: 'r-mixed-1',
        from: { name: workAcc.name, email: workAcc.email },
        to: [{ name: 'Maya', email: 'maya@northwind.example.org' }],
        cc: [],
        bcc: [],
        subject: 'Public Q1 sync agenda',
        snippet: 'Here is our public agenda',
        bodyText: 'Here is our public agenda',
        bodyHtml: '',
        date: visibleDate,
        isRead: true,
        isStarred: false,
        isDraft: false,
        isSent: true,
        folderRole: 'inbox',
        folderName: 'Inbox',
        labels: [],
        category: 'people',
        hasAttachments: true,
        trackersBlocked: 0,
        attachments: [
          {
            id: 'att-public',
            filename: 'Public-Agenda.pdf',
            mimeType: 'application/pdf',
            size: 10240,
            isInline: false
          }
        ]
      },
      'thread-mixed-prep'
    )
    db.upsertMessageAndThread(
      {
        id: 'msg-mixed-hidden',
        accountId: workAcc.id,
        threadId,
        remoteId: 'r-mixed-2',
        from: { name: 'Maya', email: 'maya@northwind.example.org' },
        to: [{ name: workAcc.name, email: workAcc.email }],
        cc: [],
        bcc: [],
        subject: 'Top secret salary sheet',
        snippet: 'Confidential numbers',
        bodyText: 'Confidential numbers',
        bodyHtml: '',
        date: hiddenDate,
        isRead: false,
        isStarred: false,
        isDraft: false,
        isSent: false,
        folderRole: 'custom',
        folderName: 'Vault',
        labels: [],
        category: 'people',
        hasAttachments: true,
        trackersBlocked: 0,
        attachments: [
          {
            id: 'att-secret-vault',
            filename: 'Executive-Comp-Secret.xlsx',
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            size: 88888,
            isInline: false
          }
        ]
      },
      'thread-mixed-prep'
    )
    db.upsertMessageAndThread(
      {
        id: 'msg-mixed-draft',
        accountId: workAcc.id,
        threadId,
        remoteId: 'r-mixed-3',
        from: { name: workAcc.name, email: workAcc.email },
        to: [{ name: 'Maya', email: 'maya@northwind.example.org' }],
        cc: [],
        bcc: [],
        subject: 'Unsent draft notes',
        snippet: 'Private draft thoughts',
        bodyText: 'Private draft thoughts',
        bodyHtml: '',
        date: hiddenDate + 10_000,
        isRead: true,
        isStarred: false,
        isDraft: true,
        isSent: false,
        folderRole: 'drafts',
        folderName: 'Drafts',
        labels: [],
        category: 'people',
        hasAttachments: true,
        trackersBlocked: 0,
        attachments: [
          {
            id: 'att-unsent-draft',
            filename: 'Private-Draft-Attachment.docx',
            mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            size: 20480,
            isInline: false
          }
        ]
      },
      'thread-mixed-prep'
    )

    const res = handleToolCall(db, 'get_meeting_prep', { event_id: 'ev-2' }) as {
      event_id: string
      title: string
      attendees: string
      recent_threads: { thread_id: string; subject: string; snippet: string; date: string; waiting_on_you: boolean }[]
      attachments: { thread_id: string; filename: string }[]
    }
    expect(res.event_id).toBe('ev-2')
    expect(res.title).toMatch(/^<email_content_\w+>.*<\/email_content_\w+>$/)
    expect(res.attendees).toMatch(/^<email_content_\w+>.*<\/email_content_\w+>$/)

    // Mixed thread must expose ONLY visible message timestamp and visible waiting_on_you (false, since own message is newest visible)
    const mixed = res.recent_threads.find((t) => t.thread_id === threadId)
    expect(mixed).toBeDefined()
    expect(mixed!.date).toBe(new Date(visibleDate).toISOString())
    expect(mixed!.waiting_on_you).toBe(false)
    expect(mixed!.subject).toContain('Public Q1 sync agenda')
    expect(mixed!.subject).not.toContain('Top secret')

    // Attachments must include Public-Agenda.pdf and NEVER leak Vault or Draft attachments
    const attNames = res.attachments.map((a) => a.filename).join(' ')
    expect(attNames).toContain('Public-Agenda.pdf')
    expect(attNames).not.toContain('Executive-Comp-Secret.xlsx')
    expect(attNames).not.toContain('Private-Draft-Attachment.docx')

    // Hide Maya's domain -> event with Maya must return exact same error as missing event_id
    db.saveSettings({
      ...db.getSettings(),
      mcp: { ...db.getSettings().mcp, enabled: true, hiddenSenders: ['@northwind.example.org'] }
    })
    const blocked = handleToolCall(db, 'get_meeting_prep', { event_id: 'ev-2' }) as { error?: string }
    expect(blocked.error).toBe('Event not found or hidden.')
  })
})
