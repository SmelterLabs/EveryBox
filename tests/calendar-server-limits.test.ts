import { lookup } from 'dns/promises'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  exportEventsToIcs,
  ingestIcsText,
  mailPasswordCalendarHost,
  sendItipReplyEmail,
  syncImapAccountCalendars,
  updateCalDavEvent
} from '../src/main/calendar/caldav-sync'
import { isSameRegistrableDomain } from '../packages/shared/src/domains'
import { normalizeEventDescription } from '../src/main/calendar/calendar-utils'
import { GlassmailDB } from '../src/main/db/database'
import type { SecretStore } from '../src/main/security/secrets'
import type { Account, CalendarEvent } from '../src/shared/types'

vi.mock('dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) }))
const sendMail = vi.fn(async (_m: { to: unknown }) => ({}))
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail }) } }))

const dav = {
  fetchCalendars: vi.fn(),
  fetchCalendarObjects: vi.fn(),
  createCalendarObject: vi.fn(),
  updateCalendarObject: vi.fn()
}
let davFetch: (url: string, init?: RequestInit) => Promise<Response>
vi.mock('tsdav', () => ({
  createDAVClient: vi.fn(async (args: { fetch: typeof davFetch }) => {
    davFetch = args.fetch
    return dav
  })
}))

const DAY = 86_400_000
const utc = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
const cal = (lines: string[]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...lines, 'END:VCALENDAR'].join('\r\n')
const event = (uid: string, startMs: number, extra: string[] = []) => [
  'BEGIN:VEVENT',
  `UID:${uid}`,
  `DTSTART:${utc(startMs)}`,
  'SUMMARY:Planning',
  ...extra,
  'END:VEVENT'
]

let dir: string
let db: GlassmailDB
const account = {
  id: 'acc',
  provider: 'imap',
  name: 'Me',
  email: 'me@example.com',
  color: '#000000',
  signatureHtml: '',
  isEnabled: true,
  calendarEnabled: true,
  syncStatus: 'idle',
  imapHost: 'imap.example.com',
  smtpHost: 'smtp.example.com',
  caldavUrl: 'https://dav.example.com/'
} as Account
const secrets = { get: (k: string) => (k.endsWith(':acc') ? 'password' : null) } as unknown as SecretStore
const rows = () => Number((db.db.prepare('SELECT COUNT(*) AS n FROM calendar_events').get() as { n: number }).n)

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-cal-limits-'))
  db = new GlassmailDB(dir)
  db.upsertAccount(account)
  dav.fetchCalendars.mockResolvedValue([{ url: 'https://dav.example.com/c/', displayName: 'Team' }])
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  db.db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('one hostile calendar event', () => {
  it('cannot store a huge id once per occurrence', () => {
    const uid = 'u'.repeat(2_000_000)
    ingestIcsText(cal(event(uid, Date.now(), ['RRULE:FREQ=DAILY'])), account, 'c', 'C', 'ics', true, db)
    const { n, total } = db.db
      .prepare('SELECT COUNT(*) AS n, SUM(LENGTH(id) + LENGTH(remote_id)) AS total FROM calendar_events')
      .get() as { n: number; total: number }
    expect(n).toBeGreaterThan(200)
    expect(total / n).toBeLessThan(2000)
  })

  it('cannot stall on many repeat rules that each name every weekday of every week', () => {
    const days = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'].flatMap((d) => Array.from({ length: 53 }, (_, i) => [`${i + 1}${d}`, `-${i + 1}${d}`])).flat()
    const text = cal([
      ...event('slow', Date.now(), Array(300).fill(`RRULE:FREQ=YEARLY;BYDAY=${days.join(',')}`)),
      ...event('fine', Date.now() + DAY)
    ])
    const started = Date.now()
    ingestIcsText(text, account, 'c', 'C', 'ics', true, db)
    expect(Date.now() - started).toBeLessThan(5000)
    expect(db.listCalendarEvents(0, Date.now() + 9 * DAY).map((e) => e.remoteId)).toContain('fine')
  }, 30_000)

  it('cannot make its description a search per link', () => {
    const text = 'http://'.repeat(9000)
    const html = Array.from({ length: 60_000 }, (_, i) => `<a href=http://x${i % 9}>`).join('')
    const started = Date.now()
    normalizeEventDescription(text, html)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('keeps meeting links that only the HTML has', () => {
    const { description } = normalizeEventDescription('Join us', '<a href="https://zoom.us/j/123">Join</a><a href="https://zoom.us/j/123">Join</a>')
    expect(description).toBe('Join us\n\nhttps://zoom.us/j/123')
  })

  it('cannot stop an export with a time outside the calendar', () => {
    const base = { remoteId: 'a', title: 'A', description: '', location: '', allDay: false, status: 'confirmed' }
    const { ics, count } = exportEventsToIcs([
      { ...base, startAt: Date.now(), endAt: 9e15 },
      { ...base, remoteId: 'b', startAt: Date.now(), endAt: Date.now() + 1 }
    ] as CalendarEvent[])
    expect(count).toBe(1)
    expect(ics).toContain('UID:b')
  })
})

// The time zone an Outlook or Exchange calendar writes into every one of its events
const OUTLOOK_ZONE = [
  'BEGIN:VTIMEZONE',
  'TZID:Eastern Standard Time',
  'BEGIN:STANDARD',
  'DTSTART:16010101T020000',
  'TZOFFSETFROM:-0400',
  'TZOFFSETTO:-0500',
  'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11',
  'END:STANDARD',
  'BEGIN:DAYLIGHT',
  'DTSTART:16010101T020000',
  'TZOFFSETFROM:-0500',
  'TZOFFSETTO:-0400',
  'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3',
  'END:DAYLIGHT',
  'END:VTIMEZONE'
]

describe('an ordinary calendar server', () => {
  it('has all its events stored, however many carry their own copy of a time zone', async () => {
    const zoned = (i: number): string =>
      cal([
        ...OUTLOOK_ZONE,
        'BEGIN:VEVENT',
        `UID:m${i}`,
        `DTSTART;TZID=Eastern Standard Time:${utc(Date.now() + (i % 80) * DAY).slice(0, -1)}`,
        'SUMMARY:Planning',
        'END:VEVENT'
      ])
    dav.fetchCalendarObjects.mockResolvedValue(
      Array.from({ length: 4000 }, (_, i) => ({ url: `https://dav.example.com/c/${i}.ics`, data: zoned(i) }))
    )
    const res = await syncImapAccountCalendars(account, secrets, db)
    expect(res.errors).toEqual([])
    expect(rows()).toBe(4000)
  }, 60_000)

  it('has the hours of each zone right when two zones share a name', async () => {
    const at = (offset: string, uid: string): string =>
      cal([
        'BEGIN:VTIMEZONE',
        'TZID:Office',
        'BEGIN:STANDARD',
        'DTSTART:19700101T000000',
        `TZOFFSETFROM:${offset}`,
        `TZOFFSETTO:${offset}`,
        'END:STANDARD',
        'END:VTIMEZONE',
        'BEGIN:VEVENT',
        `UID:${uid}`,
        'DTSTART;TZID=Office:20270105T090000',
        'SUMMARY:Planning',
        'END:VEVENT'
      ])
    ingestIcsText(at('-0500', 'ny'), account, 'c', 'C', 'ics', true, db)
    ingestIcsText(at('+0100', 'berlin'), account, 'c', 'C', 'ics', true, db)
    const hours = db.db.prepare('SELECT remote_id AS id, start_at AS at FROM calendar_events ORDER BY id').all() as { id: string; at: number }[]
    expect(hours.map((h) => [h.id, new Date(h.at).toISOString().slice(11, 16)])).toEqual([['berlin', '08:00'], ['ny', '14:00']])
  })
})

describe('a calendar that could not be read to the end', () => {
  const uids = () => (db.db.prepare('SELECT DISTINCT remote_id AS id FROM calendar_events').all() as { id: string }[]).map((r) => r.id)
  const object = (uid: string, startMs: number, extra: string[] = []) => ({
    url: `https://dav.example.com/c/${uid}.ics`,
    data: cal(event(uid, startMs, extra))
  })
  // More rows than all calendars of one server may take
  const heavy = Array.from({ length: 100 }, (_, i) => object(`heavy${i}`, Date.now(), ['RRULE:FREQ=DAILY']))

  it('keeps the stored events it did not reach, and follows the changes it did see', async () => {
    const plain = Array.from({ length: 50 }, (_, i) => object(`plain${i}`, Date.now() + i * DAY))
    dav.fetchCalendarObjects.mockResolvedValue([object('moved', Date.now() + DAY, ['RRULE:FREQ=WEEKLY;COUNT=3']), object('gone', Date.now() + DAY), ...plain])
    await syncImapAccountCalendars(account, secrets, db)
    const newTime = Date.now() + 2 * DAY
    dav.fetchCalendarObjects.mockResolvedValue([object('moved', newTime, ['RRULE:FREQ=WEEKLY;COUNT=3']), ...heavy, ...plain])
    const res = await syncImapAccountCalendars(account, secrets, db)
    expect(res.errors[0].error).toMatch(/left out/)
    const stored = uids()
    expect(plain.every((_, i) => stored.includes(`plain${i}`))).toBe(true)
    // The server no longer lists it
    expect(stored).not.toContain('gone')
    const moved = db.db.prepare("SELECT start_at AS at FROM calendar_events WHERE remote_id = 'moved' ORDER BY start_at").all() as { at: number }[]
    expect(moved.map((r) => Math.round((r.at - newTime) / DAY) || 0)).toEqual([0, 7, 14])
  }, 60_000)

  it('does not keep the calendars after it from being read at the next sync', async () => {
    dav.fetchCalendars.mockResolvedValue(['big', 'small'].map((n) => ({ url: `https://dav.example.com/${n}/`, displayName: n })))
    dav.fetchCalendarObjects.mockImplementation(async ({ calendar }: { calendar: { url: string } }) =>
      calendar.url.endsWith('/big/') ? heavy : [object('small', Date.now() + DAY)]
    )
    await syncImapAccountCalendars(account, secrets, db)
    expect(uids()).not.toContain('small')
    await syncImapAccountCalendars(account, secrets, db)
    expect(uids()).toContain('small')
    expect(uids()).toContain('heavy0')
    dav.fetchCalendarObjects.mockReset()
  }, 60_000)

  it('reaches every event of a server that takes many syncs to read', async () => {
    const daily = Array.from({ length: 200 }, (_, i) => object(`daily${i}`, Date.now() + DAY, ['RRULE:FREQ=DAILY']))
    dav.fetchCalendarObjects.mockResolvedValue(daily)
    const read = new Set<string>()
    let syncs = 0
    for (; syncs < 6 && read.size < 200; syncs++) {
      await syncImapAccountCalendars(account, secrets, db)
      for (const uid of uids()) read.add(uid)
    }
    expect(read.size).toBe(200)
    expect(syncs).toBeGreaterThan(2)
    dav.fetchCalendarObjects.mockReset()
  }, 60_000)

  it('keeps the stored events of a feed as well', async () => {
    const { caldavUrl: _none, ...rest } = account
    const feed = { ...rest, icsFeedUrl: 'https://feeds.example.com/team.ics' } as Account
    const weekly = event('weekly', Date.now() + DAY, ['RRULE:FREQ=WEEKLY'])
    const answer = (lines: string[]) => vi.stubGlobal('fetch', async () => new Response(cal(lines)))
    answer([...weekly, ...event('gone', Date.now() + DAY)])
    await syncImapAccountCalendars(feed, secrets, db)
    const before = rows()
    // Each takes all the time one event may have
    const days = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'].flatMap((d) => Array.from({ length: 53 }, (_, i) => [`${i + 1}${d}`, `-${i + 1}${d}`])).flat()
    const slow = Array.from({ length: 12 }, (_, i) => event(`slow${i}`, Date.now(), Array(60).fill(`RRULE:FREQ=YEARLY;BYDAY=${days.join(',')}`)))
    answer([...slow.flat(), ...weekly])
    const res = await syncImapAccountCalendars(feed, secrets, db)
    expect(res.errors[0].error).toMatch(/left out/)
    expect((db.db.prepare("SELECT COUNT(*) AS n FROM calendar_events WHERE remote_id = 'weekly'").get() as { n: number }).n).toBe(before - 1)
    expect(uids()).not.toContain('gone')
  }, 60_000)

  it('reads the series a feed had no room for at the next sync, so none stays at an old time', async () => {
    const { caldavUrl: _none, ...rest } = account
    const feed = { ...rest, icsFeedUrl: 'https://feeds.example.com/team.ics' } as Account
    const daily = Array.from({ length: 40 }, (_, i) => event(`daily${i}`, Date.now() + DAY, ['RRULE:FREQ=DAILY'])).flat()
    const answer = (lines: string[]) => vi.stubGlobal('fetch', async () => new Response(cal(lines)))
    const next = (uid: string) =>
      (db.db.prepare('SELECT MIN(start_at) AS at FROM calendar_events WHERE remote_id = ?').get(uid) as { at: number | null }).at
    const old = Math.floor((Date.now() + DAY) / 1000) * 1000
    answer(event('weekly', old, ['RRULE:FREQ=WEEKLY']))
    await syncImapAccountCalendars(feed, secrets, db)
    expect(next('weekly')).toBe(old)
    const moved = old + 5 * 3600_000
    answer([...daily, ...event('weekly', moved, ['RRULE:FREQ=WEEKLY'])])
    // About a third fits in one reading
    for (let i = 0; i < 4; i++) await syncImapAccountCalendars(feed, secrets, db)
    expect(next('weekly')).toBe(moved)
    expect(Array.from({ length: 40 }, (_, i) => next(`daily${i}`)).filter((at) => at === null)).toEqual([])
  }, 60_000)

  it('reads the rest of a feed although some of its series use up all the time', async () => {
    const { caldavUrl: _none, ...rest } = account
    const feed = { ...rest, icsFeedUrl: 'https://feeds.example.com/team.ics' } as Account
    const days = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'].flatMap((d) => Array.from({ length: 53 }, (_, i) => [`${i + 1}${d}`, `-${i + 1}${d}`])).flat()
    const slow = Array.from({ length: 12 }, (_, i) => event(`slow${i}`, Date.now(), Array(60).fill(`RRULE:FREQ=YEARLY;BYDAY=${days.join(',')}`)))
    vi.stubGlobal('fetch', async () => new Response(cal([...slow.flat(), ...event('weekly', Date.now() + DAY, ['RRULE:FREQ=WEEKLY'])])))
    for (let i = 0; i < 3 && !uids().includes('weekly'); i++) await syncImapAccountCalendars(feed, secrets, db)
    expect(uids()).toContain('weekly')
  }, 60_000)

  it('keeps the stored feed when the download stops halfway', async () => {
    const { caldavUrl: _none, ...rest } = account
    const feed = { ...rest, icsFeedUrl: 'https://feeds.example.com/team.ics' } as Account
    const text = cal([...event('one', Date.now() + DAY), ...event('two', Date.now() + DAY)])
    vi.stubGlobal('fetch', async () => new Response(text))
    await syncImapAccountCalendars(feed, secrets, db)
    vi.stubGlobal('fetch', async () => new Response(text.slice(0, text.indexOf('UID:two'))))
    const res = await syncImapAccountCalendars(feed, secrets, db)
    expect(res.errors[0].error).toMatch(/valid iCalendar/)
    expect(uids().sort()).toEqual(['one', 'two'])
  })

  it('cannot be used to pile up rows without end', () => {
    const add = db.db.prepare(
      "INSERT INTO calendar_events (id, account_id, calendar_id, calendar_name, remote_id, title, start_at, end_at, source) VALUES (?, 'acc', 'c', 'C', ?, 't', ?, ?, 'ics')"
    )
    db.runTransaction(() => {
      for (let i = 0; i < 40_500; i++) add.run(`r${i}`, 'unread', Date.now() + i, Date.now() + i)
    })
    db.replaceCalendarEvents('acc', 'c', 0, () => undefined, { remoteIds: ['unread'] })
    expect(rows()).toBe(40_000)
    expect(db.getCalendarEventById('r0')).toBeTruthy()
  })
})

describe('a whole calendar server', () => {
  it('shares one allowance between all its objects', async () => {
    const heavy = cal(event('X', Date.now(), ['RRULE:FREQ=DAILY']))
    dav.fetchCalendarObjects.mockResolvedValue(
      Array.from({ length: 400 }, (_, i) => ({ url: `https://dav.example.com/c/${i}.ics`, data: heavy.replace('UID:X', `UID:${i}`) }))
    )
    const res = await syncImapAccountCalendars(account, secrets, db)
    expect(rows()).toBeLessThanOrEqual(20_000)
    expect(res.errors[0].error).toMatch(/left out/)
  }, 60_000)

  it('stops working out impossible repeat rules, and lets the app breathe in between', async () => {
    const never = cal(event('X', Date.now(), ['RRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30']))
    dav.fetchCalendarObjects.mockResolvedValue(
      Array.from({ length: 3000 }, (_, i) => ({ url: `https://dav.example.com/c/${i}.ics`, data: never.replace('UID:X', `UID:${i}`) }))
    )
    let ticks = 0
    const timer = setInterval(() => ticks++, 1)
    const started = Date.now()
    await syncImapAccountCalendars(account, secrets, db)
    clearInterval(timer)
    expect(Date.now() - started).toBeLessThan(20_000)
    expect(ticks).toBeGreaterThan(3)
  }, 60_000)

  it('does not pile up old rows when it names every event anew at each sync', () => {
    const old = Date.now() - 100 * DAY
    const add = db.db.prepare(
      "INSERT INTO calendar_events (id, account_id, calendar_id, calendar_name, remote_id, title, start_at, end_at, source) VALUES (?, 'acc', 'c', 'C', ?, 't', ?, ?, 'caldav')"
    )
    db.runTransaction(() => {
      for (let i = 0; i < 20_500; i++) add.run(`r${i}`, `r${i}`, old + i, old + i)
    })
    db.replaceCalendarEvents('acc', 'c', Date.now() - 30 * DAY, () => undefined)
    expect(rows()).toBe(20_000)
  })

  it('gets a bounded time and a bounded amount of data per answer', async () => {
    dav.fetchCalendarObjects.mockResolvedValue([])
    await syncImapAccountCalendars(account, secrets, db)
    let signal: AbortSignal | null | undefined
    let cancelled = false
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      signal = init.signal
      const chunk = new Uint8Array(4 * 1024 * 1024)
      return new Response(
        new ReadableStream({ pull: (c) => c.enqueue(chunk), cancel: () => void (cancelled = true) }),
        { status: 207 }
      )
    })
    await expect(davFetch('https://dav.example.com/c/')).rejects.toThrow(/too much/)
    expect(cancelled).toBe(true)
    expect(signal).toBeInstanceOf(AbortSignal)
    vi.stubGlobal('fetch', async () => new Response('<xml/>', { status: 207, headers: { etag: '"1"' } }))
    const ok = await davFetch('https://dav.example.com/c/')
    expect([ok.status, ok.headers.get('etag'), await ok.text()]).toEqual([207, '"1"', '<xml/>'])
    vi.stubGlobal('fetch', async () => new Response(null, { status: 204 }))
    expect((await davFetch('https://dav.example.com/c/')).status).toBe(204)
  })

  it('never has a file name chosen by an event', async () => {
    dav.fetchCalendarObjects.mockResolvedValue([])
    dav.createCalendarObject.mockResolvedValue({ ok: true, url: '', headers: new Headers() })
    const existing = { id: 'e', calendarId: 'https://dav.example.com/c/', calendarName: 'C', remoteId: '//evil.example.com/x', attendees: [], status: 'confirmed', readOnly: false }
    await updateCalDavEvent(
      account,
      secrets,
      existing as unknown as CalendarEvent,
      { eventId: 'e', title: 'T', startAt: Date.now(), endAt: Date.now() + 1, allDay: false },
      db
    )
    expect(dav.createCalendarObject.mock.calls[0][0].filename).toMatch(/^everybox-[\w-]+\.ics$/)
  })
})

describe('who gets the mail password', () => {
  it.each([
    ['mail.a.com.pk', 'dav.b.com.pk'],
    ['mail.a.co.tz', 'dav.b.co.tz'],
    ['mail.alice.duckdns.org', 'cal.bob.duckdns.org'],
    ['alice.synology.me', 'mallory.synology.me'],
    ['a.fly.dev', 'b.fly.dev'],
    ['a.eu-west-1.compute.amazonaws.com', 'b.eu-west-1.compute.amazonaws.com'],
    ['vm-a.westeurope.cloudapp.azure.com', 'vm-b.westeurope.cloudapp.azure.com']
  ])('not another customer of the same hosting name: %s and %s', (mail, calendar) => {
    expect(isSameRegistrableDomain(mail, calendar)).toBe(false)
  })

  it.each([
    ['imap.web.de', 'caldav.web.de'],
    ['imap.gmx.net', 'caldav.gmx.net'],
    ['imap.t-online.de', 'cal.t-online.de'],
    ['mail.example.com', 'cloud.example.com']
  ])('still the same provider: %s and %s', (mail, calendar) => {
    expect(isSameRegistrableDomain(mail, calendar)).toBe(true)
  })

  it('names the server to ask about when the calendar is on another host of the same domain', () => {
    expect(mailPasswordCalendarHost('mail.example.com', 'https://cal.example.com/dav')).toBe('cal.example.com')
    expect(mailPasswordCalendarHost('mail.example.com', 'https://mail.example.com/dav')).toBeNull()
    expect(mailPasswordCalendarHost('mail.example.com', 'https://elsewhere.example.net/dav')).toBeNull()
    expect(mailPasswordCalendarHost('imap.fastmail.com', 'https://caldav.fastmail.com/dav/')).toBeNull()
    expect(mailPasswordCalendarHost('mail.example.com', undefined)).toBeNull()
  })
})

describe('a calendar feed that points inside the network', () => {
  const feed = 'https://feeds.example.com/team.ics'
  const run = async (location: string): Promise<string[]> => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(url)
      return url === feed
        ? new Response(null, { status: 302, headers: { location } })
        : new Response(cal(event('x', Date.now())))
    })
    const { caldavUrl: _none, ...rest } = account
    await syncImapAccountCalendars({ ...rest, icsFeedUrl: feed } as Account, secrets, db).catch(() => undefined)
    return calls
  }

  it.each(['10.0.0.8', '127.0.0.1', '192.168.1.5', '100.70.1.1', '::1', 'fd00::5', '::ffff:10.0.0.1', '64:ff9b::a00:1'])(
    'is not followed to a name that resolves to %s',
    async (address) => {
      vi.mocked(lookup).mockResolvedValueOnce([{ address, family: address.includes(':') ? 6 : 4 }] as never)
      expect(await run('https://build.corp.example/job/deploy')).toEqual([feed])
    }
  )

  it.each(['https://localhost./x', 'https://metadata.google.internal./x', 'https://[::7f00:1]/x', 'https://[fec0::1]/x', 'https://[2002:7f00:1::]/x'])(
    'is not followed to %s',
    async (location) => expect(await run(location)).toEqual([feed])
  )

  it('is followed to a public address, whatever its family', async () => {
    vi.mocked(lookup).mockResolvedValueOnce([{ address: '64:ff9b::5db8:d822', family: 6 }] as never)
    expect(await run('https://cdn.example.net/team.ics')).toHaveLength(2)
    expect(rows()).toBe(1)
  })
})

describe('a meeting reply', () => {
  const input = { summary: 'S', response: 'accepted' as const, icsContent: 'x' }

  it('goes to one address, never to a list written in the organizer field', async () => {
    const res = await sendItipReplyEmail(account, secrets, { ...input, toEmail: 'a@corp.example,b@corp.example' })
    expect(res.ok).toBe(false)
    expect(sendMail).not.toHaveBeenCalled()
    expect((await sendItipReplyEmail(account, secrets, { ...input, toEmail: 'a@corp.example' })).ok).toBe(true)
    expect(sendMail.mock.calls[0][0].to).toEqual({ name: '', address: 'a@corp.example' })
  })
})
