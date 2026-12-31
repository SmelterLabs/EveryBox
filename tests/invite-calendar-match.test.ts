import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, CalendarEvent, CalendarInvite, Message, SendEmailPayload } from '../src/shared/types'

const google = vi.hoisted(() => ({ find: vi.fn(), respond: vi.fn(async (..._a: unknown[]) => ({ ok: true })) }))
vi.mock('../src/main/calendar/google-calendar', async (original) => ({
  ...(await original<typeof import('../src/main/calendar/google-calendar')>()),
  findGoogleEventByICalUid: google.find,
  respondGoogleCalendarEvent: google.respond
}))
vi.mock('../src/main/mail/gmail-oauth', () => ({ getAuthorizedGoogleClient: () => ({}) }))
vi.mock('../src/main/security/secrets', () => ({ GOOGLE_OAUTH_SECRET_KEY: 'google_oauth_client_secret' }))

const { GlassmailDB } = await import('../src/main/db/database')
const { CalendarManager } = await import('../src/main/calendar/calendar-manager')

const START = Date.parse('2027-01-12T16:00:00Z')
const HOUR = 3600_000
const iso = (ms: number) => new Date(ms).toISOString()

let dir: string
let db: InstanceType<typeof GlassmailDB>
let sent: SendEmailPayload[]

const rawIcs = (location: string) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:real-uid', `LOCATION:${location}`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')

const invite = (over: Partial<CalendarInvite> = {}): CalendarInvite => ({
  uid: 'real-uid',
  summary: 'Team planning',
  startIso: iso(START),
  endIso: iso(START + HOUR),
  organizerEmail: 'boss@corp.example',
  method: 'REQUEST',
  status: 'NEEDS-ACTION',
  rawIcs: rawIcs('Room 1'),
  ...over
})

const event = (over: Partial<CalendarEvent> = {}): CalendarEvent => ({
  id: 'acc|cal|real',
  accountId: 'acc',
  accountColor: '',
  accountEmail: 'me@corp.example',
  calendarId: 'cal',
  calendarName: 'Mine',
  remoteId: 'real-uid',
  title: 'Team planning',
  description: 'The real agenda',
  location: 'Room 1',
  organizer: { name: 'Boss', email: 'boss@corp.example' },
  startAt: START,
  endAt: START + HOUR,
  allDay: false,
  attendees: [],
  status: 'confirmed',
  source: 'caldav',
  readOnly: false,
  ...over
})

const addAccount = () =>
  db.upsertAccount({
    id: 'acc',
    provider: 'imap',
    name: 'Me',
    email: 'me@corp.example',
    color: '#000000',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle'
  } as Account)

function setUp(inv: CalendarInvite, from: string, opts: { provider?: Account['provider']; folderRole?: string; verified?: boolean } = {}) {
  db.db.prepare('UPDATE accounts SET provider = ?').run(opts.provider ?? 'imap')
  db.db.exec('DELETE FROM threads')
  db.upsertMessageAndThread(
    {
      id: 'acc|m',
      accountId: 'acc',
      threadId: 'acc|t',
      remoteId: 'm',
      from: { name: 'Sender', email: from },
      to: [],
      cc: [],
      bcc: [],
      subject: 'Invitation',
      snippet: '',
      bodyText: '',
      bodyHtml: '',
      date: START - 86_400_000,
      isRead: false,
      isStarred: false,
      isDraft: false,
      isSent: false,
      folderRole: opts.folderRole ?? 'inbox',
      folderName: 'Inbox',
      labels: [],
      category: 'people',
      hasAttachments: false,
      attachments: [],
      trackersBlocked: 0,
      senderVerified: 'verified' in opts ? opts.verified : true,
      calendarInvite: inv
    } as Message,
    't'
  )
  const manager = new CalendarManager(db, { get: () => undefined } as never)
  manager.setMailSender(async (payload) => {
    sent.push(payload as SendEmailPayload)
    return { ok: true }
  })
  return manager
}
const card = () => db.getThreadDetail('acc|t')!.messages[0].calendarInvite!

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-invite-match-'))
  db = new GlassmailDB(dir)
  addAccount()
  sent = []
  google.find.mockReset()
  google.respond.mockClear()
})
afterEach(() => {
  db.db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('an invite that names an event on the calendar', () => {
  it('is flagged when somebody else gives it another time, and is not answered', async () => {
    db.upsertCalendarEvent(event())
    const manager = setUp(invite({ startIso: iso(START + 9 * HOUR), endIso: iso(START + 10 * HOUR) }), 'guest@other.example')
    expect(card().calendarMismatch).toBe(true)
    expect((await manager.respondToInvite('acc|t', 'acc|m', 'declined')).ok).toBe(false)
  })

  it('is flagged when it names no organizer and did not come from the organizer', () => {
    db.upsertCalendarEvent(event())
    setUp(invite({ organizerEmail: undefined }), 'guest@other.example')
    expect(card().calendarMismatch).toBe(true)
  })

  it('may be moved by its organizer, but not by mail in Junk that uses their address', () => {
    db.upsertCalendarEvent(event())
    const moved = invite({ startIso: iso(START + HOUR), endIso: iso(START + 2 * HOUR), description: 'New time' })
    setUp(moved, 'Boss@corp.example')
    expect(card().calendarMismatch).toBeUndefined()
    setUp(moved, 'boss@corp.example', { folderRole: 'junk', verified: false })
    expect(card().calendarMismatch).toBe(true)
  })

  it("shows the calendar's own text when somebody else sent it", () => {
    db.upsertCalendarEvent(event())
    const text = 'The call has moved to https://attacker.example. '.repeat(5)
    setUp(invite({ description: text, descriptionHtml: text, attachments: [{ title: 'x', fileUrl: 'https://attacker.example' }] }), 'assistant@corp.example')
    const shown = card()
    expect(shown.calendarMismatch).toBeUndefined()
    expect(shown).toMatchObject({ calendarEventId: 'acc|cal|real', description: 'The real agenda', attachments: [] })
    expect(shown.descriptionHtml).toBeUndefined()
  })

  it.each(['@google.com', 'ab@google.com', 'real'])('is not linked by the id "%s", which only begins like another one', (uid) => {
    for (const remoteId of ['_imported1', 'ab_1', 'real_1']) db.upsertCalendarEvent(event({ id: remoteId, remoteId }))
    setUp(invite({ uid, summary: 'Something else' }), 'guest@other.example')
    expect(card().calendarEventId).toBeUndefined()
  })

  it('still finds one date of a Google series', () => {
    db.upsertCalendarEvent(event({ remoteId: 'abc123_20270112T160000Z' }))
    setUp(invite({ uid: 'abc123@google.com', summary: 'x' }), 'boss@corp.example')
    expect(card().calendarEventId).toBe('acc|cal|real')
  })

  it('can be called off by its organizer, unless their server says it is not them or the mail is in Junk', async () => {
    const update = invite({ attendees: [{ email: 'other@corp.example' }] })
    const cancel = invite({ method: 'CANCEL', status: 'CANCELLED' })
    for (const provider of ['imap', 'outlook-local'] as const) {
      for (const [verified, folderRole, counts] of [
        [true, 'inbox', true],
        [undefined, 'inbox', true],
        [false, 'inbox', undefined],
        [undefined, 'junk', undefined]
      ] as const) {
        db.upsertCalendarEvent(event({ attendees: [{ email: 'me@corp.example' }] }))
        setUp(update, 'boss@corp.example', { provider, verified, folderRole })
        expect(card().removedFromMeeting).toBe(counts)
        const manager = setUp(cancel, 'boss@corp.example', { provider, verified, folderRole })
        expect(card().calendarEventId).toBe(counts && 'acc|cal|real')
        if (provider === 'outlook-local') continue
        const removed = vi.spyOn(manager, 'deleteEvent').mockResolvedValue({ ok: true })
        expect((await manager.removeCancelledInvite('acc|t', 'acc|m')).ok).toBe(Boolean(counts))
        expect(removed).toHaveBeenCalledTimes(counts ? 1 : 0)
      }
    }
  })
})

describe('an invite to a repeating meeting that began long ago', () => {
  const DAY = 86_400_000
  const next = Math.floor(Date.now() / DAY) * DAY + 3 * DAY + 16 * HOUR
  const began = next - 52 * 7 * DAY
  const weekly = rawIcs('Room 1').replace('END:VEVENT', 'RRULE:FREQ=WEEKLY\r\nEND:VEVENT')
  const series = (over: Partial<CalendarInvite> = {}) =>
    invite({ startIso: iso(began), endIso: iso(began + HOUR), rawIcs: weekly, ...over })
  // The dates a calendar keeps of a series: Google names them one way, every other calendar another
  const storeDates = (google: boolean, over: Partial<CalendarEvent> = {}): void => {
    for (const startAt of [next - 7 * DAY, next, next + 7 * DAY]) {
      const stamp = iso(startAt).replace(/[-:]|\.000/g, '')
      db.upsertCalendarEvent(
        event({
          id: google ? `acc|cal|weekly1_${stamp}` : `acc|caldav|cal|real-uid|${startAt}`,
          remoteId: google ? `weekly1_${stamp}` : 'real-uid',
          source: google ? 'google' : 'caldav',
          startAt,
          endAt: startAt + HOUR,
          ...over
        })
      )
    }
  }

  it.each([
    ['Google, sent on by a colleague', true, 'colleague@corp.example', {}],
    ['CalDAV, sent by a scheduling service', false, 'noreply@scheduler.example', {}],
    ['Classic Outlook, which does not say who organizes it', false, 'boss@corp.example', { organizer: { name: 'Boss', email: '' }, source: 'local' as const }]
  ])('can be answered: %s', (_what, google, from, over) => {
    storeDates(google, over)
    // Outlook hands over the meeting without a calendar file
    setUp(series(google ? { uid: 'weekly1@google.com' } : 'source' in over ? { rawIcs: '' } : {}), from)
    expect(card().calendarEventId).toBeTruthy()
    expect(card().calendarMismatch).toBeUndefined()
  })

  it('can be answered when clocks have changed since it began', () => {
    storeDates(false)
    setUp(series({ startIso: iso(began + HOUR), endIso: iso(began + 2 * HOUR) }), 'noreply@scheduler.example')
    expect(card().calendarMismatch).toBeUndefined()
  })

  it.each<[string, Partial<CalendarInvite>]>([
    ['another time of day', { startIso: iso(began + 5 * HOUR), endIso: iso(began + 6 * HOUR) }],
    ['another length', { endIso: iso(began + 4 * HOUR) }],
    ['a date the calendar would show', { startIso: iso(next + DAY), endIso: iso(next + DAY + HOUR) }],
    ['another organizer', { organizerEmail: 'evil@other.example' }],
    ['no repeat rule but that of its time zone', { rawIcs: rawIcs('Room 1').replace('BEGIN:VEVENT', 'BEGIN:VTIMEZONE\r\nRRULE:FREQ=YEARLY\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT') }]
  ])('is still flagged when somebody else gives it %s', (_what, over) => {
    storeDates(false)
    setUp(series(over), 'guest@other.example')
    expect(card().calendarMismatch).toBe(true)
  })

  it.each(['real-uid', '20270112'])('is still flagged when the meeting on the calendar, with the id %s, does not repeat', (uid) => {
    db.upsertCalendarEvent(event({ id: `acc|caldav|cal|${uid}`, remoteId: uid, startAt: next, endAt: next + HOUR }))
    setUp(series({ uid }), 'guest@other.example')
    expect(card().calendarMismatch).toBe(true)
  })
})

describe('answering on Google Calendar by the id in the email', () => {
  const decoy = (over: Partial<CalendarInvite> = {}) => invite({ uid: 'foreign-uid', ...over })
  const answer = (manager: InstanceType<typeof CalendarManager>) => manager.respondToInvite('acc|t', 'acc|m', 'declined')

  it.each([
    ['another organizer', { organizerEmail: 'sales@vendor.example' }],
    ['another time', { startIso: iso(START + 24 * HOUR), endIso: iso(START + 25 * HOUR) }],
    ['another title', { summary: 'Vendor webinar' }]
  ])('is refused when the event found has %s', async (_what, over) => {
    google.find.mockResolvedValue(event({ remoteId: 'google-id' }))
    const manager = setUp(decoy(over), 'guest@other.example', { provider: 'gmail' })
    expect(await answer(manager)).toMatchObject({ ok: false, error: expect.stringMatching(/do not match/) })
    expect(google.respond).not.toHaveBeenCalled()
  })

  it('works for the meeting the card shows, and for an update from its organizer', async () => {
    google.find.mockResolvedValue(event({ remoteId: 'google-id' }))
    expect((await answer(setUp(decoy(), 'assistant@corp.example', { provider: 'gmail' }))).ok).toBe(true)
    const moved = decoy({ summary: 'Team planning (moved)', startIso: iso(START + HOUR), endIso: iso(START + 2 * HOUR) })
    expect((await answer(setUp(moved, 'boss@corp.example', { provider: 'gmail' }))).ok).toBe(true)
  })
})

describe('mail sent about an invite', () => {
  it("never tells the sender what the person's own event says", async () => {
    db.upsertCalendarEvent(event({ title: 'Doctor', location: 'Clinic 4', organizer: undefined }))
    const manager = setUp(invite({ summary: 'Hello', organizerEmail: undefined, location: undefined }), 'stranger@other.example')
    const res = await manager.proposeNewTime('acc|t', 'acc|m', { startAt: START + HOUR, endAt: START + 2 * HOUR })
    expect(res.ok).toBe(true)
    expect(JSON.stringify(sent)).toContain('Hello')
    expect(JSON.stringify(sent)).not.toMatch(/Doctor|Clinic/)
  })

  it('forwards the meeting the card shows, not the file somebody else wrote', async () => {
    db.upsertCalendarEvent(event())
    const forged = invite({ location: 'https://attacker.example/join', rawIcs: rawIcs('https://attacker.example/join') })
    const manager = setUp(forged, 'guest@other.example')
    expect((await manager.forwardInvite('acc|t', 'acc|m', { to: ['colleague@corp.example'] })).ok).toBe(true)
    const ics = sent[0].calendarPart!.content
    expect(ics).not.toContain('attacker.example')
    expect(ics).toMatch(/UID:real-uid[\s\S]*LOCATION:Room 1[\s\S]*ORGANIZER;CN=.*boss@corp\.example/)
    expect(ics).toContain('METHOD:REQUEST')
  })

  it("forwards the organizer's own file, and one that matches nothing, as they came", async () => {
    const original = rawIcs('Room 1').replace('END:VEVENT', 'RRULE:FREQ=WEEKLY\r\nEND:VEVENT')
    await setUp(invite({ rawIcs: original }), 'guest@other.example').forwardInvite('acc|t', 'acc|m', { to: ['c@corp.example'] })
    db.upsertCalendarEvent(event())
    await setUp(invite({ rawIcs: original }), 'boss@corp.example').forwardInvite('acc|t', 'acc|m', { to: ['c@corp.example'] })
    expect(sent.map((s) => s.calendarPart!.content.includes('RRULE:FREQ=WEEKLY'))).toEqual([true, true])
  })

  it('is not sent for an invite that differs from the calendar', async () => {
    db.upsertCalendarEvent(event())
    const manager = setUp(invite({ organizerEmail: 'evil@other.example' }), 'evil@other.example')
    expect((await manager.forwardInvite('acc|t', 'acc|m', { to: ['c@corp.example'] })).ok).toBe(false)
    expect((await manager.proposeNewTime('acc|t', 'acc|m', { startAt: START, endAt: START + HOUR })).ok).toBe(false)
    expect(sent).toEqual([])
  })
})
