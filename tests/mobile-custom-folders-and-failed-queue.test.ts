import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

class FakeExpoSqliteDb {
  private readonly raw: DatabaseSync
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

let fakeDb: FakeExpoSqliteDb | null = null
const vault = new Map<string, string>()

vi.mock('react-native', () => ({
  PermissionsAndroid: {
    PERMISSIONS: { POST_NOTIFICATIONS: 'android.permission.POST_NOTIFICATIONS' },
    request: vi.fn().mockResolvedValue('granted')
  }
}))
vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => new Uint8Array(n).fill(0xcd)
}))
vi.mock('expo-sqlite', () => ({
  defaultDatabaseDirectory: tmpdir().replace(/\\/g, '/'),
  openDatabaseSync: () => {
    fakeDb = new FakeExpoSqliteDb()
    return fakeDb
  },
  deleteDatabaseSync: () => undefined
}))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  getSecret: async (k: string) => vault.get(k) ?? null,
  setSecret: async (k: string, v: string) => {
    vault.set(k, v)
    return true
  },
  deleteSecret: async (k: string) => void vault.delete(k),
  httpsGetWithoutRedirects: vi.fn(),
  syncImapAccount: vi.fn(),
  fetchImapFolderMessages: vi.fn(),
  applyImapMutations: vi.fn(),
  sendSmtpEmail: vi.fn(),
  configureBackgroundSync: vi.fn(),
  ensureNotificationChannels: vi.fn(),
  mailCheckFinished: vi.fn(),
  notifyNewMail: vi.fn(),
  setInstantNotifications: vi.fn(),
  testImapConnection: vi.fn()
}))
vi.mock('../apps/mobile/src/sync/oauthClients', () => ({
  getValidOAuthAccessToken: vi.fn(async () => 'mock-access-token'),
  forgetOAuthAccount: vi.fn(async () => undefined),
  saveOAuthTokens: vi.fn(async () => undefined),
  signInWithGooglePkce: vi.fn(),
  signInWithMicrosoftPkce: vi.fn()
}))

import {
  cancelQueuedMutation,
  countFailedQueueItems,
  discardFailedQueueItem,
  enqueueSendEmail,
  enqueueThreadMove,
  getMobileDb,
  listAccountFolders,
  listFailedQueueItems,
  loadThreadsForCustomFolder,
  loadThreadsForUi,
  markCustomFolderSynced,
  markQueueItemFailedPermanently,
  openMobileDb,
  retryFailedQueueItem,
  updateAccountSyncMeta,
  upsertAccount,
  upsertAccountFolders,
  upsertSyncedThreadsAndMessages,
  type StoredAccount
} from '../apps/mobile/src/db/mobileDatabase'
import {
  applyGmailThreadMove,
  fetchGmailCustomFolderMessages,
  listGmailCustomFolders,
  syncGmailAccount
} from '../apps/mobile/src/sync/gmailRest'
import {
  applyMicrosoftMutation,
  syncMicrosoftStandardFolders
} from '../apps/mobile/src/sync/graphDelta'
import { syncAllAccounts } from '../apps/mobile/src/sync/syncCoordinator'
import { checkMailQuietly, useMobileStore } from '../apps/mobile/src/store/useMobileStore'

function makeAccount(id: string, provider: StoredAccount['provider']): StoredAccount {
  return {
    id,
    provider,
    name: provider === 'microsoft' ? 'Work' : 'Personal',
    email: `${id}@example.com`,
    color: '#3B82F6',
    icon: 'briefcase',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle'
  }
}

describe('custom folders, multi-folder sync, and failed queue recovery', () => {
  const originalFetch = globalThis.fetch

  beforeAll(async () => {
    await openMobileDb()
  })

  beforeEach(() => {
    vault.clear()
    const db = getMobileDb()
    db.execSync(
      'DELETE FROM offline_queue; DELETE FROM mutation_guards; DELETE FROM messages; DELETE FROM threads; DELETE FROM account_folders; DELETE FROM accounts;'
    )
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  afterAll(() => {
    fakeDb?.close()
    fakeDb = null
  })

  it('syncs all 6 Microsoft Graph standard folders with per-folder delta tokens and 410 recovery', async () => {
    const requestedUrls: string[] = []
    let inboxCalls = 0

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      requestedUrls.push(url)

      // Simulate expired delta link on Inbox (410) -> retries cleanly from fresh delta URL
      if (url === 'https://graph.microsoft.com/v1.0/expired-inbox-delta') {
        inboxCalls += 1
        return new Response(JSON.stringify({ error: { code: 'SyncStateNotFound' } }), {
          status: 410,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      // Simulate optional Archive folder returning 404 (tolerated without failing other folders)
      if (url.includes('/mailFolders/archive/messages/delta')) {
        return new Response(JSON.stringify({ error: { code: 'ErrorItemNotFound' } }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      const folderMatch = /\/mailFolders\/([^/]+)\/messages\/delta/.exec(url)
      const folderId = folderMatch?.[1] || 'inbox'
      if (folderId === 'inbox') inboxCalls += 1

      return new Response(
        JSON.stringify({
          value: [
            {
              id: `msg-${folderId}-1`,
              conversationId: `conv-${folderId}-1`,
              subject: `Subject in ${folderId}`,
              bodyPreview: `Preview ${folderId}`,
              isRead: folderId !== 'inbox',
              receivedDateTime: '2026-06-01T10:00:00Z',
              from: { emailAddress: { name: 'Sender', address: 'sender@example.com' } },
              toRecipients: [{ emailAddress: { name: 'Me', address: 'acc-ms@example.com' } }]
            }
          ],
          '@odata.deltaLink': `https://graph.microsoft.com/v1.0/delta-${folderId}-v2`
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as typeof fetch

    const res = await syncMicrosoftStandardFolders({
      accountId: 'acc-ms',
      accountEmail: 'acc-ms@example.com',
      deltaLinks: {
        inbox: 'https://graph.microsoft.com/v1.0/expired-inbox-delta'
      }
    })

    expect(inboxCalls).toBe(2)
    expect(res.deltaLinks.inbox).toBe('https://graph.microsoft.com/v1.0/delta-inbox-v2')
    expect(res.deltaLinks.sent).toBe('https://graph.microsoft.com/v1.0/delta-sentitems-v2')
    expect(res.deltaLinks.drafts).toBe('https://graph.microsoft.com/v1.0/delta-drafts-v2')
    expect(res.deltaLinks.trash).toBe('https://graph.microsoft.com/v1.0/delta-deleteditems-v2')
    expect(res.deltaLinks.junk).toBe('https://graph.microsoft.com/v1.0/delta-junkemail-v2')
    expect(res.deltaLinks.archive).toBeUndefined()

    const roles = new Set(res.messages.map((m) => m.folderRole))
    expect(roles).toEqual(new Set(['inbox', 'sent', 'drafts', 'trash', 'junk']))
  })

  it('expands Gmail initial sync to fetch Inbox, Sent, Drafts, Archive, Spam, and Trash slices', async () => {
    const listUrls: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/users/me/profile')) {
        return new Response(JSON.stringify({ historyId: '5001' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      if (url.includes('/users/me/messages?')) {
        listUrls.push(url)
        const id = `gm-${listUrls.length}`
        return new Response(JSON.stringify({ messages: [{ id, threadId: `th-${id}` }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      if (url.includes('/users/me/messages/gm-')) {
        const id = url.split('/messages/')[1].split('?')[0]
        const labelMap: Record<string, string[]> = {
          'gm-1': ['INBOX', 'UNREAD'],
          'gm-2': ['SENT'],
          'gm-3': ['DRAFT'],
          'gm-4': [],
          'gm-5': ['SPAM'],
          'gm-6': ['TRASH']
        }
        return new Response(
          JSON.stringify({
            id,
            threadId: `th-${id}`,
            labelIds: labelMap[id] ?? ['INBOX'],
            snippet: `Snippet ${id}`,
            internalDate: String(Date.now()),
            payload: {
              mimeType: 'text/plain',
              headers: [
                { name: 'Subject', value: `Msg ${id}` },
                { name: 'From', value: 'Sender <sender@example.com>' },
                { name: 'To', value: 'me@example.com' }
              ],
              body: { data: Buffer.from('Hello').toString('base64url') }
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as typeof fetch

    const res = await syncGmailAccount({
      accountId: 'acc-gm',
      accountEmail: 'me@example.com',
      latestHistoryId: null
    })

    expect(listUrls.some((u) => u.includes('in%3Ainbox'))).toBe(true)
    expect(listUrls.some((u) => u.includes('in%3Asent'))).toBe(true)
    expect(listUrls.some((u) => u.includes('in%3Adrafts'))).toBe(true)
    expect(listUrls.some((u) => u.includes('in%3Aspam') && u.includes('includeSpamTrash=true'))).toBe(true)
    expect(listUrls.some((u) => u.includes('in%3Atrash') && u.includes('includeSpamTrash=true'))).toBe(true)
    expect(new Set(res.messages.map((m) => m.folderRole))).toEqual(
      new Set(['inbox', 'sent', 'drafts', 'archive', 'junk', 'trash'])
    )
  })

  it('lists Gmail user labels, fetches custom label messages, and moves threads across Gmail and Graph', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, method: init?.method || 'GET', body: typeof init?.body === 'string' ? init.body : undefined })

      if (url.endsWith('/users/me/labels')) {
        return new Response(
          JSON.stringify({
            labels: [
              { id: 'INBOX', name: 'INBOX', type: 'system' },
              { id: 'Label_1', name: 'Receipts', type: 'user', messagesUnread: 2, messagesTotal: 9 }
            ]
          }),
          { status: 200 }
        )
      }
      if (url.includes('labelIds=Label_1')) {
        return new Response(JSON.stringify({ messages: [{ id: 'm-rec-1', threadId: 't-rec-1' }] }), {
          status: 200
        })
      }
      if (url.includes('/messages/m-rec-1')) {
        return new Response(
          JSON.stringify({
            id: 'm-rec-1',
            threadId: 't-rec-1',
            labelIds: ['Label_1'],
            snippet: 'Receipt attached',
            internalDate: String(Date.now()),
            payload: {
              mimeType: 'text/plain',
              headers: [
                { name: 'Subject', value: 'Receipt #42' },
                { name: 'From', value: 'Billing <billing@example.com>' },
                { name: 'To', value: 'me@example.com' }
              ],
              body: { data: Buffer.from('Paid').toString('base64url') }
            }
          }),
          { status: 200 }
        )
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as typeof fetch

    const labels = await listGmailCustomFolders('acc-gm')
    expect(labels).toHaveLength(1)
    expect(labels[0]).toMatchObject({ remoteId: 'Label_1', name: 'Receipts', unreadCount: 2 })

    const msgs = await fetchGmailCustomFolderMessages({
      accountId: 'acc-gm',
      accountEmail: 'me@example.com',
      labelId: 'Label_1'
    })
    expect(msgs).toHaveLength(1)
    expect(msgs[0].customFolderId).toBe('Label_1')

    await applyGmailThreadMove('acc-gm', 't-rec-1', {
      targetFolderRole: 'archive',
      targetCustomFolderId: 'Label_1'
    })
    const gmMove = calls.find((c) => c.url.includes('/threads/t-rec-1/modify'))
    expect(gmMove).toBeDefined()
    expect(JSON.parse(gmMove!.body!)).toMatchObject({
      addLabelIds: ['Label_1'],
      removeLabelIds: ['INBOX']
    })

    await applyMicrosoftMutation('acc-ms', 'move', 'ms-msg-1', 'custom-folder-id')
    const msMove = calls.find((c) => c.url.includes('/messages/ms-msg-1/move'))
    expect(msMove).toBeDefined()
    expect(JSON.parse(msMove!.body!)).toEqual({ destinationId: 'custom-folder-id' })
  })

  it('includes junk sync, custom folder discovery, on-demand fetch, and move in Android ImapSmtpEngine.kt', () => {
    const ktPath = join(
      process.cwd(),
      'apps/mobile/modules/everybox-mail-native/android/src/main/java/app/everybox/mailnative/ImapSmtpEngine.kt'
    )
    const src = readFileSync(ktPath, 'utf8')
    expect(src).toContain('listOf("archive", "trash", "drafts", "junk")')
    expect(src).toContain('discoverCustomFolders(')
    expect(src).toContain('fun fetchFolderMessages(')
    expect(src).toContain('"move" ->')
  })

  it('persists custom folders, caches custom folder threads, supports move+undo, and retries/discards failed queue items', () => {
    const acc = makeAccount('acc-1', 'gmail')
    upsertAccount(acc)

    upsertAccountFolders(acc.id, [
      { remoteId: 'Label_Projects', name: 'Projects', fullPath: 'Projects', unreadCount: 1, totalCount: 3 }
    ])
    const folders = listAccountFolders(acc.id)
    expect(folders).toHaveLength(1)
    expect(folders[0]).toMatchObject({ remoteId: 'Label_Projects', name: 'Projects', lastSyncedAt: null })

    markCustomFolderSynced(acc.id, 'Label_Projects', 123456789)
    expect(listAccountFolders(acc.id)[0].lastSyncedAt).toBe(123456789)

    const now = Date.now()
    upsertSyncedThreadsAndMessages(
      [
        {
          id: 'acc-1::th-1',
          accountId: acc.id,
          subject: 'Roadmap Q4',
          snippet: 'Let us review the Q4 milestones',
          latestFromName: 'Alex',
          latestFromEmail: 'alex@example.com',
          lastMessageAt: now,
          messageCount: 1,
          isRead: false,
          isStarred: false,
          isReplied: false,
          hasAttachments: false,
          category: 'people',
          folderRole: 'archive',
          customFolderId: 'Label_Projects',
          trackersBlocked: 0
        }
      ],
      [
        {
          id: 'acc-1::m-1',
          threadId: 'acc-1::th-1',
          accountId: acc.id,
          remoteUid: 0,
          remoteId: 'm-1',
          remoteFolder: 'Label_Projects',
          messageIdHeader: '<m-1@example.com>',
          folderRole: 'archive',
          customFolderId: 'Label_Projects',
          fromName: 'Alex',
          fromEmail: 'alex@example.com',
          toLabel: 'Me',
          toJson: JSON.stringify([{ name: 'Me', email: acc.email }]),
          ccJson: '[]',
          bccJson: '[]',
          subject: 'Roadmap Q4',
          snippet: 'Let us review the Q4 milestones',
          bodyText: 'Let us review the Q4 milestones',
          bodyHtml: '',
          sentAt: now,
          isRead: false,
          isStarred: false,
          isSelf: false,
          hasAttachments: false,
          attachmentsJson: '[]',
          trackersBlocked: 0
        }
      ]
    )

    // Reopening custom folder loads cached threads immediately from SQLite
    const cached = loadThreadsForCustomFolder(acc.id, 'Label_Projects', [acc])
    expect(cached).toHaveLength(1)
    expect(cached[0].id).toBe('acc-1::th-1')
    expect(cached[0].folderRole).toBe('archive')
    expect(cached[0].customFolderId).toBe('Label_Projects')

    // Move thread to Inbox and undo it cleanly
    const moveQueueId = enqueueThreadMove({
      accountId: acc.id,
      threadId: 'acc-1::th-1',
      targetFolderRole: 'inbox',
      targetCustomFolderId: null,
      targetFolderName: 'Inbox',
      previousCustomFolderId: 'Label_Projects'
    })
    expect(loadThreadsForUi([acc])[0].folderRole).toBe('inbox')
    expect(loadThreadsForCustomFolder(acc.id, 'Label_Projects', [acc])).toHaveLength(0)

    cancelQueuedMutation(moveQueueId, 'acc-1::th-1', {
      folderRole: 'archive',
      customFolderId: 'Label_Projects'
    })
    expect(loadThreadsForCustomFolder(acc.id, 'Label_Projects', [acc])).toHaveLength(1)

    // Failed queue query, retry reset (status='pending', attempts=0, next_retry_at=0), and discard
    const sendId = enqueueSendEmail({
      accountId: acc.id,
      to: ['dest@example.com'],
      subject: 'Invoice',
      bodyText: 'Attached'
    })
    // Move row into status='failed'
    markQueueItemFailedPermanently(sendId, 'SMTP 550 mailbox unavailable')
    expect(countFailedQueueItems()).toBe(1)
    const failedItems = listFailedQueueItems()
    expect(failedItems).toHaveLength(1)
    expect(failedItems[0]).toMatchObject({
      id: sendId,
      status: 'failed',
      lastError: 'SMTP 550 mailbox unavailable'
    })

    const retried = retryFailedQueueItem(sendId)
    expect(retried).toMatchObject({
      id: sendId,
      status: 'pending',
      attempts: 0,
      nextRetryAt: 0,
      lastError: null
    })
    expect(countFailedQueueItems()).toBe(0)

    // Re-fail and discard permanently
    markQueueItemFailedPermanently(sendId, 'Permanent failure')
    expect(countFailedQueueItems()).toBe(1)
    discardFailedQueueItem(sendId)
    expect(countFailedQueueItems()).toBe(0)
  })

  it('surfaces drained queue errors in syncAllAccounts and refreshes account errors + failed queue in checkMailQuietly when synced === 0', async () => {
    const acc = makeAccount('acc-ms-err', 'microsoft')
    upsertAccount(acc)

    // Enqueue a send that will fail when Graph sendMail returns 500
    const sendId = enqueueSendEmail({
      accountId: acc.id,
      to: ['someone@example.com'],
      subject: 'Status update',
      bodyText: 'Hi'
    })

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/me/sendMail')) {
        return new Response('Graph 500 Internal Server Error', { status: 500 })
      }
      return new Response(
        JSON.stringify({
          value: [],
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/delta-empty'
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as typeof fetch

    const syncRes = await syncAllAccounts({ forceFull: true })
    expect(syncRes.errors.length).toBeGreaterThan(0)
    expect(syncRes.errors[0]).toContain('Work:')

    // Now mark queue row permanently failed and record an account sync error in SQLite
    markQueueItemFailedPermanently(sendId, 'Graph 500 Internal Server Error')
    updateAccountSyncMeta(acc.id, {
      syncStatus: 'error',
      lastError: 'Token expired'
    })

    // Initialize store state with stale idle account & empty failedQueueItems
    useMobileStore.setState({
      initialized: true,
      isDemoMode: false,
      accounts: [{ ...acc, syncStatus: 'idle', lastError: null }],
      failedQueueItems: []
    })

    // Mock fetch to return 401 so sync fails with synced === 0
    globalThis.fetch = vi.fn(async () => {
      return new Response('Unauthorized', { status: 401 })
    }) as typeof fetch

    await checkMailQuietly({ accountId: acc.id })

    const updated = useMobileStore.getState()
    expect(updated.failedQueueItems).toHaveLength(1)
    expect(updated.failedQueueItems[0].id).toBe(sendId)
    expect(updated.accounts[0].syncStatus).toBe('error')
    expect(updated.accounts[0].lastError).toBeTruthy()
  })
})
