import { pairAsPhone } from './pairing-helper'
import { request, type ClientRequest } from 'http'
import type { AddressInfo } from 'net'
import { mkdtemp, readdir, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomBytes } from 'crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CompanionBridge } from '../src/main/companion/bridge'
import { newPairingKeys, openCompanionReply, pairingCommitment, sealCompanionRequest } from '../packages/shared/src/companion'

type Device = { secret: string; deviceId?: string }
type Json = Record<string, unknown>

const accounts = [
  { id: 'acc-1', provider: 'imap', name: 'Work', email: 'work@example.com', isEnabled: true },
  { id: 'acc-off', provider: 'imap', name: 'Paused', email: 'paused@example.com', isEnabled: false }
]

interface Msg {
  id: string
  header?: string
  body: string
  html?: string
  folderRole?: string
  folderName?: string
}

let threads: Record<string, Json & { id: string; accountId: string; folderRole: string; messages: Json[] }>
let kv: Map<string, string>
let bridge: CompanionBridge
let sent: Json[]
let sendResult: () => Promise<Json>
let scheduled: Json[]
let calendar: Json[]
let eventEdits: Json[]
let uploadDir: string

function addThread(id: string, messages: Msg[], extra: Json = {}): void {
  threads[id] = {
    id,
    accountId: 'acc-1',
    subject: `Subject ${id}`,
    snippet: 'Snippet',
    folderRole: 'inbox',
    labels: [],
    isRead: true,
    isStarred: false,
    messageCount: messages.length,
    lastMessageAt: 1000,
    hasAttachments: false,
    category: 'people',
    latestFrom: { name: 'Pat', email: 'pat@example.com' },
    messages: messages.map((m, i) => ({
      id: m.id,
      accountId: 'acc-1',
      remoteId: `r-${m.id}`,
      messageIdHeader: m.header ?? `<${m.id}@example.com>`,
      from: { name: 'Pat', email: 'pat@example.com' },
      to: [],
      subject: 'Subject',
      snippet: 'Snippet',
      bodyText: m.body,
      bodyHtml: m.html ?? '',
      date: 1000 + i,
      isRead: true,
      isStarred: false,
      isSent: false,
      folderRole: m.folderRole ?? 'inbox',
      folderName: m.folderName,
      labels: [],
      attachments: []
    })),
    ...extra
  }
}

beforeEach(async () => {
  threads = {}
  kv = new Map([['companion_bridge_enabled', '1']])
  sent = []
  scheduled = []
  calendar = []
  eventEdits = []
  sendResult = async () => ({ ok: true })
  uploadDir = await mkdtemp(join(tmpdir(), 'everybox-test-uploads-'))
  const secretValues = new Map<string, string>()
  const db = {
    getRawKv: (k: string) => kv.get(k) ?? null,
    setRawKv: (k: string, v: string) => void kv.set(k, v),
    listAccounts: () => accounts,
    getAccount: (id: string) => accounts.find((a) => a.id === id),
    getThreadDetail: (id: string) => threads[id] ?? null,
    getThreadMetadata: (id: string) => threads[id] ?? null,
    getMessageBodies: (ids: string[], maxChars?: number) =>
      new Map(
        Object.values(threads)
          .flatMap((t) => t.messages)
          .filter((m) => ids.includes(String(m.id)))
          .map((m) => [String(m.id), { bodyText: String(m.bodyText).slice(0, maxChars), bodyHtml: String(m.bodyHtml).slice(0, maxChars) }])
      ),
    listThreads: (o: { mailbox: string }) => Object.values(threads).filter((t) => t.folderRole === o.mailbox),
    listFolders: () => [],
    listCalendarEvents: () => calendar,
    getCalendarEventById: (id: string) => calendar.find((e) => e.id === id) ?? null,
    listScheduledEmails: (ids?: string[]) => scheduled.filter((s) => !ids || ids.includes(String(s.accountId)))
  }
  const secrets = {
    get: (k: string) => secretValues.get(k),
    set: (k: string, v: string) => void secretValues.set(k, v),
    delete: (k: string) => void secretValues.delete(k)
  }
  const syncManager = { sendEmail: async (p: Json) => (sent.push(p), sendResult()) }
  bridge = new CompanionBridge(db as never, secrets as never, syncManager as never, () => undefined, {
    updateEvent: async (p: Json) => (eventEdits.push(p), { ok: true })
  } as never)
  bridge.setFileAccess({ uploadDir, resolveAttachment: async () => ({ ok: false, error: 'none' }) })
  // The real server on a free loopback port instead of the fixed one
  ;(bridge as unknown as { port: number }).port = 0
  bridge.start()
  await vi.waitFor(() => expect(listening()).toBeTruthy())
})

afterEach(async () => {
  bridge.stop()
  await rm(uploadDir, { recursive: true, force: true })
})

const listening = (): AddressInfo | null =>
  ((bridge as unknown as { server: { address(): AddressInfo | null } | null }).server?.address() ?? null) as AddressInfo | null

const random = (n: number): Uint8Array => new Uint8Array(randomBytes(n))

function open(): { req: ClientRequest; answer: Promise<{ status: number; json: Json } | 'closed'> } {
  const req = request({ host: '127.0.0.1', port: listening()!.port, method: 'POST', path: '/api/companion' })
  const answer = new Promise<{ status: number; json: Json } | 'closed'>((resolve) => {
    req.on('error', () => resolve('closed'))
    req.on('response', (res) => {
      let text = ''
      res.on('data', (c) => (text += c))
      res.on('error', () => resolve('closed'))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text || '{}') }))
    })
  })
  return { req, answer }
}

// Sends the headers and all of the body but its last byte; `finish` sends the rest
async function held(envelope: unknown): Promise<{ finish: () => void; answer: ReturnType<typeof open>['answer'] }> {
  const body = JSON.stringify(envelope)
  const { req, answer } = open()
  req.setHeader('Content-Length', Buffer.byteLength(body))
  req.write(body.slice(0, -1))
  await new Promise((r) => setTimeout(r, 60))
  return { finish: () => req.end(body.slice(-1)), answer }
}

async function call(device: Device, path: string, body: Json = {}): Promise<{ status: number; json: Json }> {
  const envelope = sealCompanionRequest(device.secret, device.deviceId, path, body, Date.now(), random)
  const { req, answer } = open()
  req.end(JSON.stringify(envelope))
  const res = await answer
  if (res === 'closed') throw new Error('connection closed')
  const reply = openCompanionReply(device.secret, envelope.n, res.json)
  return reply ? { status: reply.status, json: reply.body } : res
}

const pairingSecret = (): string => new URL(bridge.generatePairingCode().link).searchParams.get('s') ?? ''

async function pair(phoneId = 'phone-1'): Promise<Device> {
  const res = await pairAsPhone(bridge, call, pairingSecret(), { phoneId })
  return { secret: String(res.json.deviceKey), deviceId: String(res.json.deviceId) }
}

const seal = (d: Device, path: string, body: Json = {}) =>
  sealCompanionRequest(d.secret, d.deviceId, path, body, Date.now(), random)

describe('requests already open when access is taken away', () => {
  it('refuses a request finished after its phone was unpaired', async () => {
    const device = await pair()
    const slow = await held(seal(device, '/accounts'))
    bridge.revokeDevice(device.deviceId!)
    slow.finish()
    expect(await slow.answer).toMatchObject({ status: 401 })
  })

  it('refuses a pairing finished after the code was used or cancelled, and keeps the phone that paired', async () => {
    const secret = pairingSecret()
    const slow = await held(seal({ secret }, '/pair', { phoneId: 'late' }))
    const first = await pairAsPhone(bridge, call, secret, { phoneId: 'first' })
    expect(first.status).toBe(200)
    slow.finish()
    expect(await slow.answer).toMatchObject({ status: 401 })
    expect(bridge.listPairedDevices()).toHaveLength(1)
  })

  it('does not bring back a phone unpaired while another one was pairing', async () => {
    const old = await pair('old')
    const secret = pairingSecret()
    const keys = newPairingKeys(random)
    bridge.setPairingConfirmation(async () => (bridge.revokeDevice(old.deviceId!), true))
    await call({ secret }, '/pair/start', { phoneId: 'new', commitment: pairingCommitment(keys.publicKey) })
    expect((await call({ secret }, '/pair/confirm', { phoneKey: keys.publicKey })).status).toBe(200)
    expect(bridge.listPairedDevices()).toHaveLength(1)
    expect(bridge.listPairedDevices().map((d) => d.id)).not.toContain(old.deviceId)
  })

  it('judges the age of a request by when it has fully arrived', async () => {
    const device = await pair()
    const slow = await held(seal(device, '/accounts'))
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 6 * 60_000)
      slow.finish()
      expect(await slow.answer).toMatchObject({ status: 401 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('cuts every connection and forgets the pairing code when Phone Sync is turned off', async () => {
    const device = await pair()
    const slow = await held(seal(device, '/accounts'))
    bridge.generatePairingCode()
    bridge.setEnabled(false)
    slow.finish()
    expect(await slow.answer).toBe('closed')
    expect(bridge.getStatus().pairingLink).toBeNull()
  })

  it('gives a request a limited time to arrive', () => {
    const server = (bridge as unknown as { server: { requestTimeout: number; headersTimeout: number } }).server
    expect(server.requestTimeout).toBeLessThanOrEqual(60_000)
    expect(server.requestTimeout).toBeGreaterThan(0)
  })
})

type SyncThread = { id: string; messages: Array<{ id: string; bodyText: string; bodyHtml: string; bodyOmitted: boolean }> }

describe('large mail', () => {
  const MB = 1024 * 1024

  it('keeps every reply to a bounded size and delivers the rest over the next syncs', async () => {
    const device = await pair()
    for (let i = 0; i < 40; i++) addThread(`t-${i}`, [{ id: `m-${i}`, body: 'é'.repeat(400_000) }])
    const have = new Set<string>()
    let rounds = 0
    let token = ''
    while (!token && rounds < 12) {
      rounds++
      const res = await call(device, '/sync', { accountId: 'acc-1', includeCalendar: false, knownMessageIds: [...have] })
      expect(res.status).toBe(200)
      expect(JSON.stringify(res.json).length).toBeLessThan(24 * MB)
      const got = (res.json.threads as SyncThread[]).flatMap((t) => t.messages).filter((m) => !m.bodyOmitted)
      expect(got.every((m) => m.bodyText.length > 0)).toBe(true)
      for (const m of got) have.add(m.id)
      token = String(res.json.mailSyncToken || '')
    }
    expect(have.size).toBe(40)
    expect(rounds).toBeGreaterThan(1)
  }, 60_000)

  it('sends the start of one enormous message and says so, once', async () => {
    const device = await pair()
    addThread('t-big', [{ id: 'm-big', body: 'x'.repeat(30 * MB) }])
    const res = await call(device, '/sync', { accountId: 'acc-1', includeCalendar: false })
    const [m] = (res.json.threads as SyncThread[])[0].messages
    expect(m.bodyText.length).toBeLessThan(2 * MB)
    expect(m.bodyText).toMatch(/Open it on your computer/)
    expect(res.json.mailSyncToken).toBeTruthy()
  }, 30_000)

  it('sends a message whose pictures make it long with its layout, and the pictures when it is opened', async () => {
    const device = await pair()
    const picture = `data:image/png;base64,${'A'.repeat(2 * MB)}`
    const html = `<table><tr><td>Hello <b>there</b></td></tr></table><img src="${picture}"><div style="background:url(${picture})">end</div>`
    addThread('t-pic', [{ id: 'm-pic', body: 'Hello there', html }])
    addThread('t-long', [{ id: 'm-long', body: 'start', html: `<p>${'x'.repeat(2 * MB)}</p><img src="${picture}">` }])
    const res = await call(device, '/sync', { accountId: 'acc-1', includeCalendar: false })
    expect(JSON.stringify(res.json).length).toBeLessThan(MB)
    const byId = new Map((res.json.threads as SyncThread[]).flatMap((t) => t.messages).map((m) => [m.id, m]))
    expect(byId.get('m-pic')?.bodyText).toBe('Hello there')
    expect(byId.get('m-pic')?.bodyHtml).toMatch(/^<table>.*<img src="cid:[\w-]+"><div style="background:url\(cid:[\w-]+\)">end<\/div>$/)
    expect(byId.get('m-long')).toMatchObject({ bodyHtml: '', bodyText: expect.stringMatching(/Open it on your computer/) })
    // What the phone asks for when it opens a message that names a picture
    const opened = await call(device, '/thread/inline-images', { threadId: 't-pic' })
    expect((opened.json.messages as { bodyHtml: string }[])[0].bodyHtml).toBe(html)
  }, 60_000)

  it('does not let one message with countless recipients hold back the others', async () => {
    const device = await pair()
    addThread('t-wide', [{ id: 'm-wide', body: 'hello' }])
    const people = Array.from({ length: 200_000 }, (_, i) => ({ name: 'é'.repeat(10), email: `p${i}@example.com` }))
    Object.assign(threads['t-wide'].messages[0], { to: people, subject: 's'.repeat(5 * MB) })
    addThread('t-other', [{ id: 'm-other', body: 'other' }])
    const res = await call(device, '/sync', { accountId: 'acc-1', includeCalendar: false })
    const got = (res.json.threads as SyncThread[]).flatMap((t) => t.messages)
    expect(got.map((m) => [m.id, m.bodyText]).sort()).toEqual([['m-other', 'other'], ['m-wide', 'hello']])
    expect(JSON.stringify(res.json).length).toBeLessThan(2 * MB)
    expect(res.json.mailSyncToken).toBeTruthy()
  }, 60_000)

  it('goes on for as many replies as a phone needs that is getting somewhere', async () => {
    const device = await pair()
    // Six of these fill a reply
    for (let i = 0; i < 90; i++) addThread(`t-${i}`, [{ id: `m-${i}`, body: 'x'.repeat(1000_000), html: `<p>${'x'.repeat(1000_000)}</p>` }])
    const have = new Set<string>()
    let token = ''
    for (let round = 0; !token && round < 40; round++) {
      const res = await call(device, '/sync', { accountId: 'acc-1', includeCalendar: false, knownMessageIds: [...have] })
      for (const m of (res.json.threads as SyncThread[]).flatMap((t) => t.messages)) have.add(m.id)
      token = String(res.json.mailSyncToken || '')
    }
    expect(have.size).toBe(90)
  }, 120_000)

  it('stops offering the rest when the phone never says it has it', async () => {
    const device = await pair()
    for (let i = 0; i < 12; i++) addThread(`t-${i}`, [{ id: `m-${i}`, body: 'é'.repeat(400_000) }])
    let token = ''
    let rounds = 0
    while (!token && rounds < 40) {
      rounds++
      token = String((await call(device, '/sync', { accountId: 'acc-1', includeCalendar: false })).json.mailSyncToken || '')
    }
    expect(rounds).toBeLessThan(20)
  }, 60_000)

  it('answers with an error the phone can read when a reply cannot be made', async () => {
    const device = await pair()
    addThread('t-odd', [{ id: 'm-odd', body: 'text' }], { trackersBlocked: 1n })
    const res = await call(device, '/sync', { accountId: 'acc-1', includeCalendar: false })
    expect(res.status).toBe(500)
    expect(res.json.ok).toBe(false)
  })

  it('leaves a body out only for the very message the phone holds, not one that reuses its Message-ID', async () => {
    const device = await pair()
    addThread('t-decoy', [{ id: 'm-decoy', header: '<same@example.com>', body: 'decoy' }])
    addThread('t-real', [{ id: 'm-real', header: '<same@example.com>', body: 'the genuine notice' }])
    const res = await call(device, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      knownMessageIds: ['m-decoy', '<same@example.com>']
    })
    const byId = new Map((res.json.threads as SyncThread[]).flatMap((t) => t.messages).map((m) => [m.id, m]))
    expect(byId.get('m-decoy')?.bodyOmitted).toBe(true)
    expect(byId.get('m-real')?.bodyText).toBe('the genuine notice')
  })
})

describe('a calendar too large for one reply', () => {
  const START = Date.now()
  const fill = (n: number, chars: number): void => {
    calendar = Array.from({ length: n }, (_, i) => ({
      id: `e-${i}`,
      accountId: 'acc-1',
      calendarId: 'c',
      calendarName: 'Team',
      remoteId: `r-${i}`,
      title: `Meeting ${i}`,
      description: 'n'.repeat(chars),
      location: 'Room 1',
      startAt: START + i,
      endAt: START + i + 1,
      attendees: [{ email: 'pat@example.com' }],
      readOnly: false
    }))
  }
  const sync = async (): Promise<Json> => (await call(await pair(), '/sync', { accountId: 'acc-1' })).json

  it('arrives with every event, the later ones without their long notes', async () => {
    fill(1000, 10_000)
    const json = await sync()
    const events = json.calendarEvents as { id: string; title: string; description: string }[]
    expect(events).toHaveLength(1000)
    expect(events[0].description).toHaveLength(10_000)
    expect(events[999]).toMatchObject({ title: 'Meeting 999', location: 'Room 1' })
    expect(events[999].description).toMatch(/on your computer/)
    expect(JSON.stringify(json).length).toBeLessThan(9 * 1024 * 1024)
    expect(json.calendarCut).toBeUndefined()

    // Editing such an event on the phone does not put the short note in place of the real ones
    const device = await pair()
    const edit = { title: 'Moved', startAt: START, endAt: START + 1000, location: 'Room 2' }
    await call(device, '/calendar/update', { eventId: 'e-999', ...edit, description: `${events[999].description} Bring $& cash` })
    await call(device, '/calendar/update', { eventId: 'e-0', ...edit, description: 'Mine' })
    expect(eventEdits.map((e) => e.description)).toEqual([`${'n'.repeat(10_000)} Bring $& cash`, 'Mine'])
  }, 60_000)

  it('says so when not even that fits, so the phone keeps the rest', async () => {
    fill(60_000, 0)
    const json = await sync()
    expect((json.calendarEvents as Json[]).length).toBeLessThan(60_000)
    expect(json.calendarCut).toBe(true)
  }, 60_000)
})

describe('what a phone may leave on the computer', () => {
  const piece = (uploadId: string, bytes: number, offset = 0): Json => ({
    uploadId,
    offset,
    data: Buffer.alloc(bytes, 1).toString('base64')
  })

  it('limits how many files are waiting at once', async () => {
    const device = await pair()
    let refused = 0
    for (let i = 0; i < 130 && !refused; i++) {
      const res = await call(device, '/attachment/upload', piece(`upload-${String(i).padStart(4, '0')}`, 10))
      if (res.status !== 200) refused = res.status
    }
    expect(refused).toBe(413)
    expect((await readdir(uploadDir)).length).toBeLessThanOrEqual(100)
  }, 30_000)

  it('takes the pieces of one file one at a time', async () => {
    const device = await pair()
    await call(device, '/attachment/upload', piece('upload-same', 1000))
    const both = await Promise.all([1, 2].map(() => call(device, '/attachment/upload', piece('upload-same', 1000, 1000))))
    expect(both.map((r) => r.status).sort()).toEqual([200, 409])
  })

  it('refuses another scheduled message when many are already waiting, and one with an enormous text', async () => {
    const device = await pair()
    const later = Date.now() + 3600_000
    const message = { accountId: 'acc-1', to: ['pat@example.com'], subject: 'Hi', bodyText: 'x', scheduleAt: later }
    expect((await call(device, '/send', { ...message, bodyText: '&'.repeat(700_000) })).status).toBe(400)
    const fifty = (accountId: string, status: string): Json[] =>
      Array.from({ length: 50 }, (_, i) => ({ id: `${accountId}-${status}-${i}`, accountId, status, attachments: [] }))
    // Only messages of this account that still wait are counted
    scheduled = [...fifty('acc-1', 'failed'), ...fifty('acc-off', 'pending')]
    expect((await call(device, '/send', message)).status).toBe(200)
    expect(sent).toHaveLength(1)
    sent = []
    scheduled = fifty('acc-1', 'pending')
    expect((await call(device, '/send', message)).status).toBe(400)
    expect(sent).toHaveLength(0)
    expect((await call(device, '/send', { ...message, scheduleAt: undefined })).status).toBe(200)
  })

  it('sends once when the phone repeats a send it got no answer to', async () => {
    const device = await pair()
    let done: (v: Json) => void = () => undefined
    sendResult = () => new Promise((resolve) => (done = resolve))
    const message = { accountId: 'acc-1', to: ['pat@example.com'], subject: 'Hi', bodyText: 'One copy please' }
    const first = call(device, '/send', message)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    const second = call(device, '/send', message)
    await new Promise((r) => setTimeout(r, 50))
    done({ ok: true })
    expect((await first).status).toBe(200)
    expect((await second).status).toBe(200)
    expect(sent).toHaveLength(1)
    // Another message is another message
    const other = call(device, '/send', { ...message, bodyText: 'Two' })
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    done({ ok: false, error: 'Server said no' })
    expect((await other).status).toBe(500)
    // A send that failed can be tried again
    const again = call(device, '/send', { ...message, bodyText: 'Two' })
    await vi.waitFor(() => expect(sent).toHaveLength(3))
    done({ ok: true })
    expect((await again).status).toBe(200)
  })

  it('sends the same words twice when they are written twice, on a phone app that does not number its messages', async () => {
    const device = await pair()
    const message = { accountId: 'acc-1', to: ['pat@example.com'], subject: 'Hi', bodyText: 'On my way' }
    expect((await call(device, '/send', message)).status).toBe(200)
    expect((await call(device, '/send', message)).status).toBe(200)
    expect(sent).toHaveLength(2)
  })

  it('but once when that phone hung up before the answer and asks again', async () => {
    const device = await pair()
    let done: (v: Json) => void = () => undefined
    sendResult = () => new Promise((resolve) => (done = resolve))
    const message = { accountId: 'acc-1', to: ['pat@example.com'], subject: 'Hi', bodyText: 'On my way' }
    const { req } = open()
    req.end(JSON.stringify(seal(device, '/send', message)))
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    req.destroy()
    await new Promise((r) => setTimeout(r, 100))
    done({ ok: true })
    await new Promise((r) => setTimeout(r, 50))
    expect((await call(device, '/send', message)).status).toBe(200)
    expect(sent).toHaveLength(1)
  })
})
