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
  refuseUpdate: 0,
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
      if (server.refuseUpdate) return { ok: false, status: server.refuseUpdate }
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

function receive(id: string, over: { start?: number; rule?: string; from?: string; sequence?: number; date?: number; cancel?: boolean; uid?: string } = {}): void {
  const start = over.start ?? START
  const rawIcs = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//x//EN', `METHOD:${over.cancel ? 'CANCEL' : 'REQUEST'}`, 'BEGIN:VEVENT', `UID:${over.uid ?? 'review-1@example.org'}`,
    ...(over.date ? [`RECURRENCE-ID:${stamp(over.date)}`] : []),
    `SEQUENCE:${over.sequence ?? 0}`, `DTSTAMP:${stamp(Date.now())}`, `DTSTART:${stamp(start)}`, `DTEND:${stamp(start + 3600_000)}`,
    ...(over.rule ? [over.rule] : []), 'SUMMARY:Review', `ORGANIZER;CN=Jordan:mailto:${HOST}`,
    `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ME}`, 'ATTENDEE:mailto:guest@example.net', 'END:VEVENT', 'END:VCALENDAR'
  ].join('\r\n')
  const invite: CalendarInvite = {
    uid: over.uid ?? 'review-1@example.org', summary: 'Review', startIso: new Date(start).toISOString(), endIso: new Date(start + 3600_000).toISOString(),
    organizerEmail: HOST, organizerName: 'Jordan', attendees: [{ email: ME }, { email: 'guest@example.net' }], method: over.cancel ? 'CANCEL' : 'REQUEST',
    status: over.cancel ? 'CANCELLED' : 'NEEDS-ACTION', rawIcs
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
  server.refuseUpdate = 0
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

describe('a repeating meeting someone else organizes', () => {
  const dates = () => events().map((e) => (e.startAt - START) / DAY)
  const answers = () => events().map((e) => e.attendees.find((a) => a.email === ME)?.status)
  const ics = () => [...server.objects.values()][0].data
  const lastReply = () => mails.at(-1)!.alternatives[0].content

  beforeEach(async () => {
    receive('m1', { rule: 'RRULE:FREQ=WEEKLY;COUNT=4' })
    await answer('m1', 'accepted')
    expect(dates()).toEqual([0, 7, 14, 21])
  })

  it('loses only the date the organizer cancels', async () => {
    receive('c1', { cancel: true, date: START + 7 * DAY, start: START + 7 * DAY, sequence: 1 })
    expect(await manager.removeCancelledInvite('a|t-c1', 'a|c1')).toEqual({ ok: true })
    await manager.syncAllCalendars({ forceFull: true })
    expect(dates()).toEqual([0, 14, 21])
  })

  it('is declined for one date from the calendar, and the organizer is told which', async () => {
    expect((await manager.respondToEvent(events()[1].id, 'declined')).ok).toBe(true)
    await manager.syncAllCalendars({ forceFull: true })
    expect(answers()).toEqual(['accepted', 'declined', 'accepted', 'accepted'])
    expect(dates()).toEqual([0, 7, 14, 21])
    expect(events().map((e) => e.endAt - e.startAt)).toEqual([1, 1, 1, 1].map((h) => h * 3600_000))
    expect(lastReply()).toContain(`RECURRENCE-ID:${stamp(START + 7 * DAY)}`)
  })

  it('is declined as a whole from its invitation, and one date from the invitation for that date', async () => {
    receive('m2', { date: START + 7 * DAY, start: START + 7 * DAY, sequence: 1 })
    expect((await answer('m2', 'tentative')).ok).toBe(true)
    expect(lastReply()).toContain('RECURRENCE-ID')
    await manager.syncAllCalendars({ forceFull: true })
    expect(answers()).toEqual(['accepted', 'tentative', 'accepted', 'accepted'])
    expect((await answer('m1', 'declined')).ok).toBe(true)
    expect(lastReply()).not.toContain('RECURRENCE-ID')
    await manager.syncAllCalendars({ forceFull: true })
    expect(answers()).toEqual(['declined', 'tentative', 'declined', 'declined'])
  })

  it('takes new times for one date, and later for all of them', async () => {
    receive('m2', { date: START + 7 * DAY, start: START + 8 * DAY, sequence: 1 })
    expect((await answer('m2', 'accepted')).ok).toBe(true)
    expect(dates()).toEqual([0, 8, 14, 21])
    receive('m3', { rule: 'RRULE:FREQ=WEEKLY;COUNT=3', start: START + DAY, sequence: 2 })
    expect((await answer('m3', 'accepted')).ok).toBe(true)
    await manager.syncAllCalendars({ forceFull: true })
    expect(dates()).toEqual([1, 8, 15])
  })

  it('keeps a date the person took out, their own title and their reminder when the place changes', async () => {
    await manager.deleteEvent(events()[2].id, true)
    const url = [...server.objects.keys()][0]
    const data = ics().replace('SUMMARY:Review', 'SUMMARY:Review\r\nDESCRIPTION:my notes').replace('END:VEVENT', 'BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\nEND:VEVENT')
    server.objects.set(url, { url, data, etag: String(++server.version) })
    receive('m2', { rule: 'RRULE:FREQ=WEEKLY;COUNT=4\r\nLOCATION:Room 9', sequence: 1 })
    expect((await answer('m2', 'accepted')).ok).toBe(true)
    await manager.syncAllCalendars({ forceFull: true })
    expect(dates()).toEqual([0, 7, 21])
    expect(ics()).toMatch(/LOCATION:Room 9/)
    expect(ics()).toMatch(/my notes/)
    expect(ics()).toMatch(/TRIGGER:-PT15M/)
  })
})

it('takes the organizer’s new time after the person edited their own copy twice', async () => {
  receive('m1')
  await answer('m1', 'accepted')
  for (const title of ['Review', 'Review']) {
    const e = events()[0]
    expect((await manager.updateEvent({ eventId: e.id, title, description: 'notes', startAt: e.startAt, endAt: e.endAt, allDay: false })).ok).toBe(true)
  }
  receive('m2', { start: START + 2 * 3600_000, sequence: 1 })
  expect((await answer('m2', 'accepted')).ok).toBe(true)
  await manager.syncAllCalendars({ forceFull: true })
  expect(events().map((e) => e.startAt)).toEqual([START + 2 * 3600_000])
})

it('finds a meeting the server filed under a long id written over several lines, and says when it refuses the answer', async () => {
  const uid = `${'0'.repeat(150)}@example.org`
  receive('m1', { uid })
  const url = `${HOME}filed.ics`
  const folded = card('m1').rawIcs.replace('METHOD:REQUEST\r\n', '').replace(`UID:${uid}`, `UID:${uid.slice(0, 70)}\r\n ${uid.slice(70)}`)
  server.objects.set(url, { url, data: folded, etag: '1' })
  server.refuseCreate = 412
  server.refuseUpdate = 403
  expect((await answer('m1', 'accepted')).calendarError).toMatch(/refused your answer/)
  server.refuseUpdate = 0
  expect((await answer('m1', 'accepted')).calendarError).toBeUndefined()
  expect(server.objects.get(url)!.data).toMatch(/PARTSTAT=ACCEPTED/)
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

  it.each([
    ['at an hour', false],
    ['all day', true]
  ])('stays on its date when only the answer changes (%s)', async (_label, allDay) => {
    const startAt = allDay ? new Date(new Date(START).setHours(0, 0, 0, 0)).getTime() : START
    await manager.createEvent({ accountId: 'a', title: 'Weekly', startAt, endAt: startAt + (allDay ? DAY : 3600_000), allDay, recurrence: 'FREQ=WEEKLY', timeZone: ZONE })
    const before = all().map((e) => [e.startAt, e.endAt])
    for (const i of [2, 20]) expect((await manager.respondToEvent(all()[i].id, 'declined')).ok).toBe(true)
    await manager.syncAllCalendars({ forceFull: true })
    expect(all().map((e) => [e.startAt, e.endAt])).toEqual(before)
    expect(all().flatMap((e, i) => (e.attendees.some((a) => a.status === 'declined') ? [i] : []))).toEqual([2, 20])
  })

  it('is refused when the series was moved or lost that date somewhere else', async () => {
    await manager.createEvent({ accountId: 'a', title: 'Weekly', startAt: START, endAt: START + 3600_000, allDay: false, recurrence: 'FREQ=WEEKLY', timeZone: 'UTC' })
    const date = all()[2]
    const [url, file] = [...server.objects.entries()][0]
    const moved = file.data.replace(/DTSTART;TZID=UTC:(\d+)T\d+/, 'DTSTART;TZID=UTC:$1T180000').replace(/DTEND;TZID=UTC:(\d+)T\d+/, 'DTEND;TZID=UTC:$1T190000')
    const without = file.data.replace('RRULE:FREQ=WEEKLY', `RRULE:FREQ=WEEKLY\r\nEXDATE;TZID=UTC:${stamp(date.startAt).slice(0, -1)}`)
    for (const data of [moved, without]) {
      expect(data).not.toBe(file.data)
      server.objects.set(url, { ...file, data })
      expect((await change(date, 'New')).error).toMatch(/no longer in the series/)
      expect((await manager.deleteEvent(date.id, true)).error).toMatch(/no longer in the series/)
      expect(server.objects.get(url)!.data).toBe(data)
    }
  })

  it('changes the right one of two series in one file', async () => {
    const series = (uid: string, title: string) =>
      ['BEGIN:VEVENT', `UID:${uid}`, `DTSTART:${stamp(START)}`, `DTEND:${stamp(START + 3600_000)}`, 'RRULE:FREQ=WEEKLY;COUNT=3', `SUMMARY:${title}`, 'END:VEVENT'].join('\r\n')
    const url = `${HOME}two.ics`
    server.objects.set(url, { url, data: `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${series('alpha', 'Alpha')}\r\n${series('beta', 'Beta')}\r\nEND:VCALENDAR`, etag: '1' })
    server.version++
    await manager.syncAllCalendars({ forceFull: true })
    const beta = all().filter((e) => e.title === 'Beta')
    expect(beta).toHaveLength(3)
    expect(await manager.deleteEvent(beta[1].id, true)).toEqual({ ok: true })
    await manager.syncAllCalendars({ forceFull: true })
    expect(['Alpha', 'Beta'].map((t) => all().filter((e) => e.title === t).length)).toEqual([3, 2])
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
