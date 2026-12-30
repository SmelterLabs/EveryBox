import { createHash, randomBytes } from 'crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  openCompanionRequest,
  sealCompanionReply
} from '../packages/shared/src/companion'

const secrets = vi.hoisted(() => new Map<string, string>())
const getSecretSpy = vi.hoisted(() =>
  vi.fn(async (key: string) => secrets.get(key) ?? null)
)
const cancelledNonces = vi.hoisted(() => [] as string[])
const postCalls = vi.hoisted(
  () => [] as Array<{ url: string; path: string; body: Record<string, unknown>; nonce: string }>
)
const postHandler = vi.hoisted(() => ({
  fn: null as
    | null
    | ((
        url: string,
        rawBody: string,
        connectMs: number,
        totalMs: number,
        maxBytes: number,
        id: string
      ) => Promise<{ connected: boolean; status: number; body: string }>)
}))
const inflightAborts = vi.hoisted(() => new Map<string, () => void>())

// In-memory filesystem mock supporting random-access File.open() handles for attachmentFiles.ts
const disk = vi.hoisted(() => new Map<string, Uint8Array>())

vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => new Uint8Array(randomBytes(n))
}))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  getSecret: (...args: [string]) => getSecretSpy(...args),
  setSecret: async (k: string, v: string) => {
    secrets.set(k, v)
    return true
  },
  deleteSecret: async (k: string) => secrets.delete(k),
  postJson: (
    url: string,
    rawBody: string,
    connectMs: number,
    totalMs: number,
    maxBytes: number,
    id: string
  ) => postHandler.fn!(url, rawBody, connectMs, totalMs, maxBytes, id),
  cancelPost: async (id: string) => {
    cancelledNonces.push(id)
    inflightAborts.get(id)?.()
    return true
  }
}))
vi.mock('expo-file-system/next', () => {
  const join = (parts: unknown[]) =>
    parts.map((p) => (typeof p === 'string' ? p : (p as { uri: string }).uri).replace(/\/$/, '')).join('/')
  class File {
    uri: string
    constructor(...parts: unknown[]) {
      this.uri = join(parts)
    }
    get exists() {
      return disk.has(this.uri)
    }
    get size() {
      return disk.get(this.uri)?.length ?? null
    }
    create() {
      disk.set(this.uri, new Uint8Array(0))
    }
    open() {
      const uri = this.uri
      let offset = 0
      return {
        get offset() {
          return offset
        },
        set offset(v: number) {
          offset = v
        },
        writeBytes(bytes: Uint8Array) {
          const prev = disk.get(uri) ?? new Uint8Array(0)
          const needed = Math.max(prev.length, offset + bytes.length)
          const next = new Uint8Array(needed)
          next.set(prev, 0)
          next.set(bytes, offset)
          disk.set(uri, next)
          offset += bytes.length
        },
        close() {}
      }
    }
    write(bytes: Uint8Array) {
      disk.set(this.uri, bytes)
    }
    delete() {
      disk.delete(this.uri)
    }
    copy(to: File) {
      disk.set(to.uri, new Uint8Array(disk.get(this.uri)!))
    }
    move(to: File) {
      this.copy(to)
      this.delete()
      this.uri = to.uri
    }
  }
  class Directory {
    uri: string
    exists = true
    constructor(...parts: unknown[]) {
      this.uri = join(parts)
    }
    create() {}
  }
  return { File, Directory, Paths: { cache: { uri: 'file:///cache' }, document: { uri: 'file:///files' } } }
})
vi.mock('expo-file-system', () => ({}))
vi.mock('expo-document-picker', () => ({}))
vi.mock('expo-intent-launcher', () => ({}))
vi.mock('expo-sharing', () => ({}))

const mockAccounts = vi.hoisted(() => [] as Array<Record<string, unknown>>)
vi.mock('../apps/mobile/src/db/mobileDatabase', () => ({
  getMessageRemoteRef: (msgId: string) => {
    const [accountId] = msgId.split('|')
    return { accountId, remoteId: 'desk-thread-1' }
  },
  listAccounts: () => mockAccounts
}))
vi.mock('../apps/mobile/src/sync/gmailRest', () => ({
  fetchGmailAttachmentBase64: vi.fn()
}))

const {
  askCompanionAssistant,
  companionSecretKey,
  createCompanionReminder,
  listCompanionFolders,
  moveCompanionThreads,
  resetBridgeUrlCacheForTesting,
  sendCompanionMessage,
  syncCompanionAccount,
  uploadCompanionAttachmentChunk
} = await import('../apps/mobile/src/sync/companionClient')
const { downloadAttachment } = await import('../apps/mobile/src/data/attachmentFiles')

const DEVICE_SECRET = Buffer.from(randomBytes(32)).toString('base64url')
const DEVICE_ID = 'dev-phone-1'
const DEAD_LAN = 'http://192.168.1.99:47832'
const LIVE_VPN = 'http://100.64.0.10:47832'
const MULTI_URLS = `${DEAD_LAN},${LIVE_VPN}`
const random = (n: number): Uint8Array => new Uint8Array(randomBytes(n))

function sealOk(nonce: string, body: Record<string, unknown>) {
  return {
    connected: true,
    status: 200,
    body: JSON.stringify(sealCompanionReply(DEVICE_SECRET, nonce, { status: 200, body: { ok: true, ...body } }, random))
  }
}

function makeAccount(baseUrl = MULTI_URLS) {
  return {
    id: 'comp-1',
    provider: 'companion' as const,
    name: 'Desktop',
    email: 'user@example.com',
    color: '#3B82F6',
    icon: 'mail' as const,
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle' as const,
    imapHost: baseUrl,
    username: 'desk-acc-1'
  }
}

beforeEach(() => {
  secrets.clear()
  getSecretSpy.mockClear()
  cancelledNonces.length = 0
  postCalls.length = 0
  inflightAborts.clear()
  disk.clear()
  resetBridgeUrlCacheForTesting()
  secrets.set(
    companionSecretKey('comp-1'),
    JSON.stringify({ deviceId: DEVICE_ID, key: DEVICE_SECRET, desktopId: 'desktop-1' })
  )
  mockAccounts.length = 0
  mockAccounts.push(makeAccount(LIVE_VPN))
})

describe('Companion Happy Eyeballs failover', () => {
  it('staggers fallback URL after 300 ms on dead LAN, cancels the loser, and caches the winner for subsequent calls', async () => {
    const startedAt = Date.now()
    let lanNonce = ''

    postHandler.fn = (url, rawBody, _c, _t, _m, id) => {
      const req = openCompanionRequest(JSON.parse(rawBody), () => DEVICE_SECRET, Date.now())!
      postCalls.push({ url, path: req.path, body: req.body, nonce: id })
      if (url.startsWith(DEAD_LAN)) {
        lanNonce = id
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ connected: false, status: 0, body: '' }), 5_000)
          inflightAborts.set(id, () => {
            clearTimeout(timer)
            resolve({ connected: false, status: 0, body: '' })
          })
        })
      }
      return new Promise((resolve) => {
        setTimeout(() => resolve(sealOk(req.nonce, { folders: [] })), 25)
      })
    }

    const account = makeAccount(MULTI_URLS)
    const folders = await listCompanionFolders(account)
    const elapsed = Date.now() - startedAt

    expect(folders).toEqual([])
    // Finished right after the 300 ms stagger + 25 ms VPN RTT (nowhere near the 5 s LAN timeout)
    expect(elapsed).toBeGreaterThanOrEqual(280)
    expect(elapsed).toBeLessThan(1500)
    // Dead LAN request was actively cancelled via cancelPost(nonce)
    expect(cancelledNonces).toContain(lanNonce)
    expect(postCalls.map((c) => c.url)).toEqual([`${DEAD_LAN}/api/companion`, `${LIVE_VPN}/api/companion`])

    // Subsequent call immediately hits the winning LIVE_VPN URL first with zero stagger
    postCalls.length = 0
    const t2 = Date.now()
    await listCompanionFolders(account)
    expect(Date.now() - t2).toBeLessThan(200)
    expect(postCalls.map((c) => c.url)).toEqual([`${LIVE_VPN}/api/companion`])
  })

  it('never double-sends once:true mutations (/send, /move): races /accounts probe first and sends mutation only to winner', async () => {
    postHandler.fn = (url, rawBody, _c, _t, _m, id) => {
      const req = openCompanionRequest(JSON.parse(rawBody), () => DEVICE_SECRET, Date.now())!
      postCalls.push({ url, path: req.path, body: req.body, nonce: id })
      if (url.startsWith(DEAD_LAN)) {
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ connected: false, status: 0, body: '' }), 5_000)
          inflightAborts.set(id, () => {
            clearTimeout(timer)
            resolve({ connected: false, status: 0, body: '' })
          })
        })
      }
      if (req.path === '/accounts') return Promise.resolve(sealOk(req.nonce, { accounts: [] }))
      return Promise.resolve(sealOk(req.nonce, { pending: false }))
    }

    await sendCompanionMessage({
      mobileAccountId: 'comp-1',
      baseUrl: MULTI_URLS,
      desktopAccountId: 'desk-acc-1',
      to: ['friend@example.com'],
      subject: 'Hello',
      bodyText: 'Body'
    })

    // /accounts was raced across DEAD_LAN + LIVE_VPN, while /send went ONLY ONCE to LIVE_VPN
    expect(postCalls.filter((c) => c.path === '/accounts').map((c) => c.url)).toEqual([
      `${DEAD_LAN}/api/companion`,
      `${LIVE_VPN}/api/companion`
    ])
    expect(postCalls.filter((c) => c.path === '/send').map((c) => c.url)).toEqual([
      `${LIVE_VPN}/api/companion`
    ])

    // Immediate follow-up /move reuses the recently-verified LIVE_VPN URL without an extra /accounts probe
    postCalls.length = 0
    await moveCompanionThreads({
      account: makeAccount(MULTI_URLS),
      desktopThreadIds: ['t-1'],
      folderRole: 'archive'
    })
    expect(postCalls.map((c) => [c.path, c.url])).toEqual([['/move', `${LIVE_VPN}/api/companion`]])
  })

  it('aborts without retrying another URL if a once:true mutation already connected and lost confirmation', async () => {
    // Prime LIVE_VPN as recently verified
    postHandler.fn = (url, rawBody, _c, _t, _m, id) => {
      const req = openCompanionRequest(JSON.parse(rawBody), () => DEVICE_SECRET, Date.now())!
      postCalls.push({ url, path: req.path, body: req.body, nonce: id })
      if (req.path === '/accounts') return Promise.resolve(sealOk(req.nonce, { accounts: [] }))
      // Connected to LIVE_VPN, then connection dropped before reply
      return Promise.resolve({ connected: true, status: 0, body: '' })
    }

    await expect(
      sendCompanionMessage({
        mobileAccountId: 'comp-1',
        baseUrl: `${LIVE_VPN},${DEAD_LAN}`,
        desktopAccountId: 'desk-acc-1',
        to: ['friend@example.com'],
        subject: 'Once',
        bodyText: 'Never twice'
      })
    ).rejects.toThrow(/did not confirm it in time/i)

    expect(postCalls.filter((c) => c.path === '/send')).toHaveLength(1)
  })

  it('delivers slow (>300ms) non-idempotent & heavy calls (/reminders/create, /assistant/ask, /attachment/upload, /sync) ONCE when two live addresses exist', async () => {
    const LIVE_LAN = 'http://192.168.1.50:47832'
    const TWO_LIVE_URLS = `${LIVE_LAN},${LIVE_VPN}`

    postHandler.fn = (url, rawBody, _c, _t, _m, id) => {
      const req = openCompanionRequest(JSON.parse(rawBody), () => DEVICE_SECRET, Date.now())!
      postCalls.push({ url, path: req.path, body: req.body, nonce: id })
      if (req.path === '/accounts') {
        return Promise.resolve(sealOk(req.nonce, { accounts: [] }))
      }
      // Simulate a slow desktop response (> 400 ms, exceeding the 300 ms stagger) on BOTH live addresses
      return new Promise((resolve) => {
        setTimeout(() => {
          if (req.path === '/reminders/create') {
            resolve(sealOk(req.nonce, { reminder: { id: 'rem-1', title: 'Call back', dueAt: 123 } }))
          } else if (req.path === '/assistant/ask') {
            resolve(sealOk(req.nonce, { answer: { answer: 'Done', referencedThreadIds: [], referencedEventIds: [] } }))
          } else if (req.path === '/attachment/upload') {
            resolve(sealOk(req.nonce, { received: 10 }))
          } else {
            resolve(sealOk(req.nonce, { unchanged: true, mailSyncToken: 'tok-1', threads: [], inboxThreadIds: [] }))
          }
        }, 420)
      })
    }

    const account = makeAccount(TWO_LIVE_URLS)
    await createCompanionReminder(account, { title: 'Call back', dueAt: Date.now() + 60_000 })
    await askCompanionAssistant(account, { question: 'Summarize', history: [], desktopAccountIds: ['desk-acc-1'] })
    await uploadCompanionAttachmentChunk(account, 'upload-slow-1', 0, Buffer.alloc(10).toString('base64'))
    await syncCompanionAccount({
      mobileAccountId: 'comp-1',
      baseUrl: TWO_LIVE_URLS,
      desktopAccountId: 'desk-acc-1'
    })

    // Each non-idempotent / heavy endpoint must execute EXACTLY ONCE on the desktop (never raced to both URLs!)
    expect(postCalls.filter((c) => c.path === '/reminders/create')).toHaveLength(1)
    expect(postCalls.filter((c) => c.path === '/assistant/ask')).toHaveLength(1)
    expect(postCalls.filter((c) => c.path === '/attachment/upload')).toHaveLength(1)
    expect(postCalls.filter((c) => c.path === '/sync')).toHaveLength(1)
  })
})

describe('Pipelined 1 MiB + legacy 256 KiB Companion attachment downloads', () => {
  it('requests 1 MiB chunks, pipelines up to 4 concurrent fetches, reassembles out-of-order chunks, verifies SHA-256, and reads Keystore once', async () => {
    // 4.5 MiB payload (5 chunks at 1 MiB: 1M, 1M, 1M, 1M, 512K)
    const totalBytes = 4 * 1024 * 1024 + 512 * 1024
    const payload = new Uint8Array(totalBytes)
    for (let i = 0; i < totalBytes; i++) payload[i] = (i * 31 + 17) & 0xff
    const expectedSha = createHash('sha256').update(payload).digest('hex')

    let active = 0
    let peakActive = 0
    const requestedChunkSizes: number[] = []

    postHandler.fn = async (_url, rawBody) => {
      const req = openCompanionRequest(JSON.parse(rawBody), () => DEVICE_SECRET, Date.now())!
      const offset = Number(req.body.offset || 0)
      const chunkBytes = Number(req.body.chunkBytes || 256 * 1024)
      requestedChunkSizes.push(chunkBytes)

      active += 1
      if (active > peakActive) peakActive = active
      // Delay earlier chunks slightly longer so later chunks return out-of-order
      const delayMs = offset === 0 ? 5 : Math.max(5, 45 - Math.floor(offset / (1024 * 1024)) * 8)
      await new Promise((r) => setTimeout(r, delayMs))
      active -= 1

      const slice = payload.subarray(offset, Math.min(totalBytes, offset + chunkBytes))
      return sealOk(req.nonce, {
        filename: 'report.pdf',
        mimeType: 'application/pdf',
        size: totalBytes,
        offset,
        data: Buffer.from(slice).toString('base64'),
        done: offset + slice.length >= totalBytes,
        sha256: expectedSha
      })
    }

    const progress: number[] = []
    const cached = await downloadAttachment(
      {
        messageId: 'comp-1|msg-1',
        attachmentId: 'att-1',
        index: 0,
        filename: 'report.pdf',
        mimeType: 'application/pdf'
      },
      (f) => progress.push(f)
    )

    expect(cached.size).toBe(totalBytes)
    expect(requestedChunkSizes[0]).toBe(1024 * 1024)
    expect(peakActive).toBeGreaterThanOrEqual(2)
    expect(peakActive).toBeLessThanOrEqual(4)
    // Keystore getSecret called only ONCE across all 5 chunks
    expect(getSecretSpy).toHaveBeenCalledTimes(1)
    expect(progress.at(-1)).toBe(1)

    const written = disk.get(cached.uri)!
    expect(written.length).toBe(totalBytes)
    expect(createHash('sha256').update(written).digest('hex')).toBe(expectedSha)
  })

  it('gracefully adapts stride when an older desktop ignores chunkBytes and returns 256 KiB chunks', async () => {
    const totalBytes = 1024 * 1024 // 1 MiB -> 4 chunks of 256 KiB from legacy desktop
    const payload = new Uint8Array(totalBytes)
    for (let i = 0; i < totalBytes; i++) payload[i] = (i * 13 + 7) & 0xff
    const expectedSha = createHash('sha256').update(payload).digest('hex')
    const legacyCap = 256 * 1024
    const seenOffsets: number[] = []

    postHandler.fn = async (_url, rawBody) => {
      const req = openCompanionRequest(JSON.parse(rawBody), () => DEVICE_SECRET, Date.now())!
      const offset = Number(req.body.offset || 0)
      seenOffsets.push(offset)
      const slice = payload.subarray(offset, Math.min(totalBytes, offset + legacyCap))
      return sealOk(req.nonce, {
        filename: 'legacy.bin',
        mimeType: 'application/octet-stream',
        size: totalBytes,
        offset,
        data: Buffer.from(slice).toString('base64'),
        done: offset + slice.length >= totalBytes
      })
    }

    const cached = await downloadAttachment({
      messageId: 'comp-1|msg-2',
      attachmentId: 'att-2',
      index: 0,
      filename: 'legacy.bin'
    })

    expect(seenOffsets.sort((a, b) => a - b)).toEqual([0, 262144, 524288, 786432])
    expect(cached.size).toBe(totalBytes)
    expect(createHash('sha256').update(disk.get(cached.uri)!).digest('hex')).toBe(expectedSha)
  })

  it('rejects and deletes partial file when desktop sha256 disagrees with downloaded bytes', async () => {
    const payload = Buffer.from('hello attachment')
    postHandler.fn = async (_url, rawBody) => {
      const req = openCompanionRequest(JSON.parse(rawBody), () => DEVICE_SECRET, Date.now())!
      return sealOk(req.nonce, {
        filename: 'bad.txt',
        mimeType: 'text/plain',
        size: payload.length,
        offset: 0,
        data: payload.toString('base64'),
        done: true,
        sha256: '0'.repeat(64)
      })
    }

    await expect(
      downloadAttachment({
        messageId: 'comp-1|msg-3',
        attachmentId: 'att-3',
        index: 0,
        filename: 'bad.txt'
      })
    ).rejects.toThrow(/integrity check failed/i)
    expect(disk.size).toBe(0)
  })
})
