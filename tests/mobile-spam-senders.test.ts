import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'os'
import type { SenderRule } from '../packages/shared/src/sender-rules'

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
  syncImapAccount: vi.fn(),
  showMailNotification: vi.fn(async () => true)
}))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => native)
vi.mock('../apps/mobile/src/data/attachmentFiles', () => ({ discardPickedFiles: vi.fn(), sweepPickedFiles: vi.fn() }))
vi.mock('../apps/mobile/src/sync/oauthClients', () => ({ getValidOAuthAccessToken: async () => 'test-access-token' }))
vi.mock('../apps/mobile/src/sync/calendarSync', () => ({}))
const desktop = vi.hoisted(() => ({
  moveCompanionThreads: vi.fn(async () => ({ pending: false })),
  companionSenderRules: vi.fn(),
  syncCompanionAccount: vi.fn(async () => ({ unchanged: true }))
}))
vi.mock('../apps/mobile/src/sync/companionClient', () => desktop)

const db = await import('../apps/mobile/src/db/mobileDatabase')
const { flushAccountQueue, syncSingleAccount } = await import('../apps/mobile/src/sync/syncCoordinator')
const { getSenderRules, removeSenderRule, shareSenderRules } = await import('../apps/mobile/src/sync/senderRules')
const { useMobileStore } = await import('../apps/mobile/src/store/useMobileStore')

const T0 = Date.UTC(2026, 11, 1)
const SPECIAL = { inbox: 'INBOX', junk: 'Junk', trash: 'Trash' }
const requests: { method: string; path: string; body?: unknown }[] = []
let graphInbox: { id: string; from: string; headers: string; name: string }[] = []
let graphJunk: { id: string; from: string; headers: string }[] = []
let refuses: (path: string) => number | undefined = () => undefined

function store(accountId: string, name: string, from: string, folderRole = 'inbox', verified: boolean | undefined = true): string {
  const threadId = `${accountId}::${name}`
  const common = { accountId, subject: name, snippet: '', isRead: false, isStarred: false, isReplied: false, folderRole }
  db.upsertSyncedThreadsAndMessages(
    [{ ...common, id: threadId, latestFromName: 'Pat', latestFromEmail: from, lastMessageAt: T0, messageCount: 1, hasAttachments: false, category: 'people', trackersBlocked: 0 }] as never,
    [{ ...common, id: `${accountId}|INBOX|7|5`, threadId, remoteUid: 5, remoteId: name, remoteFolder: 'INBOX', messageIdHeader: `<${name}@mail.example>`, fromName: 'Pat', fromEmail: from, toLabel: '', bodyText: 'x', bodyHtml: '', attachmentsJson: '[]', sentAt: T0, isSelf: false, senderVerified: verified }] as never
  )
  return threadId
}

const account = (id: string) => db.listAccounts().find((a) => a.id === id)!
const roleOf = (threadId: string) =>
  (raw.prepare('SELECT folder_role AS r FROM threads WHERE id = ?').get(threadId) as { r: string } | undefined)?.r
const state = () => useMobileStore.getState()
/** The time for Undo is over, and what was held back goes out. */
const sent = async (accountId: string) => {
  raw.exec('UPDATE offline_queue SET send_after = 0;')
  return flushAccountQueue(accountId)
}
const reload = () => useMobileStore.setState({ threads: db.loadThreadsForUi(db.listAccounts()) })

/** What the native engine finds on the server: new messages, each in its folder. */
function serverHas(messages: { uid: number; name: string; from: string; folder: 'inbox' | 'junk'; passes: boolean; at?: number; inReplyTo?: string }[]): void {
  const pathOf = { inbox: 'INBOX', junk: 'Junk' }
  const uids = (folder: string) => messages.filter((m) => m.folder === folder).map((m) => m.uid)
  native.syncImapAccount.mockResolvedValue({
    ok: true,
    specialFolders: SPECIAL,
    folderStates: {
      INBOX: { role: 'inbox', uidValidity: 7, lastUid: 99, messageCount: 1, presentUids: uids('inbox') },
      Junk: { role: 'junk', uidValidity: 8, lastUid: 99, messageCount: 1, presentUids: uids('junk') }
    },
    messages: messages.map((m) => ({
      uid: m.uid,
      folderRole: m.folder,
      folderPath: pathOf[m.folder],
      messageId: `<${m.name}@mail.example>`,
      inReplyTo: m.inReplyTo,
      subject: m.name,
      fromName: 'Pat',
      fromEmail: m.from,
      to: [],
      snippet: '',
      bodyText: 'x',
      bodyHtml: '',
      attachments: [],
      sentAt: m.at ?? Date.now() + 1000,
      isSelf: false,
      isRead: false,
      isStarred: false,
      isReplied: false,
      senderCheckHeaders: `Authentication-Results: mx.host.example; dmarc=${m.passes ? 'pass' : 'fail'} header.from=${m.from.split('@')[1]}\r\nReceived: from x`
    })),
    flagUpdates: [],
    inboxUids: uids('inbox'),
    inboxTruncated: false
  })
}

const graphMessage = (m: { id: string; from: string; headers: string }, name: string) => ({
  id: m.id,
  conversationId: 'talk',
  internetMessageId: `<${name}@mail.example>`,
  from: { emailAddress: { address: m.from } },
  receivedDateTime: new Date(Date.now() + 1000).toISOString(),
  internetMessageHeaders: [{ name: 'Authentication-Results', value: m.headers }]
})

beforeEach(async () => {
  await db.openMobileDb()
  for (const table of ['offline_queue', 'mutation_guards', 'messages', 'threads', 'accounts', 'kv_settings']) raw.exec(`DELETE FROM ${table};`)
  for (const [id, provider] of [['g', 'gmail'], ['m', 'microsoft'], ['i', 'imap'], ['c', 'companion']]) {
    raw
      .prepare(
        "INSERT INTO accounts (id, provider, name, email, color, icon, is_enabled, imap_host, username, last_sync_at, special_folders_json) VALUES (?, ?, ?, ?, '#000', 'mail', 1, 'mail.example.com', ?, 1, ?)"
      )
      .run(id, provider, id, `me@${id}.example`, id, JSON.stringify(SPECIAL))
  }
  // The server that checks senders for the IMAP account is known
  db.setKvSetting('imapAuthServers:i:mail.example.com', JSON.stringify({ server: 'host.example', seen: [['k', ['host.example', 20000, true]]] }))
  vi.clearAllMocks()
  desktop.companionSenderRules.mockResolvedValue([])
  requests.length = 0
  graphJunk = []
  graphInbox = []
  refuses = () => undefined
  vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
    const path = String(url).replace(/^.*?\/me(?=\/)/, '')
    requests.push({ method: init?.method ?? 'GET', path, body: init?.body ? JSON.parse(String(init.body)) : undefined })
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 })
    const refused = refuses(path)
    if (refused) return new Response('{}', { status: refused })
    if (path.startsWith('/mailFolders/junkemail/messages')) return json({ value: graphJunk.map((m) => ({ id: m.id })) })
    if (path.startsWith('/mailFolders/inbox/messages/delta')) return json({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/next' })
    if (path === '/next') return json({ value: graphInbox.map((m) => graphMessage(m, m.name)), '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/next' })
    const junked = graphJunk.find((m) => path.startsWith(`/messages/${m.id}?`))
    if (junked) {
      return json(graphMessage(junked, junked.id))
    }
    if (path.endsWith('/reportMessage')) return new Response('{}', { status: 501 })
    return json({})
  })
  useMobileStore.setState({ initialized: true, isDemoMode: false, toast: null, accounts: db.listAccounts(), threads: [] })
})

describe('Spam and Not spam on the phone', () => {
  it('moves the mail, decides about the sender, and undoes both', () => {
    const id = store('g', 'deal', 'a@news.shop.example')
    reload()
    state().markSpam([id], true)
    expect(roleOf(id)).toBe('junk')
    expect(getSenderRules()).toMatchObject([{ sender: 'shop.example', action: 'block' }])
    expect(state().toast?.message).toBe('Moved conversation to Junk. New mail from shop.example goes there too.')
    state().triggerUndo()
    expect(roleOf(id)).toBe('inbox')
    expect(getSenderRules()).toEqual([])
    expect(raw.prepare('SELECT COUNT(*) AS n FROM offline_queue').get()).toEqual({ n: 0 })
  })

  it('tells Gmail with its Spam label', async () => {
    const id = store('g', 'deal', 'a@shop.example')
    reload()
    state().markSpam([id], true)
    expect(await sent('g')).toEqual({ flushed: 1, errors: [] })
    state().markSpam([id], false)
    await sent('g')
    expect(requests).toMatchObject([
      { path: expect.stringMatching(/\/messages\/deal\/modify$/), body: { addLabelIds: ['SPAM'], removeLabelIds: ['INBOX'] } },
      { path: expect.stringMatching(/\/messages\/deal\/modify$/), body: { addLabelIds: ['INBOX'], removeLabelIds: ['SPAM'] } }
    ])
  })

  it('reports to Microsoft and moves the mail even when the report is not taken', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const id = store('m', 'deal', 'a@shop.example')
    reload()
    state().markSpam([id], true)
    expect(await sent('m')).toEqual({ flushed: 1, errors: [] })
    expect(requests.map((r) => r.path)).toEqual(['/messages/deal/reportMessage', '/messages/deal/move'])
    expect(requests[1].body).toEqual({ destinationId: 'junkemail' })
    warn.mockRestore()
  })

  it('moves IMAP mail into the Junk folder', async () => {
    const id = store('i', 'deal', 'a@shop.example')
    reload()
    state().markSpam([id], true)
    expect(await sent('i')).toEqual({ flushed: 1, errors: [] })
    expect(native.applyImapMutations).toHaveBeenCalledWith(expect.anything(), 'archive', 'INBOX', [5], 'Junk')
  })

  it('leaves the decision to the desktop for an account that syncs through it', async () => {
    const id = store('c', 'deal', 'a@shop.example')
    reload()
    state().markSpam([id], true)
    expect(getSenderRules()).toEqual([])
    expect(state().toast?.message).toContain('shop.example')
    await sent('c')
    expect(desktop.moveCompanionThreads).toHaveBeenCalledWith(
      expect.objectContaining({ desktopThreadIds: ['deal'], folderRole: 'junk', spam: true })
    )
  })
})

describe('a conversation in several folders on the phone', () => {
  it('moves what it is shown by, and blocks who wrote that', () => {
    const id = store('g', 'binned', 'a@shop.example', 'trash')
    const other = (name: string, from: string, folderRole: string, sentAt: number) =>
      raw
        .prepare(
          `INSERT INTO messages (id, thread_id, account_id, remote_uid, remote_id, remote_folder, from_name, from_email, to_label, subject, snippet, body_text, body_html, attachments_json, sent_at, folder_role, sender_verified)
           VALUES (?, ?, 'g', 0, ?, '', '', ?, '', '', '', '', '', '[]', ?, ?, 1)`
        )
        .run(`g|${name}`, id, name, from, sentAt, folderRole)
    other('filed', 'b@other.example', 'archive', T0 + 5)
    reload()
    state().markSpam([id], true)
    const payload = JSON.parse((raw.prepare('SELECT payload_json AS p FROM offline_queue').get() as { p: string }).p)
    expect(payload.targets.map((t: { remoteId: string }) => t.remoteId)).toEqual(['binned'])
    expect(raw.prepare("SELECT folder_role FROM messages WHERE id = 'g|filed'").get()).toEqual({ folder_role: 'archive' })
    expect(getSenderRules().map((r) => r.sender)).toEqual(['shop.example'])
  })

  it('touches no message and no sender when none is in the folder it is shown in', () => {
    const id = store('g', 'filed', 'a@shop.example', 'archive')
    raw.prepare("UPDATE threads SET folder_role = 'custom', folder_name = 'Projects' WHERE id = ?").run(id)
    reload()
    state().markSpam([id], true)
    const payload = JSON.parse((raw.prepare('SELECT payload_json AS p FROM offline_queue').get() as { p: string }).p)
    expect(payload.targets).toEqual([])
    expect(raw.prepare('SELECT folder_role FROM messages WHERE thread_id = ?').get(id)).toEqual({ folder_role: 'archive' })
    expect(getSenderRules()).toEqual([])
  })
})

describe('when something goes wrong', () => {
  it('does not send a move that can still be undone, whoever syncs', async () => {
    const id = store('i', 'deal', 'a@shop.example')
    reload()
    serverHas([])
    state().markSpam([id], true)
    await syncSingleAccount(account('i'))
    expect(native.applyImapMutations).not.toHaveBeenCalled()
    state().triggerUndo()
    expect(roleOf(id)).toBe('inbox')
    // Once the time is over it goes out at once
    state().markSpam([id], true)
    state().dismissToast()
    await vi.waitFor(() => expect(native.applyImapMutations).toHaveBeenCalledOnce())
  })

  it('keeps mail on the phone that Microsoft refused to move', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const id = store('m', 'deal', 'a@shop.example')
    reload()
    state().markSpam([id], true)
    refuses = (path) => (path.endsWith('/move') ? 400 : undefined)
    expect((await sent('m')).errors).toHaveLength(1)
    await syncSingleAccount(account('m'))
    expect(roleOf(id)).toBeDefined()
    warn.mockRestore()
  })

  it('goes on after a try that stopped halfway', async () => {
    const id = store('m', 'deal', 'a@shop.example')
    db.enqueueThreadMove({ accountId: 'm', threadId: id, targetRole: 'junk' })
    refuses = (path) => (path.endsWith('/move') ? 404 : undefined)
    expect(await sent('m')).toEqual({ flushed: 1, errors: [] })
  })
})

describe('mail that arrives on the phone', () => {
  const rules = (list: SenderRule[]) => db.setKvSetting('senderRules', JSON.stringify(list))
  const announced = () => native.showMailNotification.mock.calls.map((c) => (c as unknown as [{ threadId: string }])[0].threadId)

  it('goes to Junk without a notification when its sender is blocked', async () => {
    rules([{ sender: 'shop.example', action: 'block', since: T0 }])
    serverHas([
      { uid: 11, name: 'spam', from: 'x@shop.example', folder: 'inbox', passes: true },
      { uid: 12, name: 'hello', from: 'pat@home.example', folder: 'inbox', passes: true }
    ])
    await syncSingleAccount(account('i'))
    expect(roleOf('i::<spam@mail.example>')).toBe('junk')
    expect(announced()).toEqual(['i::<hello@mail.example>'])
    expect(native.applyImapMutations).toHaveBeenCalledWith(expect.anything(), 'archive', 'INBOX', [11], 'Junk')
  })

  it('comes back from Junk, and is announced, when its sender is allowed and proven', async () => {
    rules([{ sender: 'shop.example', action: 'allow', since: T0 }])
    serverHas([
      { uid: 21, name: 'order', from: 'x@shop.example', folder: 'junk', passes: true },
      { uid: 22, name: 'forged', from: 'x@shop.example', folder: 'junk', passes: false }
    ])
    await syncSingleAccount(account('i'))
    expect(announced()).toEqual(['i::junk|i|Junk|8|21'])
    expect(roleOf('i::junk|i|Junk|8|21')).toBe('inbox')
    expect(roleOf('i::junk|i|Junk|8|22')).toBe('junk')
    expect(native.applyImapMutations).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'archive', 'Junk', [21], 'INBOX')
  })

  it('does not let junk join a conversation the person keeps', async () => {
    const kept = store('i', 'talk', 'friend@home.example', 'archive')
    serverHas([{ uid: 31, name: 'reply', from: 'x@spam.example', folder: 'junk', passes: false, inReplyTo: '<talk@mail.example>' }])
    await syncSingleAccount(account('i'))
    expect(roleOf(kept)).toBe('archive')
    expect(roleOf('i::junk|i|Junk|8|31')).toBe('junk')
  })

  it('shows mail moved to Junk once when it is found there', async () => {
    const id = store('i', 'deal', 'a@shop.example')
    reload()
    state().markSpam([id], true)
    await sent('i')
    serverHas([{ uid: 41, name: 'deal', from: 'a@shop.example', folder: 'junk', passes: true, at: T0 }])
    await syncSingleAccount(account('i'))
    expect(raw.prepare("SELECT id, folder_role FROM messages WHERE account_id = 'i'").all()).toEqual([{ id: 'i|Junk|8|41', folder_role: 'junk' }])
    expect(roleOf(id)).toBe('junk')
  })

  it('keeps mail whose Message-ID somebody else used', async () => {
    const id = store('i', 'deal', 'a@shop.example')
    reload()
    state().markSpam([id], true)
    await sent('i')
    serverHas([{ uid: 42, name: 'deal', from: 'x@other.example', folder: 'junk', passes: false }])
    await syncSingleAccount(account('i'))
    expect(roleOf(id)).toBe('junk')
    expect(raw.prepare("SELECT COUNT(*) AS n FROM messages WHERE account_id = 'i'").get()).toEqual({ n: 2 })
  })

  it('forgets an account’s sorted mail with the account', async () => {
    rules([{ sender: 'shop.example', action: 'block', since: T0 }])
    serverHas([{ uid: 11, name: 'spam', from: 'x@shop.example', folder: 'inbox', passes: true }])
    await syncSingleAccount(account('i'))
    expect(db.getKvSetting('senderJudged:i')).toContain('spam@mail.example')
    db.deleteAccountById('i')
    expect(db.getKvSetting('senderJudged:i')).toBeNull()
  })

  it('reads Junk of a Microsoft account, and drops what left it', async () => {
    graphJunk = [{ id: 'j1', from: 'x@shop.example', headers: 'spf=pass smtp.mailfrom=shop.example; dmarc=pass header.from=shop.example' }]
    await syncSingleAccount(account('m'))
    expect(roleOf('m::junk-j1')).toBe('junk')
    const asked = requests.length
    await syncSingleAccount(account('m'))
    expect(requests.slice(asked).some((r) => r.path.startsWith('/messages/j1'))).toBe(false)
    graphJunk = []
    await syncSingleAccount(account('m'))
    expect(roleOf('m::junk-j1')).toBeUndefined()
  })
})

describe('a Microsoft message taken out of Junk', () => {
  it('is shown and announced once, although it comes back as a new one', async () => {
    db.setKvSetting('senderRules', JSON.stringify([{ sender: 'shop.example', action: 'allow', since: T0 }]))
    const proven = { from: 'x@shop.example', headers: 'dmarc=pass header.from=shop.example' }
    graphJunk = [{ id: 'j1', ...proven }]
    await syncSingleAccount(account('m'))
    expect(requests.at(-1)).toMatchObject({ path: '/messages/j1/move', body: { destinationId: 'inbox' } })
    expect(roleOf('m::junk-j1')).toBe('inbox')
    graphJunk = []
    graphInbox = [{ id: 'new-id', name: 'j1', ...proven }]
    await syncSingleAccount(account('m'))
    expect(raw.prepare("SELECT remote_id FROM messages WHERE account_id = 'm'").all()).toEqual([{ remote_id: 'new-id' }])
    expect(roleOf('m::junk-j1')).toBeUndefined()
    expect(native.showMailNotification).toHaveBeenCalledOnce()
  })
})

describe('the list shared with the desktop', () => {
  it('tells it what was decided here once, and takes its list', async () => {
    const id = store('g', 'deal', 'a@shop.example')
    reload()
    state().markSpam([id], true)
    const mine = getSenderRules()[0]
    const theirs: SenderRule = { sender: 'other.example', action: 'allow', since: 5 }
    desktop.companionSenderRules.mockResolvedValue([mine, theirs])
    await shareSenderRules(account('c'))
    expect(desktop.companionSenderRules).toHaveBeenLastCalledWith(expect.anything(), { added: [mine], removed: [] })
    expect(getSenderRules()).toEqual([mine, theirs])

    await shareSenderRules(account('c'))
    expect(desktop.companionSenderRules).toHaveBeenLastCalledWith(expect.anything(), undefined)

    removeSenderRule('other.example')
    desktop.companionSenderRules.mockResolvedValue([mine])
    await shareSenderRules(account('c'))
    expect(desktop.companionSenderRules).toHaveBeenLastCalledWith(expect.anything(), { added: [], removed: ['other.example'] })
    expect(getSenderRules()).toEqual([mine])
  })

  it('keeps what was decided while the desktop was away', async () => {
    const id = store('g', 'deal', 'a@shop.example')
    reload()
    state().markSpam([id], true)
    const mine = getSenderRules()[0]
    desktop.companionSenderRules.mockRejectedValueOnce(new Error('offline'))
    await expect(shareSenderRules(account('c'))).rejects.toThrow('offline')
    await shareSenderRules(account('c'))
    expect(desktop.companionSenderRules).toHaveBeenLastCalledWith(expect.anything(), { added: [mine], removed: [] })
  })
})
