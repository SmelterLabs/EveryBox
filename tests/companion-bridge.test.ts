import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { randomBytes } from 'crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CompanionBridge, classifyReachableAddresses, isDirectBridgeHost } from '../src/main/companion/bridge'
import {
  COMPANION_CLOCK_SLACK_MS,
  hashCompanionMessageId,
  openCompanionReply,
  sealCompanionRequest
} from '../packages/shared/src/companion'

// The bridge's request handling runs behind a throwaway loopback server, so no fixed port is opened.
type Handler = { handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> }

const accounts = [
  { id: 'acc-1', provider: 'imap', name: 'Work', email: 'me@example.com', isEnabled: true },
  { id: 'acc-off', provider: 'imap', name: 'Old', email: 'old@example.com', isEnabled: false }
]
const threads: Record<
  string,
  {
    id: string
    accountId: string
    subject: string
    snippet: string
    folderRole: string
    isRead: boolean
    isStarred: boolean
    messageCount: number
    lastMessageAt: number
    hasAttachments: boolean
    category: string
    latestFrom: { name: string; email: string }
    messages: Array<{
      id: string
      remoteId: string
      messageIdHeader: string
      from: { name: string; email: string }
      to: Array<{ name?: string; email: string }>
      subject: string
      snippet: string
      bodyText: string
      bodyHtml: string
      date: number
      isRead: boolean
      isStarred: boolean
      isSent: boolean
      attachments: never[]
    }>
  }
> = {
  't-inbox': {
    id: 't-inbox',
    accountId: 'acc-1',
    subject: 'Hello',
    snippet: 'World',
    folderRole: 'inbox',
    isRead: false,
    isStarred: false,
    messageCount: 1,
    lastMessageAt: 1000,
    hasAttachments: false,
    category: 'people',
    latestFrom: { name: 'Pat', email: 'pat@example.com' },
    messages: [
      {
        id: 'm-1',
        remoteId: 'r-1',
        messageIdHeader: '<m-1@example.com>',
        from: { name: 'Pat', email: 'pat@example.com' },
        to: [],
        subject: 'Hello',
        snippet: 'World',
        bodyText: 'Full plain body',
        bodyHtml: '<p>Full HTML body</p>',
        date: 1000,
        isRead: false,
        isStarred: false,
        isSent: false,
        attachments: []
      }
    ]
  },
  't-off': {
    id: 't-off',
    accountId: 'acc-off',
    subject: 'Off',
    snippet: '',
    folderRole: 'trash',
    isRead: true,
    isStarred: false,
    messageCount: 0,
    lastMessageAt: 500,
    hasAttachments: false,
    category: 'people',
    latestFrom: { name: 'Old', email: 'old@example.com' },
    messages: []
  }
}

let server: Server
let bridge: CompanionBridge
let sent: unknown[]
let deleted: string[]
let kvStore: Map<string, string>
let remoteMutationImpl: (...args: unknown[]) => Promise<void>

beforeEach(async () => {
  sent = []
  deleted = []
  kvStore = new Map<string, string>([['companion_bridge_enabled', '1']])
  remoteMutationImpl = async () => undefined
  const secretValues = new Map<string, string>()
  const db = {
    getRawKv: (k: string) => kvStore.get(k) ?? null,
    setRawKv: (k: string, v: string) => void kvStore.set(k, v),
    listAccounts: () => accounts,
    getAccount: (id: string) => accounts.find((a) => a.id === id),
    getThreadDetail: (id: string) => threads[id] ?? null,
    listThreads: ({ accountIds }: { accountIds?: string[] }) =>
      Object.values(threads).filter(
        (t) => t.folderRole === 'inbox' && (!accountIds || accountIds.includes(t.accountId))
      ),
    listCalendarEvents: () => [],
    setThreadRead: () => undefined,
    setThreadStarred: () => undefined,
    moveThreads: () => undefined,
    deleteThreadsPermanently: (ids: string[]) => void deleted.push(...ids)
  }
  const secrets = {
    get: (k: string) => secretValues.get(k),
    set: (k: string, v: string) => void secretValues.set(k, v),
    delete: (k: string) => void secretValues.delete(k)
  }
  const syncManager = {
    sendEmail: async (payload: unknown) => (sent.push(payload), { ok: true }),
    syncThreadMutationToRemote: async (...args: unknown[]) => remoteMutationImpl(...args)
  }
  bridge = new CompanionBridge(db as never, secrets as never, syncManager as never, () => undefined)
  ;(bridge as unknown as { start(): void }).start = () => undefined
  server = createServer((req, res) => void (bridge as unknown as Handler).handleRequest(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
})

afterEach(() => new Promise<void>((resolve) => void server.close(() => resolve())))

function post(body: unknown, headers: Record<string, string> = {}, path = '/api/companion'): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST', path, headers },
      (res) => {
        let text = ''
        res.on('data', (chunk) => (text += chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) }))
      }
    )
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

const random = (n: number): Uint8Array => new Uint8Array(randomBytes(n))
type Device = { secret: string; deviceId?: string }

// Acts as the phone: seals the request, opens the sealed reply
async function call(device: Device, path: string, body: Record<string, unknown> = {}): Promise<{ status: number; json: Record<string, unknown> }> {
  const envelope = sealCompanionRequest(device.secret, device.deviceId, path, body, Date.now(), random)
  const res = await post(envelope)
  const reply = openCompanionReply(device.secret, envelope.n, res.json)
  return reply ? { status: reply.status, json: reply.body } : res
}

function pairingSecret(): string {
  return new URL(bridge.generatePairingCode().link).searchParams.get('s') ?? ''
}

async function pair(): Promise<Device> {
  const res = await call({ secret: pairingSecret() }, '/pair', { phoneId: 'phone-1' })
  return { secret: String(res.json.deviceKey), deviceId: String(res.json.deviceId) }
}

describe('pairing', () => {
  it('pairs with the secret from the pairing link, once', async () => {
    const secret = pairingSecret()
    const res = await call({ secret }, '/pair')
    expect(res.status).toBe(200)
    expect(typeof res.json.deviceKey).toBe('string')
    expect(typeof res.json.desktopId).toBe('string')
    expect((await call({ secret }, '/pair')).status).toBe(401)
  })

  it('refuses a request sealed with any other secret', async () => {
    pairingSecret()
    expect((await call({ secret: randomBytes(32).toString('base64url') }, '/pair')).status).toBe(401)
  })
})

describe('who may talk to the bridge', () => {
  it('refuses a request sent by a web page', async () => {
    const res = await post({}, { Origin: 'https://example.com' })
    expect(res.status).toBe(403)
  })

  it('refuses a request that reached this port under another site name', async () => {
    const res = await post({}, { Host: 'bridge.example.com:47832' })
    expect(res.status).toBe(403)
  })

  it('knows a direct address from a look-alike name', () => {
    expect(isDirectBridgeHost('192.168.1.50:47832', 'DESK')).toBe(true)
    expect(isDirectBridgeHost('localhost:47832', 'DESK')).toBe(true)
    expect(isDirectBridgeHost('desk.local:47832', 'DESK')).toBe(true)
    expect(isDirectBridgeHost('[fe80::1]:47832', 'DESK')).toBe(true)
    expect(isDirectBridgeHost('192.168.1.50.example.com:47832', 'DESK')).toBe(false)
    expect(isDirectBridgeHost('example.com', 'DESK')).toBe(false)
    expect(isDirectBridgeHost(undefined, 'DESK')).toBe(false)
  })

  it('serves no unsealed routes', async () => {
    expect((await post({ accountId: 'acc-1' }, {}, '/api/companion/sync?accountId=acc-1')).status).toBe(404)
    expect((await post({ code: '123456' }, {}, '/api/companion/pair')).status).toBe(404)
    expect((await post({ accountId: 'acc-1' })).status).toBe(401)
  })
})

describe('what a paired phone may reach', () => {
  it('reads only accounts it was shown', async () => {
    const device = await pair()
    expect((await call(device, '/sync', { accountId: 'acc-1' })).status).toBe(200)
    expect((await call(device, '/sync', { accountId: 'acc-off' })).status).toBe(400)
  })

  it('short-circuits unchanged /sync polls via mailSyncToken and omits bodies for knownMessageIds', async () => {
    const device = await pair()
    const first = await call(device, '/sync', { accountId: 'acc-1', includeCalendar: false })
    expect(first.status).toBe(200)
    expect(first.json.unchanged).toBe(false)
    expect(typeof first.json.mailSyncToken).toBe('string')
    expect(first.json.inboxThreadIds).toEqual(['t-inbox'])
    const firstThreads = first.json.threads as Array<{ messages: Array<{ bodyHtml: string; bodyOmitted?: boolean }> }>
    expect(firstThreads[0].messages[0].bodyHtml).toBe('<p>Full HTML body</p>')

    // Same mailSyncToken with includeCalendar:false returns unchanged:true and no thread payloads
    const second = await call(device, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      mailSyncToken: first.json.mailSyncToken
    })
    expect(second.status).toBe(200)
    expect(second.json.unchanged).toBe(true)
    expect(second.json.threads).toEqual([])

    // Different token but knownMessageIds omits bodyHtml/bodyText for already-cached messages
    const third = await call(device, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      knownMessageIds: ['m-1']
    })
    expect(third.status).toBe(200)
    const thirdThreads = third.json.threads as Array<{ messages: Array<{ bodyHtml: string; bodyText: string; bodyOmitted?: boolean }> }>
    expect(thirdThreads[0].messages[0].bodyOmitted).toBe(true)
    expect(thirdThreads[0].messages[0].bodyHtml).toBe('')
    expect(thirdThreads[0].messages[0].bodyText).toBe('')
  })

  it('does not change mail in an account it was not shown', async () => {
    const device = await pair()
    const res = await call(device, '/mutate', { threadId: 't-off', action: 'delete' })
    expect(res.status).toBe(400)
    expect(deleted).toEqual([])
  })

  it('deletes for good only from Trash', async () => {
    const device = await pair()
    const res = await call(device, '/mutate', { threadId: 't-inbox', action: 'delete' })
    expect(res.status).toBe(400)
    expect(deleted).toEqual([])
  })

  it('sends plain text only, escaped, and only from an account it was shown', async () => {
    const device = await pair()
    const message = { accountId: 'acc-1', to: ['a@example.com'], subject: 'Hi', bodyText: 'a < b\nnext' }
    expect((await call(device, '/send', message)).status).toBe(200)
    expect(sent[0]).toMatchObject({ bodyHtml: '<p>a &lt; b<br/>next</p>', bodyText: 'a < b\nnext' })
    expect((await call(device, '/send', { ...message, bodyText: { path: 'x' } })).status).toBe(500)
    expect((await call(device, '/send', { ...message, accountId: 'acc-off' })).status).toBe(400)
    expect(sent).toHaveLength(1)
  })
})

describe('reachable address classification', () => {
  it('filters out virtual adapters and labels LAN before VPN', () => {
    const fakeIfaces = {
      'vEthernet (Default Switch)': [{ address: '172.24.176.1', family: 'IPv4', internal: false }],
      'vEthernet (WSL)': [{ address: '172.28.0.1', family: 'IPv4', internal: false }],
      Loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      Tailscale: [{ address: '100.66.81.110', family: 'IPv4', internal: false }],
      Ethernet: [
        { address: '192.168.1.50', family: 'IPv4', internal: false },
        { address: 'fe80::1', family: 'IPv6', internal: false }
      ],
      APIPA: [{ address: '169.254.12.34', family: 'IPv4', internal: false }]
    } as never

    const addrs = classifyReachableAddresses(fakeIfaces, 47832)
    expect(addrs).toEqual([
      {
        url: 'http://192.168.1.50:47832',
        label: 'Wi-Fi / Local Network',
        kind: 'lan',
        interfaceName: 'Ethernet'
      },
      {
        url: 'http://100.66.81.110:47832',
        label: 'VPN (works away from home)',
        kind: 'vpn',
        interfaceName: 'Tailscale'
      }
    ])
  })
})

describe('hardening: clock skew, /sync scaling, durable /mutate, per-device revoke & bind errors', () => {
  it('allows COMPANION_CLOCK_SLACK_MS grace on pre-restart timestamps and returns a sealed retryable 503 beyond grace', async () => {
    const device = await pair()
    const startedAt = (bridge as unknown as { startedAt: number }).startedAt

    // Phone clock 60s behind desktop at restart: accepted within COMPANION_CLOCK_SLACK_MS grace
    const withinGrace = sealCompanionRequest(device.secret, device.deviceId, '/accounts', {}, startedAt - 60_000, random)
    const graceRes = await post(withinGrace)
    const graceReply = openCompanionReply(device.secret, withinGrace.n, graceRes.json)
    expect(graceReply?.status).toBe(200)
    expect(graceReply?.body.ok).toBe(true)

    // Request predating restart beyond COMPANION_CLOCK_SLACK_MS (simulated via bridge startedAt ahead of clock):
    // must return a SEALED retryable 503 error, never an unsealed 401 "not paired"
    ;(bridge as unknown as { startedAt: number }).startedAt = Date.now() + COMPANION_CLOCK_SLACK_MS + 60_000
    const preRestart = sealCompanionRequest(device.secret, device.deviceId, '/accounts', {}, Date.now(), random)
    const restartRes = await post(preRestart)
    expect(restartRes.status).toBe(200)
    const restartReply = openCompanionReply(device.secret, preRestart.n, restartRes.json)
    expect(restartReply).not.toBeNull()
    expect(restartReply?.status).toBe(503)
    expect(restartReply?.body).toMatchObject({
      ok: false,
      code: 'bridge_restarted',
      retryable: true
    })
  })

  it('scales knownMessageIds past 1,000, supports knownMessageHashes, and yields to the event loop during /sync', async () => {
    const device = await pair()

    // 1. Over 1,000 raw knownMessageIds still matches index 1,100
    const manyIds = Array.from({ length: 1105 }, (_, i) => `other-${i}`)
    manyIds[1100] = 'm-1'
    const rawScaled = await call(device, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      knownMessageIds: manyIds
    })
    expect(rawScaled.status).toBe(200)
    const rawThreads = rawScaled.json.threads as Array<{ messages: Array<{ bodyOmitted?: boolean; bodyHtml: string }> }>
    expect(rawThreads[0].messages[0].bodyOmitted).toBe(true)
    expect(rawThreads[0].messages[0].bodyHtml).toBe('')

    // 2. Packed knownMessageHashes omits body for matching message
    const hashedRes = await call(device, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      knownMessageHashes: hashCompanionMessageId('other-a') + hashCompanionMessageId('m-1')
    })
    expect(hashedRes.status).toBe(200)
    const hashedThreads = hashedRes.json.threads as Array<{ messages: Array<{ bodyOmitted?: boolean }> }>
    expect(hashedThreads[0].messages[0].bodyOmitted).toBe(true)

    // 3. Yielding between db.getThreadDetail batches lets pending setImmediate callbacks run
    const extraIds: string[] = []
    for (let i = 0; i < 20; i++) {
      const id = `t-batch-${i}`
      extraIds.push(id)
      threads[id] = { ...threads['t-inbox'], id }
    }
    try {
      let tickRanDuringSync = false
      const syncPromise = call(device, '/sync', { accountId: 'acc-1', includeCalendar: false, includeFolders: false })
      setImmediate(() => {
        tickRanDuringSync = true
      })
      const batchRes = await syncPromise
      expect(batchRes.status).toBe(200)
      expect(tickRanDuringSync).toBe(true)
    } finally {
      for (const id of extraIds) delete threads[id]
    }
  })

  it('awaits upstream syncThreadMutationToRemote and persists outbox before returning 200 on /mutate', async () => {
    const device = await pair()
    let resolveRemote!: () => void
    let sawOutboxWhileInFlight = false
    remoteMutationImpl = () =>
      new Promise<void>((resolve) => {
        const raw = kvStore.get('companion_mutation_outbox')
        sawOutboxWhileInFlight = Boolean(raw && JSON.parse(raw).length === 1)
        resolveRemote = resolve
      })

    let settled = false
    const mutPromise = call(device, '/mutate', { threadId: 't-inbox', action: 'read' }).then((r) => {
      settled = true
      return r
    })

    // Give the request time to enter syncThreadMutationToRemote; it must not ack 200 yet
    await new Promise((r) => setTimeout(r, 30))
    expect(settled).toBe(false)
    expect(sawOutboxWhileInFlight).toBe(true)

    resolveRemote()
    const res = await mutPromise
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({ ok: true, durable: true })
    expect(JSON.parse(kvStore.get('companion_mutation_outbox') || '[]')).toEqual([])

    // Upstream failure must return retryable 502 instead of 200 { ok: true }
    remoteMutationImpl = async () => {
      throw new Error('Upstream IMAP offline')
    }
    const failRes = await call(device, '/mutate', { threadId: 't-inbox', action: 'unread' })
    expect(failRes.status).toBe(502)
    expect(failRes.json).toMatchObject({ ok: false, retryable: true })
  })

  it('stores device metadata (name, pairedAt, lastSeenAt) and revokes a single lost phone without affecting others', async () => {
    const resA = await call({ secret: pairingSecret() }, '/pair', { phoneId: 'phone-a', deviceName: 'Work Phone' })
    const devA: Device = { secret: String(resA.json.deviceKey), deviceId: String(resA.json.deviceId) }
    const resB = await call({ secret: pairingSecret() }, '/pair', { phoneId: 'phone-b', deviceName: 'Personal Phone' })
    const devB: Device = { secret: String(resB.json.deviceKey), deviceId: String(resB.json.deviceId) }

    const statusBefore = bridge.getStatus()
    expect(statusBefore.devices).toHaveLength(2)
    expect(statusBefore.devices.map((d) => d.deviceName)).toEqual(['Work Phone', 'Personal Phone'])
    expect(statusBefore.devices.every((d) => typeof d.pairedAt === 'number' && typeof d.lastSeenAt === 'number')).toBe(true)

    // Revoke only Work Phone
    const statusAfter = bridge.revokeDevice(devA.deviceId!)
    expect(statusAfter.hasPairedToken).toBe(true)
    expect(statusAfter.devices).toHaveLength(1)
    expect(statusAfter.devices[0].deviceName).toBe('Personal Phone')

    // Work Phone is rejected; Personal Phone continues working
    expect((await call(devA, '/accounts')).status).toBe(401)
    expect((await call(devB, '/accounts')).status).toBe(200)
  })

  it('surfaces EADDRINUSE port-bind failures cleanly in getStatus()', async () => {
    // Occupy an ephemeral port and point a real CompanionBridge at it
    const blocker = createServer()
    await new Promise<void>((resolve) => blocker.listen(0, '0.0.0.0', resolve))
    const occupiedPort = (blocker.address() as AddressInfo).port
    const realBridge = new CompanionBridge(
      { getRawKv: () => '1', setRawKv: () => undefined } as never,
      { get: () => '[]', set: () => undefined, delete: () => undefined } as never,
      { syncThreadMutationToRemote: async () => undefined } as never,
      () => undefined
    )
    ;(realBridge as unknown as { port: number }).port = occupiedPort
    try {
      realBridge.start()
      await new Promise((r) => setTimeout(r, 60))
      const retryingStatus = realBridge.getStatus()
      expect(retryingStatus.running).toBe(false)
      expect(retryingStatus.bindErrorCode).toBe('EADDRINUSE')
      expect(retryingStatus.bindRetrying).toBe(true)
      expect(retryingStatus.bindError).toContain(String(occupiedPort))

      // Exhaust retries to verify persistent failure state
      ;(realBridge as unknown as { listenRetryAttempt: number }).listenRetryAttempt = 99
      ;(realBridge as unknown as { scheduleListenRetry(): void }).scheduleListenRetry()
      const exhaustedStatus = realBridge.getStatus()
      expect(exhaustedStatus.running).toBe(false)
      expect(exhaustedStatus.bindRetrying).toBe(false)
      expect(exhaustedStatus.bindErrorCode).toBe('EADDRINUSE')
      expect(exhaustedStatus.bindError).toMatch(/already in use/i)
    } finally {
      realBridge.stop()
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })
})
