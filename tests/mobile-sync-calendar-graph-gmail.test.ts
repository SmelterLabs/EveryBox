import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const secrets = vi.hoisted(() => new Map<string, string>())
const getSecretSpy = vi.hoisted(() => vi.fn(async (key: string) => secrets.get(key) ?? null))
const kv = vi.hoisted(() => new Map<string, string>())
const nativeGet = vi.hoisted(() => vi.fn())
const upsertedEvents = vi.hoisted(() => [] as Array<Record<string, unknown>>)
const deletedEventIds = vi.hoisted(() => [] as string[])
const prunedEvents = vi.hoisted(() => [] as unknown[][])
const mockAccounts = vi.hoisted(() => [] as Array<Record<string, unknown>>)
const mockFeeds = vi.hoisted(() => [] as Array<{ id: string; name: string; url: string; color: string }>)
const pendingQueue = vi.hoisted(() => [] as Array<Record<string, unknown>>)
const completedIds = vi.hoisted(() => [] as string[])
const failedPermanentIds = vi.hoisted(() => [] as Array<{ id: string; err: string }>)
const upsertedFeeds = vi.hoisted(() => [] as Array<Record<string, unknown>>)
const retriedIds = vi.hoisted(() => [] as Array<{ id: string; err: string; throttleMs?: number }>)
const updatedByRemote = vi.hoisted(() => [] as Array<Record<string, unknown>>)

vi.mock('expo-auth-session', () => ({ refreshAsync: vi.fn() }))
vi.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: () => undefined }))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  getSecret: (...args: [string]) => getSecretSpy(...args),
  setSecret: async (k: string, v: string) => {
    secrets.set(k, v)
    return true
  },
  deleteSecret: async (k: string) => secrets.delete(k),
  httpsGetWithoutRedirects: (...args: unknown[]) => nativeGet(...args),
  showMailNotification: vi.fn(async () => true),
  syncImapAccount: vi.fn(),
  applyImapMutation: vi.fn(),
  applyImapMutations: vi.fn(),
  sendImapMessage: vi.fn()
}))
vi.mock('../apps/mobile/src/db/mobileDatabase', () => ({
  openMobileDb: async () => undefined,
  getKvSetting: (k: string) => kv.get(k) ?? null,
  setKvSetting: (k: string, v: string) => void kv.set(k, v),
  listAccounts: () => mockAccounts,
  listCalendarFeeds: () => mockFeeds,
  upsertCalendarEvents: (rows: Array<Record<string, unknown>>) => void upsertedEvents.push(...rows),
  deleteCalendarEventById: (id: string) => void deletedEventIds.push(id),
  pruneCalendarEvents: (...args: unknown[]) => void prunedEvents.push(args),
  upsertCalendarFeed: (feed: Record<string, unknown>) => void upsertedFeeds.push(feed),
  listPendingQueueForAccount: (accId: string) => pendingQueue.filter((q) => q.accountId === accId),
  markQueueItemComplete: (id: string) => void completedIds.push(id),
  markQueueItemFailedPermanently: (id: string, err: string) => void failedPermanentIds.push({ id, err }),
  markQueueItemRetry: (id: string, _attempts: number, err: string, opts?: { throttleMs?: number }) => {
    retriedIds.push({ id, err, throttleMs: opts?.throttleMs })
    return false
  },
  updateMessagesByRemoteId: (_accId: string, list: Array<Record<string, unknown>>) => {
    updatedByRemote.push(...list)
    return list.length
  },
  listLocalMessagesByRemoteIds: () => new Map(),
  getMobileDb: () => ({ getAllSync: () => [], runSync: () => undefined, withTransactionSync: (fn: () => void) => fn() }),
  listInboxWithoutSenderVerdict: () => [],
  setSenderVerdicts: () => undefined,
  listKnownImapUidsByFolder: () => ({}),
  listKnownMessageKeysForAccount: () => [],
  updateImapMessageFlags: () => 0,
  reconcileInboxThreads: () => 0,
  reconcileFolderThreads: () => 0,
  replaceFoldersForAccount: () => false,
  getActiveMutationGuard: () => null,
  pruneExpiredMutationGuards: () => undefined,
  updateAccountSyncMeta: () => undefined,
  upsertSyncedThreadsAndMessages: () => undefined,
  deleteMessagesByRemoteIds: () => 0,
  deleteThreadsLocally: () => undefined,
  loadThreadMessages: () => [],
  getMessageRemoteRef: () => null,
  setDesktopProvider: () => undefined
}))
vi.mock('../apps/mobile/src/data/attachmentFiles', () => ({
  discardPickedFiles: vi.fn(),
  readFileBase64: vi.fn(async () => ''),
  readFileChunkBase64: vi.fn(async () => '')
}))
vi.mock('../apps/mobile/src/sync/companionClient', () => ({
  applyCompanionMutation: vi.fn(),
  fetchCompanionFolderThreads: vi.fn(),
  moveCompanionThreads: vi.fn(),
  sendCompanionMessageWithExtras: vi.fn(),
  uploadCompanionAttachmentChunk: vi.fn(),
  COMPANION_FILE_CHUNK_BYTES: 256 * 1024,
  searchCompanionMail: vi.fn(),
  syncCompanionAccount: vi.fn()
}))

const {
  clearOAuthTokenCacheForTesting,
  forgetOAuthAccount,
  getValidOAuthAccessToken,
  invalidateOAuthAccessToken
} = await import('../apps/mobile/src/sync/oauthClients')
const { resetCalendarSyncStateForTesting, syncAllCalendars } = await import(
  '../apps/mobile/src/sync/calendarSync'
)
const { fetchMicrosoftSenderHeaders, syncMicrosoftAccount } = await import(
  '../apps/mobile/src/sync/graphDelta'
)
const { syncGmailAccount } = await import('../apps/mobile/src/sync/gmailRest')
const { flushAccountQueue } = await import('../apps/mobile/src/sync/syncCoordinator')

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

const icsSample = (summary: string) => {
  const start = new Date(Date.now() + 86_400_000).toISOString().replace(/[-:]|\.\d+/g, '')
  const end = new Date(Date.now() + 90_000_000).toISOString().replace(/[-:]|\.\d+/g, '')
  return `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:ics-1\r\nSUMMARY:${summary}\r\nDTSTART:${start}\r\nDTEND:${end}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`
}

beforeEach(() => {
  secrets.clear()
  getSecretSpy.mockClear()
  kv.clear()
  nativeGet.mockReset()
  upsertedEvents.length = 0
  upsertedFeeds.length = 0
  deletedEventIds.length = 0
  prunedEvents.length = 0
  mockAccounts.length = 0
  mockFeeds.length = 0
  pendingQueue.length = 0
  completedIds.length = 0
  failedPermanentIds.length = 0
  retriedIds.length = 0
  updatedByRemote.length = 0
  clearOAuthTokenCacheForTesting()
  resetCalendarSyncStateForTesting()

  const future = Date.now() + 3_600_000
  secrets.set(
    'gmail_tokens:g1',
    JSON.stringify({ provider: 'gmail', clientId: 'cid', accessToken: 'g-tok', expiresAt: future })
  )
  secrets.set(
    'microsoft_tokens:m1',
    JSON.stringify({ provider: 'microsoft', clientId: 'cid', accessToken: 'm-tok', expiresAt: future })
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('Parallel incremental Calendar sync (Google syncToken, MS delta, ICS ETag/304, 410 reset, day shift)', () => {
  it('runs Google, Microsoft, and ICS syncs concurrently and persists cursors for zero-write incremental syncs + 304', async () => {
    mockAccounts.push(
      { id: 'g1', provider: 'gmail', name: 'G', email: 'g@example.com', isEnabled: true },
      { id: 'm1', provider: 'microsoft', name: 'M', email: 'm@example.com', isEnabled: true }
    )
    mockFeeds.push({ id: 'ics1', name: 'Team', url: 'https://cal.example.com/team.ics', color: '#3B82F6' })

    let inFlight = 0
    let maxInFlight = 0
    const seenUrls: string[] = []
    let pass = 1

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input)
        const headers = new Headers(init?.headers)
        seenUrls.push(url)
        inFlight++
        if (inFlight > maxInFlight) maxInFlight = inFlight
        await new Promise((r) => setTimeout(r, 25))
        inFlight--

        if (url.includes('googleapis.com')) {
          if (pass === 1) {
            // Google Calendar v3 omits nextSyncToken if orderBy=startTime is passed
            expect(url).not.toContain('orderBy=')
            return jsonResp({
              items: [{ id: 'ge1', summary: 'G Meet', start: { dateTime: '2027-01-10T10:00:00Z' } }],
              nextSyncToken: 'g-sync-tok-1'
            })
          }
          // Incremental pass 2: empty delta
          expect(url).toContain('syncToken=g-sync-tok-1')
          expect(url).not.toContain('timeMin=')
          return jsonResp({ items: [], nextSyncToken: 'g-sync-tok-2' })
        }

        // Microsoft calendarView/delta uses Prefer: odata.maxpagesize (no unsupported $select/$top)
        // and resolves recurring occurrences from their seriesMaster
        expect(headers.get('Prefer')).toBe('odata.maxpagesize=250')
        if (pass === 1) {
          expect(url).toContain('/me/calendarView/delta?')
          expect(url).not.toContain('$select=')
          expect(url).not.toContain('$top=')
          return jsonResp({
            value: [
              {
                id: 'master-1',
                type: 'seriesMaster',
                subject: 'Weekly Standup',
                bodyPreview: 'Team status',
                location: { displayName: 'Room 4' },
                onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/standup' },
                attendees: [{ emailAddress: { name: 'Pat', address: 'pat@example.com' } }]
              },
              {
                id: 'occ-1',
                type: 'occurrence',
                seriesMasterId: 'master-1',
                start: { dateTime: '2027-01-10T11:00:00Z' },
                end: { dateTime: '2027-01-10T11:30:00Z' }
              }
            ],
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=ms-tok-1'
          })
        }
        expect(url).toBe('https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=ms-tok-1')
        return jsonResp({
          value: [],
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=ms-tok-2'
        })
      })
    )

    nativeGet.mockImplementation(async (_url: string, _max: number, _to: number, _pub: boolean, cond?: { ifNoneMatch?: string }) => {
      inFlight++
      if (inFlight > maxInFlight) maxInFlight = inFlight
      await new Promise((r) => setTimeout(r, 25))
      inFlight--
      if (pass === 1) {
        return { status: 200, location: null, body: icsSample('ICS Meet'), etag: '"v1"', lastModified: 'Mon, 01 Jan 2027 00:00:00 GMT' }
      }
      expect(cond?.ifNoneMatch).toBe('"v1"')
      return { status: 304, location: null, body: '', etag: '"v1"' }
    })

    // Pass 1: full sync across all 3 sources concurrently; occurrence inherits seriesMaster subject & location
    const r1 = await syncAllCalendars()
    expect(r1).toEqual({ synced: 3, errors: [] })
    expect(maxInFlight).toBe(3)
    expect(upsertedEvents).toHaveLength(3)
    const msOcc = upsertedEvents.find((e) => e.id === 'mscal|m1|occ-1')
    expect(msOcc).toMatchObject({
      title: 'Weekly Standup',
      description: 'Team status',
      location: 'Room 4',
      meetingUrl: 'https://teams.microsoft.com/l/meetup-join/standup'
    })
    // seriesMaster template itself is not stored as an event row
    expect(upsertedEvents.find((e) => e.id === 'mscal|m1|master-1')).toBeUndefined()

    // Pass 2: incremental Google + Microsoft delta + ICS 304 -> 0 event writes, but ICS lastSyncAt refreshed!
    pass = 2
    upsertedEvents.length = 0
    upsertedFeeds.length = 0
    prunedEvents.length = 0
    const r2 = await syncAllCalendars()
    expect(r2).toEqual({ synced: 0, errors: [] })
    expect(upsertedEvents).toHaveLength(0)
    expect(prunedEvents).toHaveLength(0)
    expect(upsertedFeeds).toHaveLength(1)
    expect(typeof upsertedFeeds[0].lastSyncAt).toBe('number')

    // Pass 3: simulate UTC day rollover for ICS cursor -> drops validators & bodySha256 and re-parses rolling window!
    kv.set(
      'calSync:ics:ics1',
      JSON.stringify({ url: 'https://cal.example.com/team.ics', windowDay: '2020-01-01', etag: '"v1"', bodySha256: 'stale' })
    )
    let pass3Cond: unknown = 'not-called'
    nativeGet.mockImplementationOnce(async (_url: string, _max: number, _to: number, _pub: boolean, cond?: unknown) => {
      pass3Cond = cond
      return { status: 200, location: null, body: icsSample('ICS Rolled Over'), etag: '"v1"' }
    })
    const r3 = await syncAllCalendars()
    expect(pass3Cond).toBeUndefined()
    expect(r3.synced).toBe(1)
    expect(upsertedEvents.map((e) => e.title)).toEqual(['ICS Rolled Over'])
  })

  it('automatically resets and falls back to full sync on HTTP 410 and when the anchored rolling window shifts by a day', async () => {
    mockAccounts.push(
      { id: 'g1', provider: 'gmail', name: 'G', email: 'g@example.com', isEnabled: true },
      { id: 'm1', provider: 'microsoft', name: 'M', email: 'm@example.com', isEnabled: true }
    )
    const today = new Date().toISOString().slice(0, 10)
    kv.set('calSync:google:g1', JSON.stringify({ syncToken: 'expired-g', windowDay: today }))
    kv.set(
      'calSync:microsoft:m1',
      JSON.stringify({
        deltaLink: 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=expired-m',
        windowDay: today
      })
    )

    const seen: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input)
        seen.push(url)
        if (url.includes('syncToken=expired-g') || url.includes('deltatoken=expired-m')) {
          return jsonResp({ error: 'gone' }, 410)
        }
        if (url.includes('googleapis.com')) {
          return jsonResp({
            items: [{ id: 'ge-fresh', summary: 'Fresh G', start: { dateTime: '2027-01-10T10:00:00Z' } }],
            nextSyncToken: 'g-fresh-tok'
          })
        }
        return jsonResp({
          value: [{ id: 'me-fresh', subject: 'Fresh M', start: { dateTime: '2027-01-10T11:00:00Z' } }],
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=m-fresh-tok'
        })
      })
    )

    const res = await syncAllCalendars()
    expect(res).toEqual({ synced: 2, errors: [] })
    expect(seen.some((u) => u.includes('syncToken=expired-g'))).toBe(true)
    expect(seen.some((u) => u.includes('timeMin='))).toBe(true)
    expect(seen.some((u) => u.includes('deltatoken=expired-m'))).toBe(true)
    expect(seen.some((u) => u.includes('startDateTime='))).toBe(true)

    // Window day shift (stored cursor from yesterday) triggers fresh full sync without attempting stale token
    kv.set('calSync:google:g1', JSON.stringify({ syncToken: 'yesterday-g', windowDay: '2020-01-01' }))
    kv.set(
      'calSync:microsoft:m1',
      JSON.stringify({
        deltaLink: 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=yesterday-m',
        windowDay: '2020-01-01'
      })
    )
    seen.length = 0
    await syncAllCalendars()
    expect(seen.some((u) => u.includes('yesterday-g'))).toBe(false)
    expect(seen.some((u) => u.includes('yesterday-m'))).toBe(false)
    expect(seen.some((u) => u.includes('timeMin='))).toBe(true)
    expect(seen.some((u) => u.includes('startDateTime='))).toBe(true)
  })

  it('skips ICS parse and SQLite writes when server returns 200 with unchanged body SHA-256', async () => {
    mockFeeds.push({ id: 'ics2', name: 'NoETag', url: 'https://cal.example.com/static.ics', color: '#3B82F6' })
    const body = icsSample('Static Event')
    nativeGet.mockResolvedValue({ status: 200, location: null, body })

    expect(await syncAllCalendars()).toEqual({ synced: 1, errors: [] })
    upsertedEvents.length = 0
    prunedEvents.length = 0
    expect(await syncAllCalendars()).toEqual({ synced: 0, errors: [] })
    expect(upsertedEvents).toHaveLength(0)
    expect(prunedEvents).toHaveLength(0)
  })
})

describe('Microsoft Graph $batch bulk mutations, $top=200 + inline headers, and OAuth token cache', () => {
  it('coalesces 40 bulk Microsoft thread mutations into 2 /$batch POSTs, preserves per-thread order, and handles partial 404/429 individually', async () => {
    mockAccounts.push({
      id: 'm1',
      provider: 'microsoft',
      name: 'Outlook',
      email: 'me@example.com',
      isEnabled: true
    })
    // 40 distinct threads archived, plus a 2nd mutation on thread-0 ('trash' after 'archive') that must run in wave 2
    for (let i = 0; i < 40; i++) {
      pendingQueue.push({
        id: `q-${i}`,
        accountId: 'm1',
        entityType: 'thread',
        entityId: `m1::t-${i}`,
        action: 'archive',
        payloadJson: JSON.stringify({ threadId: `m1::t-${i}`, targets: [{ remoteId: `msg-${i}` }] }),
        status: 'pending',
        attempts: 0,
        nextRetryAt: 0,
        createdAt: i
      })
    }
    pendingQueue.push({
      id: 'q-wave2-t0',
      accountId: 'm1',
      entityType: 'thread',
      entityId: 'm1::t-0',
      action: 'trash',
      payloadJson: JSON.stringify({ threadId: 'm1::t-0', targets: [{ remoteId: 'msg-0' }] }),
      status: 'pending',
      attempts: 0,
      nextRetryAt: 0,
      createdAt: 99
    })

    const batches: Array<Array<{ id: string; method: string; url: string; body?: Record<string, unknown> }>> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        expect(String(input)).toBe('https://graph.microsoft.com/v1.0/$batch')
        const parsed = JSON.parse(String(init?.body)) as {
          requests: Array<{ id: string; method: string; url: string; body?: Record<string, unknown> }>
        }
        batches.push(parsed.requests)
        return jsonResp({
          responses: parsed.requests.map((r) => {
            if (r.url.includes('msg-5')) return { id: r.id, status: 404, body: { error: { message: 'Not found' } } }
            if (r.url.includes('msg-6'))
              return { id: r.id, status: 429, headers: { 'Retry-After': '10' }, body: { error: { message: 'Throttled' } } }
            return { id: r.id, status: 200, body: {} }
          })
        })
      })
    )

    const res = await flushAccountQueue('m1')

    // Wave 1: 40 distinct threads -> 2 $batch POSTs of 20 (using Graph's documented all-serial dependsOn chain); Wave 2: 1 $batch POST for t-0 trash
    expect(batches.map((b) => b.length)).toEqual([20, 20, 1])
    // Verify Graph-supported all-serial dependsOn chain (0 has none, n depends strictly on n-1)
    expect((batches[0][0] as { dependsOn?: string[] }).dependsOn).toBeUndefined()
    for (let i = 1; i < 20; i++) {
      expect((batches[0][i] as { dependsOn?: string[] }).dependsOn).toEqual([String(i - 1)])
    }
    expect(batches[2][0].body).toEqual({ destinationId: 'deleteditems' })

    // 38 of 40 wave-1 + 1 wave-2 = 39 flushed; msg-5 permanently failed (404); msg-6 throttled (429) with Retry-After=10s
    expect(res.flushed).toBe(39)
    expect(completedIds).toHaveLength(39)
    expect(failedPermanentIds.map((x) => x.id)).toEqual(['q-5'])
    expect(retriedIds).toEqual([expect.objectContaining({ id: 'q-6', throttleMs: 10_000 })])
  })

  it('automatically re-runs 424 Failed Dependency items when an earlier item in a serial $batch returns 404', async () => {
    mockAccounts.push({ id: 'm1', provider: 'microsoft', name: 'M', email: 'm@example.com', isEnabled: true })
    for (let i = 0; i < 6; i++) {
      pendingQueue.push({
        id: `q-dep-${i}`,
        accountId: 'm1',
        entityId: `m1::t-${i}`,
        action: 'read',
        attempts: 0,
        payloadJson: JSON.stringify({ targets: [{ remoteId: `msg-${i}` }] })
      })
    }

    const batchSizes: number[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init?: RequestInit) => {
        const { requests } = JSON.parse(String(init?.body)) as {
          requests: Array<{ id: string; url: string; dependsOn?: string[] }>
        }
        batchSizes.push(requests.length)
        let failed = false
        return jsonResp({
          responses: requests.map((r) => {
            if (failed) return { id: r.id, status: 424, body: { error: { code: 'FailedDependency' } } }
            if (r.url.includes('msg-2')) {
              failed = true
              return { id: r.id, status: 404, body: { error: { message: 'Not found' } } }
            }
            return { id: r.id, status: 200, body: {} }
          })
        })
      })
    )

    const res = await flushAccountQueue('m1')
    // First POST had 6 items (msg-0,1 ok; msg-2 404; msg-3,4,5 424); follow-up POST cleanly re-ran the 3 424 items
    expect(batchSizes).toEqual([6, 3])
    expect(res.flushed).toBe(5)
    expect(failedPermanentIds.map((x) => x.id)).toEqual(['q-dep-2'])
    expect(completedIds.sort()).toEqual(['q-dep-0', 'q-dep-1', 'q-dep-3', 'q-dep-4', 'q-dep-5'])
  })

  it('requests $top=200, Prefer: odata.maxpagesize=200, inline internetMessageHeaders, and batches 20 headers per /$batch', async () => {
    const calls: Array<{ url: string; prefer: string | null }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input)
        const headers = new Headers(init?.headers)
        calls.push({ url, prefer: headers.get('Prefer') })
        if (url.includes('/$batch')) {
          const { requests } = JSON.parse(String(init?.body)) as { requests: Array<{ id: string }> }
          expect(requests).toHaveLength(20)
          return jsonResp({
            responses: requests.map((r) => ({ id: r.id, status: 200, body: { internetMessageHeaders: [] } }))
          })
        }
        return jsonResp({
          value: [
            {
              id: 'm-inline',
              conversationId: 'c-1',
              subject: 'Inline auth',
              bodyPreview: 'hi',
              from: { emailAddress: { name: 'Dana', address: 'dana@example.com' } },
              receivedDateTime: '2027-01-10T10:00:00Z',
              internetMessageHeaders: [
                { name: 'Received', value: 'from a by b' },
                { name: 'Authentication-Results', value: 'spf=pass; dmarc=pass action=none header.from=example.com; compauth=pass' }
              ]
            }
          ],
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=d1'
        })
      })
    )

    const delta = await syncMicrosoftAccount({ accountId: 'm1', accountEmail: 'me@example.com' })
    expect(calls[0].url).toContain('$top=200')
    expect(calls[0].url).toContain('internetMessageHeaders')
    expect(calls[0].prefer).toBe('odata.maxpagesize=200')
    expect(delta.messages[0].senderVerified).toBe(true)

    const ids = Array.from({ length: 20 }, (_, i) => `id-${i}`)
    const headerMap = await fetchMicrosoftSenderHeaders('m1', ids)
    expect(headerMap.size).toBe(20)
  })

  it('caches OAuth access token in memory and invalidates on 401 and sign-out', async () => {
    expect(await getValidOAuthAccessToken('microsoft', 'm1')).toBe('m-tok')
    expect(await getValidOAuthAccessToken('microsoft', 'm1')).toBe('m-tok')
    // Second call served from memory cache without re-reading Keystore
    expect(getSecretSpy).toHaveBeenCalledTimes(1)

    invalidateOAuthAccessToken('microsoft', 'm1')
    expect(await getValidOAuthAccessToken('microsoft', 'm1')).toBe('m-tok')
    expect(getSecretSpy).toHaveBeenCalledTimes(2)

    await forgetOAuthAccount('m1')
    await expect(getValidOAuthAccessToken('microsoft', 'm1')).rejects.toThrow(/OAuth session expired/)
  })
})

describe('Gmail flag-only delta sync + 35-message cap and cursor preservation', () => {
  it('applies 30 local label/folder updates without fetching format=full and skips /threads on pure flag-only delta', async () => {
    const localMap = new Map<string, { isRead: boolean; isStarred: boolean; folderRole: 'inbox' | 'sent' | 'drafts' | 'archive' | 'trash' | 'junk' | 'custom' }>()
    const labelsRemoved: Array<{ message: { id: string; labelIds: string[] }; labelIds: string[] }> = []
    for (let i = 0; i < 30; i++) {
      const id = `gm-${i}`
      localMap.set(id, { isRead: false, isStarred: false, folderRole: 'inbox' })
      labelsRemoved.push({ message: { id, labelIds: ['INBOX'] }, labelIds: ['UNREAD'] })
    }

    const fetchedPaths: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input)
        fetchedPaths.push(url)
        return jsonResp({
          historyId: '200',
          history: [{ id: '150', labelsRemoved }]
        })
      })
    )

    const res = await syncGmailAccount({
      accountId: 'g1',
      accountEmail: 'me@example.com',
      historyId: '100',
      reconcileInbox: false,
      lookupLocalMessages: (ids) => {
        const m = new Map<string, { isRead: boolean; isStarred: boolean; folderRole: 'inbox' | 'sent' | 'drafts' | 'archive' | 'trash' | 'junk' | 'custom' }>()
        for (const id of ids) {
          const hit = localMap.get(id)
          if (hit) m.set(id, hit)
        }
        return m
      }
    })

    // Exactly 1 HTTP call (/history) — 0 /messages?format=full and 0 /threads?labelIds=INBOX
    expect(fetchedPaths).toHaveLength(1)
    expect(fetchedPaths[0]).toContain('/history?startHistoryId=100')
    expect(res.historyId).toBe('200')
    expect(res.messages).toHaveLength(0)
    expect(res.labelUpdates).toHaveLength(30)
    expect(res.labelUpdates.every((u) => u.isRead === true && u.folderRole === 'inbox')).toBe(true)
  })

  it('fetches unknown IDs, preserves folder precedence, and enforces the 35-message cap + cursor', async () => {
    const localMap = new Map<string, { isRead: boolean; isStarred: boolean; folderRole: 'inbox' | 'sent' | 'drafts' | 'archive' | 'trash' | 'junk' | 'custom' }>([
      ['known-trash', { isRead: false, isStarred: false, folderRole: 'inbox' }],
      ['known-spam', { isRead: true, isStarred: false, folderRole: 'inbox' }],
      ['known-archive', { isRead: false, isStarred: false, folderRole: 'inbox' }]
    ])

    // History has 3 local label changes + 40 new unknown messages across entries -> cap at 35 and stop cursor before overflow
    const history = [
      {
        id: '101',
        labelsAdded: [
          { message: { id: 'known-trash', labelIds: ['INBOX', 'TRASH', 'STARRED'] }, labelIds: ['TRASH', 'STARRED'] },
          { message: { id: 'known-spam', labelIds: ['SPAM'] }, labelIds: ['SPAM'] }
        ],
        labelsRemoved: [{ message: { id: 'known-archive', labelIds: [] }, labelIds: ['INBOX', 'UNREAD'] }]
      },
      ...Array.from({ length: 40 }, (_, i) => ({
        id: String(102 + i),
        messagesAdded: [{ message: { id: `new-${i}` } }]
      }))
    ]

    const fetchedMsgIds: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input)
        if (url.includes('/history?')) return jsonResp({ historyId: '500', history })
        if (url.includes('/threads?')) return jsonResp({ threads: [] })
        const match = /\/messages\/([^?]+)/.exec(url)
        const id = match![1]
        fetchedMsgIds.push(id)
        return jsonResp({
          id,
          threadId: `t-${id}`,
          labelIds: ['INBOX'],
          snippet: 's',
          internalDate: '1000',
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: 'sender@example.com' },
              { name: 'Subject', value: 'Hi' }
            ]
          }
        })
      })
    )

    const res = await syncGmailAccount({
      accountId: 'g1',
      accountEmail: 'me@example.com',
      historyId: '100',
      maxMessages: 35,
      lookupLocalMessages: (ids) => {
        const out = new Map<string, { isRead: boolean; isStarred: boolean; folderRole: 'inbox' | 'sent' | 'drafts' | 'archive' | 'trash' | 'junk' | 'custom' }>()
        for (const id of ids) {
          const hit = localMap.get(id)
          if (hit) out.set(id, hit)
        }
        return out
      }
    })

    // Local label updates applied with strict folder precedence (TRASH > SPAM > archive) without fetching them
    expect(res.labelUpdates).toEqual([
      { remoteId: 'known-trash', isRead: true, isStarred: true, folderRole: 'trash' },
      { remoteId: 'known-spam', isRead: true, isStarred: false, folderRole: 'junk' },
      { remoteId: 'known-archive', isRead: true, isStarred: false, folderRole: 'archive' }
    ])
    expect(fetchedMsgIds).not.toContain('known-trash')
    expect(fetchedMsgIds).not.toContain('known-spam')
    expect(fetchedMsgIds).not.toContain('known-archive')
    // Strictly capped at 35 fetched messages, and cursor stopped at history id '136' (102 + 34) — not '500'
    expect(fetchedMsgIds).toHaveLength(35)
    expect(res.historyId).toBe('136')
  })
})

describe('Companion offline queue delete backlog under desktop 429 rate limits', () => {
  it('waits with throttleMs without burning attempts and completes a backlog of 75 queued deletes across passes', async () => {
    const { applyCompanionMutation } = await import('../apps/mobile/src/sync/companionClient')
    const companionMutateMock = vi.mocked(applyCompanionMutation)
    companionMutateMock.mockReset()

    const account = {
      id: 'comp-1',
      provider: 'companion',
      name: 'Work',
      email: 'work@example.com',
      isEnabled: true,
      imapHost: 'http://192.168.1.10:47832',
      username: 'desktop-acc-1',
      specialFoldersJson: '{}'
    }
    mockAccounts.push(account)

    const TOTAL_DELETES = 75
    const WINDOW_LIMIT = 30
    const allItems = Array.from({ length: TOTAL_DELETES }, (_, i) => ({
      id: `q-del-${i + 1}`,
      accountId: 'comp-1',
      action: 'delete',
      entityId: `comp-1::t-${i + 1}`,
      payloadJson: JSON.stringify({
        threadId: `comp-1::t-${i + 1}`,
        targets: [{ remoteId: `t-${i + 1}` }]
      }),
      attempts: 0
    }))

    // Track remaining pending items across simulated rate-limit windows
    let remaining = [...allItems]
    let callsInCurrentWindow = 0
    let totalMutateCalls = 0
    const completedDesktopThreads = new Set<string>()

    companionMutateMock.mockImplementation(async (args) => {
      totalMutateCalls += 1
      if (callsInCurrentWindow >= WINDOW_LIMIT) {
        const err = Object.assign(
          new Error('Too many delete requests from this device. Please wait a minute and try again.'),
          { status: 429, retryable: true, retryAfterMs: 60_000 }
        )
        throw err
      }
      callsInCurrentWindow += 1
      completedDesktopThreads.add(args.desktopThreadId)
      return { ok: true } as never
    })

    // Pass 1: 30 succeed, item 31 hits 429 -> remaining 45 deferred with throttleMs=60s and NO further network calls
    pendingQueue.splice(0, pendingQueue.length, ...remaining)
    const pass1 = await flushAccountQueue('comp-1')
    expect(pass1.flushed).toBe(30)
    expect(totalMutateCalls).toBe(31) // 30 OK + 1 HTTP 429, then stopped sending deletes for this pass
    expect(failedPermanentIds).toHaveLength(0)
    expect(retriedIds).toHaveLength(45)
    expect(retriedIds.every((r) => r.throttleMs === 60_000)).toBe(true)

    // Advance past the 60s desktop rate-limit window; attempts were never incremented
    remaining = remaining.filter((item) => !completedIds.includes(item.id))
    expect(remaining).toHaveLength(45)
    retriedIds.length = 0
    callsInCurrentWindow = 0

    // Pass 2: next 30 succeed, item 61 hits 429 -> last 15 deferred with throttleMs=60s
    pendingQueue.splice(0, pendingQueue.length, ...remaining)
    const pass2 = await flushAccountQueue('comp-1')
    expect(pass2.flushed).toBe(30)
    expect(totalMutateCalls).toBe(31 + 31)
    expect(failedPermanentIds).toHaveLength(0)
    expect(retriedIds).toHaveLength(15)
    expect(retriedIds.every((r) => r.throttleMs === 60_000)).toBe(true)

    // Pass 3: final 15 succeed (simulate 429 without retryAfterMs earlier wouldn't matter; all 15 succeed now)
    remaining = remaining.filter((item) => !completedIds.includes(item.id))
    expect(remaining).toHaveLength(15)
    retriedIds.length = 0
    callsInCurrentWindow = 0

    pendingQueue.splice(0, pendingQueue.length, ...remaining)
    const pass3 = await flushAccountQueue('comp-1')
    expect(pass3.flushed).toBe(15)
    expect(completedIds).toHaveLength(TOTAL_DELETES)
    expect(completedDesktopThreads.size).toBe(TOTAL_DELETES)
    expect(failedPermanentIds).toHaveLength(0)
    expect(retriedIds).toHaveLength(0)
  })

  it('defaults throttleMs to 60s when a 429 error does not include retryAfterMs', async () => {
    const { applyCompanionMutation } = await import('../apps/mobile/src/sync/companionClient')
    const companionMutateMock = vi.mocked(applyCompanionMutation)
    companionMutateMock.mockReset()
    companionMutateMock.mockRejectedValue(Object.assign(new Error('Rate limited'), { status: 429 }))

    mockAccounts.push({
      id: 'comp-2',
      provider: 'companion',
      name: 'Personal',
      email: 'me@example.com',
      isEnabled: true,
      imapHost: 'http://192.168.1.10:47832',
      username: 'desktop-acc-2',
      specialFoldersJson: '{}'
    })
    pendingQueue.push(
      {
        id: 'q-d1',
        accountId: 'comp-2',
        action: 'delete',
        entityId: 'comp-2::t1',
        payloadJson: JSON.stringify({ threadId: 'comp-2::t1', targets: [{ remoteId: 't1' }] }),
        attempts: 0
      },
      {
        id: 'q-d2',
        accountId: 'comp-2',
        action: 'delete',
        entityId: 'comp-2::t2',
        payloadJson: JSON.stringify({ threadId: 'comp-2::t2', targets: [{ remoteId: 't2' }] }),
        attempts: 0
      }
    )

    const res = await flushAccountQueue('comp-2')
    expect(res.flushed).toBe(0)
    expect(companionMutateMock).toHaveBeenCalledTimes(1)
    expect(failedPermanentIds).toHaveLength(0)
    expect(retriedIds).toHaveLength(2)
    expect(retriedIds.every((r) => r.throttleMs === 60_000)).toBe(true)
  })
})
