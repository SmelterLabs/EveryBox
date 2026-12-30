import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { randomBytes } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pairAsPhone } from './pairing-helper'
import { GlassmailDB } from '../src/main/db/database'
import {
  COMPANION_FILE_CHUNK_BYTES,
  COMPANION_FILE_FETCH_MAX_CHUNK_BYTES,
  CompanionBridge
} from '../src/main/companion/bridge'
import { openCompanionReply, sealCompanionRequest } from '../packages/shared/src/companion'
import type { Account, Attachment, Folder, Message } from '../src/shared/types'

type Handler = { handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> }
type Reply = { status: number; json: Record<string, unknown> }
type Device = { secret: string; deviceId?: string }

let dir: string
let db: GlassmailDB
let server: Server
let bridge: CompanionBridge
let secretValues: Map<string, string>
let secretsGetSpy: ReturnType<typeof vi.fn>
let attachmentData: Buffer

function makeAccount(id: string, isEnabled = true): Account {
  return {
    id,
    provider: 'imap',
    name: `Account ${id}`,
    email: `${id}@example.com`,
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled,
    calendarEnabled: true,
    syncStatus: 'idle'
  } as Account
}

function addFolder(accountId: string, name: string, isHidden = false): void {
  const folder: Folder = {
    id: `${accountId}|${name}`,
    accountId,
    remoteId: name,
    name,
    path: name,
    role: 'custom',
    unreadCount: 0,
    totalCount: 0
  }
  db.upsertFolder(folder)
  if (isHidden) db.updateFolderPrefs(folder.id, { isHidden: true })
}

let seq = 0
function addMessageWithAttachment(opts: {
  accountId?: string
  threadKey: string
  folderRole?: Folder['role']
  folderName?: string
  labels?: string[]
  attachmentId: string
  size?: number
  bodyHtml?: string
}): { threadId: string; messageId: string; attachmentId: string } {
  const n = ++seq
  const accountId = opts.accountId ?? 'acc-1'
  const threadId = `${accountId}|${opts.threadKey}`
  const messageId = `${accountId}|msg-${n}`
  const attachment: Attachment = {
    id: opts.attachmentId,
    messageId,
    filename: 'report.bin',
    mimeType: 'application/octet-stream',
    size: opts.size ?? attachmentData.length,
    isInline: false,
    remoteAttachmentId: `part-${n}`
  }
  db.upsertMessageAndThread(
    {
      id: messageId,
      accountId,
      threadId,
      remoteId: `remote-${n}`,
      messageIdHeader: `<msg-${n}@example.com>`,
      from: { name: 'Alex Morgan', email: 'alex@partner.example' },
      to: [{ name: 'Owner', email: `${accountId}@example.com` }],
      cc: [],
      bcc: [],
      subject: `Subject ${opts.threadKey}`,
      snippet: 'Attached report',
      bodyText: 'Large plain body '.repeat(1000),
      bodyHtml: opts.bodyHtml ?? `<p>${'Huge HTML body '.repeat(5000)}</p>`,
      date: Date.now() - 10_000 + n,
      isRead: true,
      isStarred: false,
      isDraft: false,
      isSent: false,
      folderRole: opts.folderRole ?? 'inbox',
      folderName: opts.folderName ?? 'Inbox',
      labels: opts.labels ?? [],
      category: 'people',
      hasAttachments: true,
      attachments: [attachment],
      trackersBlocked: 0
    } as Message,
    opts.threadKey
  )
  return { threadId, messageId, attachmentId: opts.attachmentId }
}

function makeSecrets(): {
  get: (k: string) => string | undefined
  set: (k: string, v: string) => void
  delete: (k: string) => void
} {
  secretsGetSpy = vi.fn((k: string) => secretValues.get(k))
  return {
    get: secretsGetSpy,
    set: (k: string, v: string) => void secretValues.set(k, v),
    delete: (k: string) => void secretValues.delete(k)
  }
}

function createBridgeForDb(targetDb: GlassmailDB, secretsObj = makeSecrets()): CompanionBridge {
  const syncManager = { syncThreadMutationToRemote: async () => undefined }
  const b = new CompanionBridge(targetDb, secretsObj as never, syncManager as never, () => undefined)
  ;(b as unknown as { start(): void }).start = () => undefined
  b.setFileAccess({
    uploadDir: join(dir, 'uploads'),
    resolveAttachment: async () => {
      const filePath = join(dir, 'attachment-payload.bin')
      writeFileSync(filePath, attachmentData)
      return { ok: true, filePath, safeName: 'report.bin' }
    }
  })
  return b
}

beforeEach(async () => {
  seq = 0
  dir = mkdtempSync(join(tmpdir(), 'everybox-bridge-req-perf-'))
  db = new GlassmailDB(dir)
  db.upsertAccount(makeAccount('acc-1', true))
  db.upsertAccount(makeAccount('acc-off', false))
  db.setRawKv('companion_bridge_enabled', '1')
  addFolder('acc-1', 'Secret', true)
  attachmentData = randomBytes(COMPANION_FILE_FETCH_MAX_CHUNK_BYTES + 512 * 1024)
  secretValues = new Map<string, string>()
  bridge = createBridgeForDb(db)
  server = createServer((req, res) => void (bridge as unknown as Handler).handleRequest(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  bridge.stop()
  await new Promise<void>((resolve) => void server.close(() => resolve()))
  const raw = (db as unknown as { db: { close(): void; isOpen?: boolean } }).db
  if (raw.isOpen !== false) raw.close()
  rmSync(dir, { recursive: true, force: true })
})

const random = (n: number): Uint8Array => new Uint8Array(randomBytes(n))

function postTo(targetServer: Server, body: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: (targetServer.address() as AddressInfo).port, method: 'POST', path: '/api/companion' },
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

async function callOn(
  targetServer: Server,
  device: Device,
  path: string,
  body: Record<string, unknown> = {}
): Promise<Reply> {
  const envelope = sealCompanionRequest(device.secret, device.deviceId, path, body, Date.now(), random)
  const res = await postTo(targetServer, envelope)
  const reply = openCompanionReply(device.secret, envelope.n, res.json)
  return reply ? { status: reply.status, json: reply.body } : res
}

async function pair(phoneId = 'phone-1', deviceName = 'Test Phone'): Promise<Device> {
  const secret = new URL(bridge.generatePairingCode().link).searchParams.get('s') ?? ''
  const res = await pairAsPhone(
    bridge,
    (d, path, body) => callOn(server, d, path, body),
    secret,
    { phoneId, deviceName }
  )
  return { secret: String(res.json.deviceKey), deviceId: String(res.json.deviceId) }
}

describe('CompanionBridge per-request performance & security invariants', () => {
  it('debounces seen-nonce SQLite writes across request bursts, rejects replays immediately, and flushes synchronously on stop()', async () => {
    const device = await pair()
    const setRawKvSpy = vi.spyOn(db, 'setRawKv')
    setRawKvSpy.mockClear()

    // Send 10 authenticated requests quickly; save the first envelope for replay testing
    const firstEnvelope = sealCompanionRequest(device.secret, device.deviceId, '/accounts', {}, Date.now(), random)
    const firstRes = await postTo(server, firstEnvelope)
    expect(openCompanionReply(device.secret, firstEnvelope.n, firstRes.json)?.status).toBe(200)

    for (let i = 0; i < 9; i++) {
      const res = await callOn(server, device, '/accounts')
      expect(res.status).toBe(200)
    }

    // No synchronous SQLite writes for companion_seen_nonces occurred during the burst
    const nonceWritesBeforeFlush = setRawKvSpy.mock.calls.filter(([key]) => key === 'companion_seen_nonces')
    expect(nonceWritesBeforeFlush).toHaveLength(0)

    // Replaying the first envelope before flush is rejected immediately via in-memory seenNonces
    const replayBeforeFlush = await postTo(server, firstEnvelope)
    expect(replayBeforeFlush.status).toBe(401)

    // Calling stop() flushes synchronously in one write
    bridge.stop()
    const nonceWritesAfterStop = setRawKvSpy.mock.calls.filter(([key]) => key === 'companion_seen_nonces')
    expect(nonceWritesAfterStop).toHaveLength(1)
    const stored = JSON.parse(db.getRawKv('companion_seen_nonces') || '[]') as Array<[string, number]>
    expect(stored.some(([nonce]) => nonce === firstEnvelope.n)).toBe(true)

    // A fresh bridge instance constructed after restart loads the flushed nonces and still rejects the replay
    const restartedBridge = createBridgeForDb(db, {
      get: (k: string) => secretValues.get(k),
      set: (k: string, v: string) => void secretValues.set(k, v),
      delete: (k: string) => void secretValues.delete(k)
    })
    const restartedServer = createServer((req, res) => void (restartedBridge as unknown as Handler).handleRequest(req, res))
    await new Promise<void>((resolve) => restartedServer.listen(0, '127.0.0.1', resolve))
    try {
      const replayAfterRestart = await postTo(restartedServer, firstEnvelope)
      expect(replayAfterRestart.status).toBe(401)
    } finally {
      restartedBridge.stop()
      await new Promise<void>((resolve) => void restartedServer.close(() => resolve()))
    }
  })

  it('persists debounced seen nonces automatically when the debounce timer fires and flushes immediately for mutating routes', async () => {
    const shared = addMessageWithAttachment({ threadKey: 't-mut', attachmentId: 'att-mut' })
    const device = await pair()
    const setRawKvSpy = vi.spyOn(db, 'setRawKv')
    setRawKvSpy.mockClear()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    // Read-only route debounces seen-nonce persistence
    const res = await callOn(server, device, '/accounts')
    expect(res.status).toBe(200)
    expect(setRawKvSpy.mock.calls.filter(([key]) => key === 'companion_seen_nonces')).toHaveLength(0)

    vi.advanceTimersByTime(2_050)
    expect(setRawKvSpy.mock.calls.filter(([key]) => key === 'companion_seen_nonces')).toHaveLength(1)

    // State-changing route (/mutate) persists its nonce immediately so replays fail even after a crash
    setRawKvSpy.mockClear()
    const mutEnvelope = sealCompanionRequest(
      device.secret,
      device.deviceId,
      '/mutate',
      { threadId: shared.threadId, action: 'unread' },
      Date.now(),
      random
    )
    const mutRes = await postTo(server, mutEnvelope)
    expect(openCompanionReply(device.secret, mutEnvelope.n, mutRes.json)?.status).toBe(200)
    expect(setRawKvSpy.mock.calls.filter(([key]) => key === 'companion_seen_nonces')).toHaveLength(1)
    const stored = JSON.parse(db.getRawKv('companion_seen_nonces') || '[]') as Array<[string, number]>
    expect(stored.some(([nonce]) => nonce === mutEnvelope.n)).toBe(true)
  })

  it('caches decrypted paired devices in memory and invalidates immediately on pair, revokeDevice, and revokeTokens', async () => {
    const devA = await pair('phone-a', 'Phone A')
    secretsGetSpy.mockClear()

    // 15 authenticated requests must not call secrets.get('companion:devices') again
    for (let i = 0; i < 15; i++) {
      const res = await callOn(server, devA, '/accounts')
      expect(res.status).toBe(200)
    }
    expect(secretsGetSpy.mock.calls.filter(([k]) => k === 'companion:devices')).toHaveLength(0)

    // Pairing a second phone updates the in-memory cache immediately
    const devB = await pair('phone-b', 'Phone B')
    expect((await callOn(server, devA, '/accounts')).status).toBe(200)
    expect((await callOn(server, devB, '/accounts')).status).toBe(200)
    expect(secretsGetSpy.mock.calls.filter(([k]) => k === 'companion:devices')).toHaveLength(0)

    // Revoking devA rejects devA immediately while devB keeps working (still zero DPAPI decrypts)
    bridge.revokeDevice(devA.deviceId!)
    expect((await callOn(server, devA, '/accounts')).status).toBe(401)
    expect((await callOn(server, devB, '/accounts')).status).toBe(200)
    expect(secretsGetSpy.mock.calls.filter(([k]) => k === 'companion:devices')).toHaveLength(0)

    // Revoking all tokens rejects devB immediately
    bridge.revokeTokens()
    expect((await callOn(server, devB, '/accounts')).status).toBe(401)
  })

  it('/attachment/fetch uses metadata-only lookup (never getThreadDetail), supports chunkBytes up to 1 MiB, and enforces withheld/shared checks', async () => {
    const shared = addMessageWithAttachment({ threadKey: 't-shared', attachmentId: 'att-shared' })
    const hiddenThread = addMessageWithAttachment({
      threadKey: 't-hidden',
      folderRole: 'custom',
      folderName: 'Secret',
      attachmentId: 'att-hidden'
    })
    // Thread in Inbox containing a second message filed in a hidden folder
    const mixedInbox = addMessageWithAttachment({ threadKey: 't-mixed', folderRole: 'inbox', attachmentId: 'att-mixed-ok' })
    const mixedHiddenMsg = addMessageWithAttachment({
      threadKey: 't-mixed',
      folderRole: 'custom',
      folderName: 'Secret',
      attachmentId: 'att-mixed-secret'
    })
    // Ensure thread row stays in inbox so message-level withholding is specifically exercised
    db.db.prepare("UPDATE threads SET folder_role = 'inbox', folder_name = 'Inbox' WHERE id = ?").run(mixedInbox.threadId)
    const disabledAccount = addMessageWithAttachment({
      accountId: 'acc-off',
      threadKey: 't-off',
      attachmentId: 'att-off'
    })

    const device = await pair()
    const getThreadDetailSpy = vi.spyOn(db, 'getThreadDetail')
    const getThreadMetadataSpy = vi.spyOn(db, 'getThreadMetadata')
    const getAttachmentAuthSpy = vi.spyOn(db, 'getAttachmentAuthMetadata')

    // 1. Default chunkBytes (omitted) -> 256 KiB chunks, byte-exact streaming, zero getThreadDetail calls
    const defaultPieces: Buffer[] = []
    let offset = 0
    while (true) {
      const res = await callOn(server, device, '/attachment/fetch', { ...shared, offset })
      expect(res.status).toBe(200)
      const piece = Buffer.from(String(res.json.data), 'base64')
      expect(piece.length).toBeLessThanOrEqual(COMPANION_FILE_CHUNK_BYTES)
      defaultPieces.push(piece)
      offset += piece.length
      if (res.json.done) break
    }
    expect(Buffer.concat(defaultPieces).equals(attachmentData)).toBe(true)
    expect(defaultPieces.length).toBe(Math.ceil(attachmentData.length / COMPANION_FILE_CHUNK_BYTES))
    expect(getThreadDetailSpy).not.toHaveBeenCalled()
    expect(getThreadMetadataSpy).not.toHaveBeenCalled()
    expect(getAttachmentAuthSpy).toHaveBeenCalledTimes(defaultPieces.length)

    // 2. Explicit 1 MiB chunkBytes -> 2 chunks for 1.5 MiB payload, byte-exact
    const firstLarge = await callOn(server, device, '/attachment/fetch', {
      ...shared,
      offset: 0,
      chunkBytes: COMPANION_FILE_FETCH_MAX_CHUNK_BYTES
    })
    expect(firstLarge.status).toBe(200)
    expect(firstLarge.json.done).toBe(false)
    const largeChunk1 = Buffer.from(String(firstLarge.json.data), 'base64')
    expect(largeChunk1.length).toBe(COMPANION_FILE_FETCH_MAX_CHUNK_BYTES)

    const secondLarge = await callOn(server, device, '/attachment/fetch', {
      ...shared,
      offset: largeChunk1.length,
      chunkBytes: COMPANION_FILE_FETCH_MAX_CHUNK_BYTES
    })
    expect(secondLarge.status).toBe(200)
    expect(secondLarge.json.done).toBe(true)
    const largeChunk2 = Buffer.from(String(secondLarge.json.data), 'base64')
    expect(Buffer.concat([largeChunk1, largeChunk2]).equals(attachmentData)).toBe(true)

    // 3. Oversized chunkBytes is clamped to 1 MiB; invalid chunkBytes defaults to 256 KiB
    const clamped = await callOn(server, device, '/attachment/fetch', {
      ...shared,
      offset: 0,
      chunkBytes: 5 * 1024 * 1024
    })
    expect(clamped.status).toBe(200)
    expect(Buffer.from(String(clamped.json.data), 'base64').length).toBe(COMPANION_FILE_FETCH_MAX_CHUNK_BYTES)

    for (const badChunk of [0, -100, 'huge', null]) {
      const fallback = await callOn(server, device, '/attachment/fetch', {
        ...shared,
        offset: 0,
        chunkBytes: badChunk
      })
      expect(fallback.status).toBe(200)
      expect(Buffer.from(String(fallback.json.data), 'base64').length).toBe(COMPANION_FILE_CHUNK_BYTES)
    }

    // 4. Security checks: withheld thread, withheld message, disabled account, mismatched threadId -> 404
    expect((await callOn(server, device, '/attachment/fetch', hiddenThread)).status).toBe(404)
    expect((await callOn(server, device, '/attachment/fetch', mixedHiddenMsg)).status).toBe(404)
    expect((await callOn(server, device, '/attachment/fetch', disabledAccount)).status).toBe(404)
    expect(
      (
        await callOn(server, device, '/attachment/fetch', {
          threadId: mixedInbox.threadId,
          messageId: shared.messageId,
          attachmentId: shared.attachmentId
        })
      ).status
    ).toBe(404)
    expect((await callOn(server, device, '/attachment/fetch', mixedInbox)).status).toBe(200)

    // getThreadDetail was never touched across every fetch and denial
    expect(getThreadDetailSpy).not.toHaveBeenCalled()
    expect(getThreadMetadataSpy).not.toHaveBeenCalled()
  })
})
