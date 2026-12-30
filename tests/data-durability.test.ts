import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  modifyGmailThread: vi.fn(),
  trashGmailThread: vi.fn(),
  trashGmailMessages: vi.fn(),
  sendGmailMessage: vi.fn(),
  syncGmailAccount: vi.fn(),
  getAuthorizedGoogleClient: vi.fn(),
  mutateImapMessages: vi.fn(),
  sendImapSmtpMessage: vi.fn(),
  syncImapAccount: vi.fn(),
  mutateOutlookComMessages: vi.fn()
}))

vi.mock('../src/main/mail/gmail-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/mail/gmail-sync')>()),
  modifyGmailThread: (...args: unknown[]) => mocks.modifyGmailThread(...args),
  trashGmailThread: (...args: unknown[]) => mocks.trashGmailThread(...args),
  trashGmailMessages: (...args: unknown[]) => mocks.trashGmailMessages(...args),
  sendGmailMessage: (...args: unknown[]) => mocks.sendGmailMessage(...args),
  syncGmailAccount: (...args: unknown[]) => mocks.syncGmailAccount(...args)
}))

vi.mock('../src/main/mail/outlook-com-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/mail/outlook-com-sync')>()),
  mutateOutlookComMessages: (...args: unknown[]) => mocks.mutateOutlookComMessages(...args)
}))

vi.mock('../src/main/mail/gmail-oauth', () => ({
  getAuthorizedGoogleClient: (...args: unknown[]) => mocks.getAuthorizedGoogleClient(...args)
}))

vi.mock('../src/main/mail/imap-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/mail/imap-sync')>()),
  mutateImapMessages: (...args: unknown[]) => mocks.mutateImapMessages(...args),
  sendImapSmtpMessage: (...args: unknown[]) => mocks.sendImapSmtpMessage(...args),
  syncImapAccount: (...args: unknown[]) => mocks.syncImapAccount(...args)
}))

import { GlassmailDB } from '../src/main/db/database'
import {
  classifyRemoteMutationError,
  MAX_SCHEDULED_ATTEMPTS,
  SyncManager,
  moveSnapshot
} from '../src/main/mail/sync-manager'
import type { SecretStore } from '../src/main/security/secrets'
import type { Account, Message } from '../src/shared/types'

const secrets = {
  get: (key: string) => {
    if (key.includes('google')) return 'test-google-secret'
    if (key.startsWith('imap_pass:')) return 'test-imap-pass'
    return null
  },
  has: () => true
} as unknown as SecretStore

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 'acc-gmail-1',
    provider: 'gmail',
    name: 'Work Mail',
    email: 'user@example.com',
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    isDemo: false,
    ...overrides
  }
}

function makeMessage(accountId: string, overrides: Partial<Message> = {}): Message {
  const id = overrides.id || `msg-${Math.random().toString(36).slice(2, 8)}`
  const remoteId = overrides.remoteId || id
  const threadId = overrides.threadId || `${accountId}|thread-${id}`
  return {
    id,
    accountId,
    threadId,
    remoteId,
    from: { name: 'Sender', email: 'sender@example.org' },
    to: [{ name: 'User', email: 'user@example.com' }],
    cc: [],
    bcc: [],
    subject: 'Test Subject',
    snippet: 'Hello world',
    bodyText: 'Hello world',
    bodyHtml: '<p>Hello world</p>',
    date: Date.now() - 60_000,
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

describe('Step 1 data durability & draft protection', () => {
  let dir: string
  let db: GlassmailDB
  let onSyncUpdate: ReturnType<typeof vi.fn>
  let syncManager: SyncManager

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'everybox-durability-'))
    db = new GlassmailDB(dir)
    db.saveSettings({
      ...db.getSettings(),
      googleOAuthClientId: 'test-client-id'
    })
    onSyncUpdate = vi.fn()
    syncManager = new SyncManager(db, secrets, onSyncUpdate)

    mocks.modifyGmailThread.mockReset().mockResolvedValue(undefined)
    mocks.trashGmailThread.mockReset().mockResolvedValue(undefined)
    mocks.trashGmailMessages.mockReset().mockResolvedValue(undefined)
    mocks.sendGmailMessage.mockReset().mockResolvedValue(undefined)
    mocks.syncGmailAccount.mockReset().mockResolvedValue({ synced: 0, mode: 'incremental' })
    mocks.getAuthorizedGoogleClient.mockReset().mockReturnValue({ mocked: true })
    mocks.mutateImapMessages.mockReset().mockResolvedValue(new Map())
    mocks.sendImapSmtpMessage.mockReset().mockResolvedValue(undefined)
    mocks.syncImapAccount.mockReset().mockResolvedValue({ synced: 0 })
    mocks.mutateOutlookComMessages.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => {
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  describe('1. Local draft protection from folder reconciliation', () => {
    it('exempts local-draft-* messages while removing stale remote drafts', () => {
      const account = makeAccount({ id: 'acc-imap-1', provider: 'imap', imapHost: 'mail.example.com' })
      db.upsertAccount(account)

      const localDraftId = 'local-draft-12345'
      db.upsertMessageAndThread(
        makeMessage(account.id, {
          id: localDraftId,
          threadId: localDraftId,
          remoteId: localDraftId,
          subject: 'Unsynced local draft',
          isDraft: true,
          isRead: true,
          folderRole: 'drafts',
          folderName: 'Drafts',
          labels: ['DRAFT']
        }),
        localDraftId
      )

      db.upsertMessageAndThread(
        makeMessage(account.id, {
          id: 'remote-draft-stale',
          threadId: `${account.id}|remote-draft-stale`,
          remoteId: '401',
          subject: 'Deleted on server',
          isDraft: true,
          isRead: true,
          folderRole: 'drafts',
          folderName: 'Drafts',
          labels: ['DRAFT']
        }),
        'remote-draft-stale'
      )

      db.upsertMessageAndThread(
        makeMessage(account.id, {
          id: 'remote-draft-live',
          threadId: `${account.id}|remote-draft-live`,
          remoteId: '402',
          subject: 'Still on server',
          isDraft: true,
          isRead: true,
          folderRole: 'drafts',
          folderName: 'Drafts',
          labels: ['DRAFT']
        }),
        'remote-draft-live'
      )

      const removed = db.reconcileFolderMessages(account.id, 'drafts', ['402'])
      expect(removed).toBe(1)
      expect(db.getThreadDetail(localDraftId)).not.toBeNull()
      expect(db.getThreadDetail(`${account.id}|remote-draft-live`)).not.toBeNull()
      expect(db.getThreadDetail(`${account.id}|remote-draft-stale`)).toBeNull()
    })

    it('preserves a same-UID Inbox message when removing an old IMAP draft row by remoteId', () => {
      const account = makeAccount({ id: 'acc-imap-uid42', provider: 'imap', imapHost: 'mail.example.com' })
      db.upsertAccount(account)

      const inboxThreadId = `${account.id}|inbox-42`
      const draftThreadId = `${account.id}|draft-42`
      db.upsertMessageAndThread(
        makeMessage(account.id, {
          id: `${account.id}|imap-inbox-42`,
          threadId: inboxThreadId,
          remoteId: '42',
          subject: 'Important Inbox Email',
          folderRole: 'inbox',
          folderName: 'INBOX'
        }),
        'inbox-42'
      )
      db.upsertMessageAndThread(
        makeMessage(account.id, {
          id: `${account.id}|imap-draft-42`,
          threadId: draftThreadId,
          remoteId: '42',
          subject: 'Old Draft Copy',
          isDraft: true,
          folderRole: 'drafts',
          folderName: 'Drafts'
        }),
        'draft-42'
      )

      db.removeLocalMessagesByRemoteIds(account.id, ['42'], 'drafts')

      expect(db.getThreadDetail(draftThreadId)).toBeNull()
      expect(db.getThreadDetail(inboxThreadId)).not.toBeNull()
      expect(db.getThreadDetail(inboxThreadId)?.messages[0].subject).toBe('Important Inbox Email')
    })
  })

  describe('2. Persistent remote_mutation_outbox', () => {
    it('enqueues durably, retries transient failures with backoff, and protects local state across restarts', async () => {
      const account = makeAccount()
      db.upsertAccount(account)
      const threadId = `${account.id}|gm-thread-1`
      const msg = makeMessage(account.id, { id: 'm1', remoteId: 'gm-m1', threadId, folderRole: 'inbox' })
      db.upsertMessageAndThread(msg, 'gm-thread-1')

      mocks.modifyGmailThread.mockRejectedValueOnce(new Error('socket ECONNRESET'))

      db.moveThreads([threadId], 'archive')
      await syncManager.syncThreadMutationToRemote([threadId], 'archive')

      const queued = db.listRemoteMutations({ accountIds: [account.id], status: 'pending' })
      expect(queued).toHaveLength(1)
      expect(queued[0].action).toBe('archive')
      expect(queued[0].attempts).toBe(1)
      expect(queued[0].errorKind).toBe('transient')
      expect(queued[0].nextRetryAt).toBeGreaterThan(Date.now())

      // Simulate an app restart by opening a fresh GlassmailDB on the same SQLite file (no in-memory recentMutations)
      const dbAfterRestart = new GlassmailDB(dir)
      try {
        // Stale server sync reports the message as still in Inbox — durable outbox must prevent silent revert
        dbAfterRestart.upsertMessageAndThread(
          { ...msg, folderRole: 'inbox', folderName: 'Inbox' },
          'gm-thread-1'
        )
        const threadAfterStaleSync = dbAfterRestart.getThreadDetail(threadId)
        expect(threadAfterStaleSync?.folderRole).toBe('archive')

        // Once the retry window opens, handleNetworkReconnect drains the outbox and succeeds
        dbAfterRestart.updateRemoteMutation(queued[0].id, { nextRetryAt: Date.now() - 1000 })
        mocks.modifyGmailThread.mockResolvedValueOnce(undefined)
        const restartedSync = new SyncManager(dbAfterRestart, secrets, vi.fn())
        await restartedSync.handleNetworkReconnect()

        expect(mocks.modifyGmailThread).toHaveBeenCalledTimes(2)
        expect(dbAfterRestart.listRemoteMutations({ accountIds: [account.id], status: 'all' })).toHaveLength(0)
      } finally {
        ;(dbAfterRestart as unknown as { db: { close(): void } }).db.close()
      }
    })

    it('deletes only the trashed message of a Gmail conversation, and lets the rest keep syncing', async () => {
      const account = makeAccount()
      db.upsertAccount(account)
      const threadId = `${account.id}|gm-mixed`
      const filed = makeMessage(account.id, { id: 'm-filed', remoteId: 'gm-filed', threadId, folderRole: 'archive', folderName: 'Archive', date: Date.now() - 90_000 })
      const trashed = makeMessage(account.id, { id: 'm-trashed', remoteId: 'gm-trashed', threadId, folderRole: 'trash', folderName: 'Trash' })
      db.upsertMessageAndThread(filed, 'gm-mixed')
      db.upsertMessageAndThread(trashed, 'gm-mixed')

      mocks.trashGmailMessages.mockRejectedValueOnce(new Error('socket ECONNRESET'))
      const snapshots = db.deleteMessagesInFolder([threadId], 'trash')
      await syncManager.syncThreadMutationToRemote([threadId], 'delete', undefined, snapshots)
      expect(mocks.trashGmailMessages.mock.calls.map((c) => c[1])).toEqual([['gm-trashed']])
      expect(mocks.trashGmailThread).not.toHaveBeenCalled()

      // The delete still waits for a retry: the filed message can sync, the deleted one cannot come back
      db.upsertMessageAndThread({ ...filed, isStarred: true }, 'gm-mixed')
      db.upsertMessageAndThread(trashed, 'gm-mixed')
      expect(db.getThreadDetail(threadId)?.messages.map((m) => [m.id, m.isStarred])).toEqual([['m-filed', true]])
      expect(db.getThreadDetail(threadId)?.folderRole).toBe('archive')
    })

    it('takes a deleted Gmail conversation back as a whole, and returns to Trash only what was there before', async () => {
      const account = makeAccount()
      db.upsertAccount(account)
      const threadId = `${account.id}|gm-undo`
      db.upsertMessageAndThread(makeMessage(account.id, { id: 'm-old', remoteId: 'gm-old', threadId, folderRole: 'trash', folderName: 'Trash', date: Date.now() - 90_000 }), 'gm-undo')
      db.upsertMessageAndThread(makeMessage(account.id, { id: 'm-new', remoteId: 'gm-new', threadId, folderRole: 'inbox' }), 'gm-undo')
      const detail = () => db.getThreadMetadata(threadId, { includeDuplicates: true })!
      const away = moveSnapshot(detail())
      db.moveThreads([threadId], 'trash', 'Trash')
      await syncManager.syncThreadMutationToRemote([threadId], 'move', 'trash', [away], 'Trash')
      const back = moveSnapshot(detail(), db.messagesTrashedBefore(threadId))
      db.moveThreads([threadId], 'inbox', 'Inbox', { undo: true })
      await syncManager.syncThreadMutationToRemote([threadId], 'move', 'inbox', [back], 'Inbox')
      expect(mocks.modifyGmailThread.mock.calls.map((c) => c.slice(1, 4))).toEqual([['gm-undo', ['INBOX'], ['TRASH', 'SPAM']]])
      expect(mocks.modifyGmailThread.mock.calls.map((c) => c[4])).toEqual([account.id])
      expect(mocks.trashGmailMessages.mock.calls.map((c) => c[1])).toEqual([['gm-old']])
      expect(mocks.trashGmailMessages.mock.calls.map((c) => c[2])).toEqual([account.id])
      expect(detail().messages.map((m) => `${m.id} ${m.folderRole}`).sort()).toEqual(['m-new inbox', 'm-old trash'])
    })

    it('names the messages when emptying Gmail Trash, since the server may hold more of the conversation', async () => {
      const account = makeAccount()
      db.upsertAccount(account)
      const threadId = `${account.id}|gm-old`
      db.upsertMessageAndThread(makeMessage(account.id, { id: 'm-t', remoteId: 'gm-t', threadId, folderRole: 'trash', folderName: 'Trash' }), 'gm-old')
      await syncManager.syncThreadMutationToRemote([threadId], 'delete', undefined, db.deleteMessagesInFolder([threadId], 'trash'))
      expect(mocks.trashGmailMessages.mock.calls.map((c) => c[1])).toEqual([['gm-t']])
      expect(mocks.trashGmailThread).not.toHaveBeenCalled()
    })

    it('defers mutations on rate limit instead of dropping them', async () => {
      const account = makeAccount()
      db.upsertAccount(account)
      const threadId = `${account.id}|gm-thread-rl`
      db.upsertMessageAndThread(makeMessage(account.id, { id: 'm-rl', remoteId: 'gm-rl', threadId }), 'gm-thread-rl')

      const rateLimitErr = Object.assign(new Error('Rate Limit Exceeded'), { status: 429 })
      mocks.modifyGmailThread.mockRejectedValueOnce(rateLimitErr)

      await syncManager.syncThreadMutationToRemote([threadId], 'read')

      const pending = db.listRemoteMutations({ accountIds: [account.id], status: 'pending' })
      expect(pending).toHaveLength(1)
      expect(pending[0].errorKind).toBe('rate_limit')
      expect(pending[0].nextRetryAt).toBeGreaterThan(Date.now())
    })

    it('classifies permanent auth and missing-resource errors as failed and surfaces them', async () => {
      const account = makeAccount()
      db.upsertAccount(account)
      const threadId = `${account.id}|gm-thread-auth`
      db.upsertMessageAndThread(
        makeMessage(account.id, { id: 'm-auth', remoteId: 'gm-auth', threadId }),
        'gm-thread-auth'
      )

      mocks.getAuthorizedGoogleClient.mockReturnValueOnce(null)
      await syncManager.syncThreadMutationToRemote([threadId], 'star')

      const failedAuth = db.listRemoteMutations({ accountIds: [account.id], status: 'failed' })
      expect(failedAuth).toHaveLength(1)
      expect(failedAuth[0].errorKind).toBe('auth')
      expect(failedAuth[0].lastError).toMatch(/authorization expired/i)
      expect(onSyncUpdate).toHaveBeenCalled()

      // Retry failed mutations after auth is restored
      mocks.getAuthorizedGoogleClient.mockReturnValue({ mocked: true })
      const resetCount = db.retryFailedRemoteMutations(account.id)
      expect(resetCount).toBe(1)
      const drainRes = await syncManager.drainRemoteMutationOutbox(account.id)
      expect(drainRes.processed).toBe(1)
      expect(db.listRemoteMutations({ accountIds: [account.id], status: 'all' })).toHaveLength(0)

      // Missing folder on move -> failed with not_found
      await syncManager.syncThreadMutationToRemote([threadId], 'move', 'custom', undefined, 'NonexistentFolder')
      const failedNotFound = db.listRemoteMutations({ accountIds: [account.id], status: 'failed' })
      expect(failedNotFound).toHaveLength(1)
      expect(failedNotFound[0].errorKind).toBe('not_found')
    })

    it('treats 404 on delete/trash as completed and drains outbox automatically before syncAccount', async () => {
      const account = makeAccount()
      db.upsertAccount(account)
      const threadId = `${account.id}|gm-thread-del`
      db.upsertMessageAndThread(
        makeMessage(account.id, { id: 'm-del', remoteId: 'gm-del', threadId }),
        'gm-thread-del'
      )

      mocks.trashGmailMessages.mockRejectedValueOnce(Object.assign(new Error('Not Found'), { status: 404 }))
      await syncManager.syncThreadMutationToRemote([threadId], 'delete')
      expect(db.listRemoteMutations({ accountIds: [account.id], status: 'all' })).toHaveLength(0)

      // Enqueue a due mutation directly and verify syncAccount drains it before pulling
      const callOrder: string[] = []
      mocks.modifyGmailThread.mockImplementationOnce(async () => {
        callOrder.push('mutate')
      })
      mocks.syncGmailAccount.mockImplementationOnce(async () => {
        callOrder.push('sync')
        return { synced: 0, mode: 'incremental' }
      })
      db.enqueueRemoteMutation({
        accountId: account.id,
        threadId: `${account.id}|gm-thread-order`,
        action: 'archive'
      })

      await syncManager.syncAccount(account.id)
      expect(callOrder).toEqual(['mutate', 'sync'])
      expect(db.listRemoteMutations({ accountIds: [account.id], status: 'all' })).toHaveLength(0)
    })

    it('collapses superseded pending mutations (e.g. Undo after failed archive) and preserves strict per-thread FIFO order', async () => {
      const account = makeAccount()
      db.upsertAccount(account)
      const threadId = `${account.id}|gm-thread-order-guard`
      db.upsertMessageAndThread(
        makeMessage(account.id, { id: 'm-ord', remoteId: 'gm-ord', threadId, folderRole: 'inbox' }),
        'gm-thread-order-guard'
      )

      // 1. Archive fails transiently and gets a future nextRetryAt
      mocks.modifyGmailThread.mockRejectedValueOnce(new Error('ETIMEDOUT'))
      await syncManager.syncThreadMutationToRemote([threadId], 'archive')
      expect(db.listRemoteMutations({ accountIds: [account.id], status: 'pending' })).toHaveLength(1)

      // 2. User hits Undo (move back to inbox) -> supersedes & removes the older pending archive
      mocks.modifyGmailThread.mockResolvedValueOnce(undefined)
      await syncManager.syncThreadMutationToRemote([threadId], 'move', 'inbox')
      expect(db.listRemoteMutations({ accountIds: [account.id], status: 'all' })).toHaveLength(0)

      // 3. Non-superseding actions on the same thread stay strictly ordered:
      //    if older 'star' is waiting for retry, newer 'read' does NOT jump ahead of it.
      mocks.modifyGmailThread.mockReset()
      mocks.modifyGmailThread.mockRejectedValueOnce(new Error('ECONNRESET'))
      await syncManager.syncThreadMutationToRemote([threadId], 'star')

      mocks.modifyGmailThread.mockResolvedValue(undefined)
      db.enqueueRemoteMutation({
        accountId: account.id,
        threadId,
        action: 'read',
        nextRetryAt: 0
      })

      const drainRes = await syncManager.drainRemoteMutationOutbox(account.id)
      expect(drainRes.processed).toBe(0)
      expect(drainRes.deferred).toBe(2)
      expect(mocks.modifyGmailThread).toHaveBeenCalledTimes(1) // only the initial failed 'star'
    })

    it('IMAP archive-then-Undo drops both rows without touching Archive, and trash-then-delete-forever deletes from the original Inbox', async () => {
      const imapAcc = makeAccount({
        id: 'acc-imap-undo',
        provider: 'imap',
        email: 'imap-user@example.com',
        imapHost: 'mail.example.com'
      })
      db.upsertAccount(imapAcc)

      // Scenario A: Archive fails transiently, then user presses Undo (move back to Inbox).
      const threadA = `${imapAcc.id}|imap-thread-a`
      const msgA = makeMessage(imapAcc.id, {
        id: 'imap-m-a',
        remoteId: '100',
        messageIdHeader: '<msg-a-100@example.org>',
        threadId: threadA,
        folderRole: 'inbox',
        folderName: 'INBOX'
      })
      db.upsertMessageAndThread(msgA, 'imap-thread-a')

      const origSnapA = {
        threadId: threadA,
        accountId: imapAcc.id,
        folderRole: 'inbox' as const,
        folderName: 'INBOX',
        messageRemoteIds: ['100'],
        messageFolders: [
          { id: 'imap-m-a', remoteId: '100', messageIdHeader: '<msg-a-100@example.org>', folderRole: 'inbox' as const, folderName: 'INBOX' }
        ]
      }
      mocks.mutateImapMessages.mockRejectedValueOnce(new Error('ETIMEDOUT'))
      db.moveThreads([threadA], 'archive')
      await syncManager.syncThreadMutationToRemote([threadA], 'archive', 'archive', [origSnapA])
      expect(db.listRemoteMutations({ accountIds: [imapAcc.id], status: 'pending' })).toHaveLength(1)

      // User presses Undo: local state is now Archive with UID 100
      const localArchiveSnapA = {
        threadId: threadA,
        accountId: imapAcc.id,
        folderRole: 'archive' as const,
        folderName: 'Archive',
        messageRemoteIds: ['100'],
        messageFolders: [
          { id: 'imap-m-a', remoteId: '100', messageIdHeader: '<msg-a-100@example.org>', folderRole: 'archive' as const, folderName: 'Archive' }
        ]
      }
      db.moveThreads([threadA], 'inbox')
      await syncManager.syncThreadMutationToRemote([threadA], 'move', 'inbox', [localArchiveSnapA])

      // Both rows dropped as a no-op; Archive was NEVER touched on IMAP!
      expect(db.listRemoteMutations({ accountIds: [imapAcc.id], status: 'all' })).toHaveLength(0)
      expect(mocks.mutateImapMessages).toHaveBeenCalledTimes(1)

      // Scenario B: Trash fails transiently, then user clicks Delete Forever from Trash.
      mocks.mutateImapMessages.mockReset()
      const threadB = `${imapAcc.id}|imap-thread-b`
      const msgB = makeMessage(imapAcc.id, {
        id: 'imap-m-b',
        remoteId: '100',
        messageIdHeader: '<msg-b-100@example.org>',
        threadId: threadB,
        folderRole: 'inbox',
        folderName: 'INBOX'
      })
      db.upsertMessageAndThread(msgB, 'imap-thread-b')

      const origSnapB = {
        threadId: threadB,
        accountId: imapAcc.id,
        folderRole: 'inbox' as const,
        folderName: 'INBOX',
        messageRemoteIds: ['100'],
        messageFolders: [
          { id: 'imap-m-b', remoteId: '100', messageIdHeader: '<msg-b-100@example.org>', folderRole: 'inbox' as const, folderName: 'INBOX' }
        ]
      }
      mocks.mutateImapMessages.mockRejectedValueOnce(new Error('ETIMEDOUT'))
      db.moveThreads([threadB], 'trash')
      await syncManager.syncThreadMutationToRemote([threadB], 'trash', 'trash', [origSnapB])
      expect(db.listRemoteMutations({ accountIds: [imapAcc.id], status: 'pending' })).toHaveLength(1)

      // User deletes forever from Trash: local snapshot says Trash + UID 100
      const localTrashSnapB = {
        threadId: threadB,
        accountId: imapAcc.id,
        folderRole: 'trash' as const,
        folderName: 'Trash',
        messageRemoteIds: ['100'],
        messageFolders: [
          { id: 'imap-m-b', remoteId: '100', messageIdHeader: '<msg-b-100@example.org>', folderRole: 'trash' as const, folderName: 'Trash' }
        ]
      }
      mocks.mutateImapMessages.mockResolvedValueOnce(new Map())
      db.deleteThreadsPermanently([threadB])
      await syncManager.syncThreadMutationToRemote([threadB], 'delete', undefined, [localTrashSnapB])

      // The delete MUST run against INBOX (where UID 100 actually lives on the server), NEVER Trash!
      expect(mocks.mutateImapMessages).toHaveBeenCalledTimes(2)
      const deleteOpts = mocks.mutateImapMessages.mock.calls[1][2]
      expect(deleteOpts.action).toBe('delete')
      expect(deleteOpts.sourceRole).toBe('inbox')
      expect(deleteOpts.uids).toEqual([100])
      expect(deleteOpts.messageIdHeaders).toEqual(['<msg-b-100@example.org>'])
      expect(db.listRemoteMutations({ accountIds: [imapAcc.id], status: 'all' })).toHaveLength(0)
    })

    it('queues Undo behind an in-flight IMAP archive without cancelling it, and resets executing rows on restart', async () => {
      const imapAcc = makeAccount({
        id: 'acc-imap-inflight',
        provider: 'imap',
        email: 'inflight@example.com',
        imapHost: 'mail.example.com'
      })
      db.upsertAccount(imapAcc)

      const threadId = `${imapAcc.id}|imap-thread-inflight`
      db.upsertMessageAndThread(
        makeMessage(imapAcc.id, {
          id: 'imap-m-inflight',
          remoteId: '100',
          messageIdHeader: '<inflight-100@example.org>',
          threadId,
          folderRole: 'inbox',
          folderName: 'INBOX'
        }),
        'imap-thread-inflight'
      )

      let resolveFirstMove!: (uidMap: Map<number, number>) => void
      const firstMoveStarted = new Promise<void>((resolve) => {
        mocks.mutateImapMessages.mockImplementationOnce(
          () =>
            new Promise<Map<number, number>>((res) => {
              resolveFirstMove = res
              resolve()
            })
        )
      })
      mocks.mutateImapMessages.mockResolvedValueOnce(new Map([[205, 309]]))

      const origSnap = {
        threadId,
        accountId: imapAcc.id,
        folderRole: 'inbox' as const,
        folderName: 'INBOX',
        messageRemoteIds: ['100'],
        messageFolders: [
          {
            id: 'imap-m-inflight',
            remoteId: '100',
            messageIdHeader: '<inflight-100@example.org>',
            folderRole: 'inbox' as const,
            folderName: 'INBOX'
          }
        ]
      }
      db.moveThreads([threadId], 'archive')
      const archivePromise = syncManager.syncThreadMutationToRemote([threadId], 'archive', 'archive', [origSnap])

      // Wait until the first IMAP call is genuinely in flight (status === 'executing')
      await firstMoveStarted
      expect(db.listRemoteMutations({ accountIds: [imapAcc.id], status: 'executing' })).toHaveLength(1)

      // User presses Undo while the archive call is still running
      const localArchiveSnap = {
        threadId,
        accountId: imapAcc.id,
        folderRole: 'archive' as const,
        folderName: 'Archive',
        messageRemoteIds: ['100'],
        messageFolders: [
          {
            id: 'imap-m-inflight',
            remoteId: '100',
            messageIdHeader: '<inflight-100@example.org>',
            folderRole: 'archive' as const,
            folderName: 'Archive'
          }
        ]
      }
      db.moveThreads([threadId], 'inbox')
      const undoPromise = syncManager.syncThreadMutationToRemote([threadId], 'move', 'inbox', [localArchiveSnap])

      // Undo must be queued as pending behind the executing archive, NOT dropped as a no-op
      expect(db.listRemoteMutations({ accountIds: [imapAcc.id], status: 'pending' })).toHaveLength(1)

      // Now finish the in-flight archive (server assigns new UID 205 in Archive)
      resolveFirstMove(new Map([[100, 205]]))
      await Promise.all([archivePromise, undoPromise])

      // Both IMAP calls executed in order, and Undo used the updated UID 205 in Archive!
      expect(mocks.mutateImapMessages).toHaveBeenCalledTimes(2)
      expect(mocks.mutateImapMessages.mock.calls[0][2]).toMatchObject({
        action: 'archive',
        sourceRole: 'inbox',
        uids: [100]
      })
      expect(mocks.mutateImapMessages.mock.calls[1][2]).toMatchObject({
        action: 'move',
        sourceRole: 'archive',
        targetRole: 'inbox',
        uids: [205]
      })
      expect(db.listRemoteMutations({ accountIds: [imapAcc.id], status: 'all' })).toHaveLength(0)

      // Restart recovery: a row left in 'executing' is reset to 'pending' on DB open
      const stuck = db.enqueueRemoteMutation({
        accountId: imapAcc.id,
        threadId,
        action: 'star'
      })!
      db.updateRemoteMutation(stuck.id, { status: 'executing' })
      const reopened = new GlassmailDB(dir)
      try {
        const recovered = reopened.listRemoteMutations({ accountIds: [imapAcc.id], status: 'pending' })
        expect(recovered).toHaveLength(1)
        expect(recovered[0].id).toBe(stuck.id)
      } finally {
        ;(reopened as unknown as { db: { close(): void } }).db.close()
      }
    })

    it('skips a pending outbox row that Undo cancelled while an earlier row in the same drain was executing', async () => {
      const imapAcc = makeAccount({
        id: 'acc-imap-batch-undo',
        provider: 'imap',
        email: 'batch@example.com',
        imapHost: 'mail.example.com'
      })
      db.upsertAccount(imapAcc)

      const threadA = `${imapAcc.id}|t-a`
      const threadB = `${imapAcc.id}|t-b`
      db.upsertMessageAndThread(
        makeMessage(imapAcc.id, {
          id: 'm-a',
          remoteId: '101',
          messageIdHeader: '<a-101@example.org>',
          threadId: threadA,
          folderRole: 'inbox',
          folderName: 'INBOX'
        }),
        't-a'
      )
      db.upsertMessageAndThread(
        makeMessage(imapAcc.id, {
          id: 'm-b',
          remoteId: '102',
          messageIdHeader: '<b-102@example.org>',
          threadId: threadB,
          folderRole: 'inbox',
          folderName: 'INBOX'
        }),
        't-b'
      )

      let resolveA!: (m: Map<number, number>) => void
      const aStarted = new Promise<void>((resolve) => {
        mocks.mutateImapMessages.mockImplementationOnce(
          () =>
            new Promise<Map<number, number>>((res) => {
              resolveA = res
              resolve()
            })
        )
      })
      mocks.mutateImapMessages.mockResolvedValue(new Map())

      const snapA = {
        threadId: threadA,
        accountId: imapAcc.id,
        folderRole: 'inbox' as const,
        folderName: 'INBOX',
        messageRemoteIds: ['101'],
        messageFolders: [{ id: 'm-a', remoteId: '101', messageIdHeader: '<a-101@example.org>', folderRole: 'inbox' as const, folderName: 'INBOX' }]
      }
      const snapB = {
        threadId: threadB,
        accountId: imapAcc.id,
        folderRole: 'inbox' as const,
        folderName: 'INBOX',
        messageRemoteIds: ['102'],
        messageFolders: [{ id: 'm-b', remoteId: '102', messageIdHeader: '<b-102@example.org>', folderRole: 'inbox' as const, folderName: 'INBOX' }]
      }

      // Queue A (trash) followed by B (archive) in the same drain loop so B remains pending while A executes
      db.moveThreads([threadA], 'trash')
      db.moveThreads([threadB], 'archive')
      db.enqueueRemoteMutation({
        accountId: imapAcc.id,
        threadId: threadA,
        action: 'trash',
        targetRole: 'trash',
        snapshotJson: JSON.stringify(snapA)
      })
      db.enqueueRemoteMutation({
        accountId: imapAcc.id,
        threadId: threadB,
        action: 'archive',
        targetRole: 'archive',
        snapshotJson: JSON.stringify(snapB)
      })
      const drainPromise = syncManager.drainRemoteMutationOutbox(imapAcc.id)

      await aStarted

      // While A is executing and B is still pending in the same drain loop, Undo cancels B as a no-op
      db.moveThreads([threadB], 'inbox')
      const undoB = syncManager.syncThreadMutationToRemote([threadB], 'move', 'inbox', [
        { ...snapB, folderRole: 'archive', folderName: 'Archive' }
      ])

      resolveA(new Map([[101, 201]]))
      await Promise.all([drainPromise, undoB])

      // Only A was trashed on the server; cancelled B was NEVER executed
      expect(mocks.mutateImapMessages).toHaveBeenCalledTimes(1)
      expect(mocks.mutateImapMessages.mock.calls[0][2].uids).toEqual([101])
      expect(db.listRemoteMutations({ accountIds: [imapAcc.id], status: 'all' })).toHaveLength(0)
    })

    it('undoes a thread mid-flight while a coalesced IMAP archive batch is executing and moves it back to Inbox with its refreshed UID', async () => {
      const imapAcc = makeAccount({
        id: 'imap-coalesced-undo',
        provider: 'imap',
        email: 'coalesced@example.com',
        imapHost: 'mail.example.com'
      })
      db.upsertAccount(imapAcc)
      const threadA = `${imapAcc.id}|th-ca`
      const threadB = `${imapAcc.id}|th-cb`
      db.upsertMessageAndThread(
        makeMessage(imapAcc.id, {
          id: 'm-ca',
          remoteId: '101',
          messageIdHeader: '<ca-101@example.org>',
          threadId: threadA,
          folderRole: 'inbox',
          folderName: 'INBOX'
        }),
        'th-ca'
      )
      db.upsertMessageAndThread(
        makeMessage(imapAcc.id, {
          id: 'm-cb',
          remoteId: '102',
          messageIdHeader: '<cb-102@example.org>',
          threadId: threadB,
          folderRole: 'inbox',
          folderName: 'INBOX'
        }),
        'th-cb'
      )

      let resolveBatch!: (uidMap: Map<number, number>) => void
      const batchStarted = new Promise<void>((resolve) => {
        mocks.mutateImapMessages.mockImplementationOnce(
          () =>
            new Promise<Map<number, number>>((res) => {
              resolveBatch = res
              resolve()
            })
        )
      })
      mocks.mutateImapMessages.mockResolvedValueOnce(new Map([[202, 302]]))

      const snapA = {
        threadId: threadA,
        accountId: imapAcc.id,
        folderRole: 'inbox' as const,
        folderName: 'INBOX',
        messageRemoteIds: ['101'],
        messageFolders: [
          {
            id: 'm-ca',
            remoteId: '101',
            messageIdHeader: '<ca-101@example.org>',
            folderRole: 'inbox' as const,
            folderName: 'INBOX'
          }
        ]
      }
      const snapB = {
        threadId: threadB,
        accountId: imapAcc.id,
        folderRole: 'inbox' as const,
        folderName: 'INBOX',
        messageRemoteIds: ['102'],
        messageFolders: [
          {
            id: 'm-cb',
            remoteId: '102',
            messageIdHeader: '<cb-102@example.org>',
            folderRole: 'inbox' as const,
            folderName: 'INBOX'
          }
        ]
      }

      // Queue A and B as same-action archives so they coalesce into one IMAP batch call
      db.moveThreads([threadA, threadB], 'archive')
      db.enqueueRemoteMutation({
        accountId: imapAcc.id,
        threadId: threadA,
        action: 'archive',
        targetRole: 'archive',
        snapshotJson: JSON.stringify(snapA)
      })
      db.enqueueRemoteMutation({
        accountId: imapAcc.id,
        threadId: threadB,
        action: 'archive',
        targetRole: 'archive',
        snapshotJson: JSON.stringify(snapB)
      })
      const drainPromise = syncManager.drainRemoteMutationOutbox(imapAcc.id)

      await batchStarted

      // While the coalesced [A, B] archive batch is already executing, user undoes B back to Inbox
      db.moveThreads([threadB], 'inbox')
      const undoB = syncManager.syncThreadMutationToRemote([threadB], 'move', 'inbox', [
        { ...snapB, folderRole: 'archive', folderName: 'Archive' }
      ])

      // Batch finishes and returns refreshed UIDs in Archive (101 -> 201, 102 -> 202)
      resolveBatch(
        new Map([
          [101, 201],
          [102, 202]
        ])
      )
      await Promise.all([drainPromise, undoB])

      // Call 1: coalesced archive batch [101, 102]; Call 2: undo B back to Inbox using refreshed UID 202
      expect(mocks.mutateImapMessages).toHaveBeenCalledTimes(2)
      expect(mocks.mutateImapMessages.mock.calls[0][2].uids).toEqual([101, 102])
      expect(mocks.mutateImapMessages.mock.calls[1][2]).toMatchObject({
        action: 'move',
        targetRole: 'inbox',
        uids: [202]
      })
      expect(db.getThreadDetail(threadB)?.folderRole).toBe('inbox')
      expect(db.getThreadDetail(threadB)?.messages[0].remoteId).toBe('302')
      expect(db.listRemoteMutations({ accountIds: [imapAcc.id], status: 'all' })).toHaveLength(0)
    })

    it('classifies common provider error kinds accurately', () => {
      const gmail = { provider: 'gmail' as const }
      expect(classifyRemoteMutationError(new Error('invalid_grant'), gmail, 1).kind).toBe('auth')
      expect(classifyRemoteMutationError(Object.assign(new Error('Not Found'), { status: 404 }), gmail, 1).kind).toBe(
        'not_found'
      )
      expect(classifyRemoteMutationError(new Error('ETIMEDOUT'), gmail, 1).kind).toBe('transient')
      expect(classifyRemoteMutationError(Object.assign(new Error('Too Many Requests'), { status: 429 }), gmail, 1).kind).toBe(
        'rate_limit'
      )
    })
  })

  describe('3. Hardened scheduled_emails persistence & retries', () => {
    it('persists attachments and replyToMessageId and forwards them when sending', async () => {
      const account = makeAccount()
      db.upsertAccount(account)
      const sendAt = Date.now() + 60_000
      const attachmentPath = join(dir, 'report.pdf')

      const scheduled = await syncManager.sendEmail({
        accountId: account.id,
        to: ['recipient@example.org'],
        subject: 'Re: Quarterly Update',
        bodyHtml: '<p>Attached.</p>',
        bodyText: 'Attached.',
        threadId: `${account.id}|gm-thread-reply`,
        replyToMessageId: '<orig-msg-1@example.org>',
        attachments: [
          {
            id: 'att-1',
            filename: 'report.pdf',
            mimeType: 'application/pdf',
            size: 1024,
            localPath: attachmentPath
          }
        ],
        scheduleAt: sendAt
      })

      expect(scheduled.ok).toBe(true)
      expect(scheduled.scheduledId).toBeTruthy()
      const listed = db.listScheduledEmails([account.id])
      expect(listed).toHaveLength(1)
      expect(listed[0].replyToMessageId).toBe('<orig-msg-1@example.org>')
      expect(listed[0].attachments).toHaveLength(1)
      expect(listed[0].attachments?.[0].localPath).toBe(attachmentPath)
      expect(db.isDraftAttachmentPathAuthorized(attachmentPath, { draftKey: `scheduled:${scheduled.scheduledId}` })).toBe(
        true
      )

      // Make it due now and process
      ;(db as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): void } } }).db
        .prepare('UPDATE scheduled_emails SET send_at = ? WHERE id = ?')
        .run(Date.now() - 1000, scheduled.scheduledId)

      await syncManager.processScheduledEmails()

      expect(mocks.sendGmailMessage).toHaveBeenCalledTimes(1)
      const sentPayload = mocks.sendGmailMessage.mock.calls[0][2]
      expect(sentPayload.replyToMessageId).toBe('<orig-msg-1@example.org>')
      expect(sentPayload.attachments).toHaveLength(1)
      expect(sentPayload.attachments[0].localPath).toBe(attachmentPath)
      expect(db.listScheduledEmails([account.id])).toHaveLength(0)
      expect(db.isDraftAttachmentPathAuthorized(attachmentPath, { draftKey: `scheduled:${scheduled.scheduledId}` })).toBe(
        false
      )
    })

    it('retries transient scheduled-send errors with backoff and surfaces failed items in listScheduledEmails', async () => {
      const account = makeAccount()
      db.upsertAccount(account)

      db.insertScheduledEmail({
        id: 'sched-retry-1',
        accountId: account.id,
        to: ['recipient@example.org'],
        cc: [],
        bcc: [],
        subject: 'Wake-up send',
        bodyHtml: '<p>Hi</p>',
        bodyText: 'Hi',
        sendAt: Date.now() - 5_000,
        status: 'pending'
      })

      // First attempt fails with transient network error (e.g., laptop woke before Wi-Fi connected)
      mocks.sendGmailMessage.mockRejectedValueOnce(new Error('ENOTFOUND gmail.googleapis.com'))
      await syncManager.processScheduledEmails()

      const afterFirstFail = db.listScheduledEmails([account.id])
      expect(afterFirstFail).toHaveLength(1)
      expect(afterFirstFail[0].status).toBe('pending')
      expect(afterFirstFail[0].attempts).toBe(1)
      expect(afterFirstFail[0].nextRetryAt).toBeGreaterThan(Date.now())
      expect(afterFirstFail[0].error).toContain('ENOTFOUND')

      // Running processScheduledEmails immediately does not hammer before nextRetryAt
      await syncManager.processScheduledEmails()
      expect(mocks.sendGmailMessage).toHaveBeenCalledTimes(1)

      // Exhaust remaining attempts -> transitions to 'failed' and stays visible in listScheduledEmails
      for (let attempt = 2; attempt <= MAX_SCHEDULED_ATTEMPTS; attempt++) {
        ;(db as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): void } } }).db
          .prepare('UPDATE scheduled_emails SET next_retry_at = ? WHERE id = ?')
          .run(Date.now() - 1000, 'sched-retry-1')
        mocks.sendGmailMessage.mockRejectedValueOnce(new Error('ETIMEDOUT'))
        await syncManager.processScheduledEmails()
      }

      const afterExhausted = db.listScheduledEmails([account.id])
      expect(afterExhausted).toHaveLength(1)
      expect(afterExhausted[0].status).toBe('failed')
      expect(afterExhausted[0].attempts).toBe(MAX_SCHEDULED_ATTEMPTS)
      expect(afterExhausted[0].error).toContain('ETIMEDOUT')

      // Failed items are not re-sent automatically until retried
      const callsBefore = mocks.sendGmailMessage.mock.calls.length
      await syncManager.processScheduledEmails()
      expect(mocks.sendGmailMessage.mock.calls.length).toBe(callsBefore)
    })
  })

  describe('4. SQLite composer_autosaves & durable draft attachment paths', () => {
    it('persists autosaves and draft-scoped authorized attachment paths across restarts and purges cleanly', () => {
      const realAccount = makeAccount({ id: 'acc-real', email: 'real@example.com', isDemo: false })
      const demoAccount = makeAccount({ id: 'acc-demo', email: 'demo@example.com', isDemo: true })
      db.upsertAccount(realAccount)
      db.upsertAccount(demoAccount)

      const fileA = join(dir, 'contract.pdf')
      const fileB = join(dir, 'notes.txt')
      const demoFile = join(dir, 'demo.png')

      db.upsertComposerAutosave({
        draftKey: 'reply:thread-1',
        accountId: realAccount.id,
        to: ['alice@example.org'],
        cc: ['bob@example.net'],
        bcc: [],
        subject: 'Re: Proposal',
        bodyHtml: '<p>Draft body</p>',
        bodyText: 'Draft body',
        attachments: [{ id: 'a1', filename: 'contract.pdf', mimeType: 'application/pdf', size: 500, localPath: fileA }],
        quotedMessageJson: JSON.stringify({ subject: 'Proposal', from: 'alice@example.org' })
      })
      db.authorizeDraftAttachmentPaths('reply:thread-1', realAccount.id, [fileA, fileB])

      db.upsertComposerAutosave({
        draftKey: 'new:demo',
        accountId: demoAccount.id,
        to: ['sample@example.org'],
        cc: [],
        bcc: [],
        subject: 'Demo draft',
        bodyHtml: '<p>Demo</p>',
        bodyText: 'Demo',
        attachments: [{ id: 'd1', filename: 'demo.png', mimeType: 'image/png', size: 120, localPath: demoFile }]
      })
      db.authorizeDraftAttachmentPaths('new:demo', demoAccount.id, [demoFile])

      // Verify durability across restart
      const reopened = new GlassmailDB(dir)
      try {
        const loaded = reopened.getComposerAutosave('reply:thread-1', realAccount.id)
        expect(loaded).not.toBeNull()
        expect(loaded?.subject).toBe('Re: Proposal')
        expect(loaded?.to).toEqual(['alice@example.org'])
        expect(loaded?.cc).toEqual(['bob@example.net'])
        expect(loaded?.attachments).toHaveLength(1)
        expect(loaded?.attachments[0].localPath).toBe(fileA)
        expect(loaded?.quotedMessageJson).toContain('Proposal')
        expect(reopened.isDraftAttachmentPathAuthorized(fileA, { draftKey: 'reply:thread-1', accountId: realAccount.id })).toBe(
          true
        )
        expect(reopened.isDraftAttachmentPathAuthorized(fileA, { draftKey: 'other-draft', accountId: realAccount.id })).toBe(
          false
        )

        // Replacing attachment paths revokes removed ones
        reopened.replaceDraftAttachmentPaths('reply:thread-1', realAccount.id, [fileA])
        expect(reopened.isDraftAttachmentPathAuthorized(fileA)).toBe(true)
        expect(reopened.isDraftAttachmentPathAuthorized(fileB)).toBe(false)

        // Clearing demo accounts purges demo autosaves & authorized paths without touching real account
        reopened.clearDemoAccounts()
        expect(reopened.getComposerAutosave('new:demo', demoAccount.id)).toBeNull()
        expect(reopened.isDraftAttachmentPathAuthorized(demoFile)).toBe(false)
        expect(reopened.getComposerAutosave('reply:thread-1', realAccount.id)).not.toBeNull()

        // Deleting a real account purges its autosaves & authorized attachment paths
        reopened.deleteAccount(realAccount.id)
        expect(reopened.listComposerAutosaves()).toHaveLength(0)
        expect(reopened.isDraftAttachmentPathAuthorized(fileA)).toBe(false)
      } finally {
        ;(reopened as unknown as { db: { close(): void } }).db.close()
      }
    })

    it('keeps saved-draft attachment authorization intact after restart when Composer autosave is cleared before send', () => {
      const account = makeAccount({ id: 'acc-draft-att', email: 'drafts@example.com' })
      db.upsertAccount(account)

      const draftThreadId = `${account.id}|draft-42`
      const autosaveKey = `draft:${draftThreadId}`
      const savedDraftAuthKey = `draft:${draftThreadId}`
      const autosaveAuthKey = `autosave:${autosaveKey}`
      const attachmentPath = join(dir, 'signed-contract.pdf')

      // 1. User attaches a file and saves to Drafts (main stores under 'draft:<draftThreadId>')
      db.replaceDraftAttachmentPaths(savedDraftAuthKey, account.id, [attachmentPath])
      // 2. Composer also autosaves the reopened draft (main stores autosave auth under 'autosave:<autosaveKey>')
      db.upsertComposerAutosave({
        draftKey: autosaveKey,
        accountId: account.id,
        to: ['recipient@example.org'],
        cc: [],
        bcc: [],
        subject: 'Contract',
        bodyHtml: '<p>See attached</p>',
        bodyText: 'See attached',
        attachments: [{ id: 'a1', filename: 'signed-contract.pdf', mimeType: 'application/pdf', size: 420, localPath: attachmentPath }]
      })
      db.replaceDraftAttachmentPaths(autosaveAuthKey, account.id, [attachmentPath])

      // 3. Simulate app restart (new GlassmailDB instance, empty in-memory set)
      const reopened = new GlassmailDB(dir)
      try {
        // 4. User clicks Send -> Composer clears autosave BEFORE mail:send runs
        reopened.deleteComposerAutosave(autosaveKey, account.id)
        expect(reopened.getComposerAutosave(autosaveKey, account.id)).toBeNull()
        expect(reopened.isDraftAttachmentPathAuthorized(attachmentPath, { draftKey: autosaveAuthKey })).toBe(false)

        // Saved-draft permission MUST still be authorized so mail:send / re-save succeeds!
        expect(reopened.isDraftAttachmentPathAuthorized(attachmentPath)).toBe(true)
        expect(reopened.isDraftAttachmentPathAuthorized(attachmentPath, { draftKey: savedDraftAuthKey })).toBe(true)

        // 5. After mail:send succeeds, main clears the saved draft's permission
        reopened.clearDraftAttachmentPaths(savedDraftAuthKey, account.id)
        expect(reopened.isDraftAttachmentPathAuthorized(attachmentPath)).toBe(false)
      } finally {
        ;(reopened as unknown as { db: { close(): void } }).db.close()
      }
    })
  })

  describe('Sent replies in Classic Outlook', () => {
    const outlook = makeAccount({ id: 'acc-outlook', provider: 'outlook-local', email: 'user@example.com' })
    const talk = 'acc-outlook|talk'
    const add = (id: string, over: Partial<Message> = {}) =>
      db.upsertMessageAndThread(makeMessage(outlook.id, { id: `acc-outlook|${id}`, remoteId: id, threadId: talk, ...over }), 'talk')
    const reply = { folderRole: 'sent' as const, folderName: 'Sent', isSent: true, labels: [], from: { name: 'User', email: 'user@example.com' } }
    const filed = (from = db) =>
      Object.fromEntries(from.getThreadDetail(talk, { includeDuplicates: true })!.messages.map((m) => [m.remoteId, [m.folderRole, m.isSent]]))
    /** The items Outlook was asked to change, by what was done with them. */
    const asked = () => mocks.mutateOutlookComMessages.mock.calls.map(([, o]) => [o.action, ...o.entryIds])

    beforeEach(() => {
      db.upsertAccount(outlook)
      add('question', { date: Date.now() - 90_000 })
      add('reply', reply)
    })

    it.each([
      ['archive', undefined, 'archive', 'Archive'],
      ['move', 'custom', 'custom', 'Clients'],
      ['move', 'trash', 'trash', 'Trash']
    ] as const)('stay in Sent, marked as sent, when the conversation goes by "%s" to %s', async (action, target, role, name) => {
      const before = moveSnapshot(db.getThreadDetail(talk, { includeDuplicates: true })!)
      db.moveThreads([talk], role, name)
      await syncManager.syncThreadMutationToRemote([talk], action, target, [before], name)
      expect(asked()).toEqual([[action, 'question']])
      expect(filed()).toEqual({ question: [role, false], reply: ['sent', true] })

      // The next start checks which mail is marked as sent
      const reopened = new GlassmailDB(dir)
      expect(filed(reopened)).toEqual({ question: [role, false], reply: ['sent', true] })
      ;(reopened as unknown as { db: { close(): void } }).db.close()
    })

    it('can still be deleted from the Sent list', async () => {
      const before = moveSnapshot(db.getThreadDetail(talk, { includeDuplicates: true })!)
      db.moveThreads([talk], 'trash', 'Trash')
      await syncManager.syncThreadMutationToRemote([talk], 'move', 'trash', [before])
      expect(asked()).toEqual([['move', 'question']])
      // Listed in Sent after the rest is in Trash: deleted once more, it goes too
      const snapshot = moveSnapshot(db.getThreadDetail(talk, { includeDuplicates: true })!)
      db.moveThreads([talk], 'trash', 'Trash')
      await syncManager.syncThreadMutationToRemote([talk], 'move', 'trash', [snapshot])
      expect(asked()[1]).toContain('reply')
      expect(filed().reply[0]).toBe('trash')

      // A message that was answered by nobody is a conversation of its own in Sent
      db.upsertMessageAndThread(makeMessage(outlook.id, { ...reply, id: 'acc-outlook|alone', remoteId: 'alone', threadId: 'acc-outlook|alone' }), 'alone')
      const alone = moveSnapshot(db.getThreadDetail('acc-outlook|alone', { includeDuplicates: true })!)
      db.moveThreads(['acc-outlook|alone'], 'trash', 'Trash')
      await syncManager.syncThreadMutationToRemote(['acc-outlook|alone'], 'move', 'trash', [alone])
      expect(asked()[2]).toEqual(['move', 'alone'])
    })

    it('stay when Trash is emptied before Outlook was told of the move there', async () => {
      const before = moveSnapshot(db.getThreadDetail(talk, { includeDuplicates: true })!)
      mocks.mutateOutlookComMessages.mockRejectedValueOnce(new Error('ETIMEDOUT'))
      db.moveThreads([talk], 'trash', 'Trash')
      await syncManager.syncThreadMutationToRemote([talk], 'move', 'trash', [before])
      const emptied = db.deleteMessagesInFolder([talk], 'trash')
      await syncManager.syncThreadMutationToRemote([talk], 'delete', undefined, emptied)
      expect(asked().at(-1)).toEqual(['delete', 'question'])
    })
  })
})
