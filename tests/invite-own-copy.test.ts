import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, CalendarInvite, Message } from '../src/shared/types'
import type { SecretStore } from '../src/main/security/secrets'

// A calendar server that keeps what it is given
const server = vi.hoisted(() => ({
  objects: new Map<string, { url: string; data: string; etag: string }>(),
  calendars: [] as { url: string; displayName: string; ctag?: string; components?: string[] }[],
  refuseCreate: 0,
  version: 0
}))
const mails = vi.hoisted(() => [] as { to: { address: string }; subject: string; alternatives: { content: string }[] }[])
vi.mock('tsdav', () => ({
  createDAVClient: async () => ({
    fetchCalendars: async () => server.calendars.map((c) => ({ ...c, ctag: String(server.version) })),
    fetchCalendarObjects: async ({ calendar }: { calendar: { url: string } }) =>
      [...server.objects.values()].filter((o) => o.url.startsWith(calendar.url)),
    createCalendarObject: async (o: { calendar: { url: string }; filename: string; iCalString: string }) => {
      if (server.refuseCreate) return { ok: false, status: server.refuseCreate }
      const url = o.calendar.url + o.filename
      server.objects.set(url, { url, data: o.iCalString, etag: String(++server.version) })
      return { ok: true, status: 201, url, headers: new Headers() }
    },
    updateCalendarObject: async ({ calendarObject: o }: { calendarObject: { url: string; data: string } }) => {
      server.objects.set(o.url, { ...o, etag: String(++server.version) })
      return { ok: true, status: 204, headers: new Headers() }
    },
    deleteCalendarObject: async ({ calendarObject: o }: { calendarObject: { url: string } }) => {
      server.version++
      return { ok: server.objects.delete(o.url), status: 204 }
    }
  })
}))
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail: async (m: never) => void mails.push(m), close: () => undefined }) }
}))

const { clockIn } = await import('../src/main/calendar/repeat')
const { GlassmailDB } = await import('../src/main/db/database')
const { CalendarManager } = await import('../src/main/calendar/calendar-manager')

const ME = 'alex@example.com'
const HOST = 'jordan@example.org'
const HOME = 'https://dav.example.com/alex/calendar/'
const DAY = 86_400_000
const START = Math.floor(Date.now() / DAY) * DAY + 3 * DAY + 15 * 3600_000
const stamp = (ms: number): string => new Date(ms).toISOString().replace(/[-:]/g, '').replace('.000', '')

let dir: string
let db: InstanceType<typeof GlassmailDB>
let manager: InstanceType<typeof CalendarManager>

function connect(caldavUrl: string | undefined): void {
  db.upsertAccount({
    id: 'a', provider: 'imap', name: 'Alex', email: ME, color: '#888888', signatureHtml: '', isEnabled: true,
    calendarEnabled: true, syncStatus: 'idle', smtpHost: 'smtp.example.com', caldavUrl
  } as Account)
}

function receive(id: string, over: { start?: number; rule?: string; from?: string; sequence?: number } = {}): void {
  const start = over.start ?? START
  const rawIcs = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//x//EN', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:review-1@example.org',
    `SEQUENCE:${over.sequence ?? 0}`, `DTSTAMP:${stamp(Date.now())}`, `DTSTART:${stamp(start)}`, `DTEND:${stamp(start + 3600_000)}`,
    ...(over.rule ? [over.rule] : []), 'SUMMARY:Review', `ORGANIZER;CN=Jordan:mailto:${HOST}`,
    `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ME}`, 'ATTENDEE:mailto:guest@example.net', 'END:VEVENT', 'END:VCALENDAR'
  ].join('\r\n')
  const invite: CalendarInvite = {
    uid: 'review-1@example.org', summary: 'Review', startIso: new Date(start).toISOString(), endIso: new Date(start + 3600_000).toISOString(),
    organizerEmail: HOST, organizerName: 'Jordan', attendees: [{ email: ME }, { email: 'guest@example.net' }], method: 'REQUEST',
    status: 'NEEDS-ACTION', rawIcs
  }
  db.upsertMessageAndThread(
    {
      id: `a|${id}`, accountId: 'a', threadId: `a|t-${id}`, remoteId: id, from: { name: '', email: over.from ?? HOST }, to: [{ name: '', email: ME }],
      cc: [], bcc: [], subject: 'Review', snippet: '', bodyText: 'x', bodyHtml: '', date: Date.now(), isRead: true, isStarred: false, isDraft: false,
      isSent: false, folderRole: 'inbox', folderName: 'Inbox', labels: [], category: 'people', hasAttachments: false, attachments: [],
      senderVerified: true, calendarInvite: invite
    } as unknown as Message,
    `t-${id}`
  )
}

const answer = (id: string, response: 'accepted' | 'tentative' | 'declined') => manager.respondToInvite(`a|t-${id}`, `a|${id}`, response)
const card = (id: string) => db.getThreadDetail(`a|t-${id}`)!.messages[0].calendarInvite!
const events = () => db.listCalendarEvents(START - DAY, START + 40 * DAY, ['a']).filter((e) => e.title === 'Review')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-own-copy-'))
  db = new GlassmailDB(dir)
  manager = new CalendarManager(db, { get: () => 'pw', set: () => undefined } as unknown as SecretStore)
  server.objects.clear()
  server.calendars = [{ url: HOME, displayName: 'Calendar' }]
  server.refuseCreate = 0
  mails.length = 0
  connect('https://dav.example.com/')
})
afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('an accepted invitation on a calendar server', () => {
  it('stays the organizer’s meeting, so a changed answer still reaches them, before and after a sync', async () => {
    receive('m1')
    expect((await answer('m1', 'accepted')).calendarError).toBeUndefined()
    expect(card('m1')).toMatchObject({ status: 'ACCEPTED', organizerEmail: HOST })
    expect(card('m1').calendarMismatch).toBeFalsy()
    const [stored] = [...server.objects.values()]
    expect(stored.data).toMatch(/ORGANIZER.*SCHEDULE-AGENT=CLIENT/)
    expect(stored.data).not.toContain('guest@example.net')
    expect((await answer('m1', 'tentative')).ok).toBe(true)
    await manager.syncAllCalendars({ forceFull: true })
    expect((await answer('m1', 'declined')).ok).toBe(true)
    expect(mails.map((m) => [m.to.address, m.subject])).toEqual([
      [HOST, 'Accepted: Review'],
      [HOST, 'Tentative: Review'],
      [HOST, 'Declined: Review']
    ])
    expect(events()).toHaveLength(1)
  })

  it('moves when the organizer sends a new time and it is accepted again', async () => {
    receive('m1')
    await answer('m1', 'accepted')
    receive('m2', { start: START + 2 * 3600_000, sequence: 1 })
    expect((await answer('m2', 'accepted')).ok).toBe(true)
    expect(events().map((e) => e.startAt)).toEqual([START + 2 * 3600_000])
    // The first invitation, answered late, does not move it back
    await answer('m1', 'accepted')
    await manager.syncAllCalendars({ forceFull: true })
    expect(events().map((e) => e.startAt)).toEqual([START + 2 * 3600_000])
  })

  it('brings every date of a repeating meeting', async () => {
    receive('m1', { rule: 'RRULE:FREQ=WEEKLY;COUNT=4' })
    expect((await answer('m1', 'accepted')).calendarError).toBeUndefined()
    expect(events().map((e) => e.startAt)).toEqual([0, 7, 14, 21].map((d) => START + d * DAY))
  })

  it('goes to a calendar for events, not to a task list', async () => {
    server.calendars = [
      { url: 'https://dav.example.com/alex/tasks/', displayName: 'Tasks', components: ['VTODO'] },
      { url: HOME, displayName: 'Calendar', components: ['VEVENT'] }
    ]
    receive('m1')
    await answer('m1', 'accepted')
    expect([...server.objects.keys()].every((url) => url.startsWith(HOME))).toBe(true)
  })

  it('is not reported missing when the server had already filed it', async () => {
    receive('m1')
    const url = `${HOME}filed.ics`
    server.objects.set(url, { url, data: card('m1').rawIcs.replace('METHOD:REQUEST\r\n', ''), etag: '1' })
    server.refuseCreate = 412
    expect((await answer('m1', 'accepted')).calendarError).toBeUndefined()
    expect(server.objects.get(url)!.data).toMatch(/PARTSTAT=ACCEPTED/)
    expect(card('m1').calendarEventId).toBeTruthy()
  })
})

describe('an invitation someone passed on for the organizer', () => {
  it.each([['a calendar server', 'https://dav.example.com/'], ['this computer', undefined]])(
    'answers the organizer each time, with the calendar on %s',
    async (_label, url) => {
      connect(url)
      receive('m1', { from: 'assistant@example.org' })
      expect((await answer('m1', 'accepted')).ok).toBe(true)
      expect((await answer('m1', 'declined')).ok).toBe(true)
      expect(mails.map((m) => [m.to.address, m.subject])).toEqual([
        [HOST, 'Accepted: Review'],
        [HOST, 'Declined: Review']
      ])
    }
  )
})

describe('one date of a repeating event on a calendar server', () => {
  const ZONE = 'America/Chicago'
  const hourIn = (ms: number) => clockIn(ms, ZONE).slice(11, 16)
  const all = () => db.listCalendarEvents(START - DAY, START + 300 * DAY, ['a']).sort((a, b) => a.startAt - b.startAt)
  const change = (e: { id: string; startAt: number; endAt: number; allDay: boolean }, title: string, laterBy = 0) =>
    manager.updateEvent({ eventId: e.id, title, startAt: e.startAt + laterBy, endAt: e.endAt + laterBy, allDay: e.allDay })

  it.each([
    ['at an hour', false],
    ['all day', true]
  ])('is changed, changed again and deleted without touching the others (%s)', async (_label, allDay) => {
    const startAt = allDay ? new Date(new Date(START).setHours(0, 0, 0, 0)).getTime() : START
    const made = await manager.createEvent({
      accountId: 'a', title: 'Weekly', startAt, endAt: startAt + (allDay ? DAY : 3600_000), allDay, recurrence: 'FREQ=WEEKLY', timeZone: ZONE
    })
    expect(made.ok).toBe(true)
    const before = all()
    expect(before.length).toBeGreaterThan(38)

    expect(await change(before[4], 'Final review', allDay ? DAY : 2 * 3600_000)).toEqual({ ok: true })
    const check = (rows: ReturnType<typeof all>, title: string) => {
      expect(rows.filter((e) => e.title !== title).map((e) => e.startAt)).toEqual(before.filter((_, i) => i !== 4).map((e) => e.startAt))
      expect(rows.filter((e) => e.title === title).map((e) => e.startAt)).toEqual([before[4].startAt + (allDay ? DAY : 2 * 3600_000)])
    }
    check(all(), 'Final review')
    await manager.syncAllCalendars({ forceFull: true })
    check(all(), 'Final review')
    if (!allDay) expect(new Set(all().filter((e) => e.title === 'Weekly').map((e) => hourIn(e.startAt))).size).toBe(1)

    await change(all().find((e) => e.title === 'Final review')!, 'Last review')
    check(all(), 'Last review')
    expect([...server.objects.values()][0].data.match(/RECURRENCE-ID/g)).toHaveLength(1)

    // A changed date and an untouched one
    expect(await manager.deleteEvent(all().find((e) => e.title === 'Last review')!.id, true)).toEqual({ ok: true })
    expect(await manager.deleteEvent(before[1].id, true)).toEqual({ ok: true })
    await manager.syncAllCalendars({ forceFull: true })
    expect(all().map((e) => e.startAt)).toEqual(before.filter((_, i) => i !== 4 && i !== 1).map((e) => e.startAt))

    expect(await manager.deleteEvent(all()[0].id)).toEqual({ ok: true })
    expect(server.objects.size).toBe(0)
    expect(all()).toEqual([])
  })

  it('is refused, and the series kept, when the server no longer has it', async () => {
    await manager.createEvent({ accountId: 'a', title: 'Weekly', startAt: START, endAt: START + 3600_000, allDay: false, recurrence: 'FREQ=WEEKLY', timeZone: ZONE })
    server.objects.clear()
    expect(await change(all()[2], 'New')).toMatchObject({ ok: false })
    expect(await manager.deleteEvent(all()[2].id, true)).toMatchObject({ ok: false })
    expect(server.objects.size).toBe(0)
  })
})

it('says that a calendar kept on this computer holds only the first date of a repeating meeting', async () => {
  connect(undefined)
  receive('m1', { rule: 'RRULE:FREQ=WEEKLY' })
  expect((await answer('m1', 'accepted')).calendarError).toMatch(/first date/)
})
