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
  listAccounts: () => accounts,
  listCalendarFeeds: () => feeds,
  upsertCalendarEvents: (rows: unknown[]) => void stored.push(...rows),
  pruneCalendarEvents: (...args: unknown[]) => void pruned.push(args),
  upsertCalendarFeed: () => undefined
}))

let feeds: Array<{ id: string; name: string; url: string; color: string }> = []
let accounts: Array<Record<string, unknown>> = []
const stored: unknown[] = []
const pruned: unknown[][] = []

const { syncMicrosoftAccount } = await import('../apps/mobile/src/sync/graphDelta')
const { syncAllCalendars, isPublicHttpsUrl, parseIcsFeed, resetCalendarSyncStateForTesting } = await import('../apps/mobile/src/sync/calendarSync')
const { getValidOAuthAccessToken, forgetOAuthAccount, clearOAuthTokenCacheForTesting } = await import('../apps/mobile/src/sync/oauthClients')

const icsTime = (at: number): string => new Date(at).toISOString().replace(/[-:]|\.\d+/g, '')
const icsEvent = (uid: string, at: number): string =>
  `BEGIN:VEVENT\r\nUID:${uid}\r\nSUMMARY:Standup\r\nDTSTART:${icsTime(at)}\r\nDTEND:${icsTime(at + 1_800_000)}\r\nEND:VEVENT\r\n`
const ics = `BEGIN:VCALENDAR\r\n${icsEvent('one', Date.now())}END:VCALENDAR\r\n`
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
  clearOAuthTokenCacheForTesting()
  resetCalendarSyncStateForTesting()
  stored.length = 0
  pruned.length = 0
  accounts = []
  feeds = []
  refreshAsync.mockReset()
  // A token that is still valid, so the Graph tests never refresh
  secrets.set('microsoft_tokens:acct', JSON.stringify({ provider: 'microsoft', clientId: 'client', accessToken: 'access-value', expiresAt: Date.now() + 3_600_000 }))
})
afterEach(() => vi.unstubAllGlobals())

describe('Microsoft Graph links', () => {
  const saved = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=old'

  it.each([400, 404, 410])('asks for a fresh start when the server answers %i to the place it stopped at', async (status) => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ...reply('{"error":{"code":"x"}}'), ok: false, status })))
    expect(await syncMicrosoftAccount({ accountId: 'acct', accountEmail: 'me@example.com', deltaLink: saved })).toMatchObject({
      deltaExpired: true,
      deltaLink: null,
      messages: []
    })
  })

  it('keeps its place through any other failure, and reports a mailbox that cannot be read at all', async () => {
    for (const [status, deltaLink] of [[500, saved], [503, saved], [403, saved], [400, undefined], [404, undefined]] as const) {
      vi.stubGlobal('fetch', vi.fn(async () => ({ ...reply('{}'), ok: false, status })))
      await expect(syncMicrosoftAccount({ accountId: 'acct', accountEmail: 'me@example.com', deltaLink }), String(status)).rejects.toThrow()
    }
  })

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
    for (const url of [
      'https://calendar.example.com/feed.ics',
      'https://user@calendar.example.com:8443/feed.ics?x=1',
      'https://93.184.216.34/feed.ics',
      'https://[2606:2800:220:1:248:1893:25c8:1946]/feed.ics',
      'https://[2606:2800::1]/feed.ics',
      'https://[::ffff:93.184.216.34]/feed.ics',
      'https://cal2.example.com/100%25.ics'
    ]) {
      expect(isPublicHttpsUrl(url), url).toBe(true)
    }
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
      'https://metadata.google.internal/feed.ics',
      // Other spellings of the same addresses
      'https://[::ffff:127.0.0.1]/feed.ics',
      'https://[0:0:0:0:0:0:0:1]/feed.ics',
      'https://[::ffff:10.0.0.5]:8443/feed.ics',
      'https://[0::ffff:a9fe:a9fe]/feed.ics',
      'https://[0:0:0:0:0:ffff:192.168.1.1]/feed.ics',
      'https://[::127.0.0.1]/feed.ics',
      'https://[64:ff9b::a00:5]/feed.ics',
      'https://[2002:c0a8:101::]/feed.ics',
      'https://[fe80::1]/feed.ics',
      'https://[::]/feed.ics',
      'https://[nonsense]/feed.ics',
      'https://localhost./feed.ics',
      'https://metadata.google.internal./feed.ics',
      'https://127%2e0%2e0%2e1/feed.ics',
      'https://127.1/feed.ics',
      'https://2130706433/feed.ics',
      'https://0x7f000001/feed.ics',
      'https://0177.0.0.1/feed.ics',
      'https://127.0.0.1./feed.ics'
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
      ['https://calendar.example.com/moved.ics', 5 * 1024 * 1024, 15_000, false],
      ['https://calendar.example.com/large.ics', 5 * 1024 * 1024, 15_000, false]
    ])

    feeds = [{ id: 'feed-ok', name: 'Feed', url: 'https://calendar.example.com/ok.ics', color: '#000000' }]
    expect(await syncAllCalendars()).toEqual({ synced: 1, errors: [] })
  })

  it('keeps the stored events when the answer is not a calendar, such as a sign-in page', async () => {
    feeds = [{ id: 'f', name: 'Feed', url: 'https://calendar.example.com/a.ics', color: '#000000' }]
    const answer = (body: string) => nativeGet.mockReset().mockResolvedValue({ status: 200, location: null, body })
    for (const body of ['', '<html><title>Sign in</title></html>', `<pre>${ics}</pre>`]) {
      answer(body)
      expect((await syncAllCalendars()).errors).toMatchObject([{ targetId: 'f', source: 'ics' }])
    }
    expect(pruned).toEqual([])
    // An empty calendar is still a calendar
    answer('\ufeff\r\nBEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n')
    expect(await syncAllCalendars()).toEqual({ synced: 0, errors: [] })
    expect(pruned).toEqual([['feed:f', 'ics', []]])
  })

  it('lets a feed on the internet send the phone only to servers on the internet', async () => {
    const run = async (privateAddress: boolean) => {
      nativeGet.mockReset().mockImplementation(async (url: string) =>
        url.includes('moved')
          ? { status: 302, location: 'https://intranet.example.com/feed.ics', body: '', privateAddress }
          : { status: 200, location: null, body: ics, privateAddress }
      )
      feeds = [{ id: 'f', name: 'Feed', url: 'https://calendar.example.com/moved.ics', color: '#000000' }]
      await syncAllCalendars()
      return nativeGet.mock.calls.map((call) => call[3])
    }
    expect(await run(false)).toEqual([false, true])
    expect(await run(true)).toEqual([false, false])
  })

  it('keeps a bounded number of events, the ones near today', () => {
    const now = Date.now()
    const day = 86_400_000
    const wanted = Array.from({ length: 50 }, (_, i) => icsEvent(`near-${i}`, now + i * day))
    const old = Array.from({ length: 5000 }, (_, i) => icsEvent(`old-${i}`, now - (200 + i) * day))
    const rows = parseIcsFeed(old.join('') + wanted.join('') + icsEvent('far', now + 900 * day), 'f', 'Feed')
    expect(rows.map((r) => r.remoteId)).toEqual(wanted.map((_, i) => `near-${i}`))

    const flood = icsEvent('x', now).repeat(20_000)
    expect(parseIcsFeed(flood, 'f', 'Feed')).toHaveLength(2000)

    const [long] = parseIcsFeed(icsEvent('l', now).replace('Standup', 'S'.repeat(100_000)), 'f', 'Feed')
    expect(long.title).toHaveLength(500)
  })
})

describe('Google and Microsoft calendars', () => {
  const day = 86_400_000
  const google = (id: number) => ({ id: `g${id}`, summary: 'Daily', start: { dateTime: new Date(Date.now() + day).toISOString() } })
  const microsoft = (id: number) => ({ id: `m${id}`, subject: 'Daily', start: { dateTime: '2026-12-01T10:00:00' } })

  it('reads every page before removing what is missing from the list', async () => {
    secrets.set('gmail_tokens:g', JSON.stringify({ provider: 'gmail', clientId: 'c', accessToken: 'a', expiresAt: Date.now() + 3_600_000 }))
    secrets.set('microsoft_tokens:m', JSON.stringify({ provider: 'microsoft', clientId: 'c', accessToken: 'a', expiresAt: Date.now() + 3_600_000 }))
    accounts = [
      { id: 'g', provider: 'gmail', name: 'G', isEnabled: true },
      { id: 'm', provider: 'microsoft', name: 'M', email: 'm@example.com', isEnabled: true }
    ]
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = String(input)
      const n = Number(/(?:pageToken|skip)=(\d+)/.exec(url)?.[1] ?? 0)
      return url.includes('googleapis')
        ? reply(JSON.stringify({ items: [google(n)], ...(n < 2 ? { nextPageToken: String(n + 1) } : {}) }))
        : reply(JSON.stringify({ value: [microsoft(n)], '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/calendarView?skip=${n + 1}` }))
    }))
    expect((await syncAllCalendars()).errors).toEqual([])
    const ids = stored.map((row) => (row as { remoteId: string }).remoteId)
    expect(ids.filter((id) => id.startsWith('g'))).toEqual(['g0', 'g1', 'g2'])
    expect(ids.filter((id) => id.startsWith('m'))).toHaveLength(10)
    // Google's list ended, so its missing events are gone; Microsoft's did not, so nothing may be removed
    expect(pruned.map((args) => args[0])).toEqual(['g'])
  })

  it('never sends the Microsoft sign-in to a next page elsewhere', async () => {
    accounts = [{ id: 'acct', provider: 'microsoft', name: 'M', email: 'm@example.com', isEnabled: true }]
    const fetchMock = vi.fn(async () => reply('{"value":[],"@odata.nextLink":"https://example.invalid/next"}'))
    vi.stubGlobal('fetch', fetchMock)
    expect((await syncAllCalendars()).errors).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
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
