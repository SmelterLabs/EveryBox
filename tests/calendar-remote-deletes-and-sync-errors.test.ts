import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, CalendarEvent, CalendarInvite, Message } from '../src/shared/types'
import type { SecretStore } from '../src/main/security/secrets'

// ---- Mocks for desktop Google Calendar & tsdav ----
const googleDeleteMock = vi.fn()
const googleListMock = vi.fn()
const davClientMock = {
  fetchCalendars: vi.fn(),
  fetchCalendarObjects: vi.fn(),
  createCalendarObject: vi.fn(),
  deleteCalendarObject: vi.fn()
}
let lastCreateDAVClientArgs: Record<string, unknown> | null = null

vi.mock('tsdav', () => ({
  createDAVClient: vi.fn(async (args: Record<string, unknown>) => {
    lastCreateDAVClientArgs = args
    return davClientMock
  })
}))

vi.mock('../src/main/mail/google-apis', () => ({
  createCalendarClient: () => ({
    events: {
      list: (...args: unknown[]) => googleListMock(...args),
      delete: (...args: unknown[]) => googleDeleteMock(...args),
      insert: vi.fn()
    }
  })
}))

vi.mock('../src/main/mail/gmail-oauth', () => ({
  getAuthorizedGoogleClient: vi.fn((accountId: string, _cid: string, _secret: string, secrets: SecretStore) => {
    return secrets.get(`gmail_tokens:${accountId}`) ? ({ accountId } as unknown) : null
  })
}))

const importOutlookCalendarMock = vi.fn()
vi.mock('../src/main/calendar/outlook-import', () => ({
  importOutlookCalendar: (...args: unknown[]) => importOutlookCalendarMock(...args),
  listOutlookCalendars: vi.fn(async () => ({ available: false, calendars: [] }))
}))

// ---- Mocks for mobile calendarSync ----
const mobileSecrets = new Map<string, string>()
const mobileNativeGet = vi.fn()
const mobilePruneMock = vi.fn()
const mobileUpsertEventsMock = vi.fn()
let mobileAccounts: Array<{
  id: string
  provider: 'gmail' | 'microsoft' | 'imap' | 'companion'
  name: string
  email: string
  color: string
  isEnabled: boolean
  calendarEnabled?: boolean
}> = []
let mobileFeeds: Array<{ id: string; name: string; url: string; color: string }> = []

vi.mock('expo-auth-session', () => ({ refreshAsync: vi.fn() }))
vi.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: () => undefined }))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  getSecret: async (key: string) => mobileSecrets.get(key) ?? null,
  setSecret: async (key: string, value: string) => void mobileSecrets.set(key, value),
  deleteSecret: async (key: string) => mobileSecrets.delete(key),
  httpsGetWithoutRedirects: (...args: unknown[]) => mobileNativeGet(...args)
}))
vi.mock('../apps/mobile/src/db/mobileDatabase', () => ({
  listAccounts: () => mobileAccounts,
  listCalendarFeeds: () => mobileFeeds,
  upsertCalendarEvents: (rows: unknown[]) => mobileUpsertEventsMock(rows),
  pruneCalendarEvents: (...args: unknown[]) => mobilePruneMock(...args),
  upsertCalendarFeed: vi.fn(),
  deleteCalendarEventById: vi.fn()
}))

const { GlassmailDB } = await import('../src/main/db/database')
const { CalendarManager } = await import('../src/main/calendar/calendar-manager')
const { createCalDavEvent, deleteCalDavEvent, syncImapAccountCalendars } = await import('../src/main/calendar/caldav-sync')
const { CompanionBridge } = await import('../src/main/companion/bridge')
const { syncAllCalendars: syncMobileCalendars } = await import('../apps/mobile/src/sync/calendarSync')

const DAY = 24 * 60 * 60 * 1000
const fmtUtc = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'

function makeAccount(over: Partial<Account> = {}): Account {
  return {
    id: 'acc-1',
    provider: 'imap',
    name: 'Work IMAP',
    email: 'me@example.com',
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    imapHost: 'imap.example.com',
    caldavUrl: 'https://dav.example.com/calendars/me/',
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

function makeIcs(uid: string, startMs: number, extra: string[] = []): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//EveryBox//Test//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${fmtUtc(startMs)}`,
    `DTSTART:${fmtUtc(startMs)}`,
    `DTEND:${fmtUtc(startMs + 3600_000)}`,
    'SUMMARY:Team Standup',
    ...extra,
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n')
}

let dir: string
let db: InstanceType<typeof GlassmailDB>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-cal-del-'))
  db = new GlassmailDB(dir)
  googleDeleteMock.mockReset()
  googleListMock.mockReset()
  davClientMock.fetchCalendars.mockReset()
  davClientMock.fetchCalendarObjects.mockReset()
  davClientMock.createCalendarObject.mockReset()
  davClientMock.deleteCalendarObject.mockReset()
  importOutlookCalendarMock.mockReset()
  lastCreateDAVClientArgs = null
  mobileSecrets.clear()
  mobileNativeGet.mockReset()
  mobilePruneMock.mockReset()
  mobileUpsertEventsMock.mockReset()
  mobileAccounts = []
  mobileFeeds = []
})

afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

describe('Desktop CalDAV metadata, remote-first deletes, and recurring series cleanup', () => {
  it('stores caldav_object_url and caldav_etag on sync and create, and routes DELETE through fetchChecked', async () => {
    const acc = makeAccount()
    db.upsertAccount(acc)
    const secrets = makeSecrets({ 'caldav_pass:acc-1': 'secret-pass' })
    const startMs = Date.now() + DAY

    davClientMock.fetchCalendars.mockResolvedValue([
      { url: 'https://dav.example.com/calendars/me/work/', displayName: 'Work' }
    ])
    davClientMock.fetchCalendarObjects.mockResolvedValue([
      {
        url: 'https://dav.example.com/calendars/me/work/standup.ics',
        etag: '"etag-123"',
        data: makeIcs('standup-uid', startMs)
      }
    ])

    const syncRes = await syncImapAccountCalendars(acc, secrets, db)
    expect(syncRes).toEqual({ synced: 1, changed: true, errors: [] })

    const stored = db.listCalendarEvents(startMs - DAY, startMs + 2 * DAY, [acc.id])
    expect(stored).toHaveLength(1)
    expect(stored[0].caldavObjectUrl).toBe('https://dav.example.com/calendars/me/work/standup.ics')
    expect(stored[0].caldavEtag).toBe('"etag-123"')

    // Verify openCalDavClient passed a custom fetchChecked wrapper that blocks off-domain URLs
    expect(typeof lastCreateDAVClientArgs?.fetch).toBe('function')
    const checkedFetch = lastCreateDAVClientArgs!.fetch as (input: string | URL) => Promise<Response>
    await expect(checkedFetch('https://evil.example.net/calendars/me/work/standup.ics')).rejects.toThrow('refused')
    await expect(checkedFetch('http://dav.example.com/calendars/me/work/standup.ics')).rejects.toThrow('refused')

    // Create CalDAV event stores caldavObjectUrl & caldavEtag from response
    davClientMock.createCalendarObject.mockResolvedValue(
      new Response(null, { status: 201, headers: { etag: '"etag-created"' } })
    )
    const created = await createCalDavEvent(
      acc,
      secrets,
      {
        accountId: acc.id,
        title: 'Created Event',
        startAt: startMs + 2 * 3600_000,
        endAt: startMs + 3 * 3600_000,
        allDay: false
      },
      db
    )
    expect(created.ok).toBe(true)
    const createdEv = db.getCalendarEventById(created.id!)
    expect(createdEv?.caldavObjectUrl).toMatch(/^https:\/\/dav\.example\.com\/calendars\/me\/work\/everybox-.*\.ics$/)
    expect(createdEv?.caldavEtag).toBe('"etag-created"')
  })

  it('deletes CalDAV event remotely before removing local row, and deletes all recurring occurrences sharing caldav_object_url', async () => {
    const acc = makeAccount()
    db.upsertAccount(acc)
    const secrets = makeSecrets({ 'caldav_pass:acc-1': 'secret-pass' })
    const startMs = Date.now() + DAY
    const manager = new CalendarManager(db, secrets)

    const objectUrl = 'https://dav.example.com/calendars/me/work/recurring.ics'
    davClientMock.fetchCalendars.mockResolvedValue([
      { url: 'https://dav.example.com/calendars/me/work/', displayName: 'Work' }
    ])
    davClientMock.fetchCalendarObjects.mockResolvedValue([
      {
        url: objectUrl,
        etag: '"etag-rec"',
        data: makeIcs('rec-uid', startMs, ['RRULE:FREQ=DAILY;COUNT=3'])
      }
    ])

    await syncImapAccountCalendars(acc, secrets, db)
    const before = db.listCalendarEvents(startMs - DAY, startMs + 10 * DAY, [acc.id])
    expect(before).toHaveLength(3)
    expect(before.every((e) => e.caldavObjectUrl === objectUrl)).toBe(true)

    // Remote failure keeps all local occurrences intact
    davClientMock.deleteCalendarObject.mockResolvedValueOnce(new Response('Forbidden', { status: 403 }))
    const failedRes = await manager.deleteEvent(before[0].id)
    expect(failedRes.ok).toBe(false)
    expect(failedRes.error).toContain('403')
    expect(db.listCalendarEvents(startMs - DAY, startMs + 10 * DAY, [acc.id])).toHaveLength(3)

    // Remote 204 deletes all local occurrences sharing caldav_object_url
    davClientMock.deleteCalendarObject.mockResolvedValueOnce(new Response(null, { status: 204 }))
    const okRes = await manager.deleteEvent(before[0].id)
    expect(okRes).toEqual({ ok: true })
    expect(davClientMock.deleteCalendarObject).toHaveBeenLastCalledWith({
      calendarObject: { url: objectUrl, etag: '"etag-rec"' }
    })
    expect(db.listCalendarEvents(startMs - DAY, startMs + 10 * DAY, [acc.id])).toHaveLength(0)

    // Subsequent sync reflects remote deletion (no reappearance)
    davClientMock.fetchCalendarObjects.mockResolvedValueOnce([])
    await manager.syncAllCalendars()
    expect(db.listCalendarEvents(startMs - DAY, startMs + 10 * DAY, [acc.id])).toHaveLength(0)
  })

  it('treats CalDAV 404 and 410 as already deleted', async () => {
    const acc = makeAccount()
    const secrets = makeSecrets({ 'caldav_pass:acc-1': 'secret-pass' })
    const ev: CalendarEvent = {
      id: 'ev-1',
      accountId: acc.id,
      accountColor: acc.color,
      accountEmail: acc.email,
      calendarId: 'https://dav.example.com/calendars/me/work/',
      calendarName: 'Work',
      remoteId: 'uid-1',
      title: 'Gone',
      startAt: Date.now(),
      endAt: Date.now() + 3600_000,
      allDay: false,
      attendees: [],
      status: 'confirmed',
      source: 'caldav',
      readOnly: false,
      caldavObjectUrl: 'https://dav.example.com/calendars/me/work/gone.ics',
      caldavEtag: '"etag-1"'
    }

    davClientMock.deleteCalendarObject.mockResolvedValueOnce(new Response(null, { status: 404 }))
    await expect(deleteCalDavEvent(acc, secrets, ev)).resolves.toBeUndefined()

    davClientMock.deleteCalendarObject.mockResolvedValueOnce(new Response(null, { status: 410 }))
    await expect(deleteCalDavEvent(acc, secrets, ev)).resolves.toBeUndefined()
  })

  it('deletes cancelled CalDAV invite remotely via removeCancelledInvite', async () => {
    const acc = makeAccount()
    db.upsertAccount(acc)
    const secrets = makeSecrets({ 'caldav_pass:acc-1': 'secret-pass' })
    const startMs = Date.now() + DAY

    const evId = `${acc.id}|caldav|https://dav.example.com/calendars/me/work/|cancel-uid`
    db.upsertCalendarEvent({
      id: evId,
      accountId: acc.id,
      calendarId: 'https://dav.example.com/calendars/me/work/',
      calendarName: 'Work',
      remoteId: 'cancel-uid',
      title: 'Cancelled Sync',
      organizer: { name: 'Org', email: 'org@example.com' },
      startAt: startMs,
      endAt: startMs + 3600_000,
      allDay: false,
      attendees: [],
      status: 'confirmed',
      source: 'caldav',
      readOnly: false,
      caldavObjectUrl: 'https://dav.example.com/calendars/me/work/cancel-uid.ics',
      caldavEtag: '"etag-c"'
    })

    const inv: CalendarInvite = {
      uid: 'cancel-uid',
      summary: 'Cancelled Sync',
      startIso: new Date(startMs).toISOString(),
      endIso: new Date(startMs + 3600_000).toISOString(),
      method: 'CANCEL',
      status: 'CANCELLED',
      calendarEventId: evId,
      rawIcs: ''
    }
    const msg: Message = {
      id: `${acc.id}|msg-cancel`,
      accountId: acc.id,
      threadId: `${acc.id}|thread-cancel`,
      remoteId: 'msg-cancel',
      from: { name: 'Org', email: 'org@example.com' },
      to: [{ name: 'Me', email: acc.email }],
      cc: [],
      bcc: [],
      subject: 'Cancelled: Cancelled Sync',
      snippet: 'Cancelled',
      bodyText: 'Cancelled',
      bodyHtml: '<p>Cancelled</p>',
      date: Date.now(),
      isRead: false,
      isStarred: false,
      isDraft: false,
      isSent: false,
      folderRole: 'inbox',
      labels: [],
      category: 'people',
      hasAttachments: false,
      attachments: [],
      trackersBlocked: 0,
      senderVerified: true,
      calendarInvite: inv
    }
    db.upsertMessageAndThread(msg, 'thread-cancel')

    davClientMock.deleteCalendarObject.mockResolvedValueOnce(new Response(null, { status: 204 }))
    const manager = new CalendarManager(db, secrets)
    const res = await manager.removeCancelledInvite(msg.threadId, msg.id)
    expect(res).toEqual({ ok: true })
    expect(davClientMock.deleteCalendarObject).toHaveBeenCalledTimes(1)
    expect(db.getCalendarEventById(evId)).toBeNull()
  })

  it('enforces remote-first Google delete, treats 404/410 as deleted, keeps local/demo offline, and propagates errors via Companion Bridge', async () => {
    const gmailAcc = makeAccount({
      id: 'acc-gmail',
      provider: 'gmail',
      name: 'Personal Gmail',
      email: 'me@gmail.com',
      caldavUrl: undefined
    })
    db.upsertAccount(gmailAcc)
    db.saveSettings({ ...db.getSettings(), googleOAuthClientId: 'cid' })
    const secrets = makeSecrets({
      google_oauth_client_secret: 'csec',
      'gmail_tokens:acc-gmail': 'tok'
    })
    const manager = new CalendarManager(db, secrets)
    const startMs = Date.now() + DAY

    const gEvId = 'acc-gmail|gcal|primary|g-ev-1'
    db.upsertCalendarEvent({
      id: gEvId,
      accountId: gmailAcc.id,
      calendarId: 'primary',
      calendarName: 'Primary',
      remoteId: 'g-ev-1',
      title: 'Google Event',
      startAt: startMs,
      endAt: startMs + 3600_000,
      allDay: false,
      attendees: [],
      status: 'confirmed',
      source: 'google',
      readOnly: false
    })

    // Failing Google delete keeps local row intact and returns { ok: false, error }
    googleDeleteMock.mockRejectedValueOnce(new Error('Google API 503 Service Unavailable'))
    const failRes = await manager.deleteEvent(gEvId)
    expect(failRes.ok).toBe(false)
    expect(failRes.error).toContain('503')
    expect(db.getCalendarEventById(gEvId)).not.toBeNull()

    // Companion Bridge /calendar/delete propagates the remote failure with status 500 and keeps local row
    const bridge = new CompanionBridge(db, secrets, {} as never, () => undefined, manager)
    ;(bridge as unknown as { isSharedAccount: (id: string) => boolean }).isSharedAccount = () => true
    googleDeleteMock.mockRejectedValueOnce(new Error('Network offline'))
    const bridgeRes = await (
      bridge as unknown as {
        route: (path: string, body: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>
      }
    ).route('/calendar/delete', { eventId: gEvId, accountId: gmailAcc.id })
    expect(bridgeRes.status).toBe(500)
    expect(bridgeRes.body).toEqual({ ok: false, error: 'Network offline' })
    expect(db.getCalendarEventById(gEvId)).not.toBeNull()

    // Google 410 Gone is treated as already deleted
    googleDeleteMock.mockRejectedValueOnce({ code: 410, message: 'Resource has been deleted' })
    const goneRes = await manager.deleteEvent(gEvId)
    expect(goneRes).toEqual({ ok: true })
    expect(db.getCalendarEventById(gEvId)).toBeNull()

    // Local event deletes without any network calls
    const localEvId = 'acc-gmail|local|primary|local-1'
    db.upsertCalendarEvent({
      id: localEvId,
      accountId: gmailAcc.id,
      calendarId: 'primary',
      calendarName: 'Local',
      remoteId: localEvId,
      title: 'Local Event',
      startAt: startMs,
      endAt: startMs + 3600_000,
      allDay: false,
      attendees: [],
      status: 'confirmed',
      source: 'local',
      readOnly: false
    })
    googleDeleteMock.mockClear()
    const localRes = await manager.deleteEvent(localEvId)
    expect(localRes).toEqual({ ok: true })
    expect(googleDeleteMock).not.toHaveBeenCalled()
    expect(db.getCalendarEventById(localEvId)).toBeNull()
  })
})

describe('Desktop calendar sync error surfacing and persistence', () => {
  it('collects per-account Google, Outlook, and ICS errors without overwriting mail sync_error, and clears on recovery', async () => {
    const gmailAcc = makeAccount({
      id: 'acc-g',
      provider: 'gmail',
      name: 'Work Gmail',
      email: 'work@gmail.com',
      caldavUrl: undefined
    })
    const outlookAcc = makeAccount({
      id: 'acc-o',
      provider: 'outlook-local',
      name: 'Classic Outlook',
      email: 'me@corp.com',
      caldavUrl: '\\\\me@corp.com\\Calendar'
    })
    const icsAcc = makeAccount({
      id: 'acc-ics',
      provider: 'imap',
      name: 'Team Feed',
      email: 'feed@example.com',
      caldavUrl: undefined,
      icsFeedUrl: 'https://calendar.example.com/team.ics'
    })
    db.upsertAccount(gmailAcc)
    db.upsertAccount(outlookAcc)
    db.upsertAccount(icsAcc)
    // Set an existing mail sync error to verify calendar sync never overwrites it
    db.updateAccountSyncState(gmailAcc.id, 'error', 'IMAP/Mail quota exceeded')
    db.saveSettings({ ...db.getSettings(), googleOAuthClientId: 'cid' })

    const secrets = makeSecrets({
      google_oauth_client_secret: 'csec',
      'gmail_tokens:acc-g': 'tok'
    })

    googleListMock.mockRejectedValueOnce(new Error('Invalid Credentials (401)'))
    importOutlookCalendarMock.mockResolvedValueOnce({ ok: false, imported: 0, error: 'Outlook not running' })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Not Found', { status: 404 }))
    )

    const manager = new CalendarManager(db, secrets)
    const res = await manager.syncAllCalendars()

    expect(res.synced).toBe(0)
    expect(res.errors).toHaveLength(3)
    expect(res.error).toContain('3 calendar sync errors')
    expect(res.errors.map((e) => e.accountId).sort()).toEqual(['acc-g', 'acc-ics', 'acc-o'])

    const gStored = db.getAccount(gmailAcc.id)!
    expect(gStored.calendarSyncError).toContain('Invalid Credentials (401)')
    expect(gStored.syncError).toBe('IMAP/Mail quota exceeded')

    expect(db.getAccount(outlookAcc.id)?.calendarSyncError).toBe('Outlook not running')
    expect(db.getAccount(icsAcc.id)?.calendarSyncError).toContain('HTTP 404')

    // Subsequent successful sync clears calendar_sync_error and sets lastCalendarSyncAt
    googleListMock
      .mockResolvedValueOnce({ data: { nextSyncToken: 'tok-recovered' } })
      .mockResolvedValueOnce({ data: { items: [], summary: 'Primary' } })
    importOutlookCalendarMock.mockResolvedValueOnce({ ok: true, imported: 2 })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(makeIcs('ics-ok', Date.now() + DAY), { status: 200 }))
    )

    const okRes = await manager.syncAllCalendars()
    expect(okRes.errors).toEqual([])
    expect(okRes.error).toBeUndefined()
    expect(okRes.synced).toBe(3)
    expect(db.getAccount(gmailAcc.id)?.calendarSyncError).toBeUndefined()
    expect(db.getAccount(gmailAcc.id)?.lastCalendarSyncAt).toBeGreaterThan(0)
    expect(db.getAccount(gmailAcc.id)?.syncError).toBe('IMAP/Mail quota exceeded')
  })
})

describe('Mobile calendar sync error surfacing', () => {
  it('reports non-OK HTTP statuses for Google, Microsoft, and ICS without pruning cached events', async () => {
    mobileAccounts = [
      {
        id: 'm-gmail',
        provider: 'gmail',
        name: 'Mobile Gmail',
        email: 'm@gmail.com',
        color: '#ef4444',
        isEnabled: true,
        calendarEnabled: true
      },
      {
        id: 'm-ms',
        provider: 'microsoft',
        name: 'Mobile Outlook',
        email: 'm@outlook.com',
        color: '#0078d4',
        isEnabled: true,
        calendarEnabled: true
      }
    ]
    mobileFeeds = [
      { id: 'm-feed', name: 'Broken Feed', url: 'https://calendar.example.com/broken.ics', color: '#10b981' }
    ]
    mobileSecrets.set(
      'gmail_tokens:m-gmail',
      JSON.stringify({ provider: 'gmail', clientId: 'c', accessToken: 't', expiresAt: Date.now() + 3_600_000 })
    )
    mobileSecrets.set(
      'microsoft_tokens:m-ms',
      JSON.stringify({ provider: 'microsoft', clientId: 'c', accessToken: 't', expiresAt: Date.now() + 3_600_000 })
    )

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('googleapis.com')) return new Response('Unauthorized', { status: 401 })
        return new Response('Server Error', { status: 500 })
      })
    )
    mobileNativeGet.mockResolvedValueOnce({ status: 404, location: null, body: '' })

    const res = await syncMobileCalendars()
    expect(res.synced).toBe(0)
    expect(res.errors).toEqual([
      {
        targetId: 'm-gmail',
        targetName: 'Mobile Gmail',
        source: 'google',
        error: 'Google Calendar sync failed (HTTP 401)'
      },
      {
        targetId: 'm-ms',
        targetName: 'Mobile Outlook',
        source: 'microsoft',
        error: 'Microsoft Calendar sync failed (HTTP 500)'
      },
      {
        targetId: 'm-feed',
        targetName: 'Broken Feed',
        source: 'ics',
        error: 'Calendar feed request failed (HTTP 404)'
      }
    ])
    // Cached events must remain intact when sync fails
    expect(mobilePruneMock).not.toHaveBeenCalled()
    expect(mobileUpsertEventsMock).not.toHaveBeenCalled()
  })
})
