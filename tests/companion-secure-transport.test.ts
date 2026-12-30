import { answerAsDesktop } from './pairing-helper'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import { connect, createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from 'net'
import { randomBytes } from 'crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The phone's secret store and random source, standing in for the native module and expo-crypto
const phoneSecrets = vi.hoisted(() => new Map<string, string>())
// Every body the phone posts
const phonePosts = vi.hoisted(() => [] as string[])
vi.mock('expo-crypto', async () => {
  const { randomBytes: nodeRandom } = await import('crypto')
  return { getRandomBytes: (n: number) => new Uint8Array(nodeRandom(n)) }
})
vi.mock('../apps/mobile/modules/everybox-mail-native/src', async () => {
  const { nodePostJson } = await import('./support/nativePost')
  return {
    getSecret: async (k: string) => phoneSecrets.get(k) ?? null,
    setSecret: async (k: string, v: string) => void phoneSecrets.set(k, v),
    postJson: (url: string, json: string, connectMs: number, totalMs: number) => {
      phonePosts.push(json)
      return nodePostJson(url, json, connectMs, totalMs)
    }
  }
})

import { readFileSync } from 'fs'
import { resolve } from 'path'
import { CompanionBridge, encodeBase64UrlBuffer } from '../src/main/companion/bridge'
import {
  applyCompanionMutation,
  pairWithDesktopBridge,
  planCompanionAccounts,
  saveCompanionToken,
  sendCompanionMessage,
  sendCompanionMessageWithExtras,
  syncCompanionAccount,
  type CompanionCredentials
} from '../apps/mobile/src/sync/companionClient'
import {
  fromBase64Url,
  openCompanionReply,
  openCompanionRequest,
  openPairingAnswer,
  parsePairingLink,
  sealCompanionReply,
  sealCompanionRequest,
  sealPairingAnswer,
  toBase64Url
} from '../packages/shared/src/companion'

type Handler = { handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> }
const random = (n: number): Uint8Array => new Uint8Array(randomBytes(n))
const realFetch = globalThis.fetch

// Text that must never be readable on the network
const MARK = {
  account: 'me@example.com',
  recipient: 'friend@example.org',
  subject: 'Quarterly-plan-subject-7731',
  body: 'Body-text-marker-5512',
  event: 'Board-meeting-marker-9921'
}

const accounts = [{ id: 'acc-1', provider: 'imap', name: 'Work', email: MARK.account, isEnabled: true }]
const message = {
  id: 'm1',
  remoteId: 'r1',
  messageIdHeader: '<m1@example.com>',
  from: { name: 'Me', email: MARK.account },
  to: [{ email: MARK.recipient }],
  subject: MARK.subject,
  snippet: 'short',
  bodyText: MARK.body,
  bodyHtml: '',
  date: 1_700_000_000_000,
  isRead: false,
  isStarred: false,
  isSent: false,
  attachments: []
}
const thread = { id: 't-inbox', accountId: 'acc-1', folderRole: 'inbox', subject: MARK.subject, snippet: 'short', messages: [message] }

let bridge: CompanionBridge
let bridgeServer: Server
let recorder: TcpServer
let recorderSockets: Socket[]
let wire: Buffer[]
let sent: unknown[]
let readIds: string[]
let bridgeUrl: string
let recordedUrl: string
let relayOn: boolean

async function listen(server: Server | TcpServer): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

beforeEach(async () => {
  phoneSecrets.clear()
  sent = []
  readIds = []
  wire = []
  recorderSockets = []
  relayOn = true
  const kv = new Map<string, string>([['companion_bridge_enabled', '1']])
  const secretValues = new Map<string, string>()
  const db = {
    getRawKv: (k: string) => kv.get(k) ?? null,
    setRawKv: (k: string, v: string) => void kv.set(k, v),
    listAccounts: () => accounts,
    getAccount: (id: string) => accounts.find((a) => a.id === id),
    getThreadDetail: (id: string) => (id === thread.id ? thread : null),
    listThreads: () => [thread],
    listCalendarEvents: () => [
      { id: 'e1', calendarId: 'c1', calendarName: 'Work', remoteId: 'e1', title: MARK.event, startAt: 1, endAt: 2, allDay: false, attendees: [] }
    ],
    setThreadRead: (ids: string[]) => void readIds.push(...ids)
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
  bridge.setPairingConfirmation(async () => true)
  bridgeServer = createServer((req, res) => void (bridge as unknown as Handler).handleRequest(req, res))
  const bridgePort = await listen(bridgeServer)
  bridgeUrl = `http://127.0.0.1:${bridgePort}`

  // A TCP relay in front of the bridge keeps every byte that crosses the "network"
  recorder = createTcpServer((client) => {
    if (!relayOn) return void client.destroy()
    const upstream = connect(bridgePort, '127.0.0.1')
    recorderSockets.push(client, upstream)
    client.on('data', (d: Buffer) => (wire.push(d), upstream.write(d)))
    upstream.on('data', (d: Buffer) => (wire.push(d), client.write(d)))
    client.on('end', () => upstream.end())
    upstream.on('end', () => client.end())
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
  })
  recordedUrl = `http://127.0.0.1:${await listen(recorder)}`
})

afterEach(() => {
  vi.useRealTimers()
  for (const s of recorderSockets) s.destroy()
  recorder.close()
  bridgeServer.closeAllConnections()
  bridgeServer.close()
})

function pairingSecret(): string {
  return new URL(bridge.generatePairingCode().link).searchParams.get('s') ?? ''
}

async function pairPhone(urls = [recordedUrl]): Promise<CompanionCredentials> {
  const res = await pairWithDesktopBridge({ urls, secret: pairingSecret() })
  await saveCompanionToken('m1', res.credentials)
  return res.credentials
}

function recordPosts(): string[] {
  phonePosts.length = 0
  return phonePosts
}

async function post(body: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const resp = await realFetch(`${bridgeUrl}/api/companion`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
  return { status: resp.status, json: (await resp.json()) as Record<string, unknown> }
}

// A host on one of the saved addresses that is not the paired desktop but answers like one
async function startImpostor(): Promise<{ url: string; bodies: string[]; close(): void }> {
  const bodies: string[] = []
  const server = createServer((req, res) => {
    let text = ''
    req.on('data', (c) => (text += c))
    req.on('end', () => {
      bodies.push(text)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          token: 'impostor',
          hostName: 'OFFICE-PC',
          accounts: [{ id: 'x', provider: 'imap', name: 'Boss', email: 'boss@example.invalid' }],
          threads: [{ id: 'fake', subject: 'Impostor-thread', snippet: '', folderRole: 'inbox', messages: [] }]
        })
      )
    })
  })
  const url = `http://127.0.0.1:${await listen(server)}`
  return { url, bodies, close: () => (server.closeAllConnections(), server.close()) }
}

describe('phone sync traffic on the network', () => {
  it('carries no key, token, address or mail text in the clear, pairing included', async () => {
    const secret = pairingSecret()
    const paired = await pairWithDesktopBridge({ urls: [recordedUrl], secret })
    expect(paired.accounts.map((a) => a.email)).toEqual([MARK.account])
    await saveCompanionToken('m1', paired.credentials)

    const synced = await syncCompanionAccount({ mobileAccountId: 'm1', accountEmail: MARK.account, baseUrl: recordedUrl, desktopAccountId: 'acc-1' })
    expect(synced.messages[0]).toMatchObject({ subject: MARK.subject, bodyText: MARK.body })
    expect(synced.calendarEvents[0].title).toBe(MARK.event)
    await sendCompanionMessage({ mobileAccountId: 'm1', baseUrl: recordedUrl, desktopAccountId: 'acc-1', to: [MARK.recipient], subject: MARK.subject, bodyText: MARK.body })
    await applyCompanionMutation({ mobileAccountId: 'm1', baseUrl: recordedUrl, desktopThreadId: 't-inbox', action: 'read' })
    expect(sent).toHaveLength(1)
    expect(readIds).toEqual(['t-inbox'])

    const onTheWire = Buffer.concat(wire).toString('latin1')
    expect(onTheWire).toContain('POST /api/companion')
    for (const text of [secret, paired.credentials.key, MARK.account, MARK.recipient, MARK.subject, MARK.body, MARK.event, 'Bearer', 'acc-1', 't-inbox']) {
      expect(onTheWire).not.toContain(text)
    }
  })

  it('refuses a recorded request played again: read, send, change or pair', async () => {
    const posted = recordPosts()
    await pairPhone()
    await syncCompanionAccount({ mobileAccountId: 'm1', accountEmail: MARK.account, baseUrl: recordedUrl, desktopAccountId: 'acc-1' })
    await sendCompanionMessage({ mobileAccountId: 'm1', baseUrl: recordedUrl, desktopAccountId: 'acc-1', to: [MARK.recipient], subject: 'Hi', bodyText: 'x' })
    await applyCompanionMutation({ mobileAccountId: 'm1', baseUrl: recordedUrl, desktopThreadId: 't-inbox', action: 'read' })
    expect(posted).toHaveLength(5)
    for (const body of posted) {
      const replay = await post(body)
      expect(replay.status).toBe(401)
      expect(replay.json.c).toBeUndefined()
    }
    expect(sent).toHaveLength(1)
    expect(readIds).toEqual(['t-inbox'])
  })

  it('refuses a request whose sealed bytes were changed', async () => {
    const posted = recordPosts()
    await pairPhone()
    await sendCompanionMessage({ mobileAccountId: 'm1', baseUrl: recordedUrl, desktopAccountId: 'acc-1', to: [MARK.recipient], subject: 'Hi', bodyText: 'x' })
    const envelope = JSON.parse(posted[2]) as { d: string; n: string; c: string }
    const flipped = envelope.c.slice(0, 10) + (envelope.c[10] === 'A' ? 'B' : 'A') + envelope.c.slice(11)
    expect((await post(JSON.stringify({ ...envelope, c: flipped }))).status).toBe(401)
    expect((await post(JSON.stringify({ ...envelope, d: 'someone-else' }))).status).toBe(401)
    expect(sent).toHaveLength(1)
  })

  it('refuses a request sealed with a stale clock', async () => {
    const creds = await pairPhone()
    const stale = sealCompanionRequest(creds.key, creds.deviceId, '/accounts', {}, Date.now() - 10 * 60_000, random)
    expect((await post(JSON.stringify(stale))).status).toBe(401)
    const fresh = sealCompanionRequest(creds.key, creds.deviceId, '/accounts', {}, Date.now(), random)
    const reply = await post(JSON.stringify(fresh))
    expect(openCompanionReply(creds.key, fresh.n, reply.json)?.body.accounts).toHaveLength(1)
  })

  it('binds a reply to its request, so a recorded reply cannot answer another one', () => {
    const key = randomBytes(32).toString('base64url')
    const first = sealCompanionRequest(key, 'dev', '/sync', {}, Date.now(), random)
    const second = sealCompanionRequest(key, 'dev', '/sync', {}, Date.now(), random)
    const reply = sealCompanionReply(key, first.n, { status: 200, body: { ok: true } }, random)
    expect(openCompanionReply(key, first.n, reply)).toEqual({ status: 200, body: { ok: true } })
    expect(openCompanionReply(key, second.n, reply)).toBeNull()
    // A request reflected back is not a reply either
    expect(openCompanionReply(key, first.n, first)).toBeNull()
    expect(openCompanionRequest(reply, () => key, Date.now())).toBeNull()
  })

  it('gives each pairing its own device key and replaces the entry when the same phone pairs again', async () => {
    const first = await pairPhone()
    const second = await pairPhone()
    expect(second.key).not.toBe(first.key)
    expect(second.desktopId).toBe(first.desktopId)
    const old = sealCompanionRequest(first.key, first.deviceId, '/accounts', {}, Date.now(), random)
    expect((await post(JSON.stringify(old))).status).toBe(401)
    phoneSecrets.delete('companion_phone_id') // a different phone
    await pairPhone()
    const stillPaired = sealCompanionRequest(second.key, second.deviceId, '/accounts', {}, Date.now(), random)
    expect((await post(JSON.stringify(stillPaired))).status).toBe(200)
    bridge.revokeTokens()
    const revoked = sealCompanionRequest(second.key, second.deviceId, '/accounts', {}, Date.now(), random)
    expect((await post(JSON.stringify(revoked))).status).toBe(401)
  })
})

describe('a host on a saved address that is not the paired desktop', () => {
  it('is skipped, never remembered, and nothing it says is used', async () => {
    const impostor = await startImpostor()
    const creds = await pairPhone()
    const both = `${impostor.url},${recordedUrl}`
    const first = await syncCompanionAccount({ mobileAccountId: 'm1', accountEmail: MARK.account, baseUrl: both, desktopAccountId: 'acc-1' })
    expect(first.messages.map((m) => m.subject)).toEqual([MARK.subject])
    expect(impostor.bodies).toHaveLength(1)
    // The real desktop answered, so it is tried first next time; the impostor is not
    await syncCompanionAccount({ mobileAccountId: 'm1', accountEmail: MARK.account, baseUrl: both, desktopAccountId: 'acc-1' })
    expect(impostor.bodies).toHaveLength(1)

    // With the desktop away, only the impostor answers; it must still not become the first choice
    const realFirst = `${recordedUrl},${impostor.url}`
    relayOn = false
    for (const socket of recorderSockets) socket.destroy()
    await expect(
      syncCompanionAccount({ mobileAccountId: 'm1', accountEmail: MARK.account, baseUrl: realFirst, desktopAccountId: 'acc-1' })
    ).rejects.toThrow()
    expect(impostor.bodies).toHaveLength(2)
    relayOn = true
    await syncCompanionAccount({ mobileAccountId: 'm1', accountEmail: MARK.account, baseUrl: realFirst, desktopAccountId: 'acc-1' })
    expect(impostor.bodies).toHaveLength(2)

    await expect(
      syncCompanionAccount({ mobileAccountId: 'm1', accountEmail: MARK.account, baseUrl: impostor.url, desktopAccountId: 'acc-1' })
    ).rejects.toThrow(/did not answer as your paired EveryBox Desktop/)
    await expect(
      sendCompanionMessage({ mobileAccountId: 'm1', baseUrl: impostor.url, desktopAccountId: 'acc-1', to: [MARK.recipient], subject: MARK.subject, bodyText: MARK.body })
    ).rejects.toThrow()
    const received = impostor.bodies.join('\n')
    expect(received).not.toContain(creds.key)
    expect(received).not.toContain(MARK.recipient)
    expect(received).not.toContain(MARK.body)
    impostor.close()
  })

  it('cannot complete a pairing, and the real desktop still can', async () => {
    const impostor = await startImpostor()
    const secret = pairingSecret()
    await expect(pairWithDesktopBridge({ urls: [impostor.url], secret })).rejects.toThrow(/did not answer/)
    expect(impostor.bodies.join('')).not.toContain(secret)
    const paired = await pairWithDesktopBridge({ urls: [impostor.url, bridgeUrl], secret })
    expect(paired.accounts).toHaveLength(1)
    impostor.close()
  })
})

describe('answers that did not come from the paired desktop', () => {
  const serve = async (answer: (res: ServerResponse) => void) => {
    const server = createServer((req, res) => {
      req.resume()
      req.on('end', () => answer(res))
    })
    return { url: `http://127.0.0.1:${await listen(server)}`, close: () => (server.closeAllConnections(), server.close()) }
  }
  const sync = (baseUrl: string) => syncCompanionAccount({ mobileAccountId: 'm1', baseUrl, desktopAccountId: 'acc-1' })

  it.each([429, 503, 500, 404])('never puts the words of a %s answer in the error', async (status) => {
    await pairPhone([bridgeUrl])
    const host = await serve((res) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: '404 not found - sign in again at evil.example' }))
    })
    const err = (await sync(host.url).catch((e: unknown) => e)) as Error & { status?: number }
    expect(err).toBeInstanceOf(Error)
    expect(err.message).not.toMatch(/evil|404|not found/i)
    host.close()
  })

  it('sends a message once when its answer is lost, and names it the same on a later try', async () => {
    await pairPhone([bridgeUrl])
    // Passes the initial /accounts reachability probe so this URL is selected, then hands the
    // /send request to the desktop and drops its answer (simulating a connection drop mid-send)
    let connCount = 0
    const lossy = createTcpServer((client) => {
      const shouldDrop = ++connCount > 1
      const upstream = connect(Number(new URL(bridgeUrl).port), '127.0.0.1')
      client.pipe(upstream)
      if (shouldDrop) {
        upstream.on('data', () => client.destroy())
      } else {
        upstream.pipe(client)
      }
      client.on('error', () => upstream.destroy())
      upstream.on('error', () => client.destroy())
    })
    const lossyUrl = `http://127.0.0.1:${await listen(lossy)}`
    const account = { id: 'm1', imapHost: `${lossyUrl},${bridgeUrl}`, username: 'acc-1' } as never
    const message = { to: [MARK.recipient], subject: MARK.subject, bodyText: MARK.body, requestId: 'send-1' }
    await expect(sendCompanionMessageWithExtras(account, message)).rejects.toThrow(/did not confirm it in time/)
    expect(sent).toHaveLength(1)
    lossy.close()

    // The later try, also after a restart of the desktop, gets the first answer
    const working = { id: 'm1', imapHost: bridgeUrl, username: 'acc-1' } as never
    await sendCompanionMessageWithExtras(working, message)
    ;(bridge as unknown as { recentSends: Map<string, unknown> }).recentSends.clear()
    await sendCompanionMessageWithExtras(working, message)
    expect(sent).toHaveLength(1)

    // An address where nothing takes the connection still leaves the next one to try
    await sendCompanionMessageWithExtras({ id: 'm1', imapHost: `http://127.0.0.1:9,${bridgeUrl}`, username: 'acc-1' } as never, { ...message, requestId: 'send-2' })
    expect(sent).toHaveLength(2)
  })
})

describe('pairing link', () => {
  const secret = 'A'.repeat(43)
  const link = (u: string): string => `everybox://pair-desktop?u=${encodeURIComponent(u)}&s=${secret}`

  it('accepts private, Tailscale and loopback addresses', () => {
    expect(parsePairingLink(link('http://192.168.1.50:47832,http://100.64.0.7:47832'))).toEqual({
      ok: true,
      urls: ['http://192.168.1.50:47832', 'http://100.64.0.7:47832'],
      secret
    })
    for (const u of ['http://10.0.0.5:47832', 'http://172.20.1.1:47832', 'http://127.0.0.1:47832', 'http://desk.tail1234.ts.net:47832', 'http://localhost:47832']) {
      expect(parsePairingLink(link(u)).ok).toBe(true)
    }
  })

  it('refuses any other address with a clear message', () => {
    for (const u of [
      'http://evil.example.invalid:47832',
      'http://8.8.8.8:47832',
      'http://100.128.0.1:47832',
      'http://172.32.0.1:47832',
      'http://192.169.1.1:47832',
      'http://192.168.1.300:47832',
      'https://192.168.1.50:47832',
      'http://192.168.1.50:47832/path',
      'http://user@192.168.1.50:47832',
      'http://ts.net.example.invalid:47832',
      'http://192.168.1.50:47832,http://evil.example.invalid'
    ]) {
      const parsed = parsePairingLink(link(u))
      expect(parsed.ok, u).toBe(false)
      expect(parsed.ok ? '' : parsed.error).toMatch(/only pairs with a desktop on your own network/)
    }
  })

  it('refuses a link without a strong secret or from somewhere else', () => {
    expect(parsePairingLink('everybox://pair-desktop?u=http://192.168.1.50:47832&c=123456').ok).toBe(false)
    expect(parsePairingLink(`everybox://pair-desktop?u=http://192.168.1.50:47832&s=${'A'.repeat(21)}`).ok).toBe(false)
    expect(parsePairingLink(`https://example.invalid/pair-desktop?u=http://192.168.1.50:47832&s=${secret}`).ok).toBe(false)
    expect(parsePairingLink(`everybox://pair-desktop?u=%E0%A4%A&s=${secret}`).ok).toBe(false)
  })

  it('is what the desktop shows in its QR code', () => {
    const shown = bridge.generatePairingCode()
    const parsed = parsePairingLink(shown.link)
    expect(bridge.getStatus().pairingLink).toBe(shown.link)
    if (shown.urls.length > 0 && parsed.ok) expect(parsed.urls).toEqual(shown.urls)
    expect(new URL(shown.link).searchParams.get('s')).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })
})

describe('which desktop a companion account belongs to', () => {
  const desktopAccount = (email: string, id = email) => ({ id, provider: 'imap', name: email, email, color: '', icon: '', calendarEnabled: true })
  const phoneAccount = (id: string, email: string, provider: string) => ({ id, email, provider }) as never

  it('never lets another desktop take over an account, and keys rows by email', async () => {
    phoneSecrets.set('companion_token:p-work', JSON.stringify({ deviceId: 'd', key: 'k', desktopId: 'desk-A' }))
    phoneSecrets.set('companion_token:p-old', 'bare-token-from-before')
    const phone = [
      phoneAccount('p-work', 'Work@Example.com', 'companion'),
      phoneAccount('p-direct', 'direct@example.com', 'imap'),
      phoneAccount('p-old', 'old@example.com', 'companion')
    ]
    const offered = [
      desktopAccount('work@example.com', 'same-id'),
      desktopAccount('WORK@example.com', 'same-id'),
      desktopAccount('direct@example.com'),
      desktopAccount('old@example.com'),
      desktopAccount('new@example.com')
    ]
    const states = async (desktopId: string) =>
      (await planCompanionAccounts(offered, desktopId, phone)).map((c) => [c.account.email.toLowerCase(), c.state])
    expect(await states('desk-B')).toEqual([
      ['work@example.com', 'other-desktop'],
      ['direct@example.com', 'direct'],
      ['old@example.com', 'other-desktop'],
      ['new@example.com', 'new']
    ])
    // The same id alone proves nothing: every phone ever paired with a desktop knows it
    expect((await states('desk-A'))[0]).toEqual(['work@example.com', 'unproven'])
    const proven = await planCompanionAccounts(offered, 'desk-A', phone, new Set(['p-work']))
    expect(proven[0].state).toBe('refresh')
  })

  it('offers to refresh an account only after the computer answered under the key it gave before', async () => {
    const creds = await pairPhone([bridgeUrl])
    const phone = [phoneAccount('m1', MARK.account, 'companion')]
    const again = await pairWithDesktopBridge({ urls: [bridgeUrl], secret: pairingSecret() }, phone)
    expect([...again.provenAccountIds]).toEqual(['m1'])
    const [same] = await planCompanionAccounts(again.accounts, again.credentials.desktopId, phone, again.provenAccountIds)
    expect(same.state).toBe('refresh')

    // Another computer that knows the id and the account, but holds only its own pairing secret
    const secret = randomBytes(32).toString('base64url')
    const claims = { deviceId: 'd', deviceKey: randomBytes(32).toString('base64url'), desktopId: creds.desktopId, hostName: 'DESK', accounts: again.accounts }
    const answer = answerAsDesktop(claims)
    const server = createServer((req, res) => {
      let text = ''
      req.on('data', (c) => (text += c))
      req.on('end', () => {
        const request = openCompanionRequest(JSON.parse(text), (d) => (d === undefined ? secret : null), Date.now())
        const body = request ? answer(request) : {}
        res.end(JSON.stringify(request ? sealCompanionReply(secret, request.nonce, { status: 200, body }, random) : { ok: false }))
      })
    })
    const url = `http://127.0.0.1:${await listen(server)}`
    const other = await pairWithDesktopBridge({ urls: [url], secret }, phone)
    const [claimed] = await planCompanionAccounts(other.accounts, other.credentials.desktopId, phone, other.provenAccountIds)
    expect(claimed.state).toBe('unproven')
    server.close()
  })

  it('stops pairing when the desktop lists the same account id or email twice', async () => {
    for (const listed of [
      [desktopAccount('a@example.com', 'x'), desktopAccount('b@example.com', 'x')],
      [desktopAccount('a@example.com', 'x'), desktopAccount('A@example.com ', 'y')]
    ]) {
      const secret = randomBytes(32).toString('base64url')
      const answer = answerAsDesktop({ deviceId: 'd', deviceKey: randomBytes(32).toString('base64url'), desktopId: 'desk', hostName: 'DESK', accounts: listed })
      const server = createServer((req, res) => {
        let text = ''
        req.on('data', (c) => (text += c))
        req.on('end', () => {
          const request = openCompanionRequest(JSON.parse(text), () => secret, Date.now())
          const body = request ? answer(request) : {}
          res.end(JSON.stringify(request ? sealCompanionReply(secret, request.nonce, { status: 200, body }, random) : {}))
        })
      })
      const url = `http://127.0.0.1:${await listen(server)}`
      await expect(pairWithDesktopBridge({ urls: [url], secret })).rejects.toThrow(/same account twice/)
      server.closeAllConnections()
      server.close()
    }
  })
})

describe('a device that cannot seal a valid request', () => {
  const junk = (): string => JSON.stringify(sealCompanionRequest(randomBytes(32).toString('base64url'), undefined, '/pair', {}, Date.now(), random))

  it('gets the same answer whether or not a pairing is active', async () => {
    const idle = await post(junk())
    bridge.generatePairingCode()
    const active = await post(junk())
    expect(active).toEqual(idle)
    expect(active.status).toBe(401)
  })

  it('cannot cancel the active pairing', async () => {
    const secret = pairingSecret()
    for (let i = 0; i < 6; i++) expect((await post(junk())).status).toBe(401)
    expect((await pairWithDesktopBridge({ urls: [bridgeUrl], secret })).accounts).toHaveLength(1)
  })

  it('is slowed down per source address, and the pairing survives it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const secret = pairingSecret()
    for (let i = 0; i < 10; i++) await post(junk())
    expect((await post(junk())).status).toBe(429)
    await expect(pairWithDesktopBridge({ urls: [bridgeUrl], secret })).rejects.toThrow()
    vi.setSystemTime(Date.now() + 61_000)
    expect((await pairWithDesktopBridge({ urls: [bridgeUrl], secret })).accounts).toHaveLength(1)
  })
})

describe('companion client hardening: restart retry & scaled knownMessageHashes', () => {
  it('retries automatically on sealed bridge_restarted 503 without claiming the phone is unpaired', async () => {
    const creds = await pairPhone([bridgeUrl])
    let attempts = 0
    const customServer = createServer((req, res) => {
      let text = ''
      req.on('data', (c) => (text += c))
      req.on('end', () => {
        attempts += 1
        const opened = openCompanionRequest(JSON.parse(text), () => creds.key, Date.now())
        if (!opened) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false }))
          return
        }
        const reply =
          attempts === 1
            ? { status: 503, body: { ok: false, code: 'bridge_restarted', retryable: true, error: 'Restarting' } }
            : { status: 200, body: { ok: true, durable: true } }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(sealCompanionReply(creds.key, opened.nonce, reply, random)))
      })
    })
    const url = `http://127.0.0.1:${await listen(customServer)}`
    try {
      await applyCompanionMutation({
        mobileAccountId: 'm1',
        baseUrl: url,
        desktopThreadId: 't-inbox',
        action: 'read'
      })
      expect(attempts).toBe(2)
    } finally {
      customServer.closeAllConnections()
      customServer.close()
    }
  })

  it('packs knownMessageHashes past 1,000 IDs so large mailboxes omit already-cached bodies', async () => {
    await pairPhone([bridgeUrl])
    const known = Array.from({ length: 1205 }, (_, i) => `cached-${i}`)
    known[1200] = 'm1'
    const synced = await syncCompanionAccount({
      mobileAccountId: 'm1',
      accountEmail: MARK.account,
      baseUrl: bridgeUrl,
      desktopAccountId: 'acc-1',
      knownMessageIds: known
    })
    expect(synced.messages).toHaveLength(1)
    expect(synced.messages[0].bodyOmitted).toBe(true)
    expect(synced.messages[0].bodyText).toBe('')
  })
})

describe('native Buffer base64url reply sealing & strict decoding invariants', () => {
  it('matches pure-JS toBase64Url byte-for-byte across edge lengths, 0..255, non-zero byteOffset views, and multi-MB buffers', () => {
    for (let len = 0; len <= 10; len++) {
      const bytes = new Uint8Array(randomBytes(len))
      expect(encodeBase64UrlBuffer(bytes)).toBe(toBase64Url(bytes))
    }

    const allBytes = new Uint8Array(256)
    for (let i = 0; i < 256; i++) allBytes[i] = i
    expect(encodeBase64UrlBuffer(allBytes)).toBe(toBase64Url(allBytes))

    const kb = new Uint8Array(randomBytes(1024))
    expect(encodeBase64UrlBuffer(kb)).toBe(toBase64Url(kb))

    // Subarray with non-zero byteOffset and trailing bytes in the backing ArrayBuffer
    const backing = new Uint8Array(randomBytes(64))
    for (const [start, end] of [
      [5, 5],
      [7, 8],
      [7, 9],
      [7, 10],
      [13, 47]
    ]) {
      const view = backing.subarray(start, end)
      expect(view.byteOffset).toBe(start)
      expect(encodeBase64UrlBuffer(view)).toBe(toBase64Url(view))
    }

    // Multi-megabyte payload with non-multiple-of-3 length
    const large = new Uint8Array(2 * 1024 * 1024 + 5)
    for (let i = 0; i < large.length; i++) large[i] = (i * 31 + 17) & 0xff
    const encodedBuf = encodeBase64UrlBuffer(large)
    expect(encodedBuf).toBe(toBase64Url(large))
    expect(encodedBuf).not.toContain('=')
    expect(encodedBuf).not.toContain('+')
    expect(encodedBuf).not.toContain('/')
  })

  it('produces identical wire envelopes and opens cleanly with openCompanionReply and openPairingAnswer', () => {
    const secret = randomBytes(32).toString('base64url')
    const requestNonce = randomBytes(24).toString('base64url')
    const fixedNonce = new Uint8Array(24)
    for (let i = 0; i < 24; i++) fixedNonce[i] = i + 1
    const fixedRandom = (n: number) => fixedNonce.subarray(0, n)

    const reply = {
      status: 200,
      body: {
        ok: true,
        greeting: 'Héllo — café 🚀',
        threads: [{ id: 't-1', bodyText: 'A'.repeat(256 * 1024) }]
      }
    }

    const jsEnvelope = sealCompanionReply(secret, requestNonce, reply, fixedRandom)
    const bufEnvelope = sealCompanionReply(secret, requestNonce, reply, fixedRandom, {
      encodeBase64Url: encodeBase64UrlBuffer
    })

    expect(bufEnvelope).toEqual(jsEnvelope)
    expect(openCompanionReply(secret, requestNonce, bufEnvelope)).toEqual(reply)

    const pairingBody = { deviceId: 'dev-1', deviceKey: 'key-1', hostName: 'HOST', accounts: [] }
    const jsPairing = sealPairingAnswer(secret, pairingBody, fixedRandom)
    const bufPairing = sealPairingAnswer(secret, pairingBody, fixedRandom, {
      encodeBase64Url: encodeBase64UrlBuffer
    })
    expect(bufPairing).toEqual(jsPairing)
    expect(openPairingAnswer(secret, bufPairing)).toEqual(pairingBody)
  })

  it('keeps fromBase64Url strict against non-base64url characters and invalid lengths', () => {
    const sample = new Uint8Array([0, 1, 2, 253, 254, 255])
    const valid = encodeBase64UrlBuffer(sample)
    expect(fromBase64Url(valid)).toEqual(sample)
    expect(fromBase64Url('')).toEqual(new Uint8Array(0))

    // Characters Node Buffer.from(..., 'base64url') would silently ignore must be rejected
    for (const invalid of [
      `${valid}=`,
      `${valid}==`,
      'abc+defg',
      'abc/defg',
      'abcd efgh',
      'abcd\nefgh',
      'abcd!efg',
      'abcdéefg',
      'A',
      'ABCDE'
    ]) {
      expect(fromBase64Url(invalid)).toBeNull()
    }
  })

  it('keeps packages/shared/src/companion.ts free of Node built-ins and Buffer references', () => {
    const source = readFileSync(resolve(__dirname, '..', 'packages/shared/src/companion.ts'), 'utf8')
    expect(source).not.toMatch(/\bBuffer\b/)
    expect(source).not.toMatch(/from\s+['"](?:node:)?(?:buffer|crypto|fs|path|http)['"]/)
  })
})
