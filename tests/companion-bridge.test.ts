import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CompanionBridge, classifyReachableAddresses, isDirectBridgeHost } from '../src/main/companion/bridge'

// The bridge's request handling runs behind a throwaway loopback server, so no fixed port is opened.
type Handler = { handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> }

const accounts = [
  { id: 'acc-1', provider: 'imap', name: 'Work', email: 'me@example.com', isEnabled: true },
  { id: 'acc-off', provider: 'imap', name: 'Old', email: 'old@example.com', isEnabled: false }
]
const threads: Record<string, { id: string; accountId: string; folderRole: string; messages: never[] }> = {
  't-inbox': { id: 't-inbox', accountId: 'acc-1', folderRole: 'inbox', messages: [] },
  't-off': { id: 't-off', accountId: 'acc-off', folderRole: 'trash', messages: [] }
}

let server: Server
let bridge: CompanionBridge
let sent: unknown[]
let deleted: string[]

beforeEach(async () => {
  sent = []
  deleted = []
  const kv = new Map<string, string>([['companion_bridge_enabled', '1']])
  const secretValues = new Map<string, string>()
  const db = {
    getRawKv: (k: string) => kv.get(k) ?? null,
    setRawKv: (k: string, v: string) => void kv.set(k, v),
    listAccounts: () => accounts,
    getAccount: (id: string) => accounts.find((a) => a.id === id),
    getThreadDetail: (id: string) => threads[id] ?? null,
    listThreads: () => [],
    listCalendarEvents: () => [],
    deleteThreadsPermanently: (ids: string[]) => void deleted.push(...ids)
  }
  const secrets = {
    get: (k: string) => secretValues.get(k),
    set: (k: string, v: string) => void secretValues.set(k, v),
    delete: (k: string) => void secretValues.delete(k)
  }
  const syncManager = {
    sendEmail: async (payload: unknown) => (sent.push(payload), { ok: true }),
    syncThreadMutationToRemote: async () => undefined
  }
  bridge = new CompanionBridge(db as never, secrets as never, syncManager as never, () => undefined)
  ;(bridge as unknown as { start(): void }).start = () => undefined
  server = createServer((req, res) => void (bridge as unknown as Handler).handleRequest(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
})

afterEach(() => new Promise<void>((resolve) => void server.close(() => resolve())))

function call(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: (server.address() as AddressInfo).port, method, path, headers },
      (res) => {
        let text = ''
        res.on('data', (chunk) => (text += chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) }))
      }
    )
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}

async function pair(): Promise<Record<string, string>> {
  const { code } = bridge.generatePairingCode()
  const res = await call('POST', '/api/companion/pair', { code })
  return { Authorization: `Bearer ${String(res.json.token)}` }
}

describe('pairing', () => {
  it('pairs with the right code', async () => {
    const { code } = bridge.generatePairingCode()
    const res = await call('POST', '/api/companion/pair', { code })
    expect(res.status).toBe(200)
    expect(typeof res.json.token).toBe('string')
  })

  it('stops accepting a code after five wrong guesses, even the right one', async () => {
    const { code } = bridge.generatePairingCode()
    const wrong = code === '111111' ? '222222' : '111111'
    for (let i = 0; i < 5; i++) expect((await call('POST', '/api/companion/pair', { code: wrong })).status).toBe(401)
    expect((await call('POST', '/api/companion/pair', { code })).status).toBe(401)
  })

  it('treats a code that is not text as wrong', async () => {
    bridge.generatePairingCode()
    expect((await call('POST', '/api/companion/pair', { code: { length: 6 } })).status).toBe(401)
  })
})

describe('who may talk to the bridge', () => {
  it('refuses a request sent by a web page', async () => {
    const res = await call('GET', '/api/companion/health', undefined, { Origin: 'https://example.com' })
    expect(res.status).toBe(403)
  })

  it('refuses a request that reached this port under another site name', async () => {
    const res = await call('GET', '/api/companion/health', undefined, { Host: 'bridge.example.com:47832' })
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

  it('refuses every other route without the token', async () => {
    expect((await call('GET', '/api/companion/sync?accountId=acc-1')).status).toBe(401)
  })
})

describe('what a paired phone may reach', () => {
  it('reads only accounts it was shown', async () => {
    const auth = await pair()
    expect((await call('GET', '/api/companion/sync?accountId=acc-1', undefined, auth)).status).toBe(200)
    expect((await call('GET', '/api/companion/sync?accountId=acc-off', undefined, auth)).status).toBe(400)
  })

  it('does not change mail in an account it was not shown', async () => {
    const auth = await pair()
    const res = await call('POST', '/api/companion/mutate', { threadId: 't-off', action: 'delete' }, auth)
    expect(res.status).toBe(400)
    expect(deleted).toEqual([])
  })

  it('deletes for good only from Trash', async () => {
    const auth = await pair()
    const res = await call('POST', '/api/companion/mutate', { threadId: 't-inbox', action: 'delete' }, auth)
    expect(res.status).toBe(400)
    expect(deleted).toEqual([])
  })

  it('sends plain text only, escaped, and only from an account it was shown', async () => {
    const auth = await pair()
    const message = { accountId: 'acc-1', to: ['a@example.com'], subject: 'Hi', bodyText: 'a < b\nnext' }
    expect((await call('POST', '/api/companion/send', message, auth)).status).toBe(200)
    expect(sent[0]).toMatchObject({ bodyHtml: '<p>a &lt; b<br/>next</p>', bodyText: 'a < b\nnext' })
    expect((await call('POST', '/api/companion/send', { ...message, bodyText: { path: 'x' } }, auth)).status).toBe(500)
    expect((await call('POST', '/api/companion/send', { ...message, accountId: 'acc-off' }, auth)).status).toBe(400)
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
