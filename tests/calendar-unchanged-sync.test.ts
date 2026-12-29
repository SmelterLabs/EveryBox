import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account } from '../src/shared/types'
import type { SecretStore } from '../src/main/security/secrets'

const googleListMock = vi.fn()
const davClientMock = {
  fetchCalendars: vi.fn(),
  fetchCalendarObjects: vi.fn()
}

vi.mock('../src/main/mail/google-apis', () => ({
  createCalendarClient: () => ({
    events: {
      list: (...args: unknown[]) => googleListMock(...args)
    }
  })
}))

vi.mock('../src/main/mail/gmail-oauth', () => ({
  getAuthorizedGoogleClient: vi.fn((accountId: string, _cid: string, _secret: string, secrets: SecretStore) => {
    return secrets.get(`gmail_tokens:${accountId}`) ? ({ accountId } as unknown) : null
  })
}))

vi.mock('tsdav', () => ({
  createDAVClient: vi.fn(async () => davClientMock)
}))

const { GlassmailDB } = await import('../src/main/db/database')
const { GOOGLE_CALENDAR_FULL_REFRESH_MS, syncGoogleCalendar } = await import('../src/main/calendar/google-calendar')
const { CALDAV_FULL_REFRESH_MS, ICS_FULL_REFRESH_MS, syncImapAccountCalendars } = await import(
  '../src/main/calendar/caldav-sync'
)
const { CalendarManager, shouldBroadcastCalendarSync } = await import('../src/main/calendar/calendar-manager')

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const fmtUtc = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'

function makeAccount(over: Partial<Account> = {}): Account {
  return {
    id: 'acc-1',
    provider: 'gmail',
    name: 'Test User',
    email: 'user@example.com',
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    ...over
  }
}

function makeSecrets(map: Record<string, string> = {}): SecretStore {
  return {
    get: (k: string) => map[k] ?? null,
    set: vi.fn(),
    delete: vi.fn()
  } as unknown as SecretStore
}

function makeIcs(uid: string, startMs: number, summary = 'Team Standup'): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//EveryBox//Test//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${fmtUtc(startMs)}`,
    `DTSTART:${fmtUtc(startMs)}`,
    `DTEND:${fmtUtc(startMs + HOUR)}`,
    `SUMMARY:${summary}`,
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n')
}

let dir: string
let db: InstanceType<typeof GlassmailDB>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-cal-unchanged-'))
  db = new GlassmailDB(dir)
  googleListMock.mockReset()
  davClientMock.fetchCalendars.mockReset()
  davClientMock.fetchCalendarObjects.mockReset()
})

afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

describe('Google Calendar syncToken change-probe and 6-hour cadence', () => {
  it('acquires unfiltered syncToken before the orderBy windowed fetch, skips full download when probe is empty, and runs full sync on change', async () => {
    const acc = makeAccount({ id: 'g-1', provider: 'gmail' })
    db.upsertAccount(acc)
    const now = Date.UTC(2026, 11, 20, 10, 0, 0)
    const eventStart = new Date(now + DAY).toISOString()
    const eventEnd = new Date(now + DAY + HOUR).toISOString()

    // 1. Initial full sync: acquires unfiltered syncToken FIRST, then runs windowed singleEvents+orderBy fetch
    googleListMock
      .mockResolvedValueOnce({
        data: { nextSyncToken: 'sync-tok-1' }
      })
      .mockResolvedValueOnce({
        data: {
          summary: 'Primary',
          items: [{ id: 'ev-1', summary: 'Roadmap', start: { dateTime: eventStart }, end: { dateTime: eventEnd } }]
        }
      })

    const first = await syncGoogleCalendar(acc, {} as never, db, { nowMs: now })
    expect(first).toEqual({ synced: 1, changed: true, truncated: false })
    expect(googleListMock).toHaveBeenCalledTimes(2)
    // First call acquires the unfiltered syncToken BEFORE the windowed fetch (matching the probe's query shape)
    expect(googleListMock.mock.calls[0][0]).toEqual({
      calendarId: 'primary',
      maxResults: 2500,
      fields: 'nextPageToken,nextSyncToken',
      pageToken: undefined
    })
    // Second call keeps singleEvents + orderBy: 'startTime' for deterministic windowed ordering
    expect(googleListMock.mock.calls[1][0]).toMatchObject({
      calendarId: 'primary',
      singleEvents: true,
      orderBy: 'startTime',
      maxResults: 250
    })

    // 2. 5 minutes later: probe returns no changed items -> skip full download and DB rewrite
    googleListMock.mockReset()
    const replaceSpy = vi.spyOn(db, 'replaceCalendarEventsBySource')
    const replaceByIdSpy = vi.spyOn(db, 'replaceCalendarEventsByCalendarId')
    googleListMock.mockResolvedValueOnce({
      data: { items: [], nextSyncToken: 'sync-tok-1' }
    })

    const unchanged = await syncGoogleCalendar(acc, {} as never, db, { nowMs: now + 5 * 60_000 })
    expect(unchanged).toEqual({ synced: 0, changed: false, truncated: false })
    expect(googleListMock).toHaveBeenCalledTimes(1)
    expect(googleListMock.mock.calls[0][0]).toEqual({
      calendarId: 'primary',
      syncToken: 'sync-tok-1',
      maxResults: 1,
      fields: 'items(id),nextPageToken,nextSyncToken'
    })
    expect(replaceSpy).not.toHaveBeenCalled()
    expect(replaceByIdSpy).not.toHaveBeenCalled()
    expect(db.getCalendarEventById('g-1|gcal|primary|ev-1')?.title).toBe('Roadmap')

    // 3. 10 minutes later: probe reports a changed item -> acquires fresh token before full windowed sync & updates DB
    googleListMock.mockReset()
    googleListMock
      .mockResolvedValueOnce({ data: { items: [{ id: 'ev-1' }] } })
      .mockResolvedValueOnce({ data: { nextSyncToken: 'sync-tok-2' } })
      .mockResolvedValueOnce({
        data: {
          summary: 'Primary',
          items: [
            { id: 'ev-1', summary: 'Roadmap Updated', start: { dateTime: eventStart }, end: { dateTime: eventEnd } }
          ]
        }
      })

    const updated = await syncGoogleCalendar(acc, {} as never, db, { nowMs: now + 10 * 60_000 })
    expect(updated).toEqual({ synced: 1, changed: true, truncated: false })
    expect(googleListMock).toHaveBeenCalledTimes(3)
    expect(replaceSpy).toHaveBeenCalledTimes(1)
    expect(db.getCalendarEventById('g-1|gcal|primary|ev-1')?.title).toBe('Roadmap Updated')
  })

  it('resets expired syncToken on 410 Gone and falls back cleanly to a full windowed sync', async () => {
    const acc = makeAccount({ id: 'g-410', provider: 'gmail' })
    db.upsertAccount(acc)
    const now = Date.UTC(2026, 11, 20, 10, 0, 0)
    const eventStart = new Date(now + DAY).toISOString()
    const eventEnd = new Date(now + DAY + HOUR).toISOString()

    // Seed initial syncToken
    googleListMock
      .mockResolvedValueOnce({ data: { nextSyncToken: 'expired-tok' } })
      .mockResolvedValueOnce({
        data: {
          summary: 'Primary',
          items: [{ id: 'ev-1', summary: 'Initial', start: { dateTime: eventStart }, end: { dateTime: eventEnd } }]
        }
      })
    await syncGoogleCalendar(acc, {} as never, db, { nowMs: now })

    // Next sync: probe fails with 410 Gone -> clears token, fetches fresh token, and runs full windowed sync
    googleListMock.mockReset()
    googleListMock
      .mockRejectedValueOnce({ code: 410, message: 'Sync token is no longer valid' })
      .mockResolvedValueOnce({ data: { nextSyncToken: 'fresh-tok' } })
      .mockResolvedValueOnce({
        data: {
          summary: 'Primary',
          items: [{ id: 'ev-2', summary: 'Recovered', start: { dateTime: eventStart }, end: { dateTime: eventEnd } }]
        }
      })

    const recovered = await syncGoogleCalendar(acc, {} as never, db, { nowMs: now + 5 * 60_000 })
    expect(recovered).toEqual({ synced: 1, changed: true, truncated: false })
    expect(googleListMock).toHaveBeenCalledTimes(3)
    expect(googleListMock.mock.calls[0][0]).toMatchObject({ syncToken: 'expired-tok' })
    expect(googleListMock.mock.calls[1][0]).toMatchObject({ fields: 'nextPageToken,nextSyncToken' })
    expect(googleListMock.mock.calls[2][0]).toMatchObject({ singleEvents: true, orderBy: 'startTime', calendarId: 'primary' })
    expect(db.getCalendarEventById('g-410|gcal|primary|ev-2')?.title).toBe('Recovered')
    expect(db.getCalendarEventById('g-410|gcal|primary|ev-1')).toBeNull()

    // Confirm the fresh token is now used on the next probe
    googleListMock.mockReset()
    googleListMock.mockResolvedValueOnce({ data: { items: [], nextSyncToken: 'fresh-tok' } })
    const after = await syncGoogleCalendar(acc, {} as never, db, { nowMs: now + 10 * 60_000 })
    expect(after).toEqual({ synced: 0, changed: false, truncated: false })
    expect(googleListMock.mock.calls[0][0]).toMatchObject({ syncToken: 'fresh-tok' })
  })

  it('forces a full windowed sync after 6 hours or when forceFull is true', async () => {
    const acc = makeAccount({ id: 'g-6h', provider: 'gmail' })
    db.upsertAccount(acc)
    const now = Date.UTC(2026, 11, 20, 10, 0, 0)
    const eventStart = new Date(now + DAY).toISOString()
    const eventEnd = new Date(now + DAY + HOUR).toISOString()

    googleListMock
      .mockResolvedValueOnce({ data: { nextSyncToken: 'tok-a' } })
      .mockResolvedValueOnce({
        data: {
          summary: 'Primary',
          items: [{ id: 'ev-1', summary: 'Standup', start: { dateTime: eventStart }, end: { dateTime: eventEnd } }]
        }
      })
    await syncGoogleCalendar(acc, {} as never, db, { nowMs: now })

    // At +6 hours: skips probe and performs full windowed sync
    googleListMock.mockReset()
    googleListMock
      .mockResolvedValueOnce({ data: { nextSyncToken: 'tok-b' } })
      .mockResolvedValueOnce({
        data: {
          summary: 'Primary',
          items: [{ id: 'ev-1', summary: 'Standup', start: { dateTime: eventStart }, end: { dateTime: eventEnd } }]
        }
      })
    const sixHoursLater = await syncGoogleCalendar(acc, {} as never, db, {
      nowMs: now + GOOGLE_CALENDAR_FULL_REFRESH_MS
    })
    expect(sixHoursLater).toEqual({ synced: 1, changed: true, truncated: false })
    expect(googleListMock).toHaveBeenCalledTimes(2)
    expect(googleListMock.mock.calls[0][0]).not.toHaveProperty('syncToken')
    expect(googleListMock.mock.calls[1][0]).toMatchObject({ singleEvents: true, orderBy: 'startTime' })

    // Manual forceFull inside the 6-hour window also bypasses the probe
    googleListMock.mockReset()
    googleListMock
      .mockResolvedValueOnce({ data: { nextSyncToken: 'tok-c' } })
      .mockResolvedValueOnce({
        data: {
          summary: 'Primary',
          items: [{ id: 'ev-1', summary: 'Standup', start: { dateTime: eventStart }, end: { dateTime: eventEnd } }]
        }
      })
    const forced = await syncGoogleCalendar(acc, {} as never, db, {
      nowMs: now + GOOGLE_CALENDAR_FULL_REFRESH_MS + 60_000,
      forceFull: true
    })
    expect(forced).toEqual({ synced: 1, changed: true, truncated: false })
    expect(googleListMock.mock.calls[0][0]).not.toHaveProperty('syncToken')
  })

  it('preserves unchanged calendars when only one calendar changes and prunes deselected calendars even without a stored token', async () => {
    const acc = makeAccount({
      id: 'g-multi',
      provider: 'gmail',
      googleCalendarIds: ['team@group.calendar.google.com']
    })
    db.upsertAccount(acc)
    const now = Date.UTC(2026, 11, 20, 10, 0, 0)
    const s = new Date(now + DAY).toISOString()
    const e = new Date(now + DAY + HOUR).toISOString()

    // Seed primary with a syncToken, while team@ never obtained a token
    googleListMock
      .mockResolvedValueOnce({ data: { nextSyncToken: 'tok-p' } })
      .mockResolvedValueOnce({
        data: { summary: 'Primary', items: [{ id: 'p-1', summary: 'Primary Keep', start: { dateTime: s }, end: { dateTime: e } }] }
      })
      .mockResolvedValueOnce({ data: {} })
      .mockResolvedValueOnce({
        data: { summary: 'Team', items: [{ id: 't-1', summary: 'Team v1', start: { dateTime: s }, end: { dateTime: e } }] }
      })
    await syncGoogleCalendar(acc, {} as never, db, { nowMs: now })

    // Primary probe is empty; team has no token so it runs a full sync
    googleListMock.mockReset()
    googleListMock
      .mockResolvedValueOnce({ data: { items: [], nextSyncToken: 'tok-p' } })
      .mockResolvedValueOnce({ data: {} })
      .mockResolvedValueOnce({
        data: { summary: 'Team', items: [{ id: 't-1', summary: 'Team v2', start: { dateTime: s }, end: { dateTime: e } }] }
      })

    const res = await syncGoogleCalendar(acc, {} as never, db, { nowMs: now + 5 * 60_000 })
    expect(res).toEqual({ synced: 1, changed: true, truncated: false })
    expect(db.getCalendarEventById('g-multi|gcal|primary|p-1')?.title).toBe('Primary Keep')
    expect(db.getCalendarEventById('g-multi|gcal|team@group.calendar.google.com|t-1')?.title).toBe('Team v2')

    // User deselects team@ (which NEVER had a persisted syncToken); primary probe is empty -> team@ events must still be deleted immediately
    const accDeselected = { ...acc, googleCalendarIds: [] }
    db.upsertAccount(accDeselected)
    googleListMock.mockReset()
    googleListMock.mockResolvedValueOnce({ data: { items: [], nextSyncToken: 'tok-p' } })

    const afterDeselect = await syncGoogleCalendar(accDeselected, {} as never, db, { nowMs: now + 10 * 60_000 })
    expect(afterDeselect).toEqual({ synced: 0, changed: true, truncated: false })
    expect(db.getCalendarEventById('g-multi|gcal|primary|p-1')?.title).toBe('Primary Keep')
    expect(db.getCalendarEventById('g-multi|gcal|team@group.calendar.google.com|t-1')).toBeNull()
  })

  it('does not persist a syncToken and surfaces a truncation notice when a Google Calendar sync hits the page limit', async () => {
    const acc = makeAccount({ id: 'g-trunc', provider: 'gmail' })
    db.upsertAccount(acc)
    db.saveSettings({ ...db.getSettings(), googleOAuthClientId: 'cid' })
    const secrets = makeSecrets({
      google_oauth_client_secret: 'csec',
      'gmail_tokens:g-trunc': 'tok'
    })
    const manager = new CalendarManager(db, secrets)
    const now = Date.UTC(2026, 11, 20, 10, 0, 0)
    const s = new Date(now + DAY).toISOString()
    const e = new Date(now + DAY + HOUR).toISOString()

    // Token acquisition succeeds, then every windowed page returns nextPageToken so the loop hits MAX_GCAL_PAGES
    googleListMock
      .mockResolvedValueOnce({ data: { nextSyncToken: 'never-store-me' } })
      .mockResolvedValue({
        data: {
          summary: 'Primary',
          items: [{ id: 'ev-p', summary: 'Paged', start: { dateTime: s }, end: { dateTime: e } }],
          nextPageToken: 'still-more'
        }
      })
    const truncSync = await manager.syncAllCalendars({ nowMs: now })
    expect(truncSync.errors).toHaveLength(1)
    expect(truncSync.errors[0].error).toMatch(/left out/)
    expect(db.getAccount(acc.id)?.calendarSyncError).toMatch(/left out/)
    expect(db.getRawKv(`gcal_sync_state:${acc.id}`)).toBeNull()

    // Next sync runs a full windowed sync rather than probing with any token, and clears the error once complete
    googleListMock.mockReset()
    googleListMock
      .mockResolvedValueOnce({ data: { nextSyncToken: 'complete-tok' } })
      .mockResolvedValueOnce({
        data: {
          summary: 'Primary',
          items: [{ id: 'ev-p', summary: 'Complete', start: { dateTime: s }, end: { dateTime: e } }]
        }
      })
    const recovered = await manager.syncAllCalendars({ nowMs: now + 5 * 60_000 })
    expect(recovered.errors).toEqual([])
    expect(recovered.changed).toBe(true)
    expect(db.getAccount(acc.id)?.calendarSyncError).toBeUndefined()
    expect(googleListMock.mock.calls[0][0]).not.toHaveProperty('syncToken')
  })
})

describe('CalDAV ctag skip, change, missing ctag, and 6-hour cadence', () => {
  it('skips fetchCalendarObjects and DB rewrite when ctag is unchanged within 6 hours, and syncs on ctag change or 6h', async () => {
    const acc = makeAccount({
      id: 'dav-1',
      provider: 'imap',
      imapHost: 'imap.example.com',
      caldavUrl: 'https://dav.example.com/calendars/me/'
    })
    db.upsertAccount(acc)
    const secrets = makeSecrets({ 'caldav_pass:dav-1': 'secret' })
    const now = Date.UTC(2026, 11, 20, 10, 0, 0)
    const calUrl = 'https://dav.example.com/calendars/me/work/'

    davClientMock.fetchCalendars.mockResolvedValue([{ url: calUrl, displayName: 'Work', ctag: 'ctag-1' }])
    davClientMock.fetchCalendarObjects.mockResolvedValue([
      { url: `${calUrl}ev1.ics`, etag: '"e1"', data: makeIcs('ev1', now + DAY, 'Standup v1') }
    ])

    const first = await syncImapAccountCalendars(acc, secrets, db, { nowMs: now })
    expect(first).toEqual({ synced: 1, changed: true, errors: [] })
    expect(davClientMock.fetchCalendarObjects).toHaveBeenCalledTimes(1)

    // 5 minutes later with identical ctag -> skip fetchCalendarObjects and DB replace
    const replaceSpy = vi.spyOn(db, 'replaceCalendarEvents')
    davClientMock.fetchCalendarObjects.mockClear()
    const second = await syncImapAccountCalendars(acc, secrets, db, { nowMs: now + 5 * 60_000 })
    expect(second).toEqual({ synced: 0, changed: false, errors: [] })
    expect(davClientMock.fetchCalendarObjects).not.toHaveBeenCalled()
    expect(replaceSpy).not.toHaveBeenCalled()

    // ctag changes -> runs full sync
    davClientMock.fetchCalendars.mockResolvedValue([{ url: calUrl, displayName: 'Work', ctag: 'ctag-2' }])
    davClientMock.fetchCalendarObjects.mockResolvedValue([
      { url: `${calUrl}ev1.ics`, etag: '"e2"', data: makeIcs('ev1', now + DAY, 'Standup v2') }
    ])
    const third = await syncImapAccountCalendars(acc, secrets, db, { nowMs: now + 10 * 60_000 })
    expect(third).toEqual({ synced: 1, changed: true, errors: [] })
    expect(davClientMock.fetchCalendarObjects).toHaveBeenCalledTimes(1)
    expect(replaceSpy).toHaveBeenCalledTimes(1)
    expect(db.listCalendarEvents(now, now + 2 * DAY, [acc.id])[0]?.title).toBe('Standup v2')

    // 6 hours later with same ctag-2 -> forces full sync
    davClientMock.fetchCalendarObjects.mockClear()
    const fourth = await syncImapAccountCalendars(acc, secrets, db, {
      nowMs: now + 10 * 60_000 + CALDAV_FULL_REFRESH_MS
    })
    expect(fourth).toEqual({ synced: 1, changed: true, errors: [] })
    expect(davClientMock.fetchCalendarObjects).toHaveBeenCalledTimes(1)
  })

  it('always runs full sync when CalDAV server provides no ctag', async () => {
    const acc = makeAccount({
      id: 'dav-noctag',
      provider: 'imap',
      imapHost: 'imap.example.com',
      caldavUrl: 'https://dav.example.com/calendars/me/'
    })
    db.upsertAccount(acc)
    const secrets = makeSecrets({ 'caldav_pass:dav-noctag': 'secret' })
    const now = Date.UTC(2026, 11, 20, 10, 0, 0)
    const calUrl = 'https://dav.example.com/calendars/me/work/'

    davClientMock.fetchCalendars.mockResolvedValue([{ url: calUrl, displayName: 'Work' }])
    davClientMock.fetchCalendarObjects.mockResolvedValue([
      { url: `${calUrl}ev1.ics`, etag: '"e1"', data: makeIcs('ev1', now + DAY) }
    ])

    await syncImapAccountCalendars(acc, secrets, db, { nowMs: now })
    const second = await syncImapAccountCalendars(acc, secrets, db, { nowMs: now + 5 * 60_000 })
    expect(second).toEqual({ synced: 1, changed: true, errors: [] })
    expect(davClientMock.fetchCalendarObjects).toHaveBeenCalledTimes(2)
  })

  it('does not persist ctag when a CalDAV calendar sync fails mid-fetch', async () => {
    const acc = makeAccount({
      id: 'dav-fail',
      provider: 'imap',
      imapHost: 'imap.example.com',
      caldavUrl: 'https://dav.example.com/calendars/me/'
    })
    db.upsertAccount(acc)
    const secrets = makeSecrets({ 'caldav_pass:dav-fail': 'secret' })
    const now = Date.UTC(2026, 11, 20, 10, 0, 0)
    const calUrl = 'https://dav.example.com/calendars/me/work/'

    davClientMock.fetchCalendars.mockResolvedValue([{ url: calUrl, displayName: 'Work', ctag: 'ctag-fail' }])
    davClientMock.fetchCalendarObjects.mockRejectedValueOnce(new Error('502 Bad Gateway'))
    await expect(syncImapAccountCalendars(acc, secrets, db, { nowMs: now })).rejects.toThrow('502 Bad Gateway')
    expect(db.getRawKv(`caldav_sync_state:${acc.id}`)).toBeNull()

    davClientMock.fetchCalendarObjects.mockResolvedValueOnce([
      { url: `${calUrl}ev1.ics`, etag: '"e1"', data: makeIcs('ev1', now + DAY) }
    ])
    const recovered = await syncImapAccountCalendars(acc, secrets, db, { nowMs: now + 5 * 60_000 })
    expect(recovered).toEqual({ synced: 1, changed: true, errors: [] })
    expect(davClientMock.fetchCalendarObjects).toHaveBeenCalledTimes(2)
  })
})

describe('ICS feed SHA-256 checksum, HTTP 304, and 6-hour cadence', () => {
  it('skips re-parse and DB rewrite on 304 Not Modified or matching SHA-256, and refreshes on change or 6 hours', async () => {
    const acc = makeAccount({
      id: 'ics-1',
      provider: 'imap',
      icsFeedUrl: 'https://calendar.example.com/team.ics'
    })
    db.upsertAccount(acc)
    const secrets = makeSecrets()
    const now = Date.UTC(2026, 11, 20, 10, 0, 0)
    const icsV1 = makeIcs('ics-ev-1', now + DAY, 'Release v1')
    const icsV2 = makeIcs('ics-ev-1', now + DAY, 'Release v2')

    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    // 1. Initial 200 download with ETag & Last-Modified
    fetchMock.mockResolvedValueOnce(
      new Response(icsV1, {
        status: 200,
        headers: { etag: '"ics-etag-1"', 'last-modified': 'Sun, 20 Dec 2026 09:00:00 GMT' }
      })
    )
    const first = await syncImapAccountCalendars(acc, secrets, db, { nowMs: now })
    expect(first).toEqual({ synced: 1, changed: true, errors: [] })

    // 2. 5 minutes later: sends If-None-Match / If-Modified-Since and skips on 304
    const replaceSpy = vi.spyOn(db, 'replaceCalendarEvents')
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 304 }))
    const notMod = await syncImapAccountCalendars(acc, secrets, db, { nowMs: now + 5 * 60_000 })
    expect(notMod).toEqual({ synced: 0, changed: false, errors: [] })
    expect(replaceSpy).not.toHaveBeenCalled()
    expect(fetchMock.mock.calls[1][1]?.headers).toEqual({
      'If-None-Match': '"ics-etag-1"',
      'If-Modified-Since': 'Sun, 20 Dec 2026 09:00:00 GMT'
    })

    // 3. 10 minutes later: server ignores conditional headers and returns 200 with identical bytes -> SHA-256 skip
    fetchMock.mockResolvedValueOnce(new Response(icsV1, { status: 200 }))
    const sameHash = await syncImapAccountCalendars(acc, secrets, db, { nowMs: now + 10 * 60_000 })
    expect(sameHash).toEqual({ synced: 0, changed: false, errors: [] })
    expect(replaceSpy).not.toHaveBeenCalled()

    // 4. 15 minutes later: body changed -> re-parses and rewrites SQLite
    fetchMock.mockResolvedValueOnce(new Response(icsV2, { status: 200, headers: { etag: '"ics-etag-2"' } }))
    const changed = await syncImapAccountCalendars(acc, secrets, db, { nowMs: now + 15 * 60_000 })
    expect(changed).toEqual({ synced: 1, changed: true, errors: [] })
    expect(replaceSpy).toHaveBeenCalledTimes(1)
    expect(db.listCalendarEvents(now, now + 2 * DAY, [acc.id])[0]?.title).toBe('Release v2')

    // 5. After 6 hours: omits conditional headers and forces full re-parse even if bytes match
    fetchMock.mockResolvedValueOnce(new Response(icsV2, { status: 200, headers: { etag: '"ics-etag-2"' } }))
    const afterSixHours = await syncImapAccountCalendars(acc, secrets, db, {
      nowMs: now + 15 * 60_000 + ICS_FULL_REFRESH_MS
    })
    expect(afterSixHours).toEqual({ synced: 1, changed: true, errors: [] })
    expect(fetchMock.mock.calls[4][1]?.headers).toBeUndefined()
    expect(replaceSpy).toHaveBeenCalledTimes(2)
  })
})

describe('CalendarManager broadcast suppression, error-cleared broadcasts, and account cleanup', () => {
  it('suppresses no-op periodic broadcasts when unchanged, but broadcasts when a sync error appears or clears', async () => {
    const gmailAcc = makeAccount({ id: 'mgr-g', provider: 'gmail', email: 'g@example.com' })
    db.upsertAccount(gmailAcc)
    db.saveSettings({ ...db.getSettings(), googleOAuthClientId: 'cid' })
    const secrets = makeSecrets({
      google_oauth_client_secret: 'csec',
      'gmail_tokens:mgr-g': 'tok'
    })
    const manager = new CalendarManager(db, secrets)
    const now = Date.UTC(2026, 11, 20, 10, 0, 0)
    const s = new Date(now + DAY).toISOString()
    const e = new Date(now + DAY + HOUR).toISOString()

    // Initial full sync -> changed: true
    googleListMock
      .mockResolvedValueOnce({ data: { nextSyncToken: 'tok-1' } })
      .mockResolvedValueOnce({
        data: {
          summary: 'Primary',
          items: [{ id: 'ev-1', summary: 'Sync', start: { dateTime: s }, end: { dateTime: e } }]
        }
      })
    const r1 = await manager.syncAllCalendars({ nowMs: now })
    expect(r1.changed).toBe(true)
    expect(shouldBroadcastCalendarSync(r1)).toBe(true)

    // Unchanged periodic pass -> changed: false -> broadcast suppressed
    googleListMock.mockResolvedValueOnce({ data: { items: [], nextSyncToken: 'tok-1' } })
    const r2 = await manager.syncAllCalendars({ nowMs: now + 5 * 60_000 })
    expect(r2.changed).toBe(false)
    expect(shouldBroadcastCalendarSync(r2)).toBe(false)

    // Transient failure appears -> changed: true so UI shows error banner
    googleListMock.mockRejectedValueOnce(new Error('503 Service Unavailable'))
    const r3 = await manager.syncAllCalendars({ nowMs: now + 10 * 60_000 })
    expect(r3.changed).toBe(true)
    expect(shouldBroadcastCalendarSync(r3)).toBe(true)
    expect(db.getAccount(gmailAcc.id)?.calendarSyncError).toContain('503')

    // Same error persists -> changed: false (no redundant UI churn)
    googleListMock.mockRejectedValueOnce(new Error('503 Service Unavailable'))
    const r4 = await manager.syncAllCalendars({ nowMs: now + 15 * 60_000 })
    expect(r4.changed).toBe(false)
    expect(shouldBroadcastCalendarSync(r4)).toBe(false)

    // Next pass recovers with unchanged calendar -> error cleared -> changed: true so UI clears error indicator!
    googleListMock.mockResolvedValueOnce({ data: { items: [], nextSyncToken: 'tok-1' } })
    const r5 = await manager.syncAllCalendars({ nowMs: now + 20 * 60_000 })
    expect(r5.errors).toEqual([])
    expect(r5.synced).toBe(0)
    expect(r5.changed).toBe(true)
    expect(shouldBroadcastCalendarSync(r5)).toBe(true)
    expect(db.getAccount(gmailAcc.id)?.calendarSyncError).toBeUndefined()

    // Deleting the account purges calendar sync state keys from kv_settings
    db.setRawKv(`caldav_sync_state:${gmailAcc.id}`, '{}')
    db.setRawKv(`ics_sync_state:${gmailAcc.id}`, '{}')
    db.deleteAccount(gmailAcc.id)
    expect(db.getRawKv(`gcal_sync_state:${gmailAcc.id}`)).toBeNull()
    expect(db.getRawKv(`caldav_sync_state:${gmailAcc.id}`)).toBeNull()
    expect(db.getRawKv(`ics_sync_state:${gmailAcc.id}`)).toBeNull()
  })

  it('gates periodic calendar broadcasts on shouldBroadcastCalendarSync and forces full sync on manual refresh', () => {
    const src = readFileSync(resolve(__dirname, '../src/main/index.ts'), 'utf8')
    expect(src).toMatch(/ipcMain\.handle\('calendar:sync'[\s\S]{0,160}syncAllCalendars\(\{ forceFull: true \}\)/)
    expect(src).toMatch(/ipcMain\.handle\('mail:sync-all'[\s\S]{0,200}syncAllCalendars\(\{ forceFull: true \}\)/)
    expect(src).toMatch(/const runCalendarSync[\s\S]{0,260}if \(shouldBroadcastCalendarSync\(res\)\) broadcastDataUpdated\(\['calendar', 'accounts'\]\)/)
  })
})
