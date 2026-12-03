import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>

// What the phone has stored and what each server would hand over on the next sync
let accounts: Row[] = []
let storedThreads: { id: string; account_id: string; last_message_at: number }[] = []
let gmailInbox: Row[] = []
const notifications: Row[] = []
const synced: string[] = []
const imapAsked: number[][] = []
let gmailRunning = 0
let gmailOverlapped = false

vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  showMailNotification: async (payload: Row) => void notifications.push(payload),
  syncImapAccount: async (cfg: { email: string }, maxInbox: number, maxSent: number) => {
    synced.push(cfg.email)
    imapAsked.push([maxInbox, maxSent])
    return { ok: true, specialFolders: {}, folderStates: {}, messages: [] }
  },
  applyImapMutation: vi.fn(),
  sendImapMessage: vi.fn()
}))
vi.mock('../apps/mobile/src/db/mobileDatabase', () => ({
  openMobileDb: async () => undefined,
  getMobileDb: () => ({
    getAllSync: (sql: string, params: unknown[]) =>
      sql.includes('FROM threads') && sql.includes('last_message_at')
        ? storedThreads.filter((t) => t.account_id === params[0])
        : [],
    runSync: () => undefined,
    withTransactionSync: (fn: () => void) => fn()
  }),
  listAccounts: () => accounts,
  listPendingQueueForAccount: () => [],
  getActiveMutationGuard: () => null,
  pruneExpiredMutationGuards: () => undefined,
  updateAccountSyncMeta: () => undefined,
  upsertCalendarEvents: () => undefined,
  upsertSyncedThreadsAndMessages: (threads: { id: string; accountId: string; lastMessageAt: number }[]) => {
    for (const t of threads) {
      storedThreads = storedThreads.filter((s) => s.id !== t.id)
      storedThreads.push({ id: t.id, account_id: t.accountId, last_message_at: t.lastMessageAt })
    }
  },
  markQueueItemComplete: vi.fn(),
  markQueueItemRetry: vi.fn()
}))
vi.mock('../apps/mobile/src/sync/companionClient', () => ({}))
vi.mock('../apps/mobile/src/sync/graphDelta', () => ({}))
vi.mock('../apps/mobile/src/sync/gmailRest', () => ({
  syncGmailAccount: async (opts: { accountEmail: string }) => {
    synced.push(opts.accountEmail)
    if (gmailRunning > 0) gmailOverlapped = true
    gmailRunning += 1
    await new Promise((r) => setTimeout(r, 5))
    gmailRunning -= 1
    return { messages: gmailInbox, deletedRemoteIds: [], inboxThreadIds: null, inboxTruncated: false, historyId: '2' }
  }
}))

const { checkMail, syncSingleAccount } = await import('../apps/mobile/src/sync/syncCoordinator')

const gmail = { id: 'g1', provider: 'gmail', name: 'Work', email: 'me@example.com', isEnabled: true, lastSyncAt: 1 }
const imap = { id: 'i1', provider: 'imap', name: 'Home', email: 'home@example.org', isEnabled: true, lastSyncAt: 1, imapHost: 'mail.example.org' }

const message = (threadId: string, remoteId: string, sentAt: number, isRead = false): Row => ({
  remoteId,
  threadId,
  folderRole: 'inbox',
  messageIdHeader: `<${remoteId}@example.org>`,
  fromName: 'Pat',
  fromEmail: 'pat@example.org',
  toLabel: 'to you',
  subject: `Subject ${threadId}`,
  snippet: 'hello',
  bodyText: 'hello',
  bodyHtml: '',
  sentAt,
  isRead,
  isStarred: false,
  isReplied: false,
  isSelf: false,
  attachments: []
})

beforeEach(() => {
  accounts = [gmail, imap]
  storedThreads = []
  gmailInbox = []
  notifications.length = 0
  synced.length = 0
  imapAsked.length = 0
  gmailOverlapped = false
})

describe('phone mail check', () => {
  it('announces a new conversation and a new message on a stored one, each opening its own conversation', async () => {
    storedThreads = [{ id: 'g1::old', account_id: 'g1', last_message_at: 1000 }]
    gmailInbox = [message('old', 'm2', 2000), message('fresh', 'm3', 3000)]
    await checkMail({ accountId: 'g1' })
    expect(notifications.map((n) => n.threadId).sort()).toEqual(['g1::fresh', 'g1::old'])
  })

  it('stays silent for mail already stored, mail already read, and on an account that has never synced', async () => {
    storedThreads = [{ id: 'g1::old', account_id: 'g1', last_message_at: 2000 }]
    gmailInbox = [message('old', 'm2', 2000), message('seen', 'm4', 4000, true)]
    await checkMail({ accountId: 'g1' })
    expect(notifications).toEqual([])

    accounts = [{ ...gmail, lastSyncAt: null }]
    storedThreads = []
    gmailInbox = [message('fresh', 'm3', 3000)]
    await checkMail({})
    expect(notifications).toEqual([])
  })

  it('checks every account, only the named one, or only those no server announces mail for', async () => {
    await checkMail({})
    expect(synced.sort()).toEqual(['home@example.org', 'me@example.com'])

    // A full check reads 40 Inbox and 15 Sent messages; a server announcement only the newest Inbox mail
    expect(imapAsked).toEqual([[40, 15]])
    synced.length = 0
    await checkMail({ accountId: 'i1' })
    expect(synced).toEqual(['home@example.org'])
    expect(imapAsked[1]).toEqual([8, 0])

    synced.length = 0
    await checkMail({ polledOnly: true })
    expect(synced).toEqual(['me@example.com'])
  })

  it('never runs two syncs of one account at once: a timer round skips a busy account, an announcement waits its turn', async () => {
    await Promise.all([syncSingleAccount(gmail as never), checkMail({ polledOnly: true }), checkMail({ accountId: 'g1' })])
    expect(synced).toHaveLength(2)
    expect(gmailOverlapped).toBe(false)

    // Once it is idle again, the timer round syncs it
    synced.length = 0
    await checkMail({ polledOnly: true })
    expect(synced).toEqual(['me@example.com'])
  })
})
