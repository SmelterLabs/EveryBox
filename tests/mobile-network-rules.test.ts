import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const secrets = new Map<string, string>()
const refreshAsync = vi.fn()
const nativeGet = vi.fn()

vi.mock('expo-auth-session', () => ({ refreshAsync: (...args: unknown[]) => refreshAsync(...args) }))
vi.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: () => undefined }))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  getSecret: async (key: string) => secrets.get(key) ?? null,
  setSecret: async (key: string, value: string) => void secrets.set(key, value),
  deleteSecret: async (key: string) => secrets.delete(key),
  httpsGetWithoutRedirects: (...args: unknown[]) => nativeGet(...args)
}))
vi.mock('../apps/mobile/src/db/mobileDatabase', () => ({
  listAccounts: () => [],
  listCalendarFeeds: () => feeds,
  upsertCalendarEvents: (rows: unknown[]) => void stored.push(...rows),
  pruneCalendarEvents: () => undefined,
  upsertCalendarFeed: () => undefined
}))

let feeds: Array<{ id: string; name: string; url: string; color: string }> = []
const stored: unknown[] = []

const { syncMicrosoftAccount } = await import('../apps/mobile/src/sync/graphDelta')
const { syncAllCalendars, isPublicHttpsUrl } = await import('../apps/mobile/src/sync/calendarSync')
const { getValidOAuthAccessToken, forgetOAuthAccount } = await import('../apps/mobile/src/sync/oauthClients')

const ics = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:one\r\nSUMMARY:Standup\r\nDTSTART:20261201T150000Z\r\nDTEND:20261201T153000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n'
const reply = (body: string, extra: { url?: string; length?: number } = {}) => ({
  ok: true,
  status: 200,
  url: extra.url ?? '',
  headers: new Headers(extra.length === undefined ? {} : { 'content-length': String(extra.length) }),
  text: async () => body,
  json: async () => JSON.parse(body)
})

beforeEach(() => {
  secrets.clear()
  stored.length = 0
  refreshAsync.mockReset()
  // A token that is still valid, so the Graph tests never refresh
  secrets.set('microsoft_tokens:acct', JSON.stringify({ provider: 'microsoft', clientId: 'client', accessToken: 'access-value', expiresAt: Date.now() + 3_600_000 }))
})
afterEach(() => vi.unstubAllGlobals())

describe('Microsoft Graph links', () => {
  it('sends the token only to https://graph.microsoft.com', async () => {
    const fetchMock = vi.fn(async () => reply('{"value":[]}'))
    vi.stubGlobal('fetch', fetchMock)
    for (const deltaLink of [
      'https://graph.microsoft.com.example.invalid/v1.0/me/delta',
      'http://graph.microsoft.com/v1.0/me/delta',
      'https://example.invalid/?https://graph.microsoft.com/',
      'https://graph.microsoft.com@example.invalid/v1.0/me/delta'
    ]) {
      await expect(syncMicrosoftAccount({ accountId: 'acct', accountEmail: 'me@example.com', deltaLink })).rejects.toThrow()
    }
    expect(fetchMock).not.toHaveBeenCalled()

    await syncMicrosoftAccount({ accountId: 'acct', accountEmail: 'me@example.com', deltaLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=abc' })
    await syncMicrosoftAccount({ accountId: 'acct', accountEmail: 'me@example.com' })
    expect(fetchMock.mock.calls.map((call) => String((call as unknown[])[0]).slice(0, 34))).toEqual([
      'https://graph.microsoft.com/v1.0/m',
      'https://graph.microsoft.com/v1.0/m'
    ])
  })
})

describe('calendar feed addresses', () => {
  it('accepts public https addresses only', () => {
    expect(isPublicHttpsUrl('https://calendar.example.com/feed.ics')).toBe(true)
    for (const url of [
      'http://calendar.example.com/feed.ics',
      'https://localhost/feed.ics',
      'https://127.0.0.1/feed.ics',
      'https://10.0.0.5/feed.ics',
      'https://192.168.1.10:8443/feed.ics',
      'https://172.20.1.1/feed.ics',
      'https://169.254.169.254/latest',
      'https://[::1]/feed.ics',
      'https://[fd00::1]/feed.ics',
      'https://[::ffff:7f00:1]/feed.ics',
      'https://calendar.example.com@127.0.0.1/feed.ics',
      'https://127.0.0.1\\@calendar.example.com/feed.ics',
      'https://metadata.google.internal/feed.ics'
    ]) {
      expect(isPublicHttpsUrl(url), url).toBe(false)
    }
  })

  it('skips refused addresses, refused redirect targets and oversized bodies', async () => {
    // The native GET refuses a body over the cap or past the time limit by failing
    nativeGet.mockReset().mockImplementation(async (url: string) => {
      if (url.includes('moved')) return { status: 302, location: 'https://10.0.0.5/feed.ics', body: '' }
      if (url.includes('large')) throw new Error('The response is larger than 5242880 bytes.')
      return { status: 200, location: null, body: ics }
    })
    feeds = ['http://calendar.example.com/a.ics', 'https://192.168.1.10/b.ics', 'https://calendar.example.com/moved.ics', 'https://calendar.example.com/large.ics']
      .map((url, i) => ({ id: `feed-${i}`, name: 'Feed', url, color: '#000000' }))
    const badRes = await syncAllCalendars()
    expect(badRes.synced).toBe(0)
    expect(badRes.errors.length).toBe(4)
    expect(nativeGet.mock.calls).toEqual([
      ['https://calendar.example.com/moved.ics', 5 * 1024 * 1024, 15_000],
      ['https://calendar.example.com/large.ics', 5 * 1024 * 1024, 15_000]
    ])

    feeds = [{ id: 'feed-ok', name: 'Feed', url: 'https://calendar.example.com/ok.ics', color: '#000000' }]
    expect(await syncAllCalendars()).toEqual({ synced: 1, errors: [] })
  })
})

describe('OAuth tokens', () => {
  it('refreshes once when several syncs ask for an expired token at the same time', async () => {
    secrets.set('microsoft_tokens:acct', JSON.stringify({ provider: 'microsoft', clientId: 'client', accessToken: 'old', refreshToken: 'refresh-one', expiresAt: 0 }))
    refreshAsync.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      return { accessToken: 'new', refreshToken: 'refresh-two', expiresIn: 3600 }
    })
    const tokens = await Promise.all([1, 2, 3].map(() => getValidOAuthAccessToken('microsoft', 'acct')))
    expect(tokens).toEqual(['new', 'new', 'new'])
    expect(refreshAsync).toHaveBeenCalledTimes(1)
    expect(JSON.parse(secrets.get('microsoft_tokens:acct')!).refreshToken).toBe('refresh-two')
  })

  it('revokes the Google grant and deletes stored tokens when an account is removed', async () => {
    secrets.set('gmail_tokens:acct', JSON.stringify({ provider: 'gmail', clientId: 'client', accessToken: 'a', refreshToken: 'refresh-google', expiresAt: 0 }))
    const fetchMock = vi.fn(async () => reply(''))
    vi.stubGlobal('fetch', fetchMock)
    await forgetOAuthAccount('acct')
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://oauth2.googleapis.com/revoke')
    expect(String(init.body)).toBe('token=refresh-google')
    expect(secrets.has('gmail_tokens:acct')).toBe(false)
    expect(secrets.has('microsoft_tokens:acct')).toBe(false)

    // Offline removal still deletes the local copy
    secrets.set('gmail_tokens:acct', JSON.stringify({ provider: 'gmail', clientId: 'client', accessToken: 'a', refreshToken: 'refresh-google', expiresAt: 0 }))
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    await forgetOAuthAccount('acct')
    expect(secrets.has('gmail_tokens:acct')).toBe(false)
  })
})
