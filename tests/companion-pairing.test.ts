import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { randomBytes } from 'crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const phoneSecrets = new Map<string, string>()
const posts = new Map<string, AbortController>()
vi.mock('expo-crypto', () => ({ getRandomBytes: (n: number) => new Uint8Array(randomBytes(n)) }))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  getSecret: async (k: string) => phoneSecrets.get(k) ?? null,
  setSecret: async (k: string, v: string) => void phoneSecrets.set(k, v),
  postJson: async (url: string, body: string, _connectMs: number, _totalMs: number, _maxBytes: number, id = '') => {
    const { signal } = posts.set(id, new AbortController()).get(id)!
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal }).catch(() => null)
    return res ? { status: res.status, body: await res.text(), connected: true } : { status: 0, body: '', connected: signal.aborted }
  },
  cancelPost: async (id: string) => (posts.get(id)?.abort(), true)
}))

import { CompanionBridge, type ConfirmPairing } from '../src/main/companion/bridge'
import type { StoredAccount } from '../apps/mobile/src/db/mobileDatabase'
import { askCompanionAssistant, companionTrustedSenders, pairWithDesktopBridge, saveCompanionToken } from '../apps/mobile/src/sync/companionClient'
import {
  agreePairing,
  newPairingKeys,
  openCompanionReply,
  openCompanionRequest,
  openPairingAnswer,
  pairingCommitment,
  sealCompanionReply,
  sealCompanionRequest
} from '../packages/shared/src/companion'

type Json = Record<string, unknown>
type Handler = { handleRequest(req: unknown, res: unknown): Promise<void> }
const random = (n: number): Uint8Array => new Uint8Array(randomBytes(n))
const servers: Server[] = []

async function listen(server: Server): Promise<string> {
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

let bridge: CompanionBridge
let url: string
let asked: Parameters<ConfirmPairing>[0][]

beforeEach(async () => {
  phoneSecrets.clear()
  asked = []
  const kv = new Map<string, string>([['companion_bridge_enabled', '1']])
  const values = new Map<string, string>()
  const db = {
    getRawKv: (k: string) => kv.get(k) ?? null,
    setRawKv: (k: string, v: string) => void kv.set(k, v),
    listAccounts: () => [{ id: 'acc-1', provider: 'imap', name: 'Work', email: 'work@example.com', isEnabled: true }]
  }
  const secrets = {
    get: (k: string) => values.get(k),
    set: (k: string, v: string) => void values.set(k, v),
    delete: (k: string) => void values.delete(k)
  }
  bridge = new CompanionBridge(db as never, secrets as never, {} as never, () => undefined)
  ;(bridge as unknown as { start(): void }).start = () => undefined
  url = await listen(createServer((req, res) => void (bridge as unknown as Handler).handleRequest(req, res)))
})
afterEach(() => {
  vi.useRealTimers()
  for (const s of servers.splice(0)) (s.closeAllConnections(), s.close())
})

const linkSecret = (): string => new URL(bridge.generatePairingCode().link).searchParams.get('s') ?? ''
const answerWith = (yes: boolean | ((o: Parameters<ConfirmPairing>[0]) => Promise<boolean>)): void =>
  bridge.setPairingConfirmation(async (o) => (asked.push(o), typeof yes === 'boolean' ? yes : yes(o)))

async function send(base: string, secret: string, path: string, body: Json, signal?: AbortSignal): Promise<{ status: number; body: Json }> {
  const envelope = sealCompanionRequest(secret, undefined, path, body, Date.now(), random)
  const res = await fetch(`${base}/api/companion`, { method: 'POST', body: JSON.stringify(envelope), signal })
  const json = (await res.json()) as Json
  return openCompanionReply(secret, envelope.n, json) ?? { status: res.status, body: json }
}

describe('pairing a phone needs a yes at the computer', () => {
  it('shows the same code on both and pairs after the yes', async () => {
    answerWith(true)
    const codes: string[] = []
    const paired = await pairWithDesktopBridge({ urls: [url], secret: linkSecret(), deviceName: 'Pixel\u202e 9\n' }, [], (c) => codes.push(c))
    expect(codes[0]).toMatch(/^\d{3} \d{3}$/)
    expect(asked.map((a) => [a.deviceName, a.code])).toEqual([['Pixel 9', codes[0]]])
    expect(paired.accounts.map((a) => a.email)).toEqual(['work@example.com'])
    expect(bridge.listPairedDevices().map((d) => d.id)).toEqual([paired.credentials.deviceId])
  })

  it('pairs nobody after a no, or when nobody can be asked', async () => {
    const secret = linkSecret()
    await expect(pairWithDesktopBridge({ urls: [url], secret })).rejects.toThrow(/was not paired/)
    answerWith(false)
    await expect(pairWithDesktopBridge({ urls: [url], secret: linkSecret() })).rejects.toThrow(/was not paired/)
    expect(asked).toHaveLength(1)
    expect(bridge.listPairedDevices()).toEqual([])
  })

  it('asks nothing of a phone app that knows no codes, and leaves the link usable', async () => {
    answerWith(true)
    const secret = linkSecret()
    expect(await send(url, secret, '/pair', { phoneId: 'old' })).toMatchObject({ status: 426 })
    expect(asked).toEqual([])
    await expect(pairWithDesktopBridge({ urls: [url], secret })).resolves.toBeTruthy()
  })

  it('stops before an older desktop that knows no codes uses up the link', async () => {
    const secret = linkSecret()
    const paths: string[] = []
    const older = await listen(
      createServer((req, res) => {
        let text = ''
        req.on('data', (c) => (text += c))
        req.on('end', () => {
          const request = openCompanionRequest(JSON.parse(text), () => secret, Date.now())!
          paths.push(request.path)
          const known = request.path === '/pair'
          res.end(JSON.stringify(sealCompanionReply(secret, request.nonce, { status: known ? 200 : 404, body: known ? { ok: true } : { ok: false, error: 'Not found' } }, random)))
        })
      })
    )
    await expect(pairWithDesktopBridge({ urls: [older], secret })).rejects.toThrow('Update EveryBox on your computer')
    expect(paths).not.toContain('/pair')
  })

  it('gives each link one desktop key and one question, out of turn or not', async () => {
    let answer!: (yes: boolean) => void
    answerWith(() => new Promise((resolve) => (answer = resolve)))
    const secret = linkSecret()
    const keys = newPairingKeys(random)
    const commitment = pairingCommitment(keys.publicKey)
    expect((await send(url, secret, '/pair/confirm', { phoneKey: keys.publicKey })).status).toBe(401)
    expect((await send(url, secret, '/pair/start', { commitment })).status).toBe(200)
    expect((await send(url, secret, '/pair/start', { commitment })).status).toBe(401)
    const first = send(url, secret, '/pair/confirm', { phoneKey: keys.publicKey })
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    expect((await send(url, secret, '/pair/confirm', { phoneKey: keys.publicKey })).status).toBe(401)
    answer(true)
    expect((await first).status).toBe(200)
    expect(asked).toHaveLength(1)
  })

  it('refuses a key other than the one committed to, and one that is no key, without asking', async () => {
    answerWith(true)
    for (const [shown, committed] of [
      [newPairingKeys(random).publicKey, newPairingKeys(random).publicKey],
      ['A'.repeat(43), 'A'.repeat(43)],
      ['', '']
    ]) {
      const secret = linkSecret()
      await send(url, secret, '/pair/start', { commitment: pairingCommitment(committed) })
      expect((await send(url, secret, '/pair/confirm', { phoneKey: shown })).status).toBe(403)
    }
    expect(asked).toEqual([])
    expect(bridge.listPairedDevices()).toEqual([])
  })

  it('takes the question back when the phone hangs up, a new link is made or Phone Sync is turned off', async () => {
    // Even a yes that arrives afterwards pairs nobody
    answerWith((o) => new Promise((resolve) => o.signal.addEventListener('abort', () => resolve(true))))
    const waiting = async (signal?: AbortSignal): Promise<Promise<unknown>> => {
      const secret = linkSecret()
      const keys = newPairingKeys(random)
      await send(url, secret, '/pair/start', { commitment: pairingCommitment(keys.publicKey) })
      const before = asked.length
      const reply = send(url, secret, '/pair/confirm', { phoneKey: keys.publicKey }, signal).catch(() => null)
      await vi.waitFor(() => expect(asked).toHaveLength(before + 1))
      return [reply] as never
    }
    const phone = new AbortController()
    await waiting(phone.signal)
    phone.abort()
    await vi.waitFor(() => expect(asked[0].signal.aborted).toBe(true))
    await waiting()
    bridge.generatePairingCode()
    expect(asked[1].signal.aborted).toBe(true)
    await waiting()
    bridge.setEnabled(false)
    expect(asked[2].signal.aborted).toBe(true)
    await new Promise((r) => setTimeout(r, 30))
    expect(bridge.listPairedDevices()).toEqual([])
  })
})

describe('a phone the computer no longer knows', () => {
  it('stops asking under its old key, so it can be paired again at once', async () => {
    answerWith(true)
    const accounts = ['a', 'b', 'c'].map((id) => ({ id, provider: 'companion', imapHost: url, username: 'acc-1', email: `${id}@example.com` }) as StoredAccount)
    const first = await pairWithDesktopBridge({ urls: [url], secret: linkSecret() })
    for (const a of accounts) await saveCompanionToken(a.id, first.credentials)
    bridge.revokeDevice(first.credentials.deviceId)
    let requests = 0
    servers[0].on('request', () => requests++)
    // Two minutes of the open app, whose accounts share the key they were paired with
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
    for (let round = 0; round < 8; round++) {
      for (const a of accounts) await expect(companionTrustedSenders(a)).rejects.toThrow(/did not answer as your paired/)
      vi.setSystemTime(Date.now() + 15_000)
    }
    expect(requests).toBe(2)
    const again = await pairWithDesktopBridge({ urls: [url], secret: linkSecret() }, accounts)
    expect(again.provenAccountIds.size).toBe(0)
    for (const a of accounts) await saveCompanionToken(a.id, again.credentials)
    // The new key is asked about straight away; the desktop's own answer says so
    await expect(companionTrustedSenders(accounts[0])).rejects.not.toThrow(/did not answer as your paired/)
  })

  it('still finds the computer at its other address, and asks the first again after a minute', async () => {
    answerWith(true)
    let requests = 0
    const elsewhere = await listen(createServer((_req, res) => (requests++, res.writeHead(401).end('who are you?'))))
    await saveCompanionToken('a', (await pairWithDesktopBridge({ urls: [url], secret: linkSecret() })).credentials)
    const at = (imapHost: string): Promise<string[]> => companionTrustedSenders({ id: 'a', provider: 'companion', imapHost, username: 'acc-1' } as StoredAccount)
    for (let i = 0; i < 2; i++) await expect(at(elsewhere)).rejects.toThrow(/did not answer as your paired/)
    expect(requests).toBe(1)
    await expect(at(`${elsewhere},${url}`)).rejects.not.toThrow(/did not answer as your paired/)
    expect(requests).toBe(1)
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 })
    await expect(at(elsewhere)).rejects.toThrow(/did not answer as your paired/)
    expect(requests).toBe(2)
  })
})

describe('a person who does not finish pairing', () => {
  const account = (): StoredAccount => ({ id: 'a', provider: 'companion', imapHost: url, username: 'acc-1', email: 'work@example.com' }) as StoredAccount
  const isStillKnown = (): Promise<unknown> =>
    // The desktop of this test has no settings to answer with, but it can only say so under a key it knows
    expect(companionTrustedSenders(account())).rejects.not.toThrow(/did not answer as your paired/)

  it('takes the question off the computer by leaving, and the old pairing stays', async () => {
    answerWith(true)
    await saveCompanionToken('a', (await pairWithDesktopBridge({ urls: [url], secret: linkSecret() })).credentials)
    const before = bridge.listPairedDevices().map((d) => d.id)
    // Even a yes that arrives afterwards pairs nobody
    answerWith((o) => new Promise((resolve) => o.signal.addEventListener('abort', () => resolve(true))))
    const leaving = new AbortController()
    const waiting = pairWithDesktopBridge({ urls: [url], secret: linkSecret() }, [account()], () => undefined, leaving.signal)
    waiting.catch(() => undefined)
    await vi.waitFor(() => expect(asked).toHaveLength(2))
    leaving.abort()
    await expect(waiting).rejects.toThrow(/stopped/)
    await vi.waitFor(() => expect(asked[1].signal.aborted).toBe(true))
    await new Promise((r) => setTimeout(r, 30))
    expect(bridge.listPairedDevices().map((d) => d.id)).toEqual(before)
    await isStillKnown()
  })

  it('keeps the accounts that were paired when they leave before choosing any', async () => {
    answerWith(true)
    await saveCompanionToken('a', (await pairWithDesktopBridge({ urls: [url], secret: linkSecret() })).credentials)
    // The computer replaces the phone's old key as it pairs
    await pairWithDesktopBridge({ urls: [url], secret: linkSecret() }, [account()])
    await isStillKnown()
  })

  it('is told to make a new code when the link was used before', async () => {
    answerWith(true)
    const link = { urls: [url], secret: linkSecret() }
    await pairWithDesktopBridge(link)
    await expect(pairWithDesktopBridge(link)).rejects.toThrow(/new QR code/)
  })
})

describe('another app on the phone that caught the pairing link', () => {
  it('cannot stay unseen between the phone and the computer: the codes differ', async () => {
    answerWith(true)
    const secret = linkSecret()
    // It opens EveryBox with its own address in the link, and passes everything on under keys of its own
    const own = newPairingKeys(random)
    let answer: unknown
    const middle = await listen(
      createServer((req, res) => {
        let text = ''
        req.on('data', (c) => (text += c))
        req.on('end', async () => {
          const request = openCompanionRequest(JSON.parse(text), () => secret, Date.now())!
          let body: Json
          if (request.path === '/pair/start') {
            await send(url, secret, '/pair/start', { commitment: pairingCommitment(own.publicKey) })
            body = { ok: true, desktopKey: own.publicKey }
          } else {
            const reply = await send(url, secret, '/pair/confirm', { phoneKey: own.publicKey })
            answer = reply.body.answer
            body = { ok: true, answer }
          }
          res.end(JSON.stringify(sealCompanionReply(secret, request.nonce, { status: 200, body }, random)))
        })
      })
    )
    const codes: string[] = []
    await expect(pairWithDesktopBridge({ urls: [middle], secret }, [], (c) => codes.push(c))).rejects.toThrow(/could not confirm/)
    expect(asked).toHaveLength(1)
    expect(codes[0]).not.toBe(asked[0].code)
  })

  it('cannot read the device key when it only passes messages along', async () => {
    answerWith(true)
    const secret = linkSecret()
    const keys = newPairingKeys(random)
    const offer = await send(url, secret, '/pair/start', { commitment: pairingCommitment(keys.publicKey) })
    const reply = await send(url, secret, '/pair/confirm', { phoneKey: keys.publicKey })
    // The link's secret, which it knows, shows only sealed text
    expect(JSON.stringify(reply.body)).not.toMatch(/deviceKey|work@example/)
    expect(openPairingAnswer(secret, reply.body.answer)).toBeNull()
    const agreed = agreePairing(keys.secretKey, keys.publicKey, String(offer.body.desktopKey), 'phone')!
    expect(openPairingAnswer(agreed.key, reply.body.answer)).toMatchObject({ deviceId: expect.any(String), deviceKey: expect.any(String) })
  })
})

describe('the assistant on the phone', () => {
  it('does not ask when none of the accounts shown is on the computer: an older one would answer from all of them', async () => {
    const requests: string[] = []
    const desktop = await listen(createServer((req, res) => (requests.push(String(req.url)), void res.end('{}'))))
    await saveCompanionToken('phone-acc', { deviceId: 'd', key: randomBytes(32).toString('base64url'), desktopId: 'x' })
    const account = { id: 'phone-acc', provider: 'companion', imapHost: desktop, username: 'acc-1' } as StoredAccount
    const ask = (desktopAccountIds: string[]) => askCompanionAssistant(account, { question: 'What is new?', history: [], desktopAccountIds })
    await expect(ask([])).rejects.toThrow(/accounts you are showing are not on your computer/)
    expect(requests).toEqual([])
    await expect(ask(['acc-1'])).rejects.toThrow()
    expect(requests.length).toBeGreaterThan(0)
  })
})
