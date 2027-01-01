import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'os'

// Minimal SQLite adapter matching expo-sqlite's sync API over Node's built-in node:sqlite
class FakeExpoSqliteDb {
  private readonly raw = new DatabaseSync(':memory:')
  execSync(sql: string): void {
    this.raw.exec(sql)
  }
  runSync(sql: string, params?: unknown[]): { changes: number; lastInsertRowId: number } {
    const res = this.raw.prepare(sql).run(...((params ?? []) as never[]))
    return { changes: Number(res.changes), lastInsertRowId: Number(res.lastInsertRowid) }
  }
  getFirstSync<T>(sql: string, params?: unknown[]): T | null {
    return (this.raw.prepare(sql).get(...((params ?? []) as never[])) as T | undefined) ?? null
  }
  getAllSync<T>(sql: string, params?: unknown[]): T[] {
    return this.raw.prepare(sql).all(...((params ?? []) as never[])) as T[]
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
}

const vault = new Map<string, string>()

vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => new Uint8Array(n).fill(0xab)
}))
vi.mock('expo-sqlite', () => ({
  defaultDatabaseDirectory: tmpdir(),
  openDatabaseSync: () => new FakeExpoSqliteDb(),
  deleteDatabaseSync: () => undefined
}))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  getSecret: async (k: string) => vault.get(k) ?? null,
  setSecret: async (k: string, v: string) => {
    vault.set(k, v)
    return true
  }
}))

const mobileDb = await import('../apps/mobile/src/db/mobileDatabase')
const logic = await import('../apps/mobile/src/data/folderLogic')
type StoredMessageRecord = import('../apps/mobile/src/db/mobileDatabase').StoredMessageRecord
type StoredThreadRecord = import('../apps/mobile/src/db/mobileDatabase').StoredThreadRecord
type MobileFolder = import('../apps/mobile/src/data/demoData').MobileFolder

const NOW = Date.now()

function threadRecord(id: string, accountId: string, folderRole: StoredThreadRecord['folderRole']): StoredThreadRecord {
  return {
    id,
    accountId,
    subject: `Subject ${id}`,
    snippet: 'Snippet',
    latestFromName: 'Pat',
    latestFromEmail: 'pat@example.com',
    lastMessageAt: NOW - 60_000,
    messageCount: 1,
    isRead: true,
    isStarred: false,
    isReplied: false,
    hasAttachments: false,
    category: 'people',
    folderRole,
    trackersBlocked: 0
  }
}

function messageRecord(
  id: string,
  threadId: string,
  accountId: string,
  folderRole: NonNullable<StoredMessageRecord['folderRole']>,
  extra: Partial<StoredMessageRecord> = {}
): StoredMessageRecord {
  return {
    id,
    threadId,
    accountId,
    remoteUid: 0,
    remoteId: threadId.split('::')[1] ?? threadId,
    remoteFolder: folderRole,
    folderRole,
    messageIdHeader: `<${id}@example.com>`,
    fromName: 'Pat',
    fromEmail: 'pat@example.com',
    toLabel: 'to you',
    subject: 'Subject',
    snippet: 'Snippet',
    bodyText: `Body ${id}`,
    bodyHtml: '',
    attachmentsJson: '[]',
    sentAt: NOW - 60_000,
    isSelf: folderRole === 'sent',
    isRead: true,
    isStarred: false,
    isReplied: false,
    ...extra
  }
}

function folder(accountId: string, name: string, extra: Partial<MobileFolder> = {}): MobileFolder {
  const slash = name.lastIndexOf('/')
  return {
    id: `${accountId}|${name}`,
    accountId,
    remoteId: name,
    name,
    path: name,
    role: 'custom',
    parentPath: slash >= 0 ? name.slice(0, slash) : null,
    delimiter: '/',
    unreadCount: 0,
    totalCount: 0,
    color: null,
    sortOrder: 0,
    isPinned: false,
    ...extra
  }
}

function row<T>(sql: string, params: unknown[] = []): T | null {
  return mobileDb.getMobileDb().getFirstSync<T>(sql, params)
}

beforeEach(async () => {
  await mobileDb.openMobileDb()
  mobileDb
    .getMobileDb()
    .execSync(
      'DELETE FROM folders; DELETE FROM drafts; DELETE FROM mutation_guards; DELETE FROM offline_queue; DELETE FROM messages; DELETE FROM threads; DELETE FROM accounts;'
    )
  for (const id of ['acc-1', 'acc-2']) {
    mobileDb.upsertAccount({
      id,
      provider: 'companion',
      name: id === 'acc-1' ? 'Work' : 'Home',
      email: `${id}@example.com`,
      color: '#3B82F6',
      icon: 'briefcase',
      signatureHtml: '',
      isEnabled: true,
      calendarEnabled: true,
      syncStatus: 'idle'
    })
  }
})

describe('mobile DB: custom folders and per-message folder details', () => {
  it('stores an account folder list, replaces it as a whole and reports whether it changed', () => {
    expect(mobileDb.replaceFoldersForAccount('acc-1', [folder('acc-1', 'Receipts'), folder('acc-1', 'Travel')])).toBe(true)
    mobileDb.replaceFoldersForAccount('acc-2', [folder('acc-2', 'Family')])
    expect(mobileDb.listFolders('acc-1').map((f) => f.name)).toEqual(['Receipts', 'Travel'])
    expect(mobileDb.replaceFoldersForAccount('acc-1', [folder('acc-1', 'Receipts'), folder('acc-1', 'Travel')])).toBe(false)

    // A folder the source no longer lists is dropped; another account's folders are untouched
    expect(mobileDb.replaceFoldersForAccount('acc-1', [folder('acc-1', 'Travel', { isPinned: true })])).toBe(true)
    expect(mobileDb.listFolders().map((f) => `${f.accountId}:${f.name}:${f.isPinned}`)).toEqual([
      'acc-1:Travel:true',
      'acc-2:Family:false'
    ])
  })

  it('removes an account together with its folders', () => {
    mobileDb.replaceFoldersForAccount('acc-1', [folder('acc-1', 'Receipts')])
    mobileDb.deleteAccountById('acc-1')
    expect(mobileDb.listFolders()).toEqual([])
  })

  it('keeps the folder and labels of each message and files the conversation by its custom folder', () => {
    mobileDb.upsertSyncedThreadsAndMessages(
      [{ ...threadRecord('acc-1::t1', 'acc-1', 'custom'), labelsJson: '["Receipts","Tax"]' }],
      [
        messageRecord('acc-1|m1', 'acc-1::t1', 'acc-1', 'custom', { folderName: 'Receipts', labelsJson: '["Receipts"]' }),
        messageRecord('acc-1|m2', 'acc-1::t1', 'acc-1', 'sent', { folderName: '', labelsJson: '[]', sentAt: NOW - 30_000 }),
        messageRecord('acc-1|m3', 'acc-1::t1', 'acc-1', 'archive', { folderName: '', labelsJson: '[]', sentAt: NOW - 10_000 })
      ]
    )
    // A filed conversation stays in its folder although its newest message is elsewhere
    expect(row('SELECT folder_role, folder_name, labels_json FROM threads WHERE id = ?;', ['acc-1::t1'])).toEqual({
      folder_role: 'custom',
      folder_name: 'Receipts',
      labels_json: '["Receipts","Tax"]'
    })
    const messages = mobileDb.loadThreadMessages('acc-1::t1')
    // Written into the "On ... wrote:" line of a reply, so a time on every day
    expect(messages.map((m) => m.timeLabel).join()).not.toMatch(/yesterday/i)
    expect(messages[0].timeLabel).toMatch(/\d:\d\d/)
    expect(messages.map((m) => [m.folderRole, m.folderName, m.labels])).toEqual([
      ['custom', 'Receipts', ['Receipts']],
      ['sent', undefined, []],
      ['archive', undefined, []]
    ])

    const [ui] = mobileDb.loadThreadsForUi(mobileDb.listAccounts())
    expect(ui).toMatchObject({ folderRole: 'custom', folderName: 'Receipts', labels: ['Receipts', 'Tax'], customFolders: ['Receipts'] })
  })

  it('drops the folder name when a later sync finds the message somewhere else', () => {
    mobileDb.upsertSyncedThreadsAndMessages(
      [threadRecord('acc-1::t1', 'acc-1', 'custom')],
      [messageRecord('acc-1|m1', 'acc-1::t1', 'acc-1', 'custom', { folderName: 'Receipts', labelsJson: '[]' })]
    )
    mobileDb.upsertSyncedThreadsAndMessages(
      [threadRecord('acc-1::t1', 'acc-1', 'inbox')],
      [messageRecord('acc-1|m1', 'acc-1::t1', 'acc-1', 'inbox', { folderName: '', labelsJson: '[]', bodyOmitted: true })]
    )
    expect(row('SELECT folder_role, folder_name FROM messages WHERE id = ?;', ['acc-1|m1'])).toEqual({
      folder_role: 'inbox',
      folder_name: null
    })
    expect(row('SELECT folder_role, folder_name FROM threads WHERE id = ?;', ['acc-1::t1'])).toEqual({
      folder_role: 'inbox',
      folder_name: null
    })
  })

  it('leaves stored folder names and labels alone for a source that does not sync them', () => {
    mobileDb.upsertSyncedThreadsAndMessages(
      [{ ...threadRecord('acc-1::t1', 'acc-1', 'custom'), labelsJson: '["Tax"]' }],
      [messageRecord('acc-1|m1', 'acc-1::t1', 'acc-1', 'custom', { folderName: 'Receipts', labelsJson: '["Tax"]' })]
    )
    mobileDb.upsertSyncedThreadsAndMessages(
      [threadRecord('acc-1::t1', 'acc-1', 'custom')],
      [messageRecord('acc-1|m1', 'acc-1::t1', 'acc-1', 'custom', { isRead: false })]
    )
    expect(row('SELECT folder_name, labels_json FROM messages WHERE id = ?;', ['acc-1|m1'])).toEqual({
      folder_name: 'Receipts',
      labels_json: '["Tax"]'
    })
    expect(row('SELECT labels_json FROM threads WHERE id = ?;', ['acc-1::t1'])).toEqual({ labels_json: '["Tax"]' })
  })

  it('does not count a filed conversation under a built-in folder, but does under All Mail', () => {
    mobileDb.upsertSyncedThreadsAndMessages(
      [threadRecord('acc-1::t1', 'acc-1', 'custom'), threadRecord('acc-1::t2', 'acc-1', 'inbox')],
      [
        messageRecord('acc-1|m1', 'acc-1::t1', 'acc-1', 'custom', { folderName: 'Receipts', labelsJson: '[]' }),
        messageRecord('acc-1|m2', 'acc-1::t2', 'acc-1', 'inbox')
      ]
    )
    expect(mobileDb.loadFolderCounts()).toMatchObject({ inbox: 1, archive: 0, all: 2 })
  })

  it('loads the whole open folder, including a conversation that only carries its label', () => {
    mobileDb.upsertSyncedThreadsAndMessages(
      [
        { ...threadRecord('acc-1::labelled', 'acc-1', 'archive'), labelsJson: '["Tax 100%"]' },
        { ...threadRecord('acc-1::binned', 'acc-1', 'trash'), labelsJson: '["Tax 100%"]' },
        { ...threadRecord('acc-1::other', 'acc-1', 'archive'), labelsJson: '["Tax 1000"]' }
      ],
      [
        messageRecord('acc-1|a', 'acc-1::labelled', 'acc-1', 'archive', { folderName: '', labelsJson: '["Tax 100%"]' }),
        messageRecord('acc-1|b', 'acc-1::binned', 'acc-1', 'trash', { folderName: '', labelsJson: '["Tax 100%"]' }),
        messageRecord('acc-1|c', 'acc-1::other', 'acc-1', 'archive', { folderName: '', labelsJson: '["Tax 1000"]' })
      ]
    )
    // Push every stored thread out of the default 200 non-inbox rows, so only the open folder brings them in
    mobileDb.getMobileDb().execSync('UPDATE threads SET last_message_at = 1;')
    const filler: StoredThreadRecord[] = []
    const fillerMsgs: StoredMessageRecord[] = []
    for (let i = 0; i < 205; i++) {
      filler.push(threadRecord(`acc-2::f${i}`, 'acc-2', 'archive'))
      fillerMsgs.push(messageRecord(`acc-2|f${i}`, `acc-2::f${i}`, 'acc-2', 'archive'))
    }
    mobileDb.upsertSyncedThreadsAndMessages(filler, fillerMsgs)
    mobileDb.getMobileDb().execSync(
      "UPDATE messages SET sent_at = 1 WHERE account_id = 'acc-1'; UPDATE threads SET last_message_at = 1 WHERE account_id = 'acc-1';"
    )

    const accounts = mobileDb.listAccounts()
    const plain = mobileDb.loadThreadsForUi(accounts).map((t) => t.id)
    expect(plain).not.toContain('acc-1::labelled')

    const open = { accountId: 'acc-1', name: 'Tax 100%' }
    const withFolder = mobileDb.loadThreadsForUi(accounts, { openFolder: open })
    const inFolder = withFolder.filter((t) => logic.threadIsInFolder(t, open)).map((t) => t.id)
    // The label matches exactly ("%" is not a wildcard), and a label's list leaves Trash out
    expect(inFolder).toEqual(['acc-1::labelled'])
  })
})

describe('mobile DB: moving a conversation to a folder', () => {
  beforeEach(() => {
    mobileDb.upsertSyncedThreadsAndMessages(
      [threadRecord('acc-1::desk-7', 'acc-1', 'inbox')],
      [
        messageRecord('acc-1|m1', 'acc-1::desk-7', 'acc-1', 'inbox', { folderName: '', labelsJson: '[]' }),
        messageRecord('acc-1|m2', 'acc-1::desk-7', 'acc-1', 'sent', { folderName: '', labelsJson: '[]', sentAt: NOW - 30_000 })
      ]
    )
  })

  it('files the conversation at once, queues the move and leaves the sent copy in Sent', () => {
    const { queueId } = mobileDb.enqueueThreadMove({
      accountId: 'acc-1',
      threadId: 'acc-1::desk-7',
      targetRole: 'custom',
      targetFolderName: 'Receipts'
    })
    expect(row('SELECT folder_role, folder_name FROM threads WHERE id = ?;', ['acc-1::desk-7'])).toEqual({
      folder_role: 'custom',
      folder_name: 'Receipts'
    })
    expect(
      mobileDb.getMobileDb().getAllSync('SELECT id, folder_role, folder_name FROM messages ORDER BY id;')
    ).toEqual([
      { id: 'acc-1|m1', folder_role: 'custom', folder_name: 'Receipts' },
      { id: 'acc-1|m2', folder_role: 'sent', folder_name: null }
    ])

    const [queued] = mobileDb.listPendingQueueForAccount('acc-1')
    expect(queued).toMatchObject({ id: queueId, action: 'move', entityId: 'acc-1::desk-7' })
    expect(JSON.parse(queued.payloadJson)).toMatchObject({
      threadId: 'acc-1::desk-7',
      targetRole: 'custom',
      targetFolderName: 'Receipts',
      targets: [{ remoteId: 'desk-7' }, { remoteId: 'desk-7' }]
    })
  })

  it('holds the move against a sync that still sees the old folder', () => {
    mobileDb.enqueueThreadMove({
      accountId: 'acc-1',
      threadId: 'acc-1::desk-7',
      targetRole: 'custom',
      targetFolderName: 'Receipts'
    })
    // The desktop has not applied the move yet and still reports the Inbox
    mobileDb.upsertSyncedThreadsAndMessages(
      [threadRecord('acc-1::desk-7', 'acc-1', 'inbox')],
      [messageRecord('acc-1|m1', 'acc-1::desk-7', 'acc-1', 'inbox', { folderName: '', labelsJson: '[]', bodyOmitted: true })]
    )
    expect(row('SELECT folder_role, folder_name FROM threads WHERE id = ?;', ['acc-1::desk-7'])).toEqual({
      folder_role: 'custom',
      folder_name: 'Receipts'
    })
  })

  it('puts every message back where it was on Undo', () => {
    const { queueId, snapshot } = mobileDb.enqueueThreadMove({
      accountId: 'acc-1',
      threadId: 'acc-1::desk-7',
      targetRole: 'trash'
    })
    expect(row('SELECT folder_role FROM threads WHERE id = ?;', ['acc-1::desk-7'])).toEqual({ folder_role: 'trash' })
    mobileDb.cancelQueuedMove(queueId, snapshot)
    expect(mobileDb.listPendingQueueForAccount('acc-1')).toEqual([])
    expect(mobileDb.getActiveMutationGuard('thread:acc-1::desk-7')).toBeNull()
    expect(
      mobileDb.getMobileDb().getAllSync('SELECT id, folder_role FROM messages ORDER BY id;')
    ).toEqual([
      { id: 'acc-1|m1', folder_role: 'inbox' },
      { id: 'acc-1|m2', folder_role: 'sent' }
    ])
    expect(row('SELECT folder_role, folder_name FROM threads WHERE id = ?;', ['acc-1::desk-7'])).toEqual({
      folder_role: 'inbox',
      folder_name: null
    })
  })

  it('refuses a custom move that names no folder', () => {
    expect(() =>
      mobileDb.enqueueThreadMove({ accountId: 'acc-1', threadId: 'acc-1::desk-7', targetRole: 'custom', targetFolderName: '  ' })
    ).toThrow()
    expect(mobileDb.listPendingQueueForAccount('acc-1')).toEqual([])
  })

  it('follows a folder rename, including folders inside it, and refiles mail when a folder is emptied', () => {
    mobileDb.upsertSyncedThreadsAndMessages(
      [threadRecord('acc-1::a', 'acc-1', 'custom'), threadRecord('acc-1::b', 'acc-1', 'custom'), threadRecord('acc-1::c', 'acc-1', 'custom')],
      [
        messageRecord('acc-1|a', 'acc-1::a', 'acc-1', 'custom', { folderName: 'Clients', labelsJson: '[]' }),
        messageRecord('acc-1|b', 'acc-1::b', 'acc-1', 'custom', { folderName: 'Clients/Northwind', labelsJson: '[]' }),
        messageRecord('acc-1|c', 'acc-1::c', 'acc-1', 'custom', { folderName: 'Clients Old', labelsJson: '[]' })
      ]
    )
    mobileDb.renameFolderLocally('acc-1', 'Clients', 'Customers')
    expect(
      mobileDb.getMobileDb().getAllSync("SELECT id, folder_name FROM threads WHERE folder_role = 'custom' ORDER BY id;")
    ).toEqual([
      { id: 'acc-1::a', folder_name: 'Customers' },
      { id: 'acc-1::b', folder_name: 'Customers/Northwind' },
      { id: 'acc-1::c', folder_name: 'Clients Old' }
    ])

    // The desktop now lists nothing in Customers: its mail goes to Archive here, other folders stay
    expect(mobileDb.reconcileFolderThreads('acc-1', 'Customers', new Set())).toBe(1)
    expect(row('SELECT folder_role, folder_name FROM threads WHERE id = ?;', ['acc-1::a'])).toEqual({
      folder_role: 'archive',
      folder_name: null
    })
    expect(row('SELECT folder_role FROM threads WHERE id = ?;', ['acc-1::b'])).toEqual({ folder_role: 'custom' })
    // A conversation the desktop still lists is kept
    expect(mobileDb.reconcileFolderThreads('acc-1', 'Customers/Northwind', new Set(['acc-1::b']))).toBe(0)
  })

  it('removes conversations that were moved into another account', () => {
    mobileDb.deleteThreadsLocally(['acc-1::desk-7'])
    expect(row('SELECT COUNT(*) AS n FROM threads;')).toEqual({ n: 0 })
    expect(row('SELECT COUNT(*) AS n FROM messages;')).toEqual({ n: 0 })
  })
})

describe('folder logic shared by the folder pane, picker and reader', () => {
  it('picks the pane layout from the window width', () => {
    expect(logic.layoutModeForWidth(360)).toBe('compact')
    expect(logic.layoutModeForWidth(699)).toBe('compact')
    expect(logic.layoutModeForWidth(700)).toBe('medium')
    expect(logic.layoutModeForWidth(1023)).toBe('medium')
    expect(logic.layoutModeForWidth(1024)).toBe('wide')
    expect(logic.layoutModeForWidth(1280)).toBe('wide')
  })

  it('decides which conversations a custom folder lists', () => {
    const open = { accountId: 'acc-1', name: 'Receipts' }
    const base = { accountId: 'acc-1', folderRole: 'inbox' as const, folderName: undefined, labels: [], customFolders: [] }
    expect(logic.threadIsInFolder({ ...base, folderRole: 'custom', folderName: 'receipts' }, open)).toBe(true)
    expect(logic.threadIsInFolder({ ...base, customFolders: ['Receipts'] }, open)).toBe(true)
    expect(logic.threadIsInFolder({ ...base, labels: ['Receipts'] }, open)).toBe(true)
    expect(logic.threadIsInFolder(base, open)).toBe(false)
    // Same name in another account is another folder
    expect(logic.threadIsInFolder({ ...base, accountId: 'acc-2', folderRole: 'custom', folderName: 'Receipts' }, open)).toBe(false)
    // A label's list leaves out Trash and Junk
    expect(logic.threadIsInFolder({ ...base, folderRole: 'trash', labels: ['Receipts'] }, open)).toBe(false)
    // Just archived on this device: gone from the folder at once
    expect(logic.threadIsInFolder({ ...base, folderRole: 'archive', customFolders: ['Receipts'] }, open)).toBe(false)
  })

  it('keeps filed conversations out of the built-in folders and in All Mail', () => {
    const filed = { folderRole: 'custom' as const, isStarred: true }
    expect(logic.threadMatchesView(filed, 'inbox')).toBe(false)
    expect(logic.threadMatchesView(filed, 'archive')).toBe(false)
    expect(logic.threadMatchesView(filed, 'all')).toBe(true)
    expect(logic.threadMatchesView(filed, 'starred')).toBe(true)
    expect(logic.threadMatchesView({ folderRole: 'trash', isStarred: true }, 'starred')).toBe(false)
  })

  it('labels a message that sits in another folder than the one being viewed, like the desktop reader', () => {
    const inInbox = { activeFolder: 'inbox' as const }
    expect(logic.messageFolderPill({ folderRole: 'custom', folderName: 'Receipts' }, 3, inInbox)).toMatchObject({
      role: 'custom',
      label: 'Receipts'
    })
    expect(logic.messageFolderPill({ folderRole: 'sent' }, 3, inInbox)?.label).toBe('Sent')
    expect(logic.messageFolderPill({ folderRole: 'junk' }, 3, inInbox, 'gmail')?.label).toBe('Spam')
    // Nothing for a message in the viewed folder, a draft, or a conversation of one message
    expect(logic.messageFolderPill({ folderRole: 'inbox' }, 3, inInbox)).toBeNull()
    expect(logic.messageFolderPill({ folderRole: 'drafts' }, 3, inInbox)).toBeNull()
    expect(logic.messageFolderPill({ folderRole: 'sent' }, 1, inInbox)).toBeNull()

    // Inside an open custom folder its own messages are unmarked and the rest are named
    const inReceipts = { activeFolder: 'inbox' as const, openFolderName: 'Receipts' }
    expect(logic.messageFolderPill({ folderRole: 'custom', folderName: 'Receipts' }, 2, inReceipts)).toBeNull()
    expect(logic.messageFolderPill({ folderRole: 'archive', labels: ['Receipts'] }, 2, inReceipts)).toBeNull()
    expect(logic.messageFolderPill({ folderRole: 'inbox' }, 2, inReceipts)?.label).toBe('Inbox')

    // All Mail, Starred and lists that span folders use the Inbox as the reference
    expect(logic.messageFolderPill({ folderRole: 'archive' }, 2, { activeFolder: 'all' })?.label).toBe('Archive')
    expect(logic.messageFolderPill({ folderRole: 'inbox' }, 2, { activeFolder: 'sent', searchActive: true })).toBeNull()
  })

  it('orders folders as a tree, names them by their last part and searches by every typed word', () => {
    const list = [
      folder('acc-1', 'Travel'),
      folder('acc-1', 'Clients/Northwind'),
      folder('acc-1', 'Clients'),
      folder('acc-2', 'Family'),
      folder('acc-1', 'INBOX', { role: 'inbox' })
    ]
    const tree = logic.customFoldersInTreeOrder(list, 'acc-1')
    expect(tree.map((f) => f.name)).toEqual(['Clients', 'Clients/Northwind', 'Travel'])
    expect(tree.map((f) => logic.folderLeafName(f))).toEqual(['Clients', 'Northwind', 'Travel'])
    expect(tree.map((f) => logic.folderDepth(f))).toEqual([0, 1, 0])
    expect(logic.filterFoldersByQuery(tree, 'north cli').map((f) => f.name)).toEqual(['Clients/Northwind'])
    expect(logic.filterFoldersByQuery(tree, '  ')).toHaveLength(3)
  })

  it('offers custom folders and Junk only where the desktop carries the move out', () => {
    expect(logic.accountHasCustomFolders({ provider: 'companion' })).toBe(true)
    expect(logic.accountHasCustomFolders({ provider: 'imap' })).toBe(false)
    expect(logic.systemMoveRoles({ provider: 'companion' })).toEqual(['inbox', 'archive', 'junk', 'trash'])
    expect(logic.systemMoveRoles({ provider: 'gmail' })).toEqual(['inbox', 'archive', 'trash'])
    expect(logic.destinationLabel({ accountId: 'a', role: 'custom', folderName: 'Clients/Northwind' })).toBe('Northwind')
    expect(logic.destinationLabel({ accountId: 'a', role: 'junk' }, 'gmail')).toBe('Spam')
  })
})

describe('mobile DB: what is remembered about a message', () => {
  it('names stored messages to the desktop by its own ids, never by an id a sender picked', () => {
    mobileDb.upsertSyncedThreadsAndMessages(
      [threadRecord('acc-1::t', 'acc-1', 'inbox')],
      [
        messageRecord('acc-1|own-id', 'acc-1::t', 'acc-1', 'inbox', { messageIdHeader: 'some-other-message' }),
        messageRecord('acc-1|no-body', 'acc-1::t', 'acc-1', 'inbox', { bodyText: '' })
      ]
    )
    expect(mobileDb.listKnownMessageKeysForAccount('acc-1', 100)).toEqual(['own-id'])
  })

  it('keeps whether the sender was vouched for, and leaves it alone when a sync does not say', () => {
    const store = (senderVerified?: boolean): boolean | undefined => {
      mobileDb.upsertSyncedThreadsAndMessages(
        [threadRecord('acc-1::v', 'acc-1', 'inbox')],
        [messageRecord('acc-1|v', 'acc-1::v', 'acc-1', 'inbox', { senderVerified })]
      )
      return mobileDb.loadThreadMessages('acc-1::v')[0].senderVerified
    }
    const open = () => mobileDb.listInboxWithoutSenderVerdict('acc-1', 10).filter((m) => m.id === 'acc-1|v').length
    expect(store()).toBe(false)
    expect(open()).toBe(1)
    mobileDb.setSenderVerdicts([{ id: 'acc-1|v', verified: true }])
    expect(open()).toBe(0)
    expect(store()).toBe(true)
    expect(store(false)).toBe(false)
    expect(store(true)).toBe(true)
  })
})
