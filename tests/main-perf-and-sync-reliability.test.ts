import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const syncMocks = vi.hoisted(() => ({
  outlookBehavior: {} as Record<string, () => Promise<{ synced: number }>>,
  imapBehavior: {} as Record<string, () => Promise<{ synced: number }>>
}))

vi.mock('../src/main/mail/outlook-com-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/mail/outlook-com-sync')>()),
  syncOutlookComAccount: async (account: { id: string }) => {
    const fn = syncMocks.outlookBehavior[account.id]
    return fn ? fn() : { synced: 0 }
  }
}))

vi.mock('../src/main/mail/imap-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/mail/imap-sync')>()),
  syncImapAccount: async (account: { id: string }) => {
    const fn = syncMocks.imapBehavior[account.id]
    return fn ? fn() : { synced: 0 }
  }
}))

import { GlassmailDB } from '../src/main/db/database'
import { ALL_DATA_UPDATE_TOPICS, DataUpdateBroadcaster } from '../src/main/data-update-broadcaster'
import { classifySyncError, SyncManager } from '../src/main/mail/sync-manager'
import { pruneAttachmentCache, sweepOrphanedTempDirs } from '../src/main/temp-cleanup'
import type { SecretStore } from '../src/main/security/secrets'
import type { Account, DataUpdatedPayload, DataUpdateTopic, Message } from '../src/shared/types'

const secrets = {
  get: () => null,
  has: () => false
} as unknown as SecretStore

function makeMsg(
  overrides: Partial<Message> & { id: string; threadId: string; accountId: string; remoteId: string }
): Message {
  return {
    id: overrides.id,
    accountId: overrides.accountId,
    threadId: overrides.threadId,
    remoteId: overrides.remoteId,
    from: { name: 'Sender', email: 'sender@example.org' },
    to: [{ name: 'User', email: 'user@example.org' }],
    cc: [],
    bcc: [],
    subject: 'Test subject',
    snippet: 'Test snippet',
    bodyText: 'Hello world',
    bodyHtml: '<p>Hello world</p>',
    date: Date.now(),
    isRead: false,
    isStarred: false,
    isDraft: false,
    isSent: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: ['Inbox'],
    category: 'people',
    hasAttachments: false,
    attachments: [],
    trackersBlocked: 0,
    ...overrides
  }
}

describe('DataUpdateBroadcaster', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('coalesces multiple granular topic schedules into a single debounced broadcast', () => {
    const emitted: DataUpdatedPayload[] = []
    const broadcaster = new DataUpdateBroadcaster((payload) => emitted.push(payload), 150)

    broadcaster.schedule(['accounts'])
    broadcaster.schedule('threads')
    broadcaster.schedule(['counts', 'accounts'])

    expect(emitted).toHaveLength(0)
    vi.advanceTimersByTime(150)

    expect(emitted).toHaveLength(1)
    expect(emitted[0].topics).toEqual(['accounts', 'threads', 'counts'])
    broadcaster.stop()
  })

  it('defaults to all topics when scheduled without arguments', () => {
    const emitted: DataUpdatedPayload[] = []
    const broadcaster = new DataUpdateBroadcaster((payload) => emitted.push(payload), 150)

    broadcaster.schedule()
    vi.advanceTimersByTime(150)

    expect(emitted).toHaveLength(1)
    expect(emitted[0].topics).toEqual([...ALL_DATA_UPDATE_TOPICS])
    broadcaster.stop()
  })
})

describe('Consolidated getMailboxCounts and optimized listThreads', () => {
  let dir: string
  let db: GlassmailDB

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'everybox-counts-perf-'))
    db = new GlassmailDB(dir)
    db.upsertAccount({
      id: 'acc-1',
      name: 'Account One',
      email: 'one@example.org',
      provider: 'imap',
      color: '#3b82f6',
      isEnabled: true,
      calendarEnabled: false,
      signatureHtml: '',
      syncStatus: 'idle'
    })
    db.upsertAccount({
      id: 'acc-2',
      name: 'Account Two',
      email: 'two@example.org',
      provider: 'imap',
      color: '#10b981',
      isEnabled: true,
      calendarEnabled: false,
      signatureHtml: '',
      syncStatus: 'idle'
    })
  })

  afterEach(() => {
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('returns zero counts cleanly on an empty database', () => {
    const counts = db.getMailboxCounts()
    expect(counts).toEqual({
      inbox: 0,
      inboxTotal: 0,
      people: 0,
      updates: 0,
      starred: 0,
      starredUnread: 0,
      snoozed: 0,
      snoozedUnread: 0,
      waiting: 0,
      waitingUnread: 0,
      drafts: 0,
      draftsUnread: 0,
      sent: 0,
      sentUnread: 0,
      archive: 0,
      archiveUnread: 0,
      junk: 0,
      junkUnread: 0,
      trash: 0,
      trashUnread: 0,
      scheduled: 0
    })
  })

  it('computes accurate mailbox counts globally and per account in a single query', () => {
    const now = Date.now()
    const raw = (
      db as unknown as {
        db: { prepare(sql: string): { run(...args: unknown[]): unknown } }
      }
    ).db

    // acc-1: unread people inbox (starred) + read updates inbox + inbox thread with draft + sent thread
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m1',
        threadId: 'acc-1|t1',
        accountId: 'acc-1',
        remoteId: '1',
        category: 'people',
        isRead: false,
        isStarred: true,
        date: now - 5_000
      }),
      't1'
    )
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m2',
        threadId: 'acc-1|t2',
        accountId: 'acc-1',
        remoteId: '2',
        category: 'updates',
        isRead: false,
        date: now - 4_000
      }),
      't2'
    )
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m3-draft',
        threadId: 'acc-1|t2',
        accountId: 'acc-1',
        remoteId: '3',
        isDraft: true,
        isRead: true,
        folderRole: 'drafts',
        folderName: 'Drafts',
        date: now - 3_000
      }),
      't2'
    )
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m4-sent',
        threadId: 'acc-1|t3',
        accountId: 'acc-1',
        remoteId: '4',
        isSent: true,
        isRead: true,
        folderRole: 'sent',
        folderName: 'Sent',
        date: now - 2_000
      }),
      't3'
    )
    // acc-1: snoozed unread thread + archive unread + trash unread + junk read
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m5',
        threadId: 'acc-1|t4',
        accountId: 'acc-1',
        remoteId: '5',
        isRead: false,
        date: now - 6_000
      }),
      't4'
    )
    db.snoozeThreads(['acc-1|t4'], now + 3_600_000)

    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m6',
        threadId: 'acc-1|t5',
        accountId: 'acc-1',
        remoteId: '6',
        isRead: false,
        folderRole: 'archive',
        folderName: 'Archive',
        date: now - 7_000
      }),
      't5'
    )
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m7',
        threadId: 'acc-1|t6',
        accountId: 'acc-1',
        remoteId: '7',
        isRead: false,
        folderRole: 'trash',
        folderName: 'Trash',
        date: now - 8_000
      }),
      't6'
    )
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m8',
        threadId: 'acc-1|t7',
        accountId: 'acc-1',
        remoteId: '8',
        isRead: true,
        folderRole: 'junk',
        folderName: 'Junk',
        date: now - 9_000
      }),
      't7'
    )
    // Mark t3 as waiting
    raw.prepare('UPDATE threads SET waiting_since = ? WHERE id = ?').run(now - 1_000, 'acc-1|t3')

    // acc-1 pending scheduled email
    db.insertScheduledEmail({
      id: 'sched-1',
      accountId: 'acc-1',
      to: ['dest@example.org'],
      cc: [],
      bcc: [],
      subject: 'Later',
      bodyHtml: '<p>Later</p>',
      bodyText: 'Later',
      sendAt: now + 60_000,
      status: 'pending'
    })

    // acc-2: one unread people inbox thread
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-2|m1',
        threadId: 'acc-2|t1',
        accountId: 'acc-2',
        remoteId: '1',
        category: 'people',
        isRead: false,
        date: now - 1_000
      }),
      't1'
    )

    const allCounts = db.getMailboxCounts()
    expect(allCounts.inbox).toBe(3) // acc-1 t1, acc-1 t2, acc-2 t1 (t4 is snoozed)
    expect(allCounts.inboxTotal).toBe(3)
    expect(allCounts.people).toBe(2)
    expect(allCounts.updates).toBe(1)
    expect(allCounts.starred).toBe(1)
    expect(allCounts.starredUnread).toBe(1)
    expect(allCounts.snoozed).toBe(1)
    expect(allCounts.snoozedUnread).toBe(1)
    expect(allCounts.waiting).toBe(1)
    expect(allCounts.waitingUnread).toBe(0)
    expect(allCounts.drafts).toBe(1)
    expect(allCounts.sent).toBe(1)
    expect(allCounts.archive).toBe(1)
    expect(allCounts.archiveUnread).toBe(1)
    expect(allCounts.junk).toBe(1)
    expect(allCounts.junkUnread).toBe(0)
    expect(allCounts.trash).toBe(1)
    expect(allCounts.trashUnread).toBe(1)
    expect(allCounts.scheduled).toBe(1)

    const acc2Counts = db.getMailboxCounts(['acc-2'])
    expect(acc2Counts.inbox).toBe(1)
    expect(acc2Counts.people).toBe(1)
    expect(acc2Counts.drafts).toBe(0)
    expect(acc2Counts.sent).toBe(0)
    expect(acc2Counts.scheduled).toBe(0)
  })

  it('answers the counts and the message id list from covering indexes, without reading table rows', () => {
    const raw = (db as unknown as { db: import('node:sqlite').DatabaseSync }).db
    const prepare = vi.spyOn(raw, 'prepare')
    db.getMailboxCounts(['acc-1', 'acc-2'])
    db.getCachedMessageIds('acc-1')
    const allSql = prepare.mock.calls.map(([sql]) => sql)
    prepare.mockRestore()

    const countsSql = allSql.filter((sql) => /FROM threads t\b/.test(sql))
    const msgSql = allSql.filter((sql) => /FROM messages\b/.test(sql))
    expect(countsSql).toHaveLength(1)
    expect(msgSql).toHaveLength(1)

    for (const sql of countsSql) {
      const params = Array.from(sql.matchAll(/\?/g), () => 0)
      const steps = raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]
      const onThreads = steps.map((s) => s.detail).filter((d) => /\bt\b/.test(d))
      expect(onThreads.length).toBeGreaterThan(0)
      for (const detail of onThreads) expect(detail).toContain('USING COVERING INDEX idx_threads_counts_cover')
    }
    for (const sql of msgSql) {
      const params = Array.from(sql.matchAll(/\?/g), () => 0)
      const steps = raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]
      const onMessages = steps.map((s) => s.detail).filter((d) => /\bmessages\b/.test(d))
      expect(onMessages.length).toBeGreaterThan(0)
      for (const detail of onMessages) expect(detail).toContain('USING COVERING INDEX')
    }
  })

  it('creates covering message indexes and preserves listThreads ordering across views', () => {
    const now = Date.now()
    const raw = (
      db as unknown as {
        db: { prepare(sql: string): { all(...args: unknown[]): Record<string, unknown>[] } }
      }
    ).db

    const indexNames = raw
      .prepare("PRAGMA index_list('messages')")
      .all()
      .map((r) => String(r.name))
    expect(indexNames).toContain('idx_messages_thread_draft_date_cover')
    expect(indexNames).toContain('idx_messages_thread_sent_date')
    expect(indexNames).toContain('idx_messages_draft_sent_thread')

    // Thread A: older received message, newer sent reply -> receivedDate is older than Thread B
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|a-in',
        threadId: 'acc-1|ta',
        accountId: 'acc-1',
        remoteId: 'a-in',
        subject: 'Thread A',
        date: now - 10_000,
        isSent: false,
        folderRole: 'inbox'
      }),
      'ta'
    )
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|a-sent',
        threadId: 'acc-1|ta',
        accountId: 'acc-1',
        remoteId: 'a-sent',
        subject: 'Thread A',
        date: now - 1_000,
        isSent: true,
        folderRole: 'sent',
        folderName: 'Sent'
      }),
      'ta'
    )

    // Thread B: newer received message + draft
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|b-in',
        threadId: 'acc-1|tb',
        accountId: 'acc-1',
        remoteId: 'b-in',
        subject: 'Thread B',
        date: now - 5_000,
        isSent: false,
        folderRole: 'inbox'
      }),
      'tb'
    )
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|b-draft',
        threadId: 'acc-1|tb',
        accountId: 'acc-1',
        remoteId: 'b-draft',
        subject: 'Thread B',
        date: now - 2_000,
        isDraft: true,
        folderRole: 'drafts',
        folderName: 'Drafts'
      }),
      'tb'
    )

    const inbox = db.listThreads({ mailbox: 'inbox' })
    expect(inbox.map((t) => t.id)).toEqual(['acc-1|tb', 'acc-1|ta'])
    expect(inbox[0].hasDraft).toBe(true)
    expect(inbox[1].hasDraft).toBe(false)

    const sent = db.listThreads({ mailbox: 'sent' })
    expect(sent.map((t) => t.id)).toEqual(['acc-1|ta'])

    const drafts = db.listThreads({ mailbox: 'drafts' })
    expect(drafts.map((t) => t.id)).toEqual(['acc-1|tb'])
  })
})

describe('Temp cache pruning and orphan directory sweep', () => {
  let rootDir: string

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'everybox-temp-cleanup-test-'))
  })

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true })
  })

  it('prunes attachment cache entries by age and then evicts oldest entries above maxBytes', async () => {
    const cacheDir = join(rootDir, 'attachments')
    mkdirSync(cacheDir, { recursive: true })

    const now = Date.now()
    const makeCached = (name: string, bytes: number, ageMs: number) => {
      const sub = join(cacheDir, name)
      mkdirSync(sub, { recursive: true })
      const file = join(sub, 'file.bin')
      writeFileSync(file, Buffer.alloc(bytes, 0x41))
      const ts = new Date(now - ageMs)
      utimesSync(file, ts, ts)
      utimesSync(sub, ts, ts)
      return sub
    }

    const expiredDir = makeCached('expired', 100, 48 * 60 * 60_000)
    const olderDir = makeCached('older', 600, 2 * 60 * 60_000)
    const newerDir = makeCached('newer', 600, 5 * 60_000)

    const res = await pruneAttachmentCache(cacheDir, {
      maxAgeMs: 24 * 60 * 60_000,
      maxBytes: 700,
      nowMs: now
    })

    expect(res.removedEntries).toBe(2)
    expect(res.freedBytes).toBe(700)
    expect(existsSync(expiredDir)).toBe(false)
    expect(existsSync(olderDir)).toBe(false)
    expect(existsSync(newerDir)).toBe(true)
  })

  it('sweeps orphaned everybox-ai-cli-*, everybox-vision-*, and everybox-outlook-* dirs only', async () => {
    const cliDir = join(rootDir, 'everybox-ai-cli-1234')
    const visionDir = join(rootDir, 'everybox-vision-5678')
    const outlookDir = join(rootDir, 'everybox-outlook-9012')
    const keepDir = join(rootDir, 'unrelated-temp-dir')
    mkdirSync(cliDir)
    mkdirSync(visionDir)
    mkdirSync(outlookDir)
    mkdirSync(keepDir)

    const res = await sweepOrphanedTempDirs(rootDir)
    expect(res.removed.sort()).toEqual([
      'everybox-ai-cli-1234',
      'everybox-outlook-9012',
      'everybox-vision-5678'
    ])
    expect(existsSync(cliDir)).toBe(false)
    expect(existsSync(visionDir)).toBe(false)
    expect(existsSync(outlookDir)).toBe(false)
    expect(existsSync(keepDir)).toBe(true)
  })

  it('removes folder links without measuring or deleting what they point to', async () => {
    const outside = join(rootDir, 'outside')
    const outsideFile = join(outside, 'keep.bin')
    mkdirSync(outside)
    writeFileSync(outsideFile, Buffer.alloc(5000, 0x41))
    const cacheDir = join(rootDir, 'attachments')
    const nested = join(cacheDir, 'nested')
    mkdirSync(nested, { recursive: true })
    const topLink = join(cacheDir, 'link')
    symlinkSync(outside, topLink, 'junction')
    symlinkSync(outside, join(nested, 'link'), 'junction')
    const helperLink = join(rootDir, 'everybox-vision-link')
    symlinkSync(outside, helperLink, 'junction')

    const pruned = await pruneAttachmentCache(cacheDir, { maxAgeMs: 1000, nowMs: Date.now() + 60_000 })
    expect(pruned.removedEntries).toBe(2)
    expect(pruned.freedBytes).toBeLessThan(5000)
    expect(existsSync(topLink)).toBe(false)
    expect(existsSync(nested)).toBe(false)

    expect((await sweepOrphanedTempDirs(rootDir)).removed).toEqual(['everybox-vision-link'])
    expect(existsSync(helperLink)).toBe(false)
    expect(existsSync(outsideFile)).toBe(true)
  })

  it('leaves the cache alone when the cache folder itself is a link', async () => {
    const outside = join(rootDir, 'outside')
    const outsideFile = join(outside, 'keep.bin')
    mkdirSync(outside)
    writeFileSync(outsideFile, 'keep')
    const cacheDir = join(rootDir, 'attachments')
    symlinkSync(outside, cacheDir, 'junction')

    const res = await pruneAttachmentCache(cacheDir, { maxAgeMs: 1000, nowMs: Date.now() + 60_000 })
    expect(res).toEqual({ removedEntries: 0, freedBytes: 0 })
    expect(existsSync(outsideFile)).toBe(true)
  })
})

describe('Sync error classification and per-account syncAllAccounts status', () => {
  let dir: string
  let db: GlassmailDB
  let manager: SyncManager
  let receivedTopics: (DataUpdateTopic[] | undefined)[]

  beforeEach(() => {
    syncMocks.outlookBehavior = {}
    syncMocks.imapBehavior = {}
    receivedTopics = []
    dir = mkdtempSync(join(tmpdir(), 'everybox-sync-errors-'))
    db = new GlassmailDB(dir)
    db.upsertAccount({
      id: 'imap-1',
      provider: 'imap',
      name: 'IMAP Work',
      email: 'imap@example.org',
      color: '#3b82f6',
      isEnabled: true,
      calendarEnabled: false,
      signatureHtml: '',
      syncStatus: 'idle',
      imapHost: 'imap.example.org',
      imapPort: 993,
      imapSecure: true
    })
    db.upsertAccount({
      id: 'outlook-1',
      provider: 'outlook-local',
      name: 'Outlook Local',
      email: 'outlook@example.org',
      color: '#10b981',
      isEnabled: true,
      calendarEnabled: false,
      signatureHtml: '',
      syncStatus: 'idle',
      imapHost: 'outlook@example.org'
    })
    manager = new SyncManager(db, secrets, (topics) => {
      receivedTopics.push(topics)
    })
  })

  afterEach(() => {
    manager.stop()
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('classifies auth, network, rate_limit, and other errors accurately', () => {
    expect(classifySyncError(new Error('invalid_grant: Token has been expired or revoked.'), 'gmail')).toBe('auth')
    expect(classifySyncError({ authenticationFailed: true, message: 'Command failed' }, 'imap')).toBe('auth')
    expect(classifySyncError(new Error('AUTHENTICATIONFAILED Invalid credentials'), 'imap')).toBe('auth')
    expect(classifySyncError({ response: { status: 401 }, message: 'Unauthorized' }, 'gmail')).toBe('auth')

    expect(classifySyncError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }), 'imap')).toBe(
      'network'
    )
    expect(classifySyncError(new Error('getaddrinfo ENOTFOUND imap.example.org'), 'imap')).toBe('network')
    expect(classifySyncError({ response: { status: 503 }, message: 'Service Unavailable' }, 'gmail')).toBe('network')

    expect(classifySyncError({ response: { status: 429 }, message: 'Too Many Requests' }, 'gmail')).toBe('rate_limit')
    expect(classifySyncError(new Error('Unexpected COM exception 0x8004010F'), 'outlook-local')).toBe('other')
  })

  it('persists syncErrorKind on accounts and returns per-account status from syncAllAccounts', async () => {
    syncMocks.imapBehavior['imap-1'] = async () => {
      throw Object.assign(new Error('AUTHENTICATIONFAILED Invalid credentials'), { authenticationFailed: true })
    }
    syncMocks.outlookBehavior['outlook-1'] = async () => ({ synced: 2 })

    const res = await manager.syncAllAccounts(true)
    expect(res.ok).toBe(false)
    expect(res.accounts).toHaveLength(2)

    const imapResult = res.accounts.find((a) => a.accountId === 'imap-1')
    const outlookResult = res.accounts.find((a) => a.accountId === 'outlook-1')

    expect(imapResult).toMatchObject({
      accountId: 'imap-1',
      email: 'imap@example.org',
      ok: false,
      synced: 0,
      errorKind: 'auth'
    })
    expect(outlookResult).toMatchObject({
      accountId: 'outlook-1',
      email: 'outlook@example.org',
      ok: true,
      synced: 2
    })

    // Persisted on Account in SQLite
    const storedImap = db.getAccount('imap-1')
    expect(storedImap?.syncStatus).toBe('error')
    expect(storedImap?.syncErrorKind).toBe('auth')

    // Granular topics emitted: accounts for error/syncing, threads+counts+accounts+folders for synced mail
    expect(receivedTopics).toContainEqual(['accounts'])
    expect(receivedTopics).toContainEqual(['threads', 'counts', 'accounts', 'folders'])

    // Recovering to idle clears syncErrorKind
    syncMocks.imapBehavior['imap-1'] = async () => ({ synced: 0 })
    const res2 = await manager.syncAllAccounts(true)
    expect(res2.ok).toBe(true)
    expect(db.getAccount('imap-1')?.syncErrorKind).toBeUndefined()
    expect(db.getAccount('imap-1')?.syncError).toBeUndefined()
  })

  it('runs temp-dir sweep only after acquiring the single-instance lock with a minimum age threshold', async () => {
    const { readFileSync } = await import('fs')
    const { resolve } = await import('path')
    const mainSrc = readFileSync(resolve(process.cwd(), 'src/main/index.ts'), 'utf8')

    const lockIdx = mainSrc.indexOf('const gotSingleInstanceLock = app.requestSingleInstanceLock()')
    const whenReadyIdx = mainSrc.indexOf('app.whenReady().then(async () => {')
    const sweepIdx = mainSrc.indexOf('sweepOrphanedTempDirs(')

    expect(lockIdx).toBeGreaterThan(-1)
    expect(whenReadyIdx).toBeGreaterThan(lockIdx)
    expect(sweepIdx).toBeGreaterThan(whenReadyIdx)
    expect(mainSrc.slice(sweepIdx, sweepIdx + 80)).toContain('minAgeMs:')
  })
})
