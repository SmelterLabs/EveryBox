import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>

// What the phone has stored and what each server would hand over on the next sync
let accounts: Row[] = []
let storedThreads: { id: string; account_id: string; last_message_at: number }[] = []
let gmailInbox: Row[] = []
let imapInbox: Row[] = []
let graphResult: Row = {}
const accountMeta: Row[] = []
let storedThreadRecords: Row[] = []
let storedMessageRecords: Row[] = []
const notifications: Row[] = []
const synced: string[] = []
const imapAsked: number[][] = []
const imapBatched: Array<{ action: string; folderPath: string; uids: number[] }> = []
const gmailThreadMutated: Array<{ action: string; threadId: string }> = []
const companionMutated: Array<{ action: string; desktopThreadId: string }> = []
let pendingQueue: Row[] = []
let gmailRunning = 0
// Settings the phone keeps, and Inbox mail nobody judged yet
const kv = new Map<string, string>()
let unjudged: { id: string; remoteId: string; fromEmail: string }[] = []
let knownUids: number[] = []
const imapKnown: (number[] | undefined)[] = []
const verdicts: { id: string; verified: boolean }[] = []
let senderHeaders = new Map<string, string>()
let gmailOverlapped = false

vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  showMailNotification: async (payload: Row) => void notifications.push(payload),
  syncImapAccount: async (cfg: { email: string }, maxInbox: number, maxSent: number, known?: Record<string, { uids: number[] }>) => {
    synced.push(cfg.email)
    imapKnown.push(known?.INBOX?.uids)
    imapAsked.push([maxInbox, maxSent])
    return { ok: true, specialFolders: {}, folderStates: { INBOX: { role: 'inbox', uidValidity: 7, presentUids: knownUids } }, messages: imapInbox }
  },
  applyImapMutation: vi.fn(async () => ({ ok: true })),
  applyImapMutations: vi.fn(async (_cfg: unknown, action: string, folderPath: string, uids: number[]) => {
    imapBatched.push({ action, folderPath, uids })
    return { ok: true }
  }),
  sendImapMessage: vi.fn()
}))
vi.mock('../apps/mobile/src/db/mobileDatabase', () => ({
  getKvSetting: (key: string) => kv.get(key) ?? null,
  setKvSetting: (key: string, value: string) => void kv.set(key, value),
  listInboxWithoutSenderVerdict: () => unjudged,
  setSenderVerdicts: (list: typeof verdicts) => void verdicts.push(...list),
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
  listPendingQueueForAccount: (accountId: string) =>
    pendingQueue.filter((q) => q.accountId === accountId),
  listKnownMessageKeysForAccount: () => [],
  listKnownImapUidsByFolder: () => (knownUids.length > 0 ? { INBOX: { uidValidity: 7, uids: knownUids } } : {}),
  updateImapMessageFlags: () => 0,
  listStoredJunk: () => [],
  forgetMovedCopies: () => undefined,
  reconcileInboxThreads: () => 0,
  getActiveMutationGuard: () => null,
  pruneExpiredMutationGuards: () => undefined,
  updateAccountSyncMeta: (_id: string, patch: Row) => void accountMeta.push(patch),
  upsertCalendarEvents: () => undefined,
  upsertSyncedThreadsAndMessages: (threads: { id: string; accountId: string; lastMessageAt: number }[], messages: Row[]) => {
    storedThreadRecords.push(...threads)
    storedMessageRecords.push(...messages)
    for (const t of threads) {
      storedThreads = storedThreads.filter((s) => s.id !== t.id)
      storedThreads.push({ id: t.id, account_id: t.accountId, last_message_at: t.lastMessageAt })
    }
  },
  markQueueItemComplete: vi.fn((id: string) => {
    pendingQueue = pendingQueue.filter((q) => q.id !== id)
  }),
  markQueueItemRetry: vi.fn()
}))
vi.mock('../apps/mobile/src/sync/companionClient', () => ({
  applyCompanionMutation: async (opts: { action: string; desktopThreadId: string }) => {
    companionMutated.push({ action: opts.action, desktopThreadId: opts.desktopThreadId })
  },
  sendCompanionMessage: vi.fn(),
  syncCompanionAccount: vi.fn(async () => ({
    messages: [],
    calendarEvents: [],
    mailSyncToken: 'tok-1',
    inboxThreadIds: [],
    unchanged: true
  }))
}))
vi.mock('../apps/mobile/src/data/attachmentFiles', () => ({
  discardPickedFiles: vi.fn(),
  readFileBase64: vi.fn(async () => ''),
  readFileChunkBase64: vi.fn(async () => '')
}))
vi.mock('../apps/mobile/src/sync/graphDelta', () => ({
  syncMicrosoftAccount: async () => graphResult,
  fetchMicrosoftJunk: async () => ({ messages: [], allIds: [] }),
  fetchMicrosoftSenderHeaders: async () => senderHeaders,
  MICROSOFT_AUTH_SERVER: ''
}))
vi.mock('../apps/mobile/src/sync/gmailRest', () => ({
  fetchGmailSenderHeaders: async () => {
    if (senderHeaders.size === 0) throw new Error('offline')
    return senderHeaders
  },
  GMAIL_AUTH_SERVER: 'google.com',
  applyGmailMutation: vi.fn(),
  applyGmailThreadMutation: async (_accountId: string, action: string, threadId: string) => {
    gmailThreadMutated.push({ action, threadId })
  },
  sendGmailMessage: vi.fn(),
  syncGmailAccount: async (opts: { accountEmail: string }) => {
    synced.push(opts.accountEmail)
    if (gmailRunning > 0) gmailOverlapped = true
    gmailRunning += 1
    await new Promise((r) => setTimeout(r, 5))
    gmailRunning -= 1
    return { messages: gmailInbox, deletedRemoteIds: [], inboxThreadIds: null, inboxTruncated: false, historyId: '2' }
  }
}))

const { checkMail, flushAccountQueue, syncSingleAccount } = await import('../apps/mobile/src/sync/syncCoordinator')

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
  imapInbox = []
  accountMeta.length = 0
  storedThreadRecords = []
  storedMessageRecords = []
  notifications.length = 0
  synced.length = 0
  imapAsked.length = 0
  imapBatched.length = 0
  gmailThreadMutated.length = 0
  companionMutated.length = 0
  pendingQueue = []
  gmailOverlapped = false
  kv.clear()
  unjudged = []
  knownUids = []
  imapKnown.length = 0
  verdicts.length = 0
  senderHeaders = new Map()
})

describe('a message waiting to be sent', () => {
  it('goes to plain addresses, also when an older version of the app stored them another way', async () => {
    const send = vi.mocked((await import('../apps/mobile/modules/everybox-mail-native/src')).sendImapMessage)
    const payload = { to: ['<a@example.com>', 'Dana Smith <dana@example.com>', 'plain@example.com\u200b'], cc: ['info@b\u00fccher.example'], bcc: ['nobody'], subject: 'Hi', bodyText: 'x' }
    pendingQueue = [{ id: 'q', accountId: 'i1', entityType: 'message', entityId: 'q', action: 'send', payloadJson: JSON.stringify(payload), status: 'pending', attempts: 0, nextRetryAt: 0, createdAt: 1 }]
    expect(await flushAccountQueue('i1')).toEqual({ flushed: 1, errors: [] })
    expect(send.mock.calls[0][1]).toMatchObject({
      to: ['a@example.com', 'dana@example.com', 'plain@example.com'],
      cc: ['info@xn--bcher-kva.example'],
      // Never left out without a word: the engine refuses what is no address
      bcc: ['nobody']
    })
  })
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

  it('flushes queued mutations for one account quietly without running a full sync, deduping companion and batching IMAP/Gmail', async () => {
    const comp = {
      id: 'c1',
      provider: 'companion',
      name: 'Desktop',
      email: 'desk@example.org',
      isEnabled: true,
      imapHost: 'http://192.168.1.5:47832',
      username: 'desk-acc-1'
    }
    const imapWithArchive = {
      ...imap,
      specialFoldersJson: JSON.stringify({ inbox: 'INBOX', archive: 'Archive', trash: 'Trash' })
    }
    accounts = [gmail, imapWithArchive, comp]
    pendingQueue = [
      {
        id: 'q-gmail',
        accountId: 'g1',
        entityType: 'thread',
        entityId: 'g1::gt-42',
        action: 'archive',
        payloadJson: JSON.stringify({
          threadId: 'g1::gt-42',
          targets: [{ remoteId: 'm1' }, { remoteId: 'm2' }]
        }),
        status: 'pending',
        attempts: 0,
        nextRetryAt: 0,
        createdAt: 1
      },
      {
        id: 'q-comp',
        accountId: 'c1',
        entityType: 'thread',
        entityId: 'c1::dt-9',
        action: 'archive',
        payloadJson: JSON.stringify({
          threadId: 'c1::dt-9',
          targets: [{ remoteId: 'dt-9' }, { remoteId: 'dt-9' }, { remoteId: 'dt-9' }]
        }),
        status: 'pending',
        attempts: 0,
        nextRetryAt: 0,
        createdAt: 2
      },
      {
        id: 'q-imap',
        accountId: 'i1',
        entityType: 'thread',
        entityId: 'i1::t-1',
        action: 'archive',
        payloadJson: JSON.stringify({
          threadId: 'i1::t-1',
          targets: [
            { uid: 101, folderPath: 'INBOX' },
            { uid: 102, folderPath: 'INBOX' }
          ]
        }),
        status: 'pending',
        attempts: 0,
        nextRetryAt: 0,
        createdAt: 3
      }
    ]

    const r1 = await flushAccountQueue('g1')
    expect(r1).toEqual({ flushed: 1, errors: [] })
    expect(gmailThreadMutated).toEqual([{ action: 'archive', threadId: 'gt-42' }])

    const r2 = await flushAccountQueue('c1')
    expect(r2).toEqual({ flushed: 1, errors: [] })
    // 3 message targets on the same companion thread collapse into 1 /mutate call
    expect(companionMutated).toEqual([{ action: 'archive', desktopThreadId: 'dt-9' }])

    const r3 = await flushAccountQueue('i1')
    expect(r3).toEqual({ flushed: 1, errors: [] })
    // 2 UIDs in INBOX collapse into 1 batched IMAP call
    expect(imapBatched).toEqual([{ action: 'archive', folderPath: 'INBOX', uids: [101, 102] }])

    // None of the mutation flushes triggered a full inbox pull
    expect(synced).toEqual([])
  })

  it('deletes for good only what is in the Trash folder, also for a delete queued by an older version', async () => {
    accounts = [{ ...imap, specialFoldersJson: JSON.stringify({ trash: 'Trash', archive: 'Archive' }) }]
    imapBatched.length = 0
    const { applyImapMutation } = await import('../apps/mobile/modules/everybox-mail-native/src')
    vi.mocked(applyImapMutation).mockClear()
    const targets = [
      { uid: 5, folderPath: 'Archive' },
      { uid: 6, folderPath: 'Sent' },
      { uid: 7, folderPath: 'INBOX' },
      { uid: 8, folderPath: 'trash' }
    ]
    pendingQueue = [
      { id: 'q-old', accountId: 'i1', entityType: 'thread', entityId: 't', action: 'delete', payloadJson: JSON.stringify({ threadId: 't', targets }), status: 'pending', attempts: 0 }
    ]
    await flushAccountQueue('i1')
    expect(pendingQueue).toEqual([])
    expect(imapBatched).toEqual([])
    expect(vi.mocked(applyImapMutation).mock.calls.map((c) => c.slice(1, 4))).toEqual([['delete', 'trash', 8]])
  })
})

describe('mail that imitates someone', () => {
  const imapMessage = (uid: number, extra: Row = {}): Row => ({
    uid,
    folderRole: 'inbox',
    folderPath: 'INBOX',
    messageId: `<${uid}@example.org>`,
    fromName: 'Pat',
    fromEmail: 'pat@example.org',
    to: [],
    cc: [],
    subject: 'Hello',
    snippet: 'hello',
    bodyText: 'hello',
    bodyHtml: '',
    sentAt: uid * 1000,
    isRead: false,
    isStarred: false,
    isReplied: false,
    isSelf: false,
    attachments: [],
    ...extra
  })
  const imitation = { fromName: 'PayPal Security', fromEmail: 'help@unrelated.example' }

  it('carries the warning on accounts signed in on the phone', async () => {
    gmailInbox = [{ ...message('t', 'm', 2000), ...imitation }]
    imapInbox = [imapMessage(1, imitation)]
    await checkMail({ accountId: 'g1' })
    await checkMail({ accountId: 'i1' })
    expect(storedThreadRecords).toHaveLength(2)
    for (const thread of storedThreadRecords) expect(thread.scamWarning).toMatch(/mentions "paypal"/i)
  })

  it('leaves ordinary senders and the person\'s own mail without one', async () => {
    gmailInbox = [message('t', 'm', 2000), { ...message('u', 'n', 2000), ...imitation, isSelf: true }]
    await checkMail({ accountId: 'g1' })
    expect(storedThreadRecords.map((t) => t.scamWarning)).toEqual([null, null])
  })

  it('announces a sender by a cleaned, short name and the plain form of the domain', async () => {
    gmailInbox = [
      { ...message('t', 'm', 2000), fromName: `Pay\u202epal${' '.repeat(300)}(paypal.com)`, fromEmail: 'a@p\u0430ypal.com', subject: 'Code\u202e' }
    ]
    await checkMail({ accountId: 'g1' })
    expect(notifications[0]).toMatchObject({ senderName: 'Paypal (paypal.com)', subject: 'Code' })
    expect(notifications[0].senderEmail).toMatch(/^a@xn--/)
  })

  const DAY = 86_400_000
  const own = 'Authentication-Results: mx.example.org; dmarc=pass header.from=example.org\nReceived: x'
  // Ordinary mail of several days, from which the server that checks senders is learned
  const ordinary = (from: number, n = 12) => Array.from({ length: n }, (_, i) => imapMessage(from + i, { subject: `more ${i}`, senderCheckHeaders: own, sentAt: (20_000 + (i % 5)) * DAY + i }))
  const verdict = (uid: number) => storedMessageRecords.filter((m) => m.remoteId === String(uid)).at(-1)?.senderVerified

  it('stores whether the receiving server vouched for the sender', async () => {
    imapInbox = [
      imapMessage(1, { subject: 'one', senderCheckHeaders: own }),
      imapMessage(2, { subject: 'two', senderCheckHeaders: 'Authentication-Results: mx.example.org; dmarc=fail header.from=example.org' }),
      imapMessage(3, { subject: 'three' }),
      // Written by the sender, in the name of another server
      imapMessage(4, { subject: 'four', senderCheckHeaders: 'Authentication-Results: mx.elsewhere.example; dmarc=pass header.from=example.org' }),
      ...ordinary(5)
    ]
    await checkMail({ forceFull: true })
    expect([1, 2, 3, 4, 5].map(verdict)).toEqual([true, false, false, false, true])
  })

  it('asks again about stored mail: once to learn the server, once when it is known', async () => {
    accounts = [imap]
    knownUids = [1, 2]
    unjudged = [1, 2].map((uid) => ({ id: `i1|INBOX|7|${uid}`, remoteId: String(uid), fromEmail: 'pat@example.org' }))
    const pass = async (...inbox: Row[]) => {
      imapInbox = inbox
      // The stand-in for the database knows no conversations to join
      storedThreads = []
      await checkMail({ forceFull: true })
      return imapKnown.at(-1)
    }
    const [one, two] = [imapMessage(1, { senderCheckHeaders: own }), imapMessage(2, { senderCheckHeaders: own })]
    // Time ran out before the second one
    expect(await pass(one)).toEqual([])
    expect(await pass(one, two)).toEqual([])
    expect(verdict(1)).toBeUndefined()
    expect(await pass()).toEqual([1, 2])
    expect(await pass(...ordinary(5))).toEqual([1, 2])
    expect(await pass(one, two)).toEqual([])
    expect(verdict(1)).toBe(true)
    expect(await pass()).toEqual([1, 2])
  })

  it('asks Gmail and Microsoft about mail that came in or was stored without an answer', async () => {
    accounts = [gmail, { id: 'ms', provider: 'microsoft', name: 'O', email: 'me@example.com', isEnabled: true, lastSyncAt: 1 }]
    graphResult = { deltaLink: 'l', caughtUp: true, deltaExpired: false, messages: [], removedRemoteIds: [], flagUpdates: [] }
    unjudged = [{ id: 'a', remoteId: '1', fromEmail: 'pat@example.org' }, { id: 'b', remoteId: '2', fromEmail: 'pat@example.org' }]
    // Gmail does not answer: the mail itself still came in
    await checkMail({ accountId: 'g1' })
    expect(verdicts).toEqual([])
    expect(accountMeta.at(-1)).toMatchObject({ syncStatus: 'idle' })
    senderHeaders = new Map([['1', 'Authentication-Results: mx.google.com; dmarc=pass header.from=example.org']])
    await checkMail({ accountId: 'g1' })
    expect(verdicts).toEqual([{ id: 'a', verified: true }])
    senderHeaders = new Map([['1', 'Authentication-Results: spf=none; dmarc=pass header.from=example.org'], ['2', '']])
    await checkMail({ accountId: 'ms' })
    expect(verdicts.slice(1)).toEqual([{ id: 'a', verified: true }, { id: 'b', verified: false }])
  })
})

describe('a large Microsoft inbox on a new account', () => {
  it('comes in over several checks without announcing old mail', async () => {
    const microsoft: Row = { id: 'ms', provider: 'microsoft', name: 'O', email: 'me@example.com', isEnabled: true, lastSyncAt: null }
    accounts = [microsoft]
    const pass = async (id: string, caughtUp: boolean) => {
      graphResult = { deltaLink: `link-${id}`, caughtUp, deltaExpired: false, messages: [message(id, id, 1000)], removedRemoteIds: [], flagUpdates: [] }
      await checkMail({ accountId: 'ms' })
      const saved = accountMeta.filter((m) => m.graphDeltaLinksJson).pop()
      Object.assign(microsoft, { lastSyncAt: 1, graphDeltaLinksJson: saved?.graphDeltaLinksJson })
    }
    await pass('a', false)
    await pass('b', false)
    await pass('c', true)
    expect(notifications).toEqual([])
    await pass('d', true)
    expect(notifications.map((n) => n.threadId)).toEqual(['ms::d'])
  })
})
