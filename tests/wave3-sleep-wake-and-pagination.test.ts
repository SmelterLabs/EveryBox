import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  syncImapAccount: vi.fn(),
  watchImapInbox: vi.fn(),
  syncGmailAccount: vi.fn(),
  modifyGmailThread: vi.fn(),
  getAuthorizedGoogleClient: vi.fn()
}))

vi.mock('../src/main/mail/imap-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/mail/imap-sync')>()),
  syncImapAccount: (...args: unknown[]) => mocks.syncImapAccount(...args),
  watchImapInbox: (...args: unknown[]) => mocks.watchImapInbox(...args)
}))

vi.mock('../src/main/mail/gmail-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/mail/gmail-sync')>()),
  syncGmailAccount: (...args: unknown[]) => mocks.syncGmailAccount(...args),
  modifyGmailThread: (...args: unknown[]) => mocks.modifyGmailThread(...args)
}))

vi.mock('../src/main/mail/gmail-oauth', () => ({
  getAuthorizedGoogleClient: (...args: unknown[]) => mocks.getAuthorizedGoogleClient(...args)
}))

import { GlassmailDB } from '../src/main/db/database'
import { SyncManager } from '../src/main/mail/sync-manager'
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
    id: 'acc-imap-1',
    provider: 'imap',
    name: 'Work IMAP',
    email: 'user@example.com',
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    isDemo: false,
    imapHost: 'mail.example.com',
    imapPort: 993,
    imapSecure: true,
    ...overrides
  }
}

describe('Step 4 sleep/wake lifecycle & folder pagination', () => {
  let dir: string
  let db: GlassmailDB
  let syncManager: SyncManager

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'everybox-wave3-'))
    db = new GlassmailDB(dir)
    db.saveSettings({ ...db.getSettings(), googleOAuthClientId: 'test-client-id' })
    syncManager = new SyncManager(db, secrets, vi.fn())

    mocks.syncImapAccount.mockReset().mockResolvedValue({ synced: 0 })
    mocks.watchImapInbox.mockReset().mockImplementation(() => vi.fn())
    mocks.syncGmailAccount.mockReset().mockResolvedValue({ synced: 0, mode: 'incremental' })
    mocks.modifyGmailThread.mockReset().mockResolvedValue(undefined)
    mocks.getAuthorizedGoogleClient.mockReset().mockReturnValue({ mocked: true })
  })

  afterEach(() => {
    syncManager.stop()
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('pauses IMAP watchers on suspend and clears generic backoffs (not Gmail rate limits) on resume', async () => {
    const stopFns: ReturnType<typeof vi.fn>[] = []
    mocks.watchImapInbox.mockImplementation(() => {
      const stop = vi.fn()
      stopFns.push(stop)
      return stop
    })

    const imapAcc = makeAccount({ id: 'acc-imap-1', provider: 'imap', email: 'imap@example.com' })
    const gmailAcc = makeAccount({
      id: 'acc-gmail-1',
      provider: 'gmail',
      email: 'gmail@example.com',
      imapHost: undefined
    })
    db.upsertAccount(imapAcc)
    db.upsertAccount(gmailAcc)

    // Generic backoff on IMAP account (should be cleared on resume)
    const future = Date.now() + 10 * 60_000
    db.updateAccountSyncState(imapAcc.id, 'error', 'Transient network error', future, 3)
    // Active Gmail rate-limit lockout (must NOT be cleared on resume)
    db.updateAccountSyncState(gmailAcc.id, 'error', 'Gmail rate-limited — paused until 10:30 AM', future, 2)

    syncManager.watchImapInboxes()
    expect(mocks.watchImapInbox).toHaveBeenCalledTimes(1)

    syncManager.suspendForSleep()
    expect(stopFns[0]).toHaveBeenCalledTimes(1)

    await syncManager.resumeFromSleep()

    // IMAP watcher was restarted on a fresh connection and IMAP generic backoff was cleared
    expect(mocks.watchImapInbox).toHaveBeenCalledTimes(2)
    expect(db.getAccount(imapAcc.id)?.syncBackoffUntil).toBeUndefined()
    expect(mocks.syncImapAccount).toHaveBeenCalled()

    // Gmail rate-limit lockout was respected and NOT cleared
    expect(db.getAccount(gmailAcc.id)?.syncBackoffUntil).toBe(future)
    expect(mocks.syncGmailAccount).not.toHaveBeenCalled()
  })

  it('paginates through all threads in a folder beyond 500 without truncation', () => {
    const acc = makeAccount()
    db.upsertAccount(acc)
    const baseTime = Date.now() - 1_000_000

    db.runTransaction(() => {
    for (let i = 0; i < 525; i++) {
      const id = `trash-msg-${i}`
      const msg: Message = {
        id,
        accountId: acc.id,
        threadId: `${acc.id}|t-${i}`,
        remoteId: String(i + 1),
        from: { name: 'Sender', email: 'sender@example.org' },
        to: [{ name: 'User', email: acc.email }],
        cc: [],
        bcc: [],
        subject: `Trash item ${i}`,
        snippet: 'Deleted',
        bodyText: 'Deleted',
        bodyHtml: '<p>Deleted</p>',
        date: baseTime + i * 1000,
        isRead: true,
        isStarred: false,
        isDraft: false,
        isSent: false,
        folderRole: 'trash',
        folderName: 'Trash',
        labels: ['TRASH'],
        category: 'people',
        hasAttachments: false,
        attachments: [],
        trackersBlocked: 0
      }
      db.upsertMessageAndThread(msg, `t-${i}`)
    }
    })

    const collected = new Set<string>()
    for (let offset = 0; ; offset += 500) {
      const page = db.listThreads({ accountIds: [acc.id], mailbox: 'trash', limit: 500, offset })
      for (const t of page) collected.add(t.id)
      if (page.length < 500) break
    }
    expect(collected.size).toBe(525)
  })
})
