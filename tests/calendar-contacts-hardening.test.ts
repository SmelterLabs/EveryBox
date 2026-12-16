import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as shared from '../packages/shared/src/classifier'
import { ingestIcsText, syncImapAccountCalendars } from '../src/main/calendar/caldav-sync'
import { GlassmailDB } from '../src/main/db/database'
import * as desktop from '../src/main/mail/classifier'
import type { SecretStore } from '../src/main/security/secrets'
import type { Account, Message } from '../src/shared/types'

const DAY = 24 * 60 * 60 * 1000
const icsDate = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'

function calendarText(events: string[]): string {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', ...events, 'END:VCALENDAR'].join('\r\n')
}

function vevent(uid: string, startMs: number, extra: string[] = []): string {
  return [
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${icsDate(startMs)}`,
    `DTSTART:${icsDate(startMs)}`,
    `DTEND:${icsDate(startMs + 3600_000)}`,
    'SUMMARY:Planning',
    ...extra,
    'END:VEVENT'
  ].join('\r\n')
}

const FEED = calendarText([vevent('one@example.com', Date.now() + DAY)])

function account(extra: Partial<Account>): Account {
  return {
    id: 'acc-1',
    provider: 'imap',
    name: 'Test',
    email: 'me@example.com',
    color: '#888888',
    isEnabled: true,
    imapHost: 'imap.example.com',
    ...extra
  } as Account
}

function fakeDb() {
  const upsertCalendarEvent = vi.fn()
  const replaceCalendarEvents = (_account: string, _calendar: string, _since: number, write: () => void) => write()
  return { upsertCalendarEvent, db: { upsertCalendarEvent, replaceCalendarEvents } as unknown as GlassmailDB }
}

const secretsWith = (values: Record<string, string>) =>
  ({ get: (key: string) => values[key] ?? null }) as unknown as SecretStore

type FetchCall = { url: string; init?: RequestInit }

function stubFetch(answer: (url: string, init?: RequestInit) => Response): FetchCall[] {
  const calls: FetchCall[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      calls.push({ url, init })
      return answer(url, init)
    })
  )
  return calls
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('calendar feed fetch', () => {
  it('rewrites webcal feeds to https and imports the events', async () => {
    const calls = stubFetch(() => new Response(FEED))
    const { db, upsertCalendarEvent } = fakeDb()
    await syncImapAccountCalendars(account({ icsFeedUrl: 'webcal://calendar.example.com/team.ics' }), secretsWith({}), db)
    expect(calls.map((c) => c.url)).toEqual(['https://calendar.example.com/team.ics'])
    expect(calls[0].init?.redirect).toBe('manual')
    expect(upsertCalendarEvent).toHaveBeenCalledTimes(1)
  })

  it.each([
    'http://calendar.example.com/team.ics',
    'https://127.0.0.1/team.ics',
    'https://localhost/team.ics',
    'https://10.1.2.3/team.ics',
    'https://172.20.0.1/team.ics',
    'https://192.168.1.1/team.ics',
    'https://169.254.169.254/latest',
    'https://100.64.0.1/team.ics',
    'https://[::1]/team.ics',
    'https://[fd00::1]/team.ics',
    'https://[fe80::1]/team.ics',
    'https://[::ffff:127.0.0.1]/team.ics',
    'https://metadata.google.internal/team.ics',
    'https://2130706433/team.ics'
  ])('never requests a cleartext or private-address feed: %s', async (feedUrl) => {
    const calls = stubFetch(() => new Response(FEED))
    const { db, upsertCalendarEvent } = fakeDb()
    await expect(syncImapAccountCalendars(account({ icsFeedUrl: feedUrl }), secretsWith({}), db)).rejects.toThrow('refused')
    expect(calls).toHaveLength(0)
    expect(upsertCalendarEvent).not.toHaveBeenCalled()
  })

  it('checks every redirect hop before following it', async () => {
    const calls = stubFetch((url) =>
      url.startsWith('https://calendar.example.com/')
        ? new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/admin' } })
        : new Response(FEED)
    )
    const { db, upsertCalendarEvent } = fakeDb()
    await syncImapAccountCalendars(account({ icsFeedUrl: 'https://calendar.example.com/team.ics' }), secretsWith({}), db).catch(
      () => undefined
    )
    expect(calls.map((c) => c.url)).toEqual(['https://calendar.example.com/team.ics'])
    expect(upsertCalendarEvent).not.toHaveBeenCalled()
  })

  it('follows same-site redirects and gives up after five', async () => {
    let hop = 0
    const calls = stubFetch(() => {
      hop += 1
      return new Response(null, { status: 301, headers: { location: `https://calendar.example.com/hop-${hop}.ics` } })
    })
    const { db, upsertCalendarEvent } = fakeDb()
    await syncImapAccountCalendars(account({ icsFeedUrl: 'https://calendar.example.com/team.ics' }), secretsWith({}), db).catch(
      () => undefined
    )
    expect(calls).toHaveLength(6)
    expect(upsertCalendarEvent).not.toHaveBeenCalled()
  })

  it('stops reading a streamed body once it passes the size cap', async () => {
    let pulls = 0
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        controller.enqueue(new Uint8Array(1024 * 1024).fill(65))
      },
      cancel() {
        cancelled = true
      }
    })
    stubFetch(() => new Response(body))
    const { db, upsertCalendarEvent } = fakeDb()
    await syncImapAccountCalendars(account({ icsFeedUrl: 'https://calendar.example.com/big.ics' }), secretsWith({}), db).catch(
      () => undefined
    )
    expect(cancelled).toBe(true)
    expect(pulls).toBeLessThan(10)
    expect(upsertCalendarEvent).not.toHaveBeenCalled()
  })
})

describe('CalDAV credentials and discovery', () => {
  it('does not send the mail password to a CalDAV server on another domain', async () => {
    const calls = stubFetch(() => new Response(null, { status: 404 }))
    const { db } = fakeDb()
    await syncImapAccountCalendars(
      account({ caldavUrl: 'https://dav.example.net/' }),
      secretsWith({ 'imap_pass:acc-1': 'mail-password' }),
      db
    ).catch(() => undefined)
    expect(calls).toHaveLength(0)
  })

  it("follows a redirect to another host in the calendar server's own domain", async () => {
    const calls = stubFetch((url) =>
      url.startsWith('https://dav.example.com/')
        ? new Response(null, { status: 302, headers: { location: 'https://p12-dav.example.com/home/' } })
        : new Response(null, { status: 404 })
    )
    const { db } = fakeDb()
    await syncImapAccountCalendars(
      account({ caldavUrl: 'https://dav.example.com/' }),
      secretsWith({ 'caldav_pass:acc-1': 'calendar-password' }),
      db
    ).catch(() => undefined)
    expect(calls.some((call) => call.url.startsWith('https://p12-dav.example.com/'))).toBe(true)
  })

  it('uses the mail password for a CalDAV server on the same domain', async () => {
    const calls = stubFetch(() => new Response(null, { status: 404 }))
    const { db } = fakeDb()
    await syncImapAccountCalendars(
      account({ caldavUrl: 'https://dav.example.com/' }),
      secretsWith({ 'imap_pass:acc-1': 'mail-password' }),
      db
    ).catch(() => undefined)
    expect(calls.length).toBeGreaterThan(0)
    expect(new Headers(calls[0].init?.headers).get('authorization')).toMatch(/^Basic /)
  })

  it.each(['https://elsewhere.example.net/dav/', 'http://dav.example.com/dav/'])(
    'refuses a discovery redirect to %s',
    async (location) => {
      const calls = stubFetch((url) =>
        url.includes('/.well-known/')
          ? new Response(null, { status: 301, headers: { location } })
          : new Response(null, { status: 404 })
      )
      const { db } = fakeDb()
      await syncImapAccountCalendars(
        account({ caldavUrl: 'https://dav.example.com/' }),
        secretsWith({ 'caldav_pass:acc-1': 'calendar-password' }),
        db
      ).catch(() => undefined)
      expect(calls.length).toBeGreaterThan(0)
      for (const call of calls) expect(new URL(call.url).hostname.endsWith('example.com')).toBe(true)
    }
  )
})

describe('calendar parsing limits', () => {
  it('bounds how many recurring occurrences one calendar file can create', () => {
    const start = Date.now() - 170 * DAY
    const events = Array.from({ length: 30 }, (_, i) => vevent(`daily-${i}@example.com`, start, ['RRULE:FREQ=DAILY']))
    const { db, upsertCalendarEvent } = fakeDb()
    const count = ingestIcsText(calendarText(events), account({}), 'feed', 'Feed', 'ics', true, db)
    expect(count).toBe(upsertCalendarEvent.mock.calls.length)
    expect(count).toBeLessThanOrEqual(5000)
  })

  it('ignores an inbound invite larger than the size cap', () => {
    const invite = calendarText(['METHOD:REQUEST', vevent('invite@example.com', Date.now() + DAY)])
    expect(desktop.parseIcsInvite(invite)?.uid).toBe('invite@example.com')
    const padded = calendarText([
      'METHOD:REQUEST',
      vevent('invite@example.com', Date.now() + DAY, [`DESCRIPTION:${'a'.repeat(1_100_000)}`])
    ])
    expect(desktop.parseIcsInvite(padded)).toBeUndefined()
  })
})

describe('mail classifier', () => {
  it('desktop and Android share one implementation of the functions that parse sender input', () => {
    expect(desktop.stripTrackingPixels).toBe(shared.stripTrackingPixels)
    expect(desktop.parseListUnsubscribe).toBe(shared.parseListUnsubscribe)
    expect(desktop.extractSignInCode).toBe(shared.extractSignInCode)
    expect(desktop.detectScamWarning).toBe(shared.detectScamWarning)
  })

  it('desktop keeps its own People or Updates sorting', () => {
    const from = { name: 'Ana Li', email: 'ana@mail.example.edu' }
    expect(desktop.classifyCategory({ from, subject: 'Lunch on Friday?', hasListUnsubscribe: false, isAutoSubmitted: false, isSent: false })).toBe('people')
  })

  it('removes tracking pixels but keeps small icons, spacers, and ordinary images', () => {
    const html = [
      '<img src="https://example.com/track/open.gif" width="1" height="1">',
      '<img src=https://pixel.example.com/o.gif>',
      '<img src="https://example.com/spacer.gif" width="1" height="1">',
      '<img src="https://example.com/logo.png" width="16" height="16">',
      '<img src="https://example.com/open.png" width="40">',
      '<img src="https://example.com/b.gif" style="display:none">'
    ].join('')
    const result = shared.stripTrackingPixels(html)
    expect(result.trackersBlocked).toBe(3)
    expect(result.html).toBe(
      '<img src="https://example.com/spacer.gif" width="1" height="1"><img src="https://example.com/logo.png" width="16" height="16"><img src="https://example.com/open.png" width="40">'
    )
  })

  it('handles unterminated image tags and header brackets in linear time', () => {
    const started = Date.now()
    shared.stripTrackingPixels('<img'.repeat(40_000))
    shared.stripTrackingPixels('<img ' + 'src="'.repeat(40_000) + '>')
    shared.parseListUnsubscribe('<'.repeat(200_000))
    expect(Date.now() - started).toBeLessThan(500)
  })
})

describe('contact suggestions', () => {
  function message(extra: Partial<Message>): Message {
    return {
      id: `acc-1|${Math.random()}`,
      accountId: 'acc-1',
      threadId: `acc-1|t-${Math.random()}`,
      remoteId: '1',
      from: { name: 'Sender', email: 'sender@example.com' },
      to: [{ name: 'Me', email: 'me@example.com' }],
      cc: [],
      subject: 'Hello',
      snippet: '',
      bodyText: '',
      date: Date.now(),
      isRead: false,
      isStarred: false,
      isDraft: false,
      isSent: false,
      folderRole: 'inbox',
      labels: [],
      category: 'people',
      hasAttachments: false,
      ...extra
    } as Message
  }

  function withDb(run: (db: GlassmailDB) => void) {
    const dir = mkdtempSync(join(tmpdir(), 'everybox-contacts-'))
    const db = new GlassmailDB(dir)
    db.upsertAccount(account({}))
    db.upsertAccount(account({ id: 'acc-2', email: 'me2@example.com' }))
    run(db)
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
  }

  it('a name from received mail never replaces the name the user sent to', () => {
    withDb((db) => {
      db.upsertMessageAndThread(
        message({ isSent: true, folderRole: 'sent', from: { name: 'Me', email: 'me@example.com' }, to: [{ name: 'Jane', email: 'jane@example.com' }] }),
        'hello'
      )
      db.upsertMessageAndThread(message({ from: { name: 'Jane Smith new phone number', email: 'jane@example.com' } }), 'hello')
      expect(db.searchContacts('jane')[0].name).toBe('Jane')
      db.backfillContactsFromMessages(true)
      expect(db.searchContacts('jane')[0].name).toBe('Jane')
    })
  })

  it('does not learn contacts from junk or trash', () => {
    withDb((db) => {
      db.upsertMessageAndThread(message({ folderRole: 'junk', from: { name: 'Junk', email: 'junk@example.net' } }), 'a')
      db.upsertMessageAndThread(message({ folderRole: 'trash', from: { name: 'Bin', email: 'bin@example.net' } }), 'b')
      db.backfillContactsFromMessages(true)
      expect(db.searchContacts('example.net')).toEqual([])
    })
  })

  it('removes contacts learned only from an account when that account is deleted', () => {
    withDb((db) => {
      db.upsertMessageAndThread(message({ from: { name: 'Only', email: 'only@example.com' } }), 'a')
      db.upsertMessageAndThread(message({ from: { name: 'Both', email: 'both@example.com' } }), 'b')
      db.upsertMessageAndThread(
        message({ id: 'acc-2|x', accountId: 'acc-2', threadId: 'acc-2|t', from: { name: 'Both', email: 'both@example.com' } }),
        'b'
      )
      db.deleteAccount('acc-1')
      expect(db.searchContacts('only')).toEqual([])
      expect(db.searchContacts('both').map((c) => c.email)).toEqual(['both@example.com'])
    })
  })
})
