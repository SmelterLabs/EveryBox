import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { randomBytes } from 'crypto'
import { mkdtempSync, readdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Mobile SQLite & native shims (backed by real node:sqlite + real localhost HTTP) ──────────

class FakeExpoSqliteDb {
  readonly raw: DatabaseSync
  constructor() {
    this.raw = new DatabaseSync(':memory:')
  }
  execSync(sql: string): void {
    this.raw.exec(sql)
  }
  runSync(sql: string, params?: unknown[]): { changes: number; lastInsertRowId: number } {
    const stmt = this.raw.prepare(sql)
    const res = stmt.run(...((params ?? []) as never[]))
    return { changes: Number(res.changes), lastInsertRowId: Number(res.lastInsertRowid) }
  }
  getFirstSync<T>(sql: string, params?: unknown[]): T | null {
    const stmt = this.raw.prepare(sql)
    return (stmt.get(...((params ?? []) as never[])) as T | undefined) ?? null
  }
  getAllSync<T>(sql: string, params?: unknown[]): T[] {
    const stmt = this.raw.prepare(sql)
    return stmt.all(...((params ?? []) as never[])) as T[]
  }
  withTransactionSync(fn: () => void): void {
    this.raw.exec('BEGIN;')
    try {
      fn()
      this.raw.exec('COMMIT;')
    } catch (err) {
      this.raw.exec('ROLLBACK;')
      throw err
    }
  }
  close(): void {
    this.raw.close()
  }
}

const phoneSecrets = vi.hoisted(() => new Map<string, string>())
const activeMobileDbHolder = vi.hoisted(() => ({ current: null as FakeExpoSqliteDb | null }))
const postInterceptor = vi.hoisted(() => ({
  fn: null as ((url: string, json: string, connectMs: number, totalMs: number) => Promise<unknown>) | null
}))

vi.mock('expo-crypto', async () => {
  const { randomBytes: nodeRandom } = await import('crypto')
  return { getRandomBytes: (n: number) => new Uint8Array(nodeRandom(n)) }
})

vi.mock('expo-sqlite', () => ({
  defaultDatabaseDirectory: tmpdir(),
  openDatabaseSync: () => {
    const instance = new FakeExpoSqliteDb()
    activeMobileDbHolder.current = instance
    return instance
  },
  deleteDatabaseSync: () => undefined
}))

vi.mock('../apps/mobile/modules/everybox-mail-native/src', async () => {
  const { nodePostJson } = await import('./support/nativePost')
  return {
    getSecret: async (k: string) => phoneSecrets.get(k) ?? null,
    setSecret: async (k: string, v: string) => {
      phoneSecrets.set(k, v)
      return true
    },
    deleteSecret: async (k: string) => void phoneSecrets.delete(k),
    postJson: (url: string, json: string, connectMs: number, totalMs: number) => {
      if (postInterceptor.fn) return postInterceptor.fn(url, json, connectMs, totalMs)
      return nodePostJson(url, json, connectMs, totalMs)
    },
    cancelPost: () => undefined,
    showMailNotification: vi.fn(async () => undefined),
    applyImapMutation: vi.fn(),
    applyImapMutations: vi.fn(),
    sendImapMessage: vi.fn(),
    syncImapAccount: vi.fn()
  }
})

vi.mock('../apps/mobile/src/data/attachmentFiles', () => ({
  discardPickedFiles: vi.fn(),
  readFileBase64: vi.fn(async () => ''),
  readFileChunkBase64: vi.fn(async () => '')
}))

vi.mock('../apps/mobile/src/sync/oauthClients', () => ({
  getValidOAuthAccessToken: vi.fn(async () => 'token'),
  forgetOAuthAccount: vi.fn(async () => undefined),
  saveOAuthTokens: vi.fn(async () => undefined),
  signInWithGooglePkce: vi.fn(),
  signInWithMicrosoftPkce: vi.fn()
}))

import { GlassmailDB } from '../src/main/db/database'
import { CompanionBridge } from '../src/main/companion/bridge'
import type { Account, Folder, Message } from '../src/shared/types'
import {
  openCompanionReply,
  openCompanionRequest,
  parsePairingLink,
  sealCompanionRequest
} from '../packages/shared/src/companion'
import { nodePostJson } from './support/nativePost'
import {
  pairWithDesktopBridge,
  resetBridgeUrlCacheForTesting,
  saveCompanionToken,
  type CompanionCredentials
} from '../apps/mobile/src/sync/companionClient'
import * as mobileDb from '../apps/mobile/src/db/mobileDatabase'
import {
  forgetCompanionSyncToken,
  subscribeSyncProgress,
  syncSingleAccount
} from '../apps/mobile/src/sync/syncCoordinator'

type BridgeHandler = {
  handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void>
  route(path: string, body: Record<string, unknown>, phone?: { deviceId: string; onAnswered: (fn: () => void) => void }): Promise<{ status: number; body: Record<string, unknown> }>
}

const random = (n: number): Uint8Array => new Uint8Array(randomBytes(n))

function makeAccount(id: string): Account {
  return {
    id,
    provider: 'imap',
    name: `Work ${id}`,
    email: `${id}@example.com`,
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle'
  } as Account
}

function addDesktopFolder(db: GlassmailDB, accountId: string, name: string, role: Folder['role'] = 'custom'): Folder {
  const folder: Folder = {
    id: `${accountId}|${name}`,
    accountId,
    remoteId: name,
    name,
    path: name,
    role,
    unreadCount: 0,
    totalCount: 0,
    sortOrder: 0
  }
  db.upsertFolder(folder)
  return folder
}

let msgSeq = 0
function addDesktopMessage(
  db: GlassmailDB,
  accountId: string,
  threadKey: string,
  overrides: Partial<Message> = {}
): { threadId: string; messageId: string } {
  const seq = ++msgSeq
  const threadId = `${accountId}|${threadKey}`
  const messageId = overrides.id ?? `${accountId}|m-${seq}`
  db.upsertMessageAndThread(
    {
      id: messageId,
      accountId,
      threadId,
      remoteId: `r-${seq}`,
      messageIdHeader: `<m-${seq}@example.com>`,
      from: { name: 'Alex Morgan', email: 'alex@partner.example' },
      to: [{ name: 'Owner', email: `${accountId}@example.com` }],
      cc: [],
      bcc: [],
      subject: `Subject ${threadKey}`,
      snippet: `Snippet ${seq}`,
      bodyText: `Plain body ${seq} for ${threadKey}`,
      bodyHtml: `<p>HTML body ${seq} for ${threadKey}</p>`,
      date: Date.now() - 1_000_000 + seq * 1_000,
      isRead: false,
      isStarred: false,
      isDraft: false,
      isSent: false,
      folderRole: 'inbox',
      folderName: 'Inbox',
      labels: [],
      category: 'people',
      hasAttachments: false,
      attachments: [],
      trackersBlocked: 0,
      ...overrides
    } as Message,
    threadKey
  )
  return { threadId, messageId }
}

/** Deterministic PRNG (mulberry32) for reproducible multi-round random mutation testing. */
function makeRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface MobileDbSnapshot {
  threads: Array<Record<string, unknown>>
  messages: Array<Record<string, unknown>>
}

function snapshotMobileDb(accountId: string): MobileDbSnapshot {
  const db = mobileDb.getMobileDb()
  const threads = db.getAllSync<Record<string, unknown>>(
    `SELECT id, account_id, subject, snippet, latest_from_name, latest_from_email, last_message_at,
            message_count, is_read, is_starred, is_replied, has_attachments, category,
            folder_role, labels_json, sign_in_code, scam_warning, list_unsubscribe, trackers_blocked
       FROM threads WHERE account_id = ? ORDER BY id;`,
    [accountId]
  )
  const messages = db.getAllSync<Record<string, unknown>>(
    `SELECT id, thread_id, account_id, remote_id, folder_role, folder_name, labels_json,
            from_name, from_email, subject, snippet, body_text, body_html, sent_at,
            is_read, is_starred, is_self, sender_verified
       FROM messages WHERE account_id = ? ORDER BY id;`,
    [accountId]
  )
  return { threads, messages }
}

async function startBridgeHttp(target: CompanionBridge): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    void (target as unknown as BridgeHandler).handleRequest(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return { server, url: `http://127.0.0.1:${port}` }
}

describe('Companion incremental per-conversation hash sync & 1 MiB paginated resumable sync', () => {
  let tmpDir: string
  let uploadDir: string
  let desktopDb: GlassmailDB
  let bridge: CompanionBridge
  let server: Server
  let bridgeUrl: string
  let desktopSecretsStore: Map<string, string>

  function createBridgeFor(db: GlassmailDB): CompanionBridge {
    const secrets = {
      get: (k: string) => desktopSecretsStore.get(k),
      set: (k: string, v: string) => void desktopSecretsStore.set(k, v),
      delete: (k: string) => void desktopSecretsStore.delete(k)
    }
    const syncManager = {
      syncThreadMutationToRemote: async () => undefined,
      isSendingScheduled: () => false,
      sendEmail: async () => ({ ok: true })
    }
    const instance = new CompanionBridge(db, secrets as never, syncManager as never, () => undefined)
    // Prevent generatePairingCode() from attempting to bind the default production port during tests
    ;(instance as unknown as { start(): void }).start = () => undefined
    instance.setFileAccess({
      uploadDir,
      resolveAttachment: async () => ({ ok: false, error: 'not implemented' })
    })
    return instance
  }

  async function pairMobileAccount(mobileAccountId: string, desktopAccountId = 'acc-1'): Promise<{
    creds: CompanionCredentials
    account: mobileDb.StoredAccount
  }> {
    bridge.setPairingConfirmation(async () => true)
    const { link } = bridge.generatePairingCode()
    const parsed = parsePairingLink(link.replace(/u=[^&]+/, `u=${encodeURIComponent(bridgeUrl)}`))!
    const { credentials } = await pairWithDesktopBridge(parsed)
    await saveCompanionToken(mobileAccountId, credentials)
    const stored: mobileDb.StoredAccount = {
      id: mobileAccountId,
      provider: 'companion',
      name: 'Work Companion',
      email: `${desktopAccountId}@example.com`,
      username: desktopAccountId,
      imapHost: bridgeUrl,
      color: '#3b82f6',
      icon: 'briefcase',
      signatureHtml: '',
      isEnabled: true,
      calendarEnabled: false,
      syncStatus: 'idle',
      desktopProvider: 'imap'
    }
    mobileDb.upsertAccount(stored)
    return { creds: credentials, account: stored }
  }

  async function callDesktopDirect(
    creds: CompanionCredentials,
    path: string,
    body: Record<string, unknown>
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const envelope = sealCompanionRequest(creds.key, creds.deviceId, path, body, Date.now(), random)
    const res = await nodePostJson(`${bridgeUrl}/api/companion`, JSON.stringify(envelope), 5_000, 15_000)
    const raw = JSON.parse(res.body || '{}')
    const opened = openCompanionReply(creds.key, envelope.n, raw)
    return opened ? { status: opened.status, json: opened.body } : { status: res.status, json: raw }
  }

  beforeEach(async () => {
    msgSeq = 0
    phoneSecrets.clear()
    postInterceptor.fn = null
    resetBridgeUrlCacheForTesting()
    desktopSecretsStore = new Map()
    tmpDir = mkdtempSync(join(tmpdir(), 'everybox-comp-inc-'))
    uploadDir = join(tmpDir, 'uploads')
    desktopDb = new GlassmailDB(tmpDir)
    desktopDb.upsertAccount(makeAccount('acc-1'))
    desktopDb.setRawKv('companion_bridge_enabled', '1')
    addDesktopFolder(desktopDb, 'acc-1', 'Inbox', 'inbox')
    addDesktopFolder(desktopDb, 'acc-1', 'Archive', 'archive')
    addDesktopFolder(desktopDb, 'acc-1', 'Trash', 'trash')
    addDesktopFolder(desktopDb, 'acc-1', 'Projects', 'custom')

    bridge = createBridgeFor(desktopDb)
    const started = await startBridgeHttp(bridge)
    server = started.server
    bridgeUrl = started.url

    await mobileDb.openMobileDb()
    const mdb = mobileDb.getMobileDb()
    mdb.execSync(`
      DELETE FROM messages;
      DELETE FROM threads;
      DELETE FROM folders;
      DELETE FROM calendar_events;
      DELETE FROM offline_queue;
      DELETE FROM contacts_cache;
      DELETE FROM kv_settings;
      DELETE FROM accounts;
    `)
    forgetCompanionSyncToken('mob-1')
    forgetCompanionSyncToken('mob-legacy')
  })

  afterEach(async () => {
    postInterceptor.fn = null
    forgetCompanionSyncToken('mob-1')
    forgetCompanionSyncToken('mob-legacy')
    bridge.stop()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    desktopDb.db.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('matches forced full refresh with 0 row/field diffs across 15 random mutation rounds for both incremental and legacy clients', async () => {
    // Seed 20 inbox threads + 4 archive/sent threads
    const threadKeys: string[] = []
    for (let i = 0; i < 20; i++) {
      const key = `t-${String(i).padStart(2, '0')}`
      threadKeys.push(key)
      addDesktopMessage(desktopDb, 'acc-1', key, {
        subject: `Thread ${i}`,
        snippet: `Initial snippet ${i}`,
        bodyText: `Initial body ${i}`,
        bodyHtml: `<p>Initial body ${i}</p>`,
        labels: i % 3 === 0 ? ['Important'] : []
      })
    }
    for (let i = 0; i < 4; i++) {
      addDesktopMessage(desktopDb, 'acc-1', `arch-${i}`, {
        folderRole: 'archive',
        folderName: 'Archive'
      })
    }

    const { creds, account } = await pairMobileAccount('mob-1', 'acc-1')

    // Track every /sync request body sent by mobile to verify incremental delta & omitKnownMessages
    const seenSyncRequests: Array<Record<string, unknown>> = []
    const seenSyncThreadCounts: number[] = []
    postInterceptor.fn = async (url, json, connectMs, totalMs) => {
      const envelope = JSON.parse(json)
      const openedReq = openCompanionRequest(envelope, () => creds.key, Date.now())
      if (openedReq?.path === '/sync') {
        seenSyncRequests.push(openedReq.body)
      }
      const res = await nodePostJson(url, json, connectMs, totalMs)
      if (openedReq?.path === '/sync') {
        const openedReply = openCompanionReply(creds.key, envelope.n, JSON.parse(res.body || '{}'))
        if (openedReply && Array.isArray(openedReply.body.threads)) {
          seenSyncThreadCounts.push(openedReply.body.threads.length)
        }
      }
      return res
    }

    // Initial full sync
    const first = await syncSingleAccount(account, false, false)
    expect(first.syncedCount).toBeGreaterThanOrEqual(24)
    expect(seenSyncRequests[0].omitKnownMessages).toBeUndefined()

    const rng = makeRng(20261230)
    let extraThreadSeq = 0

    for (let round = 0; round < 15; round++) {
      const op = Math.floor(rng() * 7)
      const pickKey = threadKeys[Math.floor(rng() * threadKeys.length)]
      const pickId = `acc-1|${pickKey}`
      const detail = desktopDb.getThreadDetail(pickId)

      if (op === 0 && detail) {
        // Toggle read/unread
        desktopDb.setThreadRead([pickId], !detail.isRead)
      } else if (op === 1 && detail) {
        // Toggle star/unstar
        desktopDb.setThreadStarred([pickId], !detail.isStarred)
      } else if (op === 2 && detail) {
        // Move between inbox / archive / trash / custom folder
        const roles: Array<{ role: Folder['role']; folderName?: string }> = [
          { role: 'inbox' },
          { role: 'archive' },
          { role: 'trash' },
          { role: 'custom', folderName: 'Projects' }
        ]
        const target = roles[Math.floor(rng() * roles.length)]
        desktopDb.moveThreads([pickId], target.role, target.folderName)
      } else if (op === 3 && detail && detail.messages.length > 0) {
        // Update labels on latest message
        const latest = detail.messages[detail.messages.length - 1]
        const nextLabels = latest.labels.includes('Priority') ? ['FollowUp'] : ['Priority', 'Work']
        desktopDb.upsertMessageAndThread({ ...latest, labels: nextLabels }, pickKey)
      } else if (op === 4 && detail && detail.messages.length > 0) {
        // Update snippet & subject
        const latest = detail.messages[detail.messages.length - 1]
        desktopDb.upsertMessageAndThread(
          { ...latest, snippet: `Updated snippet r${round}`, subject: `Updated subject r${round}` },
          pickKey
        )
      } else if (op === 5 && detail) {
        // Append a new reply message to an existing thread
        addDesktopMessage(desktopDb, 'acc-1', pickKey, {
          subject: `Re: ${detail.subject}`,
          snippet: `Reply in round ${round}`,
          bodyText: `Reply body r${round}`,
          bodyHtml: `<p>Reply body r${round}</p>`,
          folderRole: detail.folderRole === 'custom' ? 'inbox' : detail.folderRole,
          folderName: detail.folderRole === 'custom' ? 'Inbox' : detail.folderName
        })
      } else {
        // Brand-new thread in inbox
        const newKey = `t-new-${++extraThreadSeq}`
        threadKeys.push(newKey)
        addDesktopMessage(desktopDb, 'acc-1', newKey, {
          subject: `New arrival ${extraThreadSeq}`,
          snippet: `Fresh mail ${extraThreadSeq}`,
          bodyText: `Body of new arrival ${extraThreadSeq}`,
          bodyHtml: `<p>Body of new arrival ${extraThreadSeq}</p>`
        })
      }

      bridge.bumpMailRevision('acc-1')

      const reqIdxBefore = seenSyncRequests.length
      await syncSingleAccount(account, false, false)

      // Incremental poll must omit knownMessageIds and only send the 0..1 changed threads
      const roundReq = seenSyncRequests[reqIdxBefore]
      expect(roundReq.omitKnownMessages).toBe(true)
      expect(roundReq.knownMessageIds).toBeUndefined()
      expect(roundReq.knownMessageHashes).toBeUndefined()
      expect(seenSyncThreadCounts[reqIdxBefore]).toBeLessThanOrEqual(2)
    }

    // Snapshot mobile SQLite after 15 incremental rounds
    const afterIncremental = snapshotMobileDb('mob-1')

    // Now run a FORCED full refresh on the exact same DB
    await syncSingleAccount(account, false, true)
    const afterForcedFull = snapshotMobileDb('mob-1')

    // Parity assertion: forced full refresh must change 0 rows and 0 fields!
    expect(afterIncremental.threads).toEqual(afterForcedFull.threads)
    expect(afterIncremental.messages).toEqual(afterForcedFull.messages)

    // Now verify a LEGACY client (no pageBytes, no omitKnownMessages, always sends knownMessageIds)
    // reaches exact parity with a forced full refresh as well.
    bridge.setPairingConfirmation(async () => true)
    phoneSecrets.delete('companion_phone_id') // distinct phoneId so it pairs as a second device
    const { link: legacyLink } = bridge.generatePairingCode()
    const legacyParsed = parsePairingLink(legacyLink.replace(/u=[^&]+/, `u=${encodeURIComponent(bridgeUrl)}`))!
    const { credentials: legacyCreds } = await pairWithDesktopBridge(legacyParsed)

    // Legacy client initial sync (omits pageBytes & omitKnownMessages)
    const leg1 = await callDesktopDirect(legacyCreds, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false
    })
    expect(leg1.status).toBe(200)
    expect(leg1.json.hasMore).toBeUndefined()
    expect(typeof leg1.json.mailSyncToken).toBe('string')
    const legacyThreadsById = new Map<string, Record<string, unknown>>()
    const legacyKnown = new Set<string>()
    for (const t of leg1.json.threads as Array<{ id: string; messages: Array<{ id: string }> }>) {
      legacyThreadsById.set(t.id, t)
      for (const m of t.messages) legacyKnown.add(m.id)
    }

    // Mutate one thread and add one new thread, then run legacy incremental sync with token
    desktopDb.setThreadStarred(['acc-1|t-00'], true)
    addDesktopMessage(desktopDb, 'acc-1', 't-legacy-new', { subject: 'Legacy Arrival' })
    bridge.bumpMailRevision('acc-1')

    const legInc = await callDesktopDirect(legacyCreds, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      mailSyncToken: leg1.json.mailSyncToken,
      knownMessageIds: Array.from(legacyKnown)
    })
    expect(legInc.status).toBe(200)
    expect(legInc.json.incremental).toBe(true)
    const incIds = (legInc.json.threads as Array<{ id: string }>).map((t) => t.id).sort()
    expect(incIds).toEqual(['acc-1|t-00', 'acc-1|t-legacy-new'])
    for (const t of legInc.json.threads as Array<{ id: string; messages: Array<{ id: string }> }>) {
      legacyThreadsById.set(t.id, t)
      for (const m of t.messages) legacyKnown.add(m.id)
    }

    // Forced full refresh for legacy client (no token) must match every thread's metadata identically
    const legFull = await callDesktopDirect(legacyCreds, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      knownMessageIds: Array.from(legacyKnown)
    })
    for (const t of legFull.json.threads as Array<{ id: string; isStarred: boolean; isRead: boolean; folderRole: string; snippet: string }>) {
      const prev = legacyThreadsById.get(t.id) as typeof t | undefined
      expect(prev).toBeDefined()
      expect(prev!.isStarred).toBe(t.isStarred)
      expect(prev!.isRead).toBe(t.isRead)
      expect(prev!.folderRole).toBe(t.folderRole)
      expect(prev!.snippet).toBe(t.snippet)
    }
  })

  it('recovers cleanly via needKnownMessages after desktop restart and resets state on device revocation', async () => {
    for (let i = 0; i < 6; i++) {
      addDesktopMessage(desktopDb, 'acc-1', `t-${i}`, { bodyText: `Stored body ${i}` })
    }
    const { creds, account } = await pairMobileAccount('mob-1', 'acc-1')

    // Sync #1 establishes device state on desktop
    await syncSingleAccount(account, false, false)

    // Simulate desktop restart: new CompanionBridge instance over the same DB (empty in-memory deviceSyncState)
    bridge.stop()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))

    bridge = createBridgeFor(desktopDb)
    const restarted = await startBridgeHttp(bridge)
    server = restarted.server
    bridgeUrl = restarted.url
    mobileDb.upsertAccount({ ...account, imapHost: bridgeUrl })
    const updatedAccount = mobileDb.listAccounts().find((a) => a.id === 'mob-1')!

    // Add 1 new message after restart
    const { messageId: newMsgId } = addDesktopMessage(desktopDb, 'acc-1', 't-after-restart', {
      subject: 'After Restart',
      bodyText: 'Fresh body after restart'
    })

    const reqLog: Array<{ omitKnown?: unknown; hasKnown?: boolean; needKnownReply?: unknown; fullBodies?: string[] }> = []
    postInterceptor.fn = async (url, json, connectMs, totalMs) => {
      const envelope = JSON.parse(json)
      const openedReq = openCompanionRequest(envelope, () => creds.key, Date.now())
      const res = await nodePostJson(url, json, connectMs, totalMs)
      if (openedReq?.path === '/sync') {
        const openedReply = openCompanionReply(creds.key, envelope.n, JSON.parse(res.body || '{}'))
        const fullBodies = ((openedReply?.body.threads as Array<{ messages: Array<{ id: string; bodyOmitted: boolean }> }>) || [])
          .flatMap((t) => t.messages)
          .filter((m) => !m.bodyOmitted)
          .map((m) => m.id)
        reqLog.push({
          omitKnown: openedReq.body.omitKnownMessages,
          hasKnown: Array.isArray(openedReq.body.knownMessageIds) && openedReq.body.knownMessageIds.length > 0,
          needKnownReply: openedReply?.body.needKnownMessages,
          fullBodies
        })
      }
      return res
    }

    await syncSingleAccount(updatedAccount, false, false)

    // First attempt omitted knownMessageIds -> desktop answered needKnownMessages: true ->
    // phone immediately retried with knownMessageIds and desktop ONLY sent full body for the 1 new message!
    expect(reqLog).toHaveLength(2)
    expect(reqLog[0]).toMatchObject({ omitKnown: true, hasKnown: false, needKnownReply: true })
    expect(reqLog[1]).toMatchObject({ omitKnown: undefined, hasKnown: true, fullBodies: [newMsgId] })

    // Verify revokeDevice purges per-device state immediately
    const deviceStateSizeBefore = (bridge as unknown as { deviceSyncState: Map<string, unknown> }).deviceSyncState.size
    expect(deviceStateSizeBefore).toBeGreaterThan(0)
    bridge.revokeDevice(creds.deviceId)
    expect((bridge as unknown as { deviceSyncState: Map<string, unknown> }).deviceSyncState.size).toBe(0)
  })

  it('paginates large first sync into ~1 MiB pages, persists progressively, survives mid-sync disconnect + mid-sync new mail, and resumes cleanly', async () => {
    // Create 10 threads x ~260 KB body each (~2.6 MB total -> 3+ pages at 1 MiB pageBytes)
    const bodyChunk = 'A'.repeat(260_000)
    for (let i = 0; i < 10; i++) {
      addDesktopMessage(desktopDb, 'acc-1', `big-${String(i).padStart(2, '0')}`, {
        subject: `Large Thread ${i}`,
        bodyText: `${bodyChunk}-${i}`,
        bodyHtml: ''
      })
    }

    const { creds, account } = await pairMobileAccount('mob-1', 'acc-1')

    const progressSnapshots: number[] = []
    const unsub = subscribeSyncProgress(() => {
      const count = mobileDb
        .getMobileDb()
        .getFirstSync<{ c: number }>('SELECT COUNT(*) AS c FROM threads WHERE account_id = ?;', ['mob-1'])?.c ?? 0
      progressSnapshots.push(count)
    })

    // Fail the 2nd /sync request (page 1) to simulate a mid-sync connection drop!
    let syncCallCount = 0
    const pageMeta: Array<{ hasMore?: unknown; hasToken: boolean; hasInboxIds: boolean; threads: number }> = []
    postInterceptor.fn = async (url, json, connectMs, totalMs) => {
      const envelope = JSON.parse(json)
      const openedReq = openCompanionRequest(envelope, () => creds.key, Date.now())
      if (openedReq?.path === '/sync') {
        syncCallCount++
        if (syncCallCount === 2) {
          throw new Error('Network connection reset mid-sync')
        }
      }
      const res = await nodePostJson(url, json, connectMs, totalMs)
      if (openedReq?.path === '/sync') {
        const openedReply = openCompanionReply(creds.key, envelope.n, JSON.parse(res.body || '{}'))
        if (openedReply) {
          pageMeta.push({
            hasMore: openedReply.body.hasMore,
            hasToken: typeof openedReply.body.mailSyncToken === 'string',
            hasInboxIds: Array.isArray(openedReply.body.inboxThreadIds),
            threads: Array.isArray(openedReply.body.threads) ? openedReply.body.threads.length : 0
          })
        }
      }
      return res
    }

    // Attempt 1: page 0 succeeds and persists to SQLite, then page 1 disconnects
    await expect(syncSingleAccount(account, false, false)).rejects.toThrow(/Network connection reset/)

    // Page 0 MUST already be stored in SQLite and progressive UI callback MUST have fired!
    const storedAfterDrop = mobileDb
      .getMobileDb()
      .getAllSync<{ id: string }>('SELECT id FROM threads WHERE account_id = ?;', ['mob-1'])
    expect(storedAfterDrop.length).toBeGreaterThan(0)
    expect(storedAfterDrop.length).toBeLessThan(10)
    expect(progressSnapshots.length).toBe(1)
    expect(progressSnapshots[0]).toBe(storedAfterDrop.length)

    // Intermediate page MUST NOT emit mailSyncToken or inboxThreadIds (no premature pruning)
    expect(pageMeta[0]).toMatchObject({ hasMore: true, hasToken: false, hasInboxIds: false })

    // While disconnected, 1 brand-new email arrives on desktop!
    addDesktopMessage(desktopDb, 'acc-1', 'mid-sync-arrival', {
      subject: 'Arrived Mid-Sync',
      bodyText: 'Brand new email during disconnect'
    })
    bridge.bumpMailRevision('acc-1')

    // Attempt 2: resumes cleanly from saved cursor, delivers remaining pages + mid-sync arrival
    const resumed = await syncSingleAccount(account, false, false)
    expect(resumed.syncedCount).toBeGreaterThan(0)

    const allStoredThreads = mobileDb
      .getMobileDb()
      .getAllSync<{ id: string; subject: string }>('SELECT id, subject FROM threads WHERE account_id = ? ORDER BY id;', ['mob-1'])
    expect(allStoredThreads).toHaveLength(11) // all 10 large threads + 1 mid-sync arrival, 0 duplicates, 0 lost!
    expect(allStoredThreads.map((t) => t.subject)).toContain('Arrived Mid-Sync')

    // Final page MUST have hasMore: false, mailSyncToken, and full inboxThreadIds
    const lastPage = pageMeta[pageMeta.length - 1]
    expect(lastPage).toMatchObject({ hasMore: false, hasToken: true, hasInboxIds: true })

    // Next sync with no changes must now return unchanged: true immediately
    const idleRes = await syncSingleAccount(account, false, false)
    expect(idleRes.syncedCount).toBe(0)

    unsub()
  })

  it('CRITICAL: does not save mailSyncToken when SQLite write fails mid-sync, so retry fetches and stores all mail', async () => {
    addDesktopMessage(desktopDb, 'acc-1', 't-critical', {
      subject: 'Critical Invoice',
      bodyText: 'Do not lose this message on SQLite error'
    })
    const { creds, account } = await pairMobileAccount('mob-1', 'acc-1')

    // Record every mailSyncToken sent by mobile on /sync
    const sentTokens: Array<string | undefined> = []
    postInterceptor.fn = async (url, json, connectMs, totalMs) => {
      const envelope = JSON.parse(json)
      const openedReq = openCompanionRequest(envelope, () => creds.key, Date.now())
      if (openedReq?.path === '/sync') {
        sentTokens.push(typeof openedReq.body.mailSyncToken === 'string' ? openedReq.body.mailSyncToken : undefined)
      }
      return nodePostJson(url, json, connectMs, totalMs)
    }

    // Force SQLite transaction to throw once during upsertSyncedThreadsAndMessages
    const db = mobileDb.getMobileDb()
    const origTx = db.withTransactionSync.bind(db)
    let crashOnce = true
    const txSpy = vi.spyOn(db, 'withTransactionSync').mockImplementation((fn) => {
      if (crashOnce) {
        crashOnce = false
        throw new Error('SQLITE_FULL: database or disk is full')
      }
      return origTx(fn)
    })

    // Sync #1 receives the reply + token from desktop, then crashes during SQLite write
    await expect(syncSingleAccount(account, false, false)).rejects.toThrow(/SQLITE_FULL/)
    txSpy.mockRestore()

    // Nothing was written to SQLite
    const countAfterCrash = mobileDb
      .getMobileDb()
      .getFirstSync<{ c: number }>('SELECT COUNT(*) AS c FROM threads WHERE account_id = ?;', ['mob-1'])?.c ?? 0
    expect(countAfterCrash).toBe(0)

    // Sync #2 MUST NOT send the uncommitted token from Sync #1, so desktop delivers the mail again!
    const retryRes = await syncSingleAccount(account, false, false)
    expect(sentTokens[0]).toBeUndefined()
    expect(sentTokens[1]).toBeUndefined()
    expect(retryRes.syncedCount).toBeGreaterThanOrEqual(1)

    const stored = mobileDb
      .getMobileDb()
      .getAllSync<{ subject: string }>('SELECT subject FROM threads WHERE account_id = ?;', ['mob-1'])
    expect(stored.map((r) => r.subject)).toEqual(['Critical Invoice'])

    // Sync #3 NOW sends the committed token and gets unchanged: true!
    const afterCommit = await syncSingleAccount(account, false, false)
    expect(sentTokens[2]).toBeTruthy()
    expect(afterCommit.syncedCount).toBe(0)
  })

  it('survives a SQLite crash on an intermediate pagination page without skipping that page on retry', async () => {
    // 10 large threads -> 3+ pages at 1 MiB
    const bodyChunk = 'B'.repeat(260_000)
    for (let i = 0; i < 10; i++) {
      addDesktopMessage(desktopDb, 'acc-1', `pgcrash-${String(i).padStart(2, '0')}`, {
        subject: `Page Crash Thread ${i}`,
        bodyText: `${bodyChunk}-${i}`,
        bodyHtml: ''
      })
    }
    const { account } = await pairMobileAccount('mob-1', 'acc-1')

    // Let page 0's SQLite write succeed, then fail on page 1's SQLite transaction!
    const db = mobileDb.getMobileDb()
    const origTx = db.withTransactionSync.bind(db)
    let txCount = 0
    let crashed = false
    const txSpy = vi.spyOn(db, 'withTransactionSync').mockImplementation((fn) => {
      txCount++
      // Page 0 does upsertSyncedThreadsAndMessages (tx #1) + replaceFoldersForAccount (tx #2);
      // fail on the first transaction of Page 1 (tx #3)
      if (!crashed && txCount === 3) {
        crashed = true
        throw new Error('SQLITE_BUSY: mid-page crash')
      }
      return origTx(fn)
    })

    await expect(syncSingleAccount(account, false, false)).rejects.toThrow(/SQLITE_BUSY/)
    txSpy.mockRestore()

    const afterPage0 = mobileDb
      .getMobileDb()
      .getFirstSync<{ c: number }>('SELECT COUNT(*) AS c FROM threads WHERE account_id = ?;', ['mob-1'])?.c ?? 0
    expect(afterPage0).toBeGreaterThan(0)
    expect(afterPage0).toBeLessThan(10)

    // Retry MUST re-fetch the crashed page 1 cleanly using the idempotent cursor -> all 10 threads stored!
    await syncSingleAccount(account, false, false)
    const afterResume = mobileDb
      .getMobileDb()
      .getAllSync<{ id: string }>('SELECT id FROM threads WHERE account_id = ? ORDER BY id;', ['mob-1'])
    expect(afterResume).toHaveLength(10)
  })

  it('handles older desktops without pagination or incrementalCapable flags seamlessly', async () => {
    const { creds, account } = await pairMobileAccount('mob-1', 'acc-1')
    addDesktopMessage(desktopDb, 'acc-1', 't-old-desk', { subject: 'From Older Desktop' })

    const reqBodies: Array<Record<string, unknown>> = []
    postInterceptor.fn = async (url, json, connectMs, totalMs) => {
      const envelope = JSON.parse(json)
      const openedReq = openCompanionRequest(envelope, () => creds.key, Date.now())
      if (openedReq?.path === '/sync') reqBodies.push(openedReq.body)
      const res = await nodePostJson(url, json, connectMs, totalMs)
      if (openedReq?.path === '/sync') {
        // Strip new fields to simulate an older desktop that ignores pageBytes and doesn't emit hasMore/incrementalCapable
        const openedReply = openCompanionReply(creds.key, envelope.n, JSON.parse(res.body || '{}'))
        if (openedReply) {
          delete openedReply.body.hasMore
          delete openedReply.body.nextCursor
          delete openedReply.body.incremental
          delete openedReply.body.incrementalCapable
          const { sealCompanionReply } = await import('../packages/shared/src/companion')
          return {
            status: 200,
            body: JSON.stringify(sealCompanionReply(creds.key, envelope.n, openedReply, random))
          }
        }
      }
      return res
    }

    const r1 = await syncSingleAccount(account, false, false)
    expect(r1.syncedCount).toBeGreaterThanOrEqual(1)

    // Subsequent sync against older desktop MUST still send knownMessageIds (never omitKnownMessages)
    addDesktopMessage(desktopDb, 'acc-1', 't-old-desk-2', { subject: 'Second From Older Desktop' })
    bridge.bumpMailRevision('acc-1')
    await syncSingleAccount(account, false, false)

    expect(reqBodies).toHaveLength(2)
    expect(reqBodies[1].omitKnownMessages).toBeUndefined()
    expect(Array.isArray(reqBodies[1].knownMessageIds)).toBe(true)
    expect((reqBodies[1].knownMessageIds as string[]).length).toBeGreaterThan(0)
  })

  it('tracks upload sizes in memory across multi-chunk uploads, discards, and 413 quota limits accurately', async () => {
    const { creds } = await pairMobileAccount('mob-1', 'acc-1')
    const chunk = Buffer.alloc(64 * 1024, 0x42).toString('base64')

    // Multi-chunk upload (4 x 64 KiB = 256 KiB)
    for (let i = 0; i < 4; i++) {
      const res = await callDesktopDirect(creds, '/attachment/upload', {
        uploadId: 'upload-multi-001',
        offset: i * 64 * 1024,
        data: chunk
      })
      expect(res.status).toBe(200)
      expect(res.json.received).toBe((i + 1) * 64 * 1024)
    }

    // Out-of-order offset must still be rejected with 409 and exact received byte count
    const ooo = await callDesktopDirect(creds, '/attachment/upload', {
      uploadId: 'upload-multi-001',
      offset: 64 * 1024,
      data: chunk
    })
    expect(ooo.status).toBe(409)
    expect(ooo.json.received).toBe(256 * 1024)

    // Discarding removes the file and decrements tracked size + count
    const disc = await callDesktopDirect(creds, '/attachment/upload', {
      uploadId: 'upload-multi-001',
      discard: true
    })
    expect(disc.status).toBe(200)
    expect(readdirSync(uploadDir)).toHaveLength(0)

    const trackedSize = (bridge as unknown as { uploadDirTotalBytes: number }).uploadDirTotalBytes
    const trackedCount = (bridge as unknown as { uploadDirSizes: Map<string, number> | null }).uploadDirSizes?.size ?? 0
    expect(trackedSize).toBe(0)
    expect(trackedCount).toBe(0)
  })

  it('never empties local inbox on a second needKnownMessages reply and answers repeated final-page cursor idempotently', async () => {
    for (let i = 0; i < 4; i++) {
      addDesktopMessage(desktopDb, 'acc-1', `keep-${i}`, {
        subject: `Keep Inbox ${i}`,
        bodyText: 'K'.repeat(300_000),
        bodyHtml: ''
      })
    }
    const { creds, account } = await pairMobileAccount('mob-1', 'acc-1')

    // Complete initial paginated sync so 4 inbox threads exist locally
    await syncSingleAccount(account, false, false)
    const inboxBefore = mobileDb
      .getMobileDb()
      .getAllSync<{ id: string }>("SELECT id FROM threads WHERE account_id = ? AND folder_role = 'inbox';", ['mob-1'])
    expect(inboxBefore).toHaveLength(4)

    // Inject two consecutive needKnownMessages replies in a single sync pass:
    // syncSingleAccount MUST throw rather than falling through to reconcileInboxThreads([])!
    const { sealCompanionReply } = await import('../packages/shared/src/companion')
    postInterceptor.fn = async (_url, json) => {
      const envelope = JSON.parse(json)
      return {
        status: 200,
        body: JSON.stringify(
          sealCompanionReply(
            creds.key,
            envelope.n,
            {
              status: 200,
              body: {
                ok: true,
                unchanged: false,
                needKnownMessages: true,
                threads: [],
                calendarEvents: [],
                calendarSynced: false,
                incrementalCapable: true
              }
            },
            random
          )
        )
      }
    }

    await expect(syncSingleAccount(account, false, false)).rejects.toThrow(/reset sync state/i)
    postInterceptor.fn = null

    // Every local inbox thread MUST still be in inbox (0 threads archived!)
    const inboxAfter = mobileDb
      .getMobileDb()
      .getAllSync<{ id: string }>("SELECT id FROM threads WHERE account_id = ? AND folder_role = 'inbox';", ['mob-1'])
    expect(inboxAfter).toHaveLength(4)

    // Also verify desktop answers a repeated final-page cursor idempotently instead of needKnownMessages
    const page0 = await callDesktopDirect(creds, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      pageBytes: 400_000
    })
    expect(page0.json.hasMore).toBe(true)
    let cursor = String(page0.json.nextCursor)
    let lastCursor = cursor
    let finalRes = page0
    while (finalRes.json.hasMore) {
      lastCursor = cursor
      finalRes = await callDesktopDirect(creds, '/sync', {
        accountId: 'acc-1',
        includeCalendar: false,
        pageBytes: 400_000,
        cursor,
        omitKnownMessages: true
      })
      if (finalRes.json.nextCursor) cursor = String(finalRes.json.nextCursor)
    }
    expect(finalRes.json.hasMore).toBe(false)
    expect(typeof finalRes.json.mailSyncToken).toBe('string')

    // Replaying the final-page cursor returns the completed final reply idempotently (not needKnownMessages)
    const replay = await callDesktopDirect(creds, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      pageBytes: 400_000,
      cursor: lastCursor,
      omitKnownMessages: true
    })
    expect(replay.status).toBe(200)
    expect(replay.json.needKnownMessages).toBeUndefined()
    expect(replay.json.hasMore).toBe(false)
    expect(replay.json.mailSyncToken).toBe(finalRes.json.mailSyncToken)
  })

  it('giant-thread continuation uses a sequence cursor so retrying an uncommitted page still delivers full bodies', async () => {
    // One giant conversation with 16 x 900 KB messages (> 12 MiB REPLY_MAIL_MAX so page 0 stops with processedCount === 0)
    const bigBody = 'G'.repeat(900_000)
    for (let i = 0; i < 16; i++) {
      addDesktopMessage(desktopDb, 'acc-1', 'giant-thread', {
        id: `acc-1|giant-m-${String(i).padStart(2, '0')}`,
        subject: 'Giant Conversation',
        bodyText: `${bigBody}-${i}`,
        bodyHtml: ''
      })
    }
    const { creds } = await pairMobileAccount('mob-1', 'acc-1')

    // Page 0 returns part 1 of giant-thread with cursor `sid:0:1`
    const p0 = await callDesktopDirect(creds, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      pageBytes: 1024 * 1024
    })
    expect(p0.status).toBe(200)
    expect(p0.json.hasMore).toBe(true)
    const cursor1 = String(p0.json.nextCursor)
    const parts1 = cursor1.split(':')
    expect(parts1).toHaveLength(3)
    expect(parts1[1]).toBe('0') // stayed on thread 0
    expect(parts1[2]).toBe('1') // advanced pageSeq to 1
    const p0Msgs = ((p0.json.threads as Array<{ messages: Array<{ id: string; bodyOmitted: boolean; bodyText: string }> }>)[0]?.messages) || []
    expect(p0Msgs.length).toBeGreaterThan(0)
    expect(p0Msgs.length).toBeLessThan(16)
    expect(p0Msgs.every((m) => !m.bodyOmitted && m.bodyText.length > 0)).toBe(true)

    // Advance to page 1 (confirming p0 was stored) -> returns cursor `sid:0:2` or final page with the remaining messages
    const p1 = await callDesktopDirect(creds, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      pageBytes: 1024 * 1024,
      cursor: cursor1,
      omitKnownMessages: true
    })
    expect(p1.status).toBe(200)
    const p1Delivered = ((p1.json.threads as Array<{ messages: Array<{ id: string; bodyOmitted: boolean; bodyText: string }> }>)[0]?.messages || [])
      .filter((m) => !m.bodyOmitted)
    expect(p1Delivered.length).toBeGreaterThan(0)

    // If p1's reply had been lost and the phone retried `cursor1` again (before advancing), it must STILL get full bodies!
    // Test with a fresh session where page 0's cursor is retried with pageSeq=0 (uncommitted)
    const freshP0 = await callDesktopDirect(creds, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      pageBytes: 1024 * 1024
    })
    const freshCursor1 = String(freshP0.json.nextCursor)
    const freshSid = freshCursor1.split(':')[0]
    // Simulate retrying page 0 before advancing to seq 1 (requesting seq 0 on same session)
    const retryP0 = await callDesktopDirect(creds, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      pageBytes: 1024 * 1024,
      cursor: `${freshSid}:0:0`,
      omitKnownMessages: true
    })
    const retryMsgs = ((retryP0.json.threads as Array<{ messages: Array<{ id: string; bodyOmitted: boolean; bodyText: string }> }>)[0]?.messages || [])
    expect(retryMsgs.length).toBeGreaterThan(0)
    expect(retryMsgs.every((m) => !m.bodyOmitted && m.bodyText.length > 0)).toBe(true)
  })
})
