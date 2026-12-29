import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { SyncManager, type ThreadMutationSnapshot } from '../src/main/mail/sync-manager'
import type { SecretStore } from '../src/main/security/secrets'
import type { Message } from '../src/shared/types'

const secrets = {
  get: () => null,
  has: () => false
} as unknown as SecretStore

let dir: string
let db: GlassmailDB
let manager: SyncManager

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
    subject: 'Bulk subject',
    snippet: 'Bulk snippet',
    bodyText: 'Large body '.repeat(200),
    bodyHtml: '<p>' + 'Large html '.repeat(200) + '</p>',
    date: 1_700_000_000_000,
    isRead: false,
    isStarred: false,
    isDraft: false,
    isSent: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: ['INBOX'],
    category: 'people',
    hasAttachments: false,
    attachments: [],
    trackersBlocked: 0,
    ...overrides
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-batched-outbox-'))
  db = new GlassmailDB(dir)
  db.upsertAccount({
    id: 'acc-imap',
    name: 'IMAP Account',
    email: 'imap@example.org',
    provider: 'imap',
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
    id: 'acc-gmail',
    name: 'Gmail Account',
    email: 'gmail@example.org',
    provider: 'gmail',
    color: '#10b981',
    isEnabled: true,
    calendarEnabled: false,
    signatureHtml: '',
    syncStatus: 'idle'
  })
  db.upsertAccount({
    id: 'acc-demo',
    name: 'Demo Account',
    email: 'demo@example.org',
    provider: 'imap',
    color: '#6b7280',
    isEnabled: true,
    isDemo: true,
    calendarEnabled: false,
    signatureHtml: '',
    syncStatus: 'idle'
  })
  manager = new SyncManager(db, secrets, () => undefined)
})

afterEach(() => {
  manager.stop()
  db.db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('SyncManager.syncThreadMutationToRemote batched enqueueing', () => {
  it('queues bulk read and star actions in a single SQLite transaction using getThreadMetadata (never getThreadDetail)', async () => {
    const threadIds: string[] = []
    for (let i = 0; i < 25; i++) {
      const accountId = i % 2 === 0 ? 'acc-imap' : 'acc-gmail'
      const tid = `${accountId}|t-${i}`
      threadIds.push(tid)
      db.upsertMessageAndThread(
        makeMsg({
          id: `${accountId}|m-${i}`,
          threadId: tid,
          accountId,
          remoteId: String(1000 + i),
          messageIdHeader: `<msg-${i}@example.org>`,
          date: 1_700_000_000_000 + i * 1_000
        }),
        `t-${i}`
      )
    }
    // Demo thread should be skipped cleanly
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-demo|m-demo',
        threadId: 'acc-demo|t-demo',
        accountId: 'acc-demo',
        remoteId: '9999'
      }),
      't-demo'
    )
    threadIds.push('acc-demo|t-demo')

    const drainedAccounts: string[] = []
    const txDepthDuringDrain: number[] = []
    const drainSpy = vi.spyOn(manager, 'drainRemoteMutationOutbox').mockImplementation(async (accountId?: string) => {
      if (accountId) drainedAccounts.push(accountId)
      txDepthDuringDrain.push((db as unknown as { txDepth: number }).txDepth)
      return { processed: 0, failed: 0, deferred: 0 }
    })

    const detailSpy = vi.spyOn(db, 'getThreadDetail')
    const metaSpy = vi.spyOn(db, 'getThreadMetadata')
    const execSpy = vi.spyOn(db.db, 'exec')

    await manager.syncThreadMutationToRemote(threadIds, 'read')

    const beginCount = execSpy.mock.calls.filter(([sql]) => sql === 'BEGIN').length
    const commitCount = execSpy.mock.calls.filter(([sql]) => sql === 'COMMIT').length
    expect(beginCount).toBe(1)
    expect(commitCount).toBe(1)
    expect(detailSpy).not.toHaveBeenCalled()
    expect(metaSpy).toHaveBeenCalledTimes(threadIds.length)

    // Drain fired strictly after transaction commit, once per non-demo account
    expect(drainedAccounts.sort()).toEqual(['acc-gmail', 'acc-imap'])
    expect(txDepthDuringDrain).toEqual([0, 0])

    // Verify all 25 outbox rows exist with intact snapshot metadata
    const queuedRead = db.listRemoteMutations({ status: 'pending' })
    expect(queuedRead).toHaveLength(25)
    for (let i = 0; i < 25; i++) {
      const accountId = i % 2 === 0 ? 'acc-imap' : 'acc-gmail'
      const tid = `${accountId}|t-${i}`
      const row = queuedRead.find((r) => r.threadId === tid)
      expect(row).toBeDefined()
      expect(row!.action).toBe('read')
      const snap = JSON.parse(row!.snapshotJson!) as ThreadMutationSnapshot
      expect(snap).toMatchObject({
        threadId: tid,
        accountId,
        folderRole: 'inbox',
        folderName: 'Inbox',
        messageRemoteIds: [String(1000 + i)]
      })
      expect(snap.messageFolders).toEqual([
        {
          id: `${accountId}|m-${i}`,
          remoteId: String(1000 + i),
          messageIdHeader: `<msg-${i}@example.org>`,
          folderRole: 'inbox',
          folderName: 'Inbox'
        }
      ])
    }

    // Bulk star action also runs in one transaction without calling getThreadDetail
    execSpy.mockClear()
    detailSpy.mockClear()
    metaSpy.mockClear()
    drainedAccounts.length = 0

    await manager.syncThreadMutationToRemote(threadIds.slice(0, 10), 'star')

    expect(execSpy.mock.calls.filter(([sql]) => sql === 'BEGIN')).toHaveLength(1)
    expect(execSpy.mock.calls.filter(([sql]) => sql === 'COMMIT')).toHaveLength(1)
    expect(detailSpy).not.toHaveBeenCalled()
    expect(metaSpy).toHaveBeenCalledTimes(10)
    expect(db.listRemoteMutations({ status: 'pending' }).filter((r) => r.action === 'star')).toHaveLength(10)

    drainSpy.mockRestore()
    detailSpy.mockRestore()
    metaSpy.mockRestore()
    execSpy.mockRestore()
  })

  it('queues bulk snapshotted move/delete actions in a single transaction without reading threads at all', async () => {
    const snapshots: ThreadMutationSnapshot[] = []
    const threadIds: string[] = []
    for (let i = 0; i < 15; i++) {
      const tid = `acc-imap|t-mv-${i}`
      threadIds.push(tid)
      snapshots.push({
        threadId: tid,
        accountId: 'acc-imap',
        folderRole: 'inbox',
        folderName: 'Inbox',
        messageRemoteIds: [String(2000 + i)],
        messageFolders: [
          {
            id: `acc-imap|m-mv-${i}`,
            remoteId: String(2000 + i),
            folderRole: 'inbox',
            folderName: 'Inbox'
          }
        ]
      })
    }

    const drainSpy = vi.spyOn(manager, 'drainRemoteMutationOutbox').mockResolvedValue({
      processed: 0,
      failed: 0,
      deferred: 0
    })
    const detailSpy = vi.spyOn(db, 'getThreadDetail')
    const metaSpy = vi.spyOn(db, 'getThreadMetadata')
    const execSpy = vi.spyOn(db.db, 'exec')

    await manager.syncThreadMutationToRemote(threadIds, 'move', 'archive', snapshots, 'Archive')

    expect(execSpy.mock.calls.filter(([sql]) => sql === 'BEGIN')).toHaveLength(1)
    expect(execSpy.mock.calls.filter(([sql]) => sql === 'COMMIT')).toHaveLength(1)
    expect(detailSpy).not.toHaveBeenCalled()
    expect(metaSpy).not.toHaveBeenCalled()
    expect(drainSpy).toHaveBeenCalledTimes(1)
    expect(drainSpy).toHaveBeenCalledWith('acc-imap')

    const queued = db.listRemoteMutations({ accountIds: ['acc-imap'], status: 'pending' })
    expect(queued).toHaveLength(15)
    expect(queued.every((r) => r.action === 'move' && r.targetRole === 'archive' && r.targetFolderName === 'Archive')).toBe(true)

    // Empty batch does not start any transaction or drain
    execSpy.mockClear()
    drainSpy.mockClear()
    await manager.syncThreadMutationToRemote([], 'delete')
    expect(execSpy).not.toHaveBeenCalled()
    expect(drainSpy).not.toHaveBeenCalled()

    drainSpy.mockRestore()
    detailSpy.mockRestore()
    metaSpy.mockRestore()
    execSpy.mockRestore()
  })

  it('isolates a corrupt thread mid-batch so surrounding conversations still commit and drain', async () => {
    const tids = ['acc-imap|t-before', 'acc-imap|t-corrupt', 'acc-imap|t-after']
    for (const [idx, tid] of tids.entries()) {
      db.upsertMessageAndThread(
        makeMsg({
          id: `acc-imap|m-err-${idx}`,
          threadId: tid,
          accountId: 'acc-imap',
          remoteId: String(3000 + idx)
        }),
        `t-err-${idx}`
      )
    }
    // Corrupt stored JSON on the middle thread so getThreadMetadata throws during JSON.parse
    db.db.prepare("UPDATE messages SET from_json = '{bad json' WHERE thread_id = 'acc-imap|t-corrupt'").run()

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const drainSpy = vi.spyOn(manager, 'drainRemoteMutationOutbox').mockResolvedValue({
      processed: 0,
      failed: 0,
      deferred: 0
    })

    await expect(manager.syncThreadMutationToRemote(tids, 'read')).resolves.toBeUndefined()

    const queuedIds = db
      .listRemoteMutations({ accountIds: ['acc-imap'], status: 'pending' })
      .map((r) => r.threadId)
      .sort()
    expect(queuedIds).toEqual(['acc-imap|t-after', 'acc-imap|t-before'])
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(drainSpy).toHaveBeenCalledTimes(1)
    expect(drainSpy).toHaveBeenCalledWith('acc-imap')

    warnSpy.mockRestore()
    drainSpy.mockRestore()
  })
})
