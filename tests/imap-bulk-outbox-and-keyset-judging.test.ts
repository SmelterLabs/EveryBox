import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type MockMsg = {
  uid: number
  messageId?: string
  from?: string
  flags?: string[]
  authHeader?: string
  internalDate?: Date
}

type MockServerState = {
  boxes: Record<string, { specialUse?: string; uidValidity?: number; messages: MockMsg[] }>
  connectCount: number
  logoutCount: number
  selectCalls: string[]
  fetchCalls: Array<{ path: string; range: string; query: Record<string, unknown> }>
  searchCalls: Array<{ path: string; query: Record<string, unknown> }>
  moveCalls: Array<{ path: string; range: string; dest: string }>
  deleteCalls: Array<{ path: string; range: string }>
  flagAddCalls: Array<{ path: string; range: string; flags: string[] }>
  failMoveOn?: (path: string, range: string, dest: string) => Error | null
  failConnectOn?: () => Error | null
  nextMovedUid: number
}

const server: MockServerState = vi.hoisted(() => ({
  boxes: {},
  connectCount: 0,
  logoutCount: 0,
  selectCalls: [],
  fetchCalls: [],
  searchCalls: [],
  moveCalls: [],
  deleteCalls: [],
  flagAddCalls: [],
  failMoveOn: undefined,
  failConnectOn: undefined,
  nextMovedUid: 10_000
}))

vi.mock('electron', () => ({
  app: { isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: { openExternal: async () => undefined }
}))

vi.mock('imapflow', () => ({
  ImapFlow: class MockImapFlow {
    path = ''
    usable = false
    capabilities = new Set(['MOVE'])
    mailbox: { exists: number; uidValidity: bigint } | false = false

    on(): this {
      return this
    }
    async connect(): Promise<void> {
      server.connectCount += 1
      const err = server.failConnectOn?.()
      if (err) throw err
      this.usable = true
    }
    async logout(): Promise<void> {
      server.logoutCount += 1
      this.usable = false
    }
    close(): void {
      this.usable = false
    }
    async list() {
      return Object.entries(server.boxes).map(([path, b]) => ({
        path,
        name: path.split('/').pop() || path,
        delimiter: '/',
        flags: new Set<string>(),
        specialUse: b.specialUse
      }))
    }
    async getMailboxLock(path: string) {
      this.path = path
      server.selectCalls.push(path)
      const box = server.boxes[path]
      if (!box) throw new Error(`Mailbox not found: ${path}`)
      this.mailbox = {
        exists: box.messages.length,
        uidValidity: BigInt(box.uidValidity ?? 1001)
      }
      return { release(): void {} }
    }
    async status(path: string) {
      const box = server.boxes[path]
      const msgs = box?.messages || []
      return { messages: msgs.length, unseen: msgs.filter((m) => !(m.flags || []).includes('\\Seen')).length }
    }
    async *fetch(range: string, query: Record<string, unknown>, opts?: { uid?: boolean }) {
      server.fetchCalls.push({ path: this.path, range: String(range), query })
      const box = server.boxes[this.path]
      if (!box) return
      let selected = box.messages
      if (opts?.uid) {
        const wanted = new Set(String(range).split(',').map(Number))
        selected = selected.filter((m) => wanted.has(m.uid))
      } else if (String(range).includes(':')) {
        const [a, b] = String(range).split(':').map(Number)
        selected = selected.slice(Math.max(0, a - 1), b)
      }
      for (const m of selected) {
        const fromAddr = m.from ?? 'sender@example.org'
        const hdrLines: string[] = []
        if (m.authHeader) hdrLines.push(`Authentication-Results: ${m.authHeader}`)
        hdrLines.push('Received: from mail.example.org by mx.example.org')
        if (m.messageId) hdrLines.push(`Message-ID: ${m.messageId}`)
        hdrLines.push(`From: Sender <${fromAddr}>`)
        hdrLines.push(`Subject: Msg ${m.uid}`)
        const rawHdr = `${hdrLines.join('\r\n')}\r\n\r\n`
        yield {
          uid: m.uid,
          flags: new Set(m.flags || []),
          internalDate: m.internalDate ?? new Date('2026-11-01T12:00:00Z'),
          headers: query.headers ? Buffer.from(rawHdr) : undefined,
          source: query.source ? Buffer.from(`${rawHdr}Body ${m.uid}\r\n`) : undefined
        }
      }
    }
    async search(query: { all?: boolean; uid?: string; from?: string; header?: Record<string, string> }) {
      server.searchCalls.push({ path: this.path, query })
      const box = server.boxes[this.path]
      if (!box) return []
      let items = box.messages
      if (query.uid) {
        if (String(query.uid).endsWith(':*')) {
          const minUid = Number(String(query.uid).slice(0, -2))
          items = items.filter((m) => m.uid >= minUid)
        } else {
          const want = new Set(String(query.uid).split(',').map(Number))
          items = items.filter((m) => want.has(m.uid))
        }
      }
      if (query.header?.['message-id']) {
        const wantMid = query.header['message-id'].trim().toLowerCase()
        items = items.filter((m) => (m.messageId || '').trim().toLowerCase() === wantMid)
      }
      if (query.from) {
        const wantFrom = query.from.trim().toLowerCase()
        items = items.filter((m) => (m.from ?? 'sender@example.org').toLowerCase().includes(wantFrom))
      }
      return items.map((m) => m.uid)
    }
    async messageMove(range: string, dest: string) {
      server.moveCalls.push({ path: this.path, range: String(range), dest })
      const err = server.failMoveOn?.(this.path, String(range), dest)
      if (err) throw err
      const srcBox = server.boxes[this.path]
      const dstBox = server.boxes[dest] || (server.boxes[dest] = { messages: [] })
      const uids = String(range).split(',').map(Number)
      const uidSet = new Set(uids)
      const uidMap = new Map<number, number>()
      const remaining: MockMsg[] = []
      for (const m of srcBox.messages) {
        if (uidSet.has(m.uid)) {
          const nextUid = server.nextMovedUid++
          uidMap.set(m.uid, nextUid)
          dstBox.messages.push({ ...m, uid: nextUid })
        } else {
          remaining.push(m)
        }
      }
      srcBox.messages = remaining
      return { uidMap }
    }
    async messageDelete(range: string) {
      server.deleteCalls.push({ path: this.path, range: String(range) })
      const srcBox = server.boxes[this.path]
      const uidSet = new Set(String(range).split(',').map(Number))
      srcBox.messages = srcBox.messages.filter((m) => !uidSet.has(m.uid))
    }
    async messageFlagsAdd(range: string, flags: string[]) {
      server.flagAddCalls.push({ path: this.path, range: String(range), flags })
    }
    async messageFlagsRemove() {}
    async mailboxCreate(path: string[]) {
      const joined = path.join('/')
      server.boxes[joined] = { specialUse: '\\Archive', messages: [] }
      return { path: joined }
    }
  }
}))

import { GlassmailDB } from '../src/main/db/database'
import {
  IMAP_MUTATION_UID_CHUNK_SIZE,
  makeImapMessageId,
  mutateImapMessages,
  setImapFolderSyncState,
  syncImapAccount
} from '../src/main/mail/imap-sync'
import { SyncManager } from '../src/main/mail/sync-manager'
import type { SecretStore } from '../src/main/security/secrets'
import type { Account, Message } from '../src/shared/types'

const imapAccount: Account = {
  id: 'imap-bulk-1',
  provider: 'imap',
  name: 'Bulk User',
  email: 'bulk@example.org',
  color: '#2563eb',
  signatureHtml: '',
  isEnabled: true,
  calendarEnabled: false,
  syncStatus: 'idle',
  imapHost: 'imap.example.org',
  imapPort: 993,
  imapSecure: true
}

function makeSecrets(): SecretStore {
  return {
    get: (k: string) => (k === `imap_pass:${imapAccount.id}` ? 'test-pass' : null),
    set: () => undefined,
    delete: () => undefined,
    has: (k: string) => k === `imap_pass:${imapAccount.id}`
  } as unknown as SecretStore
}

function resetServer(): void {
  server.boxes = {
    INBOX: { specialUse: '\\Inbox', uidValidity: 1001, messages: [] },
    Archive: { specialUse: '\\Archive', uidValidity: 1002, messages: [] },
    Trash: { specialUse: '\\Trash', uidValidity: 1003, messages: [] },
    Sent: { specialUse: '\\Sent', uidValidity: 1004, messages: [] },
    'Projects/A': { uidValidity: 1005, messages: [] },
    'Projects/B': { uidValidity: 1006, messages: [] }
  }
  server.connectCount = 0
  server.logoutCount = 0
  server.selectCalls = []
  server.fetchCalls = []
  server.searchCalls = []
  server.moveCalls = []
  server.deleteCalls = []
  server.flagAddCalls = []
  server.failMoveOn = undefined
  server.failConnectOn = undefined
  server.nextMovedUid = 10_000
}

function seedImapMessage(
  db: GlassmailDB,
  uid: number,
  opts: {
    threadKey?: string
    folderRole?: Message['folderRole']
    folderName?: string
    messageIdHeader?: string
    sender?: string
    date?: number
    senderVerified?: boolean
  } = {}
): { id: string; threadId: string; messageIdHeader: string; sender: string } {
  const folderRole = opts.folderRole ?? 'inbox'
  const folderName = opts.folderName ?? (folderRole === 'inbox' ? 'INBOX' : folderRole === 'sent' ? 'Sent' : 'Archive')
  const threadKey = opts.threadKey ?? `t-${folderRole}-${uid}`
  const threadId = `${imapAccount.id}|${threadKey}`
  const messageIdHeader = opts.messageIdHeader ?? `<m-${folderRole}-${uid}@example.org>`
  const sender = opts.sender ?? `sender-${uid}@example.org`
  const id = makeImapMessageId(imapAccount.id, folderRole, folderName, uid, folderRole === 'inbox' ? 1001 : 1002)
  db.upsertMessageAndThread(
    {
      id,
      accountId: imapAccount.id,
      threadId,
      remoteId: String(uid),
      messageIdHeader,
      from: { name: 'Sender', email: sender },
      to: [{ name: 'Bulk User', email: imapAccount.email }],
      cc: [],
      bcc: [],
      subject: `Subject ${uid}`,
      snippet: 'Body',
      bodyText: 'Body',
      bodyHtml: '<p>Body</p>',
      date: opts.date ?? 1_700_000_000_000 + uid * 1000,
      isRead: false,
      isStarred: false,
      isDraft: false,
      isSent: folderRole === 'sent',
      folderRole,
      folderName,
      labels: [folderName],
      category: 'people',
      hasAttachments: false,
      attachments: [],
      trackersBlocked: 0,
      senderVerified: opts.senderVerified
    },
    threadKey
  )
  return { id, threadId, messageIdHeader, sender }
}

let dir: string
let db: GlassmailDB
let secrets: SecretStore
let sync: SyncManager

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-plan-k2-'))
  db = new GlassmailDB(dir)
  db.upsertAccount(imapAccount)
  secrets = makeSecrets()
  sync = new SyncManager(db, secrets, () => undefined)
  resetServer()
})

afterEach(() => {
  sync.stop()
  vi.restoreAllMocks()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('Plan K Step 2: Bulk IMAP outbox coalescing & single-connection batched verification', () => {
  it('coalesces 50 consecutive IMAP archive rows into ONE fresh connection, ONE batched FETCH, and ONE batched MOVE, and chunks >500 UIDs', async () => {
    const seeded: Array<{ id: string; threadId: string; uid: number; mid: string; sender: string }> = []
    db.runTransaction(() => {
      for (let uid = 1; uid <= 50; uid++) {
        const s = seedImapMessage(db, uid)
        seeded.push({ id: s.id, threadId: s.threadId, uid, mid: s.messageIdHeader, sender: s.sender })
        server.boxes.INBOX.messages.push({ uid, messageId: s.messageIdHeader, from: s.sender })
        db.enqueueRemoteMutation({
          accountId: imapAccount.id,
          threadId: s.threadId,
          action: 'archive',
          targetRole: 'archive',
          snapshotJson: JSON.stringify({
            threadId: s.threadId,
            accountId: imapAccount.id,
            folderRole: 'inbox',
            folderName: 'INBOX',
            messageRemoteIds: [String(uid)],
            messageFolders: [
              { id: s.id, remoteId: String(uid), messageIdHeader: s.messageIdHeader, sender: s.sender, folderRole: 'inbox', folderName: 'INBOX' }
            ]
          })
        })
      }
    })

    const res = await sync.drainRemoteMutationOutbox(imapAccount.id)
    expect(res).toEqual({ processed: 50, failed: 0, deferred: 0 })
    // Single fresh connection opened and cleanly closed (never kept open persistently)
    expect(server.connectCount).toBe(1)
    expect(server.logoutCount).toBe(1)
    expect(server.selectCalls).toEqual(['INBOX'])
    expect(server.fetchCalls).toHaveLength(1)
    expect(server.searchCalls).toHaveLength(0)
    expect(server.moveCalls).toHaveLength(1)
    expect(server.moveCalls[0].dest).toBe('Archive')
    expect(server.moveCalls[0].range.split(',')).toHaveLength(50)
    expect(server.boxes.INBOX.messages).toHaveLength(0)
    expect(server.boxes.Archive.messages).toHaveLength(50)
    expect(db.listRemoteMutations({ accountIds: [imapAccount.id] })).toEqual([])

    // Every local message row received its updated destination UID from movedUidMap
    const updatedRemoteId = (
      db.db.prepare('SELECT remote_id FROM messages WHERE id = ?').get(seeded[0].id) as { remote_id: string }
    ).remote_id
    expect(Number(updatedRemoteId)).toBeGreaterThanOrEqual(10_000)

    // Chunking >500 UIDs: 520 conversations drain across 2 fresh-connection batches (500 + 20)
    resetServer()
    db.runTransaction(() => {
      for (let uid = 1001; uid <= 1520; uid++) {
        const s = seedImapMessage(db, uid)
        server.boxes.INBOX.messages.push({ uid, messageId: s.messageIdHeader, from: s.sender })
        db.enqueueRemoteMutation({
          accountId: imapAccount.id,
          threadId: s.threadId,
          action: 'archive',
          targetRole: 'archive',
          snapshotJson: JSON.stringify({
            threadId: s.threadId,
            accountId: imapAccount.id,
            folderRole: 'inbox',
            folderName: 'INBOX',
            messageRemoteIds: [String(uid)],
            messageFolders: [
              { id: s.id, remoteId: String(uid), messageIdHeader: s.messageIdHeader, sender: s.sender, folderRole: 'inbox', folderName: 'INBOX' }
            ]
          })
        })
      }
    })

    const chunkRes = await sync.drainRemoteMutationOutbox(imapAccount.id)
    expect(chunkRes).toEqual({ processed: 520, failed: 0, deferred: 0 })
    expect(server.connectCount).toBe(2)
    expect(server.logoutCount).toBe(2)
    expect(server.moveCalls.map((c) => c.range.split(',').length)).toEqual([IMAP_MUTATION_UID_CHUNK_SIZE, 20])
  })

  it('preserves strict per-thread FIFO order, respects blockedThreads, and separates incompatible targets', async () => {
    const items = [1, 2, 3, 4, 5].map((uid) => {
      const s = seedImapMessage(db, uid)
      server.boxes.INBOX.messages.push({ uid, messageId: s.messageIdHeader, from: s.sender })
      return { uid, ...s }
    })

    const snap = (s: (typeof items)[number], role: Message['folderRole'] = 'inbox', name = 'INBOX') =>
      JSON.stringify({
        threadId: s.threadId,
        accountId: imapAccount.id,
        folderRole: role,
        folderName: name,
        messageRemoteIds: [String(s.uid)],
        messageFolders: [{ id: s.id, remoteId: String(s.uid), messageIdHeader: s.messageIdHeader, sender: s.sender, folderRole: role, folderName: name }]
      })

    const baseTs = Date.now() - 10_000
    const insertOutbox = (
      id: string,
      threadId: string,
      action: string,
      targetRole: string | null,
      targetFolderName: string | null,
      snapshotJson: string,
      nextRetryAt: number,
      ts: number
    ) => {
      db.db
        .prepare(
          `INSERT INTO remote_mutation_outbox (id, account_id, thread_id, action, target_role, target_folder_name, snapshot_json, status, attempts, next_retry_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`
        )
        .run(id, imapAccount.id, threadId, action, targetRole, targetFolderName, snapshotJson, nextRetryAt, ts, ts)
    }

    // 1. t1 archive, 2. t2 archive -> coalesced [1, 2]
    // 3. t1 move->inbox (Undo!) -> MUST run AFTER batch 1 using t1's new Archive UID!
    // 4. t3 move->Projects/A, 5. t4 move->Projects/B -> incompatible targets, never coalesced
    // 6. t5 star (future retry) -> blocks t5; 7. t5 archive (due) -> MUST stay deferred!
    insertOutbox('op-1', items[0].threadId, 'archive', 'archive', null, snap(items[0]), 0, baseTs + 1)
    insertOutbox('op-2', items[1].threadId, 'archive', 'archive', null, snap(items[1]), 0, baseTs + 2)
    insertOutbox('op-3', items[0].threadId, 'move', 'inbox', 'INBOX', snap(items[0], 'archive', 'Archive'), 0, baseTs + 3)
    insertOutbox('op-4', items[2].threadId, 'move', 'custom', 'Projects/A', snap(items[2]), 0, baseTs + 4)
    insertOutbox('op-5', items[3].threadId, 'move', 'custom', 'Projects/B', snap(items[3]), 0, baseTs + 5)
    insertOutbox('op-6', items[4].threadId, 'star', null, null, snap(items[4]), Date.now() + 60_000, baseTs + 6)
    insertOutbox('op-7', items[4].threadId, 'archive', 'archive', null, snap(items[4]), 0, baseTs + 7)

    const res = await sync.drainRemoteMutationOutbox(imapAccount.id)
    expect(res).toEqual({ processed: 5, failed: 0, deferred: 2 })
    expect(server.moveCalls).toEqual([
      { path: 'INBOX', range: '1,2', dest: 'Archive' },
      { path: 'Archive', range: '10000', dest: 'INBOX' },
      { path: 'INBOX', range: '3', dest: 'Projects/A' },
      { path: 'INBOX', range: '4', dest: 'Projects/B' }
    ])
    // t5 stayed in INBOX because op-6 blocked op-7
    expect(server.boxes.INBOX.messages.map((m) => m.messageId).sort()).toEqual([
      items[0].messageIdHeader,
      items[4].messageIdHeader
    ])
    const remaining = db.listRemoteMutations({ accountIds: [imapAccount.id] })
    expect(remaining.map((r) => r.id)).toEqual(['op-6', 'op-7'])
  })

  it('enforces isKnownMessage verification over one batched FETCH and skips mismatched Message-ID or sender UIDs', async () => {
    server.boxes.INBOX.messages = [
      { uid: 10, messageId: '<ok-10@example.org>', from: 'a@example.org' },
      { uid: 11, messageId: '<different-msg@example.org>', from: 'a@example.org' }, // reused UID, wrong Message-ID
      { uid: 12, messageId: undefined, from: 'spoof@example.org' }, // no Message-ID, wrong sender
      { uid: 13, messageId: '<ok-13@example.org>', from: 'c@example.org' },
      { uid: 98, messageId: '<relocated-wrong-sender@example.org>', from: 'spoof@example.org' }, // missing UID 15, wrong sender
      { uid: 99, messageId: '<relocated-14@example.org>', from: 'd@example.org' } // missing UID 14, unique Message-ID + sender match
    ]

    const moved = await mutateImapMessages(imapAccount, secrets, {
      uids: [10, 11, 12, 13, 14, 15],
      messageIdHeaders: [
        '<ok-10@example.org>',
        '<expected-11@example.org>',
        '',
        '<ok-13@example.org>',
        '<relocated-14@example.org>',
        '<relocated-wrong-sender@example.org>'
      ],
      senders: ['a@example.org', 'a@example.org', 'b@example.org', 'c@example.org', 'd@example.org', 'e@example.org'],
      sourceRole: 'inbox',
      action: 'archive',
      targetRole: 'archive'
    })

    // Single batched FETCH verified UIDs 10..15 in one round trip (plus lookup verification for relocated UID 99)
    expect(server.fetchCalls[0]).toMatchObject({ path: 'INBOX', range: '10,11,12,13,14,15' })
    // Only verified UIDs 10, 13 and uniquely relocated UID 99 were moved; 11, 12, and 98 stayed untouched!
    expect(server.moveCalls).toEqual([{ path: 'INBOX', range: '10,13,99', dest: 'Archive' }])
    expect(server.boxes.INBOX.messages.map((m) => m.uid)).toEqual([11, 12, 98])
    expect(moved.has(10)).toBe(true)
    expect(moved.has(13)).toBe(true)
    expect(moved.has(14)).toBe(true) // reported under caller's known UID 14
    expect(moved.has(11)).toBe(false)
    expect(moved.has(12)).toBe(false)
    expect(moved.has(15)).toBe(false)
  })

  it('recovers cleanly on mid-way batch failure: falls back one-by-one for non-connection errors and re-queues on ETIMEDOUT without losing mutations', async () => {
    // Part A: Multi-folder batch (INBOX + Projects/A) where INBOX succeeds for all 3 threads,
    // Projects/A fails for thread 2 -> INBOX-only threads (1 & 3) are confirmed & deleted,
    // while thread 2 retries safely!
    const t1 = seedImapMessage(db, 1, { threadKey: 'th-1' })
    const t2Inbox = seedImapMessage(db, 2, { threadKey: 'th-2' })
    const t2Custom = seedImapMessage(db, 20, { threadKey: 'th-2', folderRole: 'custom', folderName: 'Projects/A' })
    const t3 = seedImapMessage(db, 3, { threadKey: 'th-3' })
    server.boxes.INBOX.messages.push(
      { uid: 1, messageId: t1.messageIdHeader, from: t1.sender },
      { uid: 2, messageId: t2Inbox.messageIdHeader, from: t2Inbox.sender },
      { uid: 3, messageId: t3.messageIdHeader, from: t3.sender }
    )
    server.boxes['Projects/A'].messages.push({ uid: 20, messageId: t2Custom.messageIdHeader, from: t2Custom.sender })

    db.enqueueRemoteMutation({
      accountId: imapAccount.id,
      threadId: t1.threadId,
      action: 'archive',
      targetRole: 'archive',
      snapshotJson: JSON.stringify({
        threadId: t1.threadId,
        accountId: imapAccount.id,
        folderRole: 'inbox',
        folderName: 'INBOX',
        messageRemoteIds: ['1'],
        messageFolders: [{ id: t1.id, remoteId: '1', messageIdHeader: t1.messageIdHeader, sender: t1.sender, folderRole: 'inbox', folderName: 'INBOX' }]
      })
    })
    db.enqueueRemoteMutation({
      accountId: imapAccount.id,
      threadId: t2Inbox.threadId,
      action: 'archive',
      targetRole: 'archive',
      snapshotJson: JSON.stringify({
        threadId: t2Inbox.threadId,
        accountId: imapAccount.id,
        folderRole: 'inbox',
        folderName: 'INBOX',
        messageRemoteIds: ['2', '20'],
        messageFolders: [
          { id: t2Inbox.id, remoteId: '2', messageIdHeader: t2Inbox.messageIdHeader, sender: t2Inbox.sender, folderRole: 'inbox', folderName: 'INBOX' },
          { id: t2Custom.id, remoteId: '20', messageIdHeader: t2Custom.messageIdHeader, sender: t2Custom.sender, folderRole: 'custom', folderName: 'Projects/A' }
        ]
      })
    })
    db.enqueueRemoteMutation({
      accountId: imapAccount.id,
      threadId: t3.threadId,
      action: 'archive',
      targetRole: 'archive',
      snapshotJson: JSON.stringify({
        threadId: t3.threadId,
        accountId: imapAccount.id,
        folderRole: 'inbox',
        folderName: 'INBOX',
        messageRemoteIds: ['3'],
        messageFolders: [{ id: t3.id, remoteId: '3', messageIdHeader: t3.messageIdHeader, sender: t3.sender, folderRole: 'inbox', folderName: 'INBOX' }]
      })
    })

    server.failMoveOn = (path) => (path === 'Projects/A' ? new Error('Server rejected Projects/A move') : null)
    const partialRes = await sync.drainRemoteMutationOutbox(imapAccount.id)
    expect(partialRes).toEqual({ processed: 2, failed: 0, deferred: 1 })
    const leftAfterPartial = db.listRemoteMutations({ accountIds: [imapAccount.id] })
    expect(leftAfterPartial).toHaveLength(1)
    expect(leftAfterPartial[0]).toMatchObject({ threadId: t2Inbox.threadId, status: 'pending' })

    // Part B: Non-connection error on a batch of 3 threads where only UID 102 fails -> one-by-one fallback succeeds for 101 & 103!
    db.deleteRemoteMutation(leftAfterPartial[0].id)
    resetServer()
    const b1 = seedImapMessage(db, 101)
    const b2 = seedImapMessage(db, 102)
    const b3 = seedImapMessage(db, 103)
    for (const s of [b1, b2, b3]) {
      const uid = Number(s.id.split('-').pop())
      server.boxes.INBOX.messages.push({ uid, messageId: s.messageIdHeader, from: s.sender })
      db.enqueueRemoteMutation({
        accountId: imapAccount.id,
        threadId: s.threadId,
        action: 'archive',
        targetRole: 'archive',
        snapshotJson: JSON.stringify({
          threadId: s.threadId,
          accountId: imapAccount.id,
          folderRole: 'inbox',
          folderName: 'INBOX',
          messageRemoteIds: [String(uid)],
          messageFolders: [{ id: s.id, remoteId: String(uid), messageIdHeader: s.messageIdHeader, sender: s.sender, folderRole: 'inbox', folderName: 'INBOX' }]
        })
      })
    }
    server.failMoveOn = (_path, range) => (range.split(',').includes('102') ? new Error('Cannot move UID 102') : null)
    const fallbackRes = await sync.drainRemoteMutationOutbox(imapAccount.id)
    expect(fallbackRes).toEqual({ processed: 2, failed: 0, deferred: 1 })
    const leftAfterFallback = db.listRemoteMutations({ accountIds: [imapAccount.id] })
    expect(leftAfterFallback).toHaveLength(1)
    expect(leftAfterFallback[0]).toMatchObject({ threadId: b2.threadId, status: 'pending' })
    expect(server.boxes.Archive.messages.map((m) => m.messageId).sort()).toEqual([
      b1.messageIdHeader,
      b3.messageIdHeader
    ])

    // Part C: Connection error (ETIMEDOUT) on a 3-thread batch -> re-queues all 3 as pending without hammering 3 connections!
    db.deleteRemoteMutation(leftAfterFallback[0].id)
    resetServer()
    const cItems = [201, 202, 203].map((uid) => {
      const s = seedImapMessage(db, uid)
      server.boxes.INBOX.messages.push({ uid, messageId: s.messageIdHeader, from: s.sender })
      db.enqueueRemoteMutation({
        accountId: imapAccount.id,
        threadId: s.threadId,
        action: 'archive',
        targetRole: 'archive',
        snapshotJson: JSON.stringify({
          threadId: s.threadId,
          accountId: imapAccount.id,
          folderRole: 'inbox',
          folderName: 'INBOX',
          messageRemoteIds: [String(uid)],
          messageFolders: [{ id: s.id, remoteId: String(uid), messageIdHeader: s.messageIdHeader, sender: s.sender, folderRole: 'inbox', folderName: 'INBOX' }]
        })
      })
      return s
    })
    server.failConnectOn = () => new Error('ETIMEDOUT')
    const timeoutRes = await sync.drainRemoteMutationOutbox(imapAccount.id)
    expect(timeoutRes).toEqual({ processed: 0, failed: 0, deferred: 3 })
    expect(server.connectCount).toBe(1) // did NOT hammer 3 separate connections!
    const leftAfterTimeout = db.listRemoteMutations({ accountIds: [imapAccount.id] })
    expect(leftAfterTimeout).toHaveLength(3)
    expect(leftAfterTimeout.every((r) => r.status === 'pending' && r.attempts === 1)).toBe(true)
    expect(leftAfterTimeout.map((r) => r.threadId).sort()).toEqual(cItems.map((s) => s.threadId).sort())
  })
})

describe('Plan K Step 2: judgedFolders keyset cursor pagination & tie-timestamp parity', () => {
  it('pages listMailWithoutSenderVerdict with keyset cursor (date DESC, id DESC) across tie timestamps with exact parity and index seek', () => {
    // 25 messages: 10 share timestamp T=2000, 10 share T=1000, 5 have unique timestamps
    const timestamps = [
      3000, 2500,
      ...Array.from({ length: 10 }, () => 2000),
      1500,
      ...Array.from({ length: 10 }, () => 1000),
      500, 100
    ]
    db.runTransaction(() => {
      timestamps.forEach((ts, idx) => {
        seedImapMessage(db, idx + 1, { folderRole: 'archive', folderName: 'Archive', date: ts })
      })
    })

    const folder = { role: 'archive', name: 'Archive' }
    const expectedAll = db.listMailWithoutSenderVerdict(imapAccount.id, 100, folder)
    expect(expectedAll).toHaveLength(25)

    // Walk in pages of 4 using keyset cursor -> must visit every row once in exact same order
    const visited: typeof expectedAll = []
    let cursor: { date: number; id: string } | undefined
    let pages = 0
    while (true) {
      const page = db.listMailWithoutSenderVerdict(imapAccount.id, 4, folder, cursor)
      pages++
      if (page.length === 0) break
      visited.push(...page)
      const last = page[page.length - 1]
      cursor = { date: last.date, id: last.id }
      if (page.length < 4) break
    }
    expect(pages).toBe(7) // ceil(25 / 4) = 7 pages, zero extra empty scan!
    expect(visited.map((r) => r.id)).toEqual(expectedAll.map((r) => r.id))
    expect(new Set(visited.map((r) => r.id)).size).toBe(25)

    // Verify SQLite uses B-tree range seek `date<?` on idx_messages_account_folder_date with cursor
    const spy = vi.spyOn(db.db, 'prepare')
    db.listMailWithoutSenderVerdict(imapAccount.id, 500, folder, { date: 2000, id: 'm-5' })
    const sql = spy.mock.calls[0][0]
    spy.mockRestore()
    const holes = Array.from(sql.matchAll(/\?/g), () => 1)
    const plan = (db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...holes) as { detail: string }[])
      .map((r) => r.detail)
      .join(' | ')
    expect(plan).toContain('idx_messages_account_folder_date (account_id=? AND folder_role=? AND date<?)')
  })

  it('visits 1,250 unjudged Archive messages (including unanswerable rows and tie timestamps) linearly across syncs without quadratic re-fetching', async () => {
    // Seed 20 inbox messages with auth headers across 5 days & distinct senders so imapAuthServer learns mx.example.org
    const authPass = 'mx.example.org; dmarc=pass header.from=sender.example.org'
    for (let uid = 1; uid <= 20; uid++) {
      server.boxes.INBOX.messages.push({
        uid,
        messageId: `<learn-${uid}@d${uid}.example>`,
        from: `notice@d${uid}.example`,
        authHeader: `mx.example.org; dmarc=pass header.from=d${uid}.example`,
        internalDate: new Date(Date.now() - (uid % 5) * 86_400_000)
      })
    }

    // Seed 1,250 Archive messages: half answerable (authPass), half unanswerable (no authHeader -> stay unjudged in DB!),
    // with massive timestamp ties (only 3 distinct timestamps across all 1,250 messages!)
    const total = 1250
    const tieTimestamps = [1_700_000_300_000, 1_700_000_200_000, 1_700_000_100_000]
    db.runTransaction(() => {
      for (let uid = 1; uid <= total; uid++) {
        const answerable = uid % 2 === 0
        const from = 'notice@sender.example.org'
        const mid = `<arch-${uid}@example.org>`
        seedImapMessage(db, uid, {
          folderRole: 'archive',
          folderName: 'Archive',
          messageIdHeader: mid,
          sender: from,
          date: tieTimestamps[uid % tieTimestamps.length]
        })
        server.boxes.Archive.messages.push({
          uid,
          messageId: mid,
          from,
          authHeader: answerable ? authPass : undefined
        })
      }
    })
    // Record sync state so Archive only syncs incremental changes and runs judgeStoredMail on stored rows
    setImapFolderSyncState(db, imapAccount.id, 'Archive', {
      uidValidity: 1002,
      highestUid: total,
      updatedAt: Date.now()
    })

    const rowsFetchedPerCall: number[] = []
    const origList = db.listMailWithoutSenderVerdict.bind(db)
    vi.spyOn(db, 'listMailWithoutSenderVerdict').mockImplementation((accId, limit, folder, cursor) => {
      const res = origList(accId, limit, folder, cursor)
      if (folder?.role === 'archive') rowsFetchedPerCall.push(res.length)
      return res
    })

    // Run 4 consecutive syncs: 500 + 500 + 250, then 4th sync is a 0-query 'done' no-op!
    for (let i = 0; i < 4; i++) {
      await syncImapAccount(imapAccount, secrets, db, 50)
    }

    expect(rowsFetchedPerCall).toEqual([500, 500, 250])
    // All 625 answerable messages got verified=true, and the 625 unanswerable stayed unjudged without causing re-fetches!
    const verifiedCount = (
      db.db
        .prepare("SELECT COUNT(*) AS c FROM messages WHERE account_id = ? AND folder_role = 'archive' AND sender_verified = 2")
        .get(imapAccount.id) as { c: number }
    ).c
    expect(verifiedCount).toBe(625)
  })
})
