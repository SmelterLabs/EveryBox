import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'os'

// Minimal SQLite adapter matching expo-sqlite's sync API over Node's built-in node:sqlite
class FakeExpoSqliteDb {
  private readonly raw = new DatabaseSync(':memory:')
  execSync(sql: string): void {
    this.raw.exec(sql)
  }
  runSync(sql: string, params?: unknown[]): { changes: number; lastInsertRowId: number } {
    const res = this.raw.prepare(sql).run(...((params ?? []) as never[]))
    return { changes: Number(res.changes), lastInsertRowId: Number(res.lastInsertRowid) }
  }
  getFirstSync<T>(sql: string, params?: unknown[]): T | null {
    return (this.raw.prepare(sql).get(...((params ?? []) as never[])) as T | undefined) ?? null
  }
  getAllSync<T>(sql: string, params?: unknown[]): T[] {
    return this.raw.prepare(sql).all(...((params ?? []) as never[])) as T[]
  }
  withTransactionSync(fn: () => void): void {
    this.raw.exec('BEGIN;')
    try {
      fn()
      this.raw.exec('COMMIT;')
    } catch (err) {
      this.raw.exec('ROLLBACK;')
      throw err
    }
  }
}

const vault = new Map<string, string>()

vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => new Uint8Array(n).fill(0xab)
}))
vi.mock('expo-sqlite', () => ({
  defaultDatabaseDirectory: tmpdir(),
  openDatabaseSync: () => new FakeExpoSqliteDb(),
  deleteDatabaseSync: () => undefined
}))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  getSecret: async (k: string) => vault.get(k) ?? null,
  setSecret: async (k: string, v: string) => {
    vault.set(k, v)
    return true
  }
}))

const mobileDb = await import('../apps/mobile/src/db/mobileDatabase')
const logic = await import('../apps/mobile/src/data/calendarLogic')
const companion = await import('../apps/mobile/src/sync/companionClient')
type StoredMessageRecord = import('../apps/mobile/src/db/mobileDatabase').StoredMessageRecord
type StoredThreadRecord = import('../apps/mobile/src/db/mobileDatabase').StoredThreadRecord
type MobileInvite = import('../apps/mobile/src/data/demoData').MobileInvite

const NOW = Date.now()
const HOUR = 3_600_000

function at(year: number, month: number, dayOfMonth: number, hour = 0, minute = 0): number {
  return new Date(year, month - 1, dayOfMonth, hour, minute).getTime()
}

function invite(extra: Partial<MobileInvite> = {}): MobileInvite {
  return {
    uid: 'uid-1',
    summary: 'Planning review',
    description: '',
    location: 'Room 4',
    startIso: new Date(at(2031, 3, 12, 10)).toISOString(),
    endIso: new Date(at(2031, 3, 12, 11)).toISOString(),
    allDay: false,
    organizerEmail: 'lee@example.com',
    organizerName: 'Lee',
    attendees: [{ email: 'me@example.com', status: 'NEEDS-ACTION' }],
    attendeeCount: 1,
    method: 'REQUEST',
    status: 'NEEDS-ACTION',
    calendarMismatch: false,
    canRsvp: true,
    canRemoveCancelled: false,
    canProposeNewTime: true,
    canForward: true,
    ...extra
  }
}

function threadRecord(id: string, extra: Partial<StoredThreadRecord> = {}): StoredThreadRecord {
  return {
    id,
    accountId: 'acc-1',
    subject: `Subject ${id}`,
    snippet: 'Snippet',
    latestFromName: 'Lee',
    latestFromEmail: 'lee@example.com',
    lastMessageAt: NOW - 60_000,
    messageCount: 1,
    isRead: true,
    isStarred: false,
    isReplied: false,
    hasAttachments: false,
    category: 'people',
    folderRole: 'inbox',
    trackersBlocked: 0,
    ...extra
  }
}

function messageRecord(id: string, threadId: string, extra: Partial<StoredMessageRecord> = {}): StoredMessageRecord {
  return {
    id,
    threadId,
    accountId: 'acc-1',
    remoteUid: 0,
    remoteId: threadId.split('::')[1] ?? threadId,
    remoteFolder: 'inbox',
    folderRole: 'inbox',
    messageIdHeader: `<${id}@example.com>`,
    fromName: 'Lee',
    fromEmail: 'lee@example.com',
    toLabel: 'to you',
    subject: 'Subject',
    snippet: 'Snippet',
    bodyText: `Body ${id}`,
    bodyHtml: '',
    attachmentsJson: '[]',
    sentAt: NOW - 60_000,
    isSelf: false,
    isRead: true,
    isStarred: false,
    isReplied: false,
    ...extra
  }
}

beforeEach(async () => {
  await mobileDb.openMobileDb()
  mobileDb
    .getMobileDb()
    .execSync('DELETE FROM calendar_events; DELETE FROM messages; DELETE FROM threads; DELETE FROM accounts;')
  mobileDb.upsertAccount({
    id: 'acc-1',
    provider: 'companion',
    name: 'Work',
    email: 'me@example.com',
    color: '#3B82F6',
    icon: 'briefcase',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle'
  } as never)
})

describe('invites in the phone database', () => {
  it('stores an invite with its message and reads it back for the reader', () => {
    mobileDb.upsertSyncedThreadsAndMessages(
      [threadRecord('acc-1::t1')],
      [messageRecord('acc-1|m1', 'acc-1::t1', { calendarInviteJson: JSON.stringify(invite()) })]
    )
    const stored = mobileDb.loadThreadMessages('acc-1::t1')[0].invite
    expect(stored?.summary).toBe('Planning review')
    expect(stored?.canRsvp).toBe(true)
  })

  it('refreshes an invite on a sync that leaves the body out', () => {
    mobileDb.upsertSyncedThreadsAndMessages(
      [threadRecord('acc-1::t1')],
      [messageRecord('acc-1|m1', 'acc-1::t1', { calendarInviteJson: JSON.stringify(invite()) })]
    )
    mobileDb.upsertSyncedThreadsAndMessages(
      [threadRecord('acc-1::t1')],
      [
        messageRecord('acc-1|m1', 'acc-1::t1', {
          bodyOmitted: true,
          bodyText: '',
          calendarInviteJson: JSON.stringify(invite({ status: 'ACCEPTED', calendarEventId: 'ev-9' }))
        })
      ]
    )
    const message = mobileDb.loadThreadMessages('acc-1::t1')[0]
    expect(message.invite?.status).toBe('ACCEPTED')
    expect(message.invite?.calendarEventId).toBe('ev-9')
    expect(message.body).toBe('Body acc-1|m1')
  })

  it('keeps a stored invite when the source cannot tell, and clears it when told there is none', () => {
    mobileDb.upsertSyncedThreadsAndMessages(
      [threadRecord('acc-1::t1')],
      [messageRecord('acc-1|m1', 'acc-1::t1', { calendarInviteJson: JSON.stringify(invite()) })]
    )
    mobileDb.upsertSyncedThreadsAndMessages([threadRecord('acc-1::t1')], [messageRecord('acc-1|m1', 'acc-1::t1')])
    expect(mobileDb.loadThreadMessages('acc-1::t1')[0].invite?.uid).toBe('uid-1')

    mobileDb.upsertSyncedThreadsAndMessages(
      [threadRecord('acc-1::t1')],
      [messageRecord('acc-1|m1', 'acc-1::t1', { calendarInviteJson: null })]
    )
    expect(mobileDb.loadThreadMessages('acc-1::t1')[0].invite).toBeUndefined()
  })

  it('records an answer given on this device and names the message on the desktop', () => {
    mobileDb.upsertSyncedThreadsAndMessages(
      [threadRecord('acc-1::t1')],
      [messageRecord('acc-1|m1', 'acc-1::t1', { calendarInviteJson: JSON.stringify(invite()) })]
    )
    mobileDb.updateMessageInvite('acc-1|m1', invite({ myResponse: 'declined', status: 'DECLINED' }))
    expect(mobileDb.loadThreadMessages('acc-1::t1')[0].invite?.myResponse).toBe('declined')
    expect(mobileDb.getMessageRemoteRef('acc-1|m1')).toEqual({ accountId: 'acc-1', remoteId: 't1' })
    expect(mobileDb.getMessageRemoteRef('acc-1|missing')).toBeNull()
  })

  it('stores, updates and clears a meeting found in a conversation', () => {
    const found = { title: 'Lunch', startIso: new Date(at(2031, 3, 14, 12)).toISOString(), confidence: 0.8 }
    mobileDb.upsertSyncedThreadsAndMessages(
      [threadRecord('acc-1::t1', { implicitEventJson: JSON.stringify(found) })],
      [messageRecord('acc-1|m1', 'acc-1::t1')]
    )
    const load = () => mobileDb.loadThreadsForUi(mobileDb.listAccounts()).find((t) => t.id === 'acc-1::t1')
    expect(load()?.implicitEvent?.title).toBe('Lunch')

    mobileDb.updateThreadImplicitEvent('acc-1::t1', { ...found, addedEventId: 'ev-2' })
    expect(load()?.implicitEvent?.addedEventId).toBe('ev-2')

    // A source that does not look for meetings leaves it; the desktop saying "none" removes it
    mobileDb.upsertSyncedThreadsAndMessages([threadRecord('acc-1::t1')], [messageRecord('acc-1|m1', 'acc-1::t1')])
    expect(load()?.implicitEvent?.title).toBe('Lunch')
    mobileDb.upsertSyncedThreadsAndMessages(
      [threadRecord('acc-1::t1', { implicitEventJson: null })],
      [messageRecord('acc-1|m1', 'acc-1::t1')]
    )
    expect(load()?.implicitEvent).toBeUndefined()
  })
})

describe('editing a stored calendar event', () => {
  it('rewrites what the event says and when it is, keeping its calendar and guests', () => {
    const startAt = NOW + 24 * HOUR
    mobileDb.upsertCalendarEvents([
      {
        id: 'comp|acc-1|ev-1',
        accountId: 'acc-1',
        calendarId: 'cal-a',
        calendarName: 'Work',
        remoteId: 'ev-1',
        title: 'Old title',
        description: '',
        location: '',
        startAt,
        endAt: startAt + HOUR,
        allDay: false,
        attendees: [{ email: 'lee@example.com' }],
        source: 'companion'
      }
    ])
    mobileDb.updateCalendarEventFields('comp|acc-1|ev-1', {
      title: 'New title',
      description: 'Bring the figures',
      location: 'Room 9',
      startAt: startAt + 2 * HOUR,
      endAt: startAt + 3 * HOUR,
      allDay: false
    })
    const ev = mobileDb.loadCalendarEventsForUi(mobileDb.listAccounts()).find((e) => e.id === 'comp|acc-1|ev-1')
    expect(ev?.title).toBe('New title')
    expect(ev?.location).toBe('Room 9')
    expect(ev?.startAt).toBe(startAt + 2 * HOUR)
    expect(ev?.calendarId).toBe('cal-a')
    expect(ev?.attendees).toEqual([{ email: 'lee@example.com' }])
  })
})

describe('invites as the desktop sends them', () => {
  it('keeps the fields the card shows and the actions the desktop allows', () => {
    const parsed = companion.parseCompanionInvite({
      ...invite(),
      attendeeCount: 7,
      meetingUrl: 'https://meet.example.com/abc',
      rawIcs: 'BEGIN:VCALENDAR'
    })
    expect(parsed?.summary).toBe('Planning review')
    expect(parsed?.attendeeCount).toBe(7)
    expect(parsed?.meetingUrl).toBe('https://meet.example.com/abc')
    expect(parsed?.canForward).toBe(true)
    expect(parsed && 'rawIcs' in parsed).toBe(false)
  })

  it('drops an invite without an id or with unreadable times, and a link that is not https', () => {
    expect(companion.parseCompanionInvite(null)).toBeNull()
    expect(companion.parseCompanionInvite({ ...invite(), uid: '' })).toBeNull()
    expect(companion.parseCompanionInvite({ ...invite(), startIso: 'soon' })).toBeNull()
    expect(companion.parseCompanionInvite({ ...invite(), meetingUrl: 'javascript:alert(1)' })?.meetingUrl).toBeUndefined()
  })

  it('offers no action the desktop did not allow', () => {
    const parsed = companion.parseCompanionInvite({ ...invite(), canRsvp: 'yes', canForward: undefined, canProposeNewTime: 1 })
    expect(parsed?.canRsvp).toBe(false)
    expect(parsed?.canForward).toBe(false)
    expect(parsed?.canProposeNewTime).toBe(false)
  })

  it('reads a found meeting and rejects one without a title or time', () => {
    const iso = new Date(at(2031, 3, 14, 12)).toISOString()
    expect(companion.parseCompanionImplicitEvent({ title: 'Lunch', startIso: iso, confidence: 0.7 })?.title).toBe('Lunch')
    expect(companion.parseCompanionImplicitEvent({ title: '', startIso: iso })).toBeNull()
    expect(companion.parseCompanionImplicitEvent({ title: 'Lunch', startIso: 'tomorrow' })).toBeNull()
  })
})

describe('invite state and clashes', () => {
  it('reads the answer from this device, then the invite, then the attendee line', () => {
    expect(logic.myInviteResponse(invite(), 'me@example.com')).toBeNull()
    expect(logic.myInviteResponse(invite({ status: 'TENTATIVE' }), 'me@example.com')).toBe('tentative')
    expect(
      logic.myInviteResponse(invite({ attendees: [{ email: 'ME@example.com', status: 'accepted' }] }), 'me@example.com')
    ).toBe('accepted')
    expect(logic.myInviteResponse(invite({ status: 'ACCEPTED', myResponse: 'declined' }), 'me@example.com')).toBe(
      'declined'
    )
  })

  it('treats a cancel method or status as cancelled', () => {
    expect(logic.isInviteCancelled(invite())).toBe(false)
    expect(logic.isInviteCancelled(invite({ method: 'cancel' }))).toBe(true)
    expect(logic.isInviteCancelled(invite({ status: 'CANCELLED' }))).toBe(true)
  })

  it('warns about an overlapping event but not about the meeting itself', () => {
    const window = logic.inviteWindow(invite())
    const events = [
      { id: 'comp|acc-1|ev-own', title: 'Planning review', startAt: window.startAt, endAt: window.endAt, allDay: false },
      { id: 'comp|acc-1|ev-2', title: 'Dentist', startAt: window.startAt + 30 * 60_000, endAt: window.endAt + HOUR, allDay: false },
      { id: 'comp|acc-1|ev-3', title: 'Holiday', startAt: at(2031, 3, 12), endAt: at(2031, 3, 13), allDay: true },
      { id: 'comp|acc-1|ev-4', title: 'Later', startAt: window.endAt, endAt: window.endAt + HOUR, allDay: false }
    ]
    const clashes = logic.localConflicts(window, events, { summary: 'Planning review', calendarEventId: 'ev-own' })
    expect(clashes.map((c) => c.title)).toEqual(['Dentist'])
  })

  it('leaves out the meeting by its desktop id even after its title changed', () => {
    const window = logic.inviteWindow(invite())
    const events = [
      { id: 'comp|acc-1|ev-own', title: 'Renamed', startAt: window.startAt, endAt: window.endAt, allDay: false }
    ]
    expect(logic.localConflicts(window, events, { summary: 'Planning review', calendarEventId: 'ev-own' })).toEqual([])
    expect(logic.localConflicts(window, events, { summary: 'Planning review' })).toHaveLength(1)
  })

  it('gives a meeting with no usable end an hour', () => {
    const window = logic.inviteWindow({ startIso: '2031-03-12T10:00:00Z', endIso: '' })
    expect(window.endAt - window.startAt).toBe(HOUR)
  })
})

describe('recipients typed when forwarding an invite', () => {
  it('splits on commas, semicolons and spaces, and drops repeats', () => {
    expect(logic.parseRecipients('a@example.com, b@example.com;A@example.com  <c@example.org>')).toEqual({
      valid: ['a@example.com', 'b@example.com', 'c@example.org'],
      invalid: []
    })
  })

  it('reports entries that are not addresses', () => {
    expect(logic.parseRecipients('lee, a@example.com, b@example')).toEqual({
      valid: ['a@example.com'],
      invalid: ['lee', 'b@example']
    })
    expect(logic.parseRecipients('   ')).toEqual({ valid: [], invalid: [] })
  })
})

describe('week and month layout', () => {
  it('starts a week on Sunday and lists seven days', () => {
    const days = logic.weekDays(at(2031, 3, 12, 15), 0)
    expect(days).toHaveLength(7)
    expect(new Date(days[0]).getDay()).toBe(0)
    expect(days[0]).toBe(at(2031, 3, 9))
    expect(days[6]).toBe(at(2031, 3, 15))
  })

  it('shows whole weeks covering the month: four, five or six of them', () => {
    // February 2026 starts on a Sunday and has 28 days
    expect(logic.monthGridDays(at(2026, 2, 10), 0)).toHaveLength(28)
    const march = logic.monthGridDays(at(2031, 3, 12), 0)
    expect(march).toHaveLength(42)
    expect(march[0]).toBe(at(2031, 2, 23))
    expect(logic.monthGridDays(at(2031, 4, 1), 0)).toHaveLength(35)
    for (const day of march) expect(new Date(day).getHours()).toBe(0)
  })

  it('steps by whole months from any day, including month ends', () => {
    expect(logic.addMonths(at(2031, 1, 31), 1)).toBe(at(2031, 2, 1))
    expect(logic.addMonths(at(2031, 1, 15), -1)).toBe(at(2030, 12, 1))
  })

  it('counts an event on each day it touches but not the day it ends at midnight', () => {
    const overnight = { startAt: at(2031, 3, 12, 22), endAt: at(2031, 3, 13, 1) }
    expect(logic.isOnDay(overnight, at(2031, 3, 12))).toBe(true)
    expect(logic.isOnDay(overnight, at(2031, 3, 13))).toBe(true)
    const allDay = { startAt: at(2031, 3, 12), endAt: at(2031, 3, 13) }
    expect(logic.isOnDay(allDay, at(2031, 3, 13))).toBe(false)
  })

  it('places overlapping events side by side and leaves others full width', () => {
    const day = at(2031, 3, 12)
    const ev = (id: string, startHour: number, endHour: number) => ({
      id,
      title: id,
      startAt: day + startHour * HOUR,
      endAt: day + endHour * HOUR,
      allDay: false
    })
    const blocks = logic.layoutDayBlocks([ev('a', 9, 10), ev('b', 9.5, 10.5), ev('c', 10.25, 11), ev('d', 13, 14)], day)
    const byId = Object.fromEntries(blocks.map((b) => [b.item.id, b]))
    expect(byId.a.columns).toBe(2)
    expect(byId.a.column).toBe(0)
    expect(byId.b.column).toBe(1)
    // c starts after a ended, so it takes a's column back
    expect(byId.c.column).toBe(0)
    expect(byId.d.columns).toBe(1)
    expect(byId.d.startMin).toBe(13 * 60)
  })

  it('clips an event to the day and keeps a short one tall enough to tap', () => {
    const day = at(2031, 3, 12)
    const blocks = logic.layoutDayBlocks(
      [
        { id: 'overnight', title: 'o', startAt: day - 2 * HOUR, endAt: day + HOUR, allDay: false },
        { id: 'short', title: 's', startAt: day + 15 * HOUR, endAt: day + 15 * HOUR + 5 * 60_000, allDay: false },
        { id: 'allday', title: 'a', startAt: day, endAt: day + 24 * HOUR, allDay: true }
      ],
      day
    )
    expect(blocks.map((b) => b.item.id)).toEqual(['overnight', 'short'])
    expect(blocks[0].startMin).toBe(0)
    expect(blocks[0].endMin).toBe(60)
    expect(blocks[1].endMin - blocks[1].startMin).toBe(30)
  })

  it('opens the grid an hour before the first event, and at eight when the days are empty', () => {
    expect(logic.firstBusyHour([[], []])).toBe(8)
    expect(logic.firstBusyHour([[{ startMin: 6 * 60 + 30 }], []])).toBe(5)
    expect(logic.firstBusyHour([[{ startMin: 14 * 60 }]])).toBe(8)
  })
})

describe('the meeting link a Join button offers', () => {
  it('names the host the link really opens', () => {
    expect(logic.meetingLink('https://meet.google.com/abc-defg-hij')).toEqual({
      url: 'https://meet.google.com/abc-defg-hij',
      host: 'meet.google.com'
    })
    for (const url of ['https://Zoom.us:443/j/1?pwd=a%40b#x', 'https://teams.microsoft.com/l/meetup-join/19%3a@thread.v2/0']) {
      const link = logic.meetingLink(url)
      expect(link?.host).toBe(new URL(url).hostname)
      expect(link?.url).toBe(url)
    }
  })

  it('refuses a link whose host can be read in two ways, and anything but https', () => {
    for (const url of [
      'https://x@zoom.us:443@evil.example/j/1',
      'https://evil.example\\@zoom.us/j/1',
      'https://zoom.us\\.evil.example/',
      'https://zoom.us@evil.example/',
      'https://zoom.us /j',
      'https://zoom.us/j\nx',
      'https://\u0437oom.us/j',
      'http://zoom.us/j/1',
      'javascript:alert(1)',
      'https://',
      undefined
    ]) {
      expect(logic.meetingLink(url), String(url)).toBeNull()
    }
  })
})
