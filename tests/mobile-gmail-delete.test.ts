import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'os'

let raw: DatabaseSync
vi.mock('expo-crypto', () => ({ getRandomBytes: (n: number) => new Uint8Array(n).fill(0xab) }))
vi.mock('expo-sqlite', () => ({
  defaultDatabaseDirectory: tmpdir(),
  openDatabaseSync: () => {
    raw = new DatabaseSync(':memory:')
    const all = (sql: string, params: unknown[] = []) => raw.prepare(sql).all(...(params as never[]))
    return {
      execSync: (sql: string) => raw.exec(sql),
      runSync: (sql: string, params: unknown[] = []) => raw.prepare(sql).run(...(params as never[])),
      getAllSync: all,
      getFirstSync: (sql: string, params?: unknown[]) => all(sql, params)[0] ?? null,
      withTransactionSync: (fn: () => void) => {
        raw.exec('BEGIN;')
        fn()
        raw.exec('COMMIT;')
      }
    }
  },
  deleteDatabaseSync: () => undefined
}))
vi.mock('react-native', () => ({ PermissionsAndroid: {} }))
const native = vi.hoisted(() => ({
  getSecret: async () => 'ab'.repeat(32),
  setSecret: async () => true,
  applyImapMutation: vi.fn(async () => ({ ok: true })),
  applyImapMutations: vi.fn(async () => ({ ok: true })),
  showMailNotification: vi.fn(async () => true)
}))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => native)
vi.mock('../apps/mobile/src/data/attachmentFiles', () => ({ discardPickedFiles: vi.fn(), sweepPickedFiles: vi.fn() }))
vi.mock('../apps/mobile/src/sync/oauthClients', () => ({ getValidOAuthAccessToken: async () => 'test-access-token' }))
vi.mock('../apps/mobile/src/sync/calendarSync', () => ({}))
const desktop = vi.hoisted(() => ({
  applyCompanionMutation: vi.fn(async () => undefined),
  syncCompanionAccount: vi.fn(async () => ({ unchanged: true, desktopProvider: 'gmail' }))
}))
vi.mock('../apps/mobile/src/sync/companionClient', () => desktop)

const db = await import('../apps/mobile/src/db/mobileDatabase')
const { flushAccountQueue, syncSingleAccount } = await import('../apps/mobile/src/sync/syncCoordinator')
const { applyGmailMutation } = await import('../apps/mobile/src/sync/gmailRest')
const { useMobileStore } = await import('../apps/mobile/src/store/useMobileStore')
const { isGmailAccount } = await import('../apps/mobile/src/data/folderLogic')

const requests: string[] = []
const statusOf = () => raw.prepare('SELECT account_id, status FROM offline_queue').all()
const storeTrashed = (accountId: string) => {
  const common = { accountId, subject: 'Old news', snippet: '', isRead: true, isStarred: false, isReplied: false, folderRole: 'trash' }
  db.upsertSyncedThreadsAndMessages(
    [{ ...common, id: `${accountId}::t`, latestFromName: 'Pat', latestFromEmail: 'pat@example.org', lastMessageAt: 1, messageCount: 1, hasAttachments: false, category: 'people', trackersBlocked: 0 }] as never,
    [{ ...common, id: `${accountId}|5`, threadId: `${accountId}::t`, remoteUid: 5, remoteId: 't', remoteFolder: 'Trash', messageIdHeader: '', fromName: 'Pat', fromEmail: 'pat@example.org', toLabel: '', bodyText: 'x', bodyHtml: '', attachmentsJson: '[]', sentAt: 1, isSelf: false }] as never
  )
}

beforeEach(async () => {
  await db.openMobileDb()
  for (const table of ['offline_queue', 'mutation_guards', 'messages', 'threads', 'accounts']) raw.exec(`DELETE FROM ${table};`)
  for (const [id, provider, kind] of [['g', 'gmail', null], ['c', 'companion', 'gmail'], ['ci', 'companion', 'imap'], ['cu', 'companion', null], ['i', 'imap', null]]) {
    raw
      .prepare("INSERT INTO accounts (id, provider, desktop_provider, name, email, color, icon, is_enabled, imap_host, username, special_folders_json) VALUES (?, ?, ?, ?, ?, '#000', 'mail', 1, 'mail.example.com', ?, '{\"trash\":\"Trash\"}')")
      .run(id, provider, kind, id, `${id}@example.com`, id)
    storeTrashed(id!)
  }
  vi.clearAllMocks()
  requests.length = 0
  vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
    requests.push(`${init?.method ?? 'GET'} ${url}`)
    return new Response('{"error":{"errors":[{"reason":"insufficientPermissions"}]}}', { status: 403 })
  })
  useMobileStore.setState({ initialized: true, isDemoMode: false, toast: null, accounts: db.listAccounts(), threads: db.loadThreadsForUi(db.listAccounts()) })
})

describe('deleting Gmail mail for good on the phone', () => {
  it.each(['g', 'c'])('ends a delete an older version queued for account "%s" quietly, asking no server', async (id) => {
    db.enqueueThreadMutation({ accountId: id, threadId: `${id}::t`, action: 'delete' })
    expect(await flushAccountQueue(id)).toEqual({ flushed: 1, errors: [] })
    expect(requests).toEqual([])
    expect(desktop.applyCompanionMutation).not.toHaveBeenCalled()
    expect(statusOf()).toEqual([])
    expect(native.showMailNotification).not.toHaveBeenCalled()
  })

  it.each(['g', 'c'])('is not done or announced for account "%s"', (id) => {
    useMobileStore.getState().deleteThreadPermanently(`${id}::t`)
    expect(useMobileStore.getState().toast).toBeNull()
    expect(useMobileStore.getState().threads.some((t) => t.id === `${id}::t`)).toBe(true)
    expect(statusOf()).toEqual([])
  })

  it('stays as it was for other accounts, on the device and through the desktop', async () => {
    for (const id of ['i', 'ci']) {
      db.enqueueThreadMutation({ accountId: id, threadId: `${id}::t`, action: 'delete' })
      expect(await flushAccountQueue(id)).toEqual({ flushed: 1, errors: [] })
    }
    expect(native.applyImapMutation).toHaveBeenCalledWith(expect.anything(), 'delete', 'Trash', 5, null)
    expect(desktop.applyCompanionMutation).toHaveBeenCalledWith(expect.objectContaining({ desktopThreadId: 't', action: 'delete' }))
  })

  it('learns from the desktop what kind an account paired earlier is, once', async () => {
    const account = () => db.listAccounts().find((a) => a.id === 'cu')!
    expect(isGmailAccount(account())).toBe(false)
    await syncSingleAccount(account())
    expect(isGmailAccount(account())).toBe(true)
    await syncSingleAccount(account())
    expect(desktop.syncCompanionAccount.mock.calls.map((c) => (c as unknown as [{ askProvider: boolean }])[0].askProvider)).toEqual([true, false])
  })
})

describe('a refusal by Gmail', () => {
  it('is called a rate limit only when it is one', async () => {
    await expect(applyGmailMutation('g', 'read', 'm')).rejects.toThrow(/^Gmail API 403/)
    vi.stubGlobal('fetch', async () => new Response('{"error":{"errors":[{"reason":"userRateLimitExceeded"}]}}', { status: 403 }))
    await expect(applyGmailMutation('g', 'read', 'm')).rejects.toMatchObject({ message: 'Gmail rate limited (403)', retryAfterMs: 60_000 })
  })
})
