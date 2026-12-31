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
    }
  })
}))
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail: async (m: never) => void mails.push(m), close: () => undefined }) }
}))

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

it('says that a calendar kept on this computer holds only the first date of a repeating meeting', async () => {
  connect(undefined)
  receive('m1', { rule: 'RRULE:FREQ=WEEKLY' })
  expect((await answer('m1', 'accepted')).calendarError).toMatch(/first date/)
})
