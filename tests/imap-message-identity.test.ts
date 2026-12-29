import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A small in-memory mail server behind the real IMAP code. It keeps headers as they were sent and searches them
// as text, like real servers do. Nothing here opens a connection.
interface Mail {
  uid: number
  raw: string
  flags?: string[]
  size?: number
  received?: Date
}
const server = vi.hoisted(() => ({
  folders: [] as { path: string; specialUse?: string; uidValidity?: number; messages: Mail[] }[],
  options: {} as Record<string, unknown>,
  downloads: [] as { uids: string; source: unknown }[],
  lastDownloadOpts: undefined as { uid?: boolean; maxBytes?: number; chunkSize?: number } | undefined,
  headerReads: 0,
  nextUid: 1000
}))
const headerOf = (raw: string, name: string): string =>
  new RegExp(`^${name}:[ \\t]*(.*(?:\\r?\\n[ \\t].*)*)`, 'im').exec(raw.split('\r\n\r\n')[0])?.[1] ?? ''

vi.mock('imapflow', () => {
  class ImapFlow {
    mailbox: { path: string; exists: number; uidValidity: bigint } | false = false
    capabilities = new Map([['MOVE', true]])
    constructor(options?: Record<string, unknown>) {
      if (options) server.options = options
    }
    on(): this {
      return this
    }
    async connect(): Promise<void> {}
    async logout(): Promise<void> {}
    close(): void {}
    private find(path: string) {
      const folder = server.folders.find((f) => f.path === path)
      if (!folder) throw new Error(`No such mailbox: ${path}`)
      return folder
    }
    private open() {
      return this.find((this.mailbox as { path: string }).path)
    }
    private pick(range: string, uid?: boolean) {
      const spans = range.split(',').map((part) => part.split(':').map((n) => (n === '*' ? Infinity : Number(n))))
      return this.open().messages.filter((m, i) =>
        spans.some(([from, to = from]) => (uid ? m.uid : i + 1) >= from && (uid ? m.uid : i + 1) <= to)
      )
    }
    async list() {
      return server.folders.map((f) => ({
        path: f.path, name: f.path.split('/').pop()!, specialUse: f.specialUse, delimiter: '/', flags: new Set<string>()
      }))
    }
    async getMailboxLock(path: string) {
      const folder = this.find(path)
      this.mailbox = { path, exists: folder.messages.length, uidValidity: BigInt(folder.uidValidity ?? 1) }
      return { release: () => undefined }
    }
    async status(path: string) {
      return { path, messages: this.find(path).messages.length, unseen: 0 }
    }
    async search(query: { uid?: string; from?: string; header?: Record<string, string> }) {
      return this.pick(query.uid ?? '1:*', true)
        .filter((m) => !query.header || headerOf(m.raw, 'message-id').toLowerCase().includes(query.header['message-id'].toLowerCase()))
        .filter((m) => !query.from || headerOf(m.raw, 'from').toLowerCase().includes(query.from.toLowerCase()))
        .map((m) => m.uid)
    }
    async *fetch(range: string, query: { source?: true | { maxLength: number }; headers?: string[] }, opts?: { uid?: boolean }) {
      if (query.source) server.downloads.push({ uids: range, source: query.source })
      if (query.headers) server.headerReads += 1
      for (const m of this.pick(range, opts?.uid)) {
        const from = /([^<\s]+@[^>\s]+)/.exec(headerOf(m.raw, 'from'))?.[1]
        yield {
          uid: m.uid,
          flags: new Set(m.flags ?? []),
          size: m.size ?? m.raw.length,
          internalDate: m.received ?? new Date(),
          envelope: { subject: headerOf(m.raw, 'subject'), messageId: headerOf(m.raw, 'message-id'), from: [{ name: 'Pat', address: from }], date: new Date() },
          headers: query.headers
            ? Buffer.from(m.raw.split('\r\n\r\n')[0].split(/\r\n(?![ \t])/).filter((l) => query.headers!.includes(l.split(':')[0].toLowerCase())).map((l) => `${l}\r\n`).join('') + '\r\n')
            : undefined,
          source: query.source
            ? Buffer.from(typeof query.source === 'object' ? m.raw.slice(0, query.source.maxLength) : m.raw)
            : undefined,
          bodyStructure: { part: '1', type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: 'invoice.pdf' }, size: 10 }
        }
      }
    }
    async fetchOne(uid: string, query: never) {
      for await (const m of this.fetch(uid, query, { uid: true })) return m
      return false
    }
    async download(uid: string, _part?: string, opts?: { uid?: boolean; maxBytes?: number; chunkSize?: number }) {
      server.lastDownloadOpts = opts
      const [m] = this.pick(uid, true)
      return { content: (async function* () { yield Buffer.from(`file of ${m.uid}`) })() }
    }
    private async flag(range: string, flags: string[]) {
      for (const m of this.pick(range, true)) m.flags = [...(m.flags ?? []), ...flags]
      return true
    }
    messageFlagsAdd = (range: string, flags: string[]) => this.flag(range, flags)
    async messageDelete(range: string) {
      const gone = this.pick(range, true)
      const folder = this.open()
      folder.messages = folder.messages.filter((m) => !gone.includes(m))
      return true
    }
    async messageMove(range: string, dest: string) {
      const uidMap = new Map<number, number>()
      for (const m of this.pick(range, true)) {
        const uid = (server.nextUid += 1)
        this.find(dest).messages.push({ ...m, uid })
        uidMap.set(m.uid, uid)
      }
      await this.messageDelete(range)
      return { uidMap }
    }
    async mailboxCreate(segments: string[]) {
      server.folders.push({ path: segments.join('/'), messages: [] })
      return { path: segments.join('/') }
    }
    async mailboxDelete(path: string) {
      server.folders = server.folders.filter((f) => f.path !== path)
      return { path }
    }
    async append(path: string, raw: Buffer, flags: string[]) {
      const uid = (server.nextUid += 1)
      this.find(path).messages.push({ uid, raw: raw.toString(), flags })
      return { uid, uidValidity: 1n }
    }
  }
  return { ImapFlow }
})

const { GlassmailDB } = await import('../src/main/db/database')
const {
  fetchImapAttachment, fetchImapInlineImages, fetchImapRawMessage, MAX_SYNC_SOURCE_BYTES, MAX_STORED_TEXT_CHARS, mutateImapMessages,
  syncImapAccount, upsertImapDraft
} = await import('../src/main/mail/imap-sync')
const { MAX_INLINED_HTML_CHARS } = await import('../src/main/mail/cid-html')
const { SyncManager } = await import('../src/main/mail/sync-manager')
type Account = import('../src/shared/types').Account
type Folder = import('../src/shared/types').Folder

const secrets = { get: () => 'app-password' } as never
const account = {
  id: 'acc-1', provider: 'imap', name: 'Me', email: 'me@example.com', color: '#888888', signatureHtml: '', imapHost: 'imap.example.com',
  smtpHost: 'smtp.example.com', isEnabled: true, calendarEnabled: false, syncStatus: 'idle'
} as Account

function mail(uid: number, opts: { id?: string; from?: string; subject?: string; auth?: string; body?: string; type?: string; flags?: string[]; size?: number; daysAgo?: number; below?: string } = {}): Mail {
  const lines = [
    ...(opts.auth ? [`Authentication-Results: ${opts.auth}`] : []),
    'Received: from mx.example.org by mx.example.com',
    ...(opts.below ? [`Authentication-Results: ${opts.below}`] : []),
    `From: ${opts.from ?? 'Pat <pat@example.org>'}`,
    'To: me@example.com',
    `Subject: ${opts.subject ?? `Message ${uid}`}`,
    ...(opts.id === undefined ? [] : [`Message-ID: ${opts.id}`]),
    `Date: ${new Date(Date.now() - 86_400_000).toUTCString()}`,
    `Content-Type: ${opts.type ?? 'text/plain; charset=utf-8'}`,
    '',
    opts.body ?? `Body ${uid}`
  ]
  return { uid, raw: lines.join('\r\n'), flags: opts.flags, size: opts.size, received: new Date(Date.now() - (opts.daysAgo ?? 0) * 86_400_000) }
}
const uidsIn = (path: string): number[] => server.folders.find((f) => f.path === path)!.messages.map((m) => m.uid)
const at = (path: string) => server.folders.find((f) => f.path === path)!
const subjectsIn = (path: string): string[] => at(path).messages.map((m) => headerOf(m.raw, 'subject'))

let dir: string
let db: InstanceType<typeof GlassmailDB>
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-imap-identity-'))
  db = new GlassmailDB(dir)
  db.upsertAccount(account)
  server.downloads = []
})
afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})
const sync = (folder?: Folder) => syncImapAccount(account, secrets, db, 50, folder)
const inbox = () => db.listThreads({ mailbox: 'inbox', limit: 50, offset: 0 })
const messagesOf = (subject: string) => inbox().filter((t) => t.subject === subject).flatMap((t) => db.getThreadDetail(t.id)!.messages)
const act = (action: 'trash' | 'read' | 'archive' | 'delete', opts: { uid: number; id?: string; sender?: string; role?: Folder['role']; folder?: string }) =>
  mutateImapMessages(account, secrets, {
    uids: [opts.uid], messageIdHeaders: [opts.id ?? ''], senders: [opts.sender ?? 'pat@example.org'],
    sourceRole: opts.role ?? 'inbox', sourceFolderName: opts.folder, action
  })

describe('an action reaches the message that was chosen', () => {
  const folders = (...messages: Mail[]) => {
    server.folders = [
      { path: 'INBOX', messages },
      { path: 'Archive', specialUse: '\\Archive', messages: [] },
      { path: 'Trash', specialUse: '\\Trash', messages: [] }
    ]
  }

  it.each(['trash', 'read', 'archive'] as const)('for %s, when its Message-ID copies that of another message without brackets', async (action) => {
    folders(
      mail(1, { id: '<invoice@corp.example>', from: 'boss@corp.example', subject: 'Invoice' }),
      mail(2, { id: 'invoice@corp.example', from: 'x@evil.example', subject: 'Junk' })
    )
    await act(action, { uid: 2, id: '<invoice@corp.example>', sender: 'x@evil.example' })
    expect(subjectsIn('INBOX')).toEqual(action === 'read' ? ['Invoice', 'Junk'] : ['Invoice'])
    expect(at('INBOX').messages[0].flags ?? []).toEqual([])
    if (action === 'read') expect(at('INBOX').messages[1].flags).toEqual(['\\Seen'])
    else expect(subjectsIn(action === 'trash' ? 'Trash' : 'Archive')).toEqual(['Junk'])
  })

  it('and not another sender\'s message with the same Message-ID when the chosen one is gone', async () => {
    folders(mail(1, { id: '<invoice@corp.example>', from: 'boss@corp.example', subject: 'Invoice' }))
    await act('trash', { uid: 9, id: '<invoice@corp.example>', sender: 'x@evil.example' })
    await mutateImapMessages(account, secrets, { uids: [9], messageIdHeaders: ['<invoice@corp.example>'], sourceRole: 'inbox', action: 'trash' })
    expect(subjectsIn('INBOX')).toEqual(['Invoice'])
  })

  it('and not one whose sender only shows the address in its name', async () => {
    folders(mail(1, { id: '<a@example.org>', from: '"pat@example.org" <x@evil.example>', subject: 'Other' }))
    await act('trash', { uid: 9, id: '<a@example.org>' })
    expect(subjectsIn('INBOX')).toEqual(['Other'])
  })

  it('under its new number', async () => {
    folders(mail(7, { id: '<a@example.org>', subject: 'Moved' }))
    const map = await act('trash', { uid: 3, id: '<a@example.org>' })
    expect(subjectsIn('Trash')).toEqual(['Moved'])
    expect(map.get(3)).toBe(uidsIn('Trash')[0])
  })

  it('when it has no Message-ID, only if the message with its number has none either and is from the same sender', async () => {
    folders(mail(5, { id: '<other@example.org>' }), mail(6, { from: 'sam@example.org' }), mail(7))
    await act('trash', { uid: 5 })
    await act('trash', { uid: 6 })
    expect(uidsIn('INBOX')).toEqual([5, 6, 7])
    await act('trash', { uid: 7 })
    expect(uidsIn('INBOX')).toEqual([5, 6])
  })

  it('after the server renumbered the folder', async () => {
    folders(mail(5, { id: '<a@example.org>', subject: 'Chosen' }))
    await sync()
    const [thread] = inbox()
    at('INBOX').uidValidity = 2
    at('INBOX').messages = [mail(5, { id: '<b@example.org>', subject: 'Other' }), mail(8, { id: '<a@example.org>', subject: 'Chosen' })]
    await new SyncManager(db, secrets, () => undefined).syncThreadMutationToRemote([thread.id], 'move', 'trash')
    expect(subjectsIn('INBOX')).toEqual(['Other'])
    expect(subjectsIn('Trash')).toEqual(['Chosen'])
  })
})

describe('folders that share a name', () => {
  const twins = (a: Mail[], b: Mail[]) => {
    server.folders = [
      { path: 'INBOX', messages: [] },
      { path: 'Client A/Invoices', messages: a },
      { path: 'Client B/Invoices', messages: b },
      { path: 'Trash', specialUse: '\\Trash', messages: [] }
    ]
  }

  it('are both looked in for a message that can be recognised', async () => {
    twins([mail(5, { id: '<a@example.org>' })], [mail(5, { id: '<b@example.org>', subject: 'Chosen' })])
    await act('trash', { uid: 5, id: '<b@example.org>', role: 'custom', folder: 'Invoices' })
    expect(subjectsIn('Trash')).toEqual(['Chosen'])
    expect(uidsIn('Client A/Invoices')).toEqual([5])
  })

  it('leave both alone when it cannot, and say so', async () => {
    twins([mail(5)], [mail(5)])
    await expect(act('delete', { uid: 5, role: 'custom', folder: 'Invoices' })).rejects.toThrow(/several folders named "Invoices"/)
    expect([uidsIn('Client A/Invoices'), uidsIn('Client B/Invoices')]).toEqual([[5], [5]])
  })

  it('never take a folder whose name only contains a word for the Sent folder', async () => {
    server.folders = [
      { path: 'INBOX', messages: [] },
      { path: 'Sent', specialUse: '\\Sent', messages: [mail(5, { subject: 'My reply' })] },
      { path: 'Presentations', messages: [mail(5, { subject: 'Slides' })] },
      { path: 'Trash', specialUse: '\\Trash', messages: [] }
    ]
    await sync()
    const folder = db.listFolders([account.id]).find((f) => f.name === 'Presentations')!
    expect(folder.role).toBe('custom')
    await sync(folder)
    await act('trash', { uid: 5, role: 'custom', folder: 'Presentations' })
    expect(subjectsIn('Sent')).toEqual(['My reply'])
    expect(subjectsIn('Trash')).toEqual(['Slides'])
  })
})

describe('the role of a folder the server does not mark', () => {
  it.each([
    ['Sent', 'sent'], ['Sent-Mail', 'sent'], ['SentItems', 'sent'], ['INBOX/Sent Messages', 'sent'], ['Deleted Items', 'trash'], ['DeletedItems', 'trash'],
    ['My Trash', 'trash'], ['Spamverdacht', 'junk'], ['Junk-E-Mail', 'junk'], ['Drafts', 'drafts'], ['Archive 2023', 'archive'],
    ['Presentations', 'custom'], ['Consent forms', 'custom'], ['Draftsmen', 'custom'], ['Undeleted', 'custom'], ['Trashcans Ltd', 'custom']
  ])('%s is %s', async (path, role) => {
    server.folders = [{ path: 'INBOX', messages: [] }, { path, messages: [] }]
    await sync()
    expect(db.listFolders([account.id]).find((f) => f.path === path)?.role).toBe(role)
  })
})

describe('a folder with the name of a standard one', () => {
  const sameNames = () => {
    server.folders = [
      { path: 'INBOX', messages: [mail(1, { id: '<a@example.org>', subject: 'New' })] },
      { path: 'Archives', specialUse: '\\Archive', messages: [] },
      { path: 'Archives/2023/Inbox', messages: [mail(1, { id: '<b@example.org>', subject: 'Old' })] },
      { path: 'Archives/2023/Sent', messages: [mail(4, { id: '<c@example.org>', from: 'me@example.com', subject: 'Old reply' })] },
      { path: 'Sent', messages: [mail(4, { id: '<d@example.org>', from: 'me@example.com', subject: 'Reply' })] },
      { path: 'Trash', specialUse: '\\Trash', messages: [] }
    ]
  }
  const folder = (path: string) => db.listFolders([account.id]).find((f) => f.path === path)!

  it('is an ordinary folder, and its mail stays apart', async () => {
    sameNames()
    await sync()
    expect(['INBOX', 'Sent', 'Archives', 'Archives/2023/Inbox', 'Archives/2023/Sent'].map((p) => folder(p).role)).toEqual(['inbox', 'sent', 'archive', 'custom', 'custom'])
    await sync(folder('Archives/2023/Inbox'))
    await sync(folder('Archives/2023/Sent'))
    expect(inbox().map((t) => t.subject)).toEqual(['New'])
    await act('trash', { uid: 4, id: '<c@example.org>', sender: 'me@example.com', role: 'custom', folder: 'Sent' })
    expect(subjectsIn('Trash')).toEqual(['Old reply'])
    expect(subjectsIn('Sent')).toEqual(['Reply'])
  })

  it('gives back the mail an older version filed under the standard one', async () => {
    server.folders = [
      { path: 'INBOX', messages: [] },
      { path: 'Sent', specialUse: '\\Sent', messages: [mail(5, { id: '<d@example.org>', from: 'me@example.com', subject: 'Reply' })] },
      { path: 'Presentations', uidValidity: 7, messages: [mail(5, { id: '<s@example.org>', subject: 'Slides' })] }
    ]
    await sync()
    const slides = folder('Presentations')
    db.upsertFolder({ ...slides, role: 'sent' })
    await sync({ ...slides, role: 'sent' })
    const sentList = () => db.listThreads({ mailbox: 'sent', limit: 50, offset: 0 }).map((t) => t.subject).sort()
    expect(sentList()).toEqual(['Reply', 'Slides'])
    await sync()
    expect(sentList()).toEqual(['Reply'])
    expect(subjectsIn('Presentations')).toEqual(['Slides'])
    await sync(folder('Presentations'))
    expect(db.listThreads({ mailbox: 'custom', folderName: 'Presentations', limit: 50, offset: 0 } as never).map((t) => t.subject)).toEqual(['Slides'])
  })
})

describe('a folder the account does not have', () => {
  it('is made for archived mail, and named when something else is to go there', async () => {
    server.folders = [{ path: 'INBOX', messages: [mail(1, { id: '<a@example.org>', subject: 'Old' }), mail(2, { id: '<b@example.org>', subject: 'Spam' })] }]
    await act('archive', { uid: 1, id: '<a@example.org>' })
    expect(subjectsIn('Archive')).toEqual(['Old'])
    const move = (targetRole: Folder['role'], targetFolderName?: string) =>
      mutateImapMessages(account, secrets, { uids: [2], messageIdHeaders: ['<b@example.org>'], senders: ['pat@example.org'], sourceRole: 'inbox', action: 'move', targetRole, targetFolderName })
    await expect(move('junk')).rejects.toThrow(/has no Junk folder/)
    await expect(move('custom', 'Gone')).rejects.toThrow(/"Gone" was not found/)
    expect(subjectsIn('INBOX')).toEqual(['Spam'])
  })
})

describe('files and copies come from the message that is open', () => {
  const pdf = (uid: number, id: string, from?: string) =>
    mail(uid, {
      id, from, type: 'multipart/mixed; boundary=b',
      body: '--b\r\nContent-Type: application/pdf; name=invoice.pdf\r\nContent-Disposition: attachment; filename=invoice.pdf\r\n\r\nx\r\n--b--'
    })
  const open = (over: object = {}) => fetchImapAttachment(account, secrets, { uid: 5, folderRole: 'inbox', filename: 'invoice.pdf', db, ...over })

  it('for an attachment', async () => {
    server.folders = [{ path: 'INBOX', messages: [pdf(5, '<real@example.org>')] }]
    await sync()
    expect((await open())?.toString()).toBe('file of 5')
    expect(server.lastDownloadOpts?.chunkSize).toBe(4 * 1024 * 1024)
    expect((await open({ folderRole: undefined }))?.toString()).toBe('file of 5')
    // The server renumbered its folder, and the number now belongs to somebody else's invoice.pdf
    at('INBOX').messages = [pdf(5, '<other@evil.example>', 'x@evil.example')]
    expect(await open()).toBeNull()
  })

  it('for an attachment of a message that was moved in the app', async () => {
    server.folders = [{ path: 'INBOX', messages: [pdf(5, '<real@example.org>')] }, { path: 'Archive', specialUse: '\\Archive', messages: [] }]
    await sync()
    const [thread] = inbox()
    const manager = new SyncManager(db, secrets, () => undefined)
    const before = db.getThreadMetadata(thread.id)!
    const [{ id, remoteId, messageIdHeader, folderRole, folderName }] = before.messages
    const snapshot = { threadId: thread.id, accountId: account.id, folderRole, messageRemoteIds: [remoteId], messageFolders: [{ id, remoteId, messageIdHeader, sender: 'pat@example.org', folderRole, folderName }] }
    db.moveThreads([thread.id], 'archive', 'Archive')
    await manager.syncThreadMutationToRemote([thread.id], 'archive', 'archive', [snapshot])
    await sync()
    const uid = uidsIn('Archive')[0]
    expect((await open({ uid, folderRole: 'archive', folderName: 'Archive' }))?.toString()).toBe(`file of ${uid}`)
    // Two different messages with one number and one file name are still not told apart
    db.db.exec("UPDATE messages SET message_id_header = '<other@example.org>' WHERE rowid = (SELECT MAX(rowid) FROM messages)")
    expect(await open({ uid, folderRole: 'archive', folderName: 'Archive' })).toBeNull()
  })

  it('for a picture and for a move to another account', async () => {
    server.folders = [{ path: 'INBOX', messages: [mail(5, { id: '<other@evil.example>', from: 'x@evil.example' }), mail(9, { id: '<real@example.org>', subject: 'Real' })] }]
    const known = { messageId: '<real@example.org>', sender: 'pat@example.org' }
    expect(await fetchImapInlineImages(account, secrets, { uid: 5, folderRole: 'inbox', contentIds: new Set(['a']), maxBytes: 100, known })).toEqual(new Map())
    expect((await fetchImapRawMessage(account, secrets, { uid: 5, folderRole: 'inbox', known }))?.raw.toString()).toContain('Subject: Real')
    expect(await fetchImapRawMessage(account, secrets, { uid: 5, folderRole: 'inbox', known: { ...known, messageId: '<gone@example.org>' } })).toBeNull()
  })
})

describe('only a draft is replaced or removed as one', () => {
  const payload = { accountId: account.id, to: ['sam@example.org'], subject: 'Plan', bodyText: 'Hi', bodyHtml: '<p>Hi</p>' }
  beforeEach(() => {
    server.folders = [
      { path: 'INBOX', messages: [] },
      { path: 'Drafts', specialUse: '\\Drafts', messages: [mail(5, { id: '<received@example.org>', subject: 'Received' }), mail(6, { subject: 'Draft', flags: ['\\Draft'] })] }
    ]
  })

  it('when a draft is saved again', async () => {
    await upsertImapDraft(account, secrets, payload, { previousUid: 5, db })
    await upsertImapDraft(account, secrets, { ...payload, draftRemoteId: '5' }, { db })
    expect(uidsIn('Drafts')).toContain(5)
    await upsertImapDraft(account, secrets, payload, { previousUid: 6, db })
    expect(uidsIn('Drafts')).not.toContain(6)
  })

  it('when a message is sent', async () => {
    for (const uid of [5, 6]) await mutateImapMessages(account, secrets, { uids: [uid], sourceRole: 'drafts', action: 'delete', db })
    expect(uidsIn('Drafts')).toEqual([5])
  })
})

describe('one odd message', () => {
  const only = (...messages: Mail[]) => {
    server.folders = [{ path: 'INBOX', messages }]
  }

  it('that cannot be read is shown as such and not downloaded again', async () => {
    const parts = Array.from({ length: 1100 }, () => '--b\r\nContent-Type: text/plain\r\n\r\nx\r\n').join('')
    only(mail(5, { id: '<odd@example.org>', subject: 'Odd', type: 'multipart/mixed; boundary=b', body: `${parts}--b--` }), mail(6, { id: '<ok@example.org>', subject: 'Fine' }))
    await sync()
    expect(inbox().map((t) => t.subject).sort()).toEqual(['Fine', 'Odd'])
    expect(messagesOf('Odd')[0]).toMatchObject({ from: { email: 'pat@example.org' }, messageIdHeader: '<odd@example.org>', bodyText: expect.stringMatching(/could not read/) })
    server.downloads = []
    await sync()
    expect(server.downloads).toEqual([])
  })

  it('that is very large is read up to a limit', async () => {
    only(mail(5, { id: '<big@example.org>', subject: 'Big', size: 300 * 1024 * 1024 }), mail(6, { id: '<ok@example.org>', subject: 'Fine' }))
    await sync()
    expect(server.downloads).toEqual([
      { uids: '6', source: true },
      { uids: '5', source: { start: 0, maxLength: MAX_SYNC_SOURCE_BYTES } }
    ])
    expect(messagesOf('Big')[0].bodyText).toContain('Body 5')
  })

  it('with endless text is cut, with a note', async () => {
    only(mail(5, { id: '<long@example.org>', subject: 'Long', body: 'word '.repeat(700_000) }))
    await sync()
    const [long] = messagesOf('Long')
    expect(long.bodyText.length).toBeLessThan(MAX_STORED_TEXT_CHARS + 100)
    expect(long.bodyText).toMatch(/too long to show in full\.$/)
  })

  it('that repeats one picture stays within the limit', async () => {
    const image = Buffer.alloc(300_000, 1).toString('base64')
    const body = [
      '--b', 'Content-Type: text/html', '', '<img src="cid:a">'.repeat(1200),
      '--b', 'Content-Type: image/png', 'Content-ID: <a>', 'Content-Transfer-Encoding: base64', '', image, '--b--'
    ].join('\r\n')
    only(mail(5, { id: '<pics@example.org>', subject: 'Pics', type: 'multipart/related; boundary=b', body }))
    await sync()
    const [{ bodyHtml }] = messagesOf('Pics')
    expect(bodyHtml).toContain('data:image/png')
    expect(bodyHtml!.length).toBeLessThanOrEqual(MAX_INLINED_HTML_CHARS + 100_000)
  })

  it('meets a connection that takes only so much', async () => {
    only()
    await sync()
    expect(server.options).toMatchObject({ disableCompression: true })
    for (const limit of ['maxLineLength', 'maxLiteralSize', 'maxResponseSize']) expect(server.options[limit]).toBeLessThan(200 * 1024 * 1024)
  })
})

describe('senders the mail server vouched for', () => {
  const pass = 'mx.example.com; dmarc=pass header.from=shop.example'
  // Ordinary mail over several days: `auth` is what the server writes on it
  const others = (auth?: string, n = 12) => Array.from({ length: n }, (_, i) => mail(i + 1, { id: `<n${i}@example.org>`, auth, daysAgo: 6 - (i % 5) }))
  const news = (uid = 20, over: object = {}) => mail(uid, { id: `<x${uid}@shop.example>`, from: 'news@shop.example', subject: 'News', auth: pass, ...over })
  const checked = 'mx.example.com; dkim=none'
  const verdicts = (subject = 'News') => messagesOf(subject).map((m) => m.senderVerified)
  const restart = () => {
    ;(db as unknown as { db: { close(): void } }).db.close()
    db = new GlassmailDB(dir)
  }

  it('count when the server checks mail, also when a third of it has no result', async () => {
    server.folders = [{ path: 'INBOX', messages: [...others(checked), ...others(undefined, 6).map((m) => ({ ...m, uid: m.uid + 12 })), news()] }]
    await sync()
    expect(verdicts()).toEqual([true])
    expect(verdicts('Message 1')).toContain(false)
  })

  it('are nobody\'s word when the server checks none and the sender wrote the result', async () => {
    server.folders = [{ path: 'INBOX', messages: [...others(), news()] }]
    await sync()
    expect(verdicts()).toEqual([undefined])
  })

  it('are not made up by a burst of mail that brings its own results', async () => {
    server.folders = [{ path: 'INBOX', messages: [...others(undefined, 3), ...Array.from({ length: 30 }, (_, i) => news(20 + i))] }]
    await sync()
    expect(new Set(verdicts())).toEqual(new Set([undefined]))
  })

  it('are known in a folder that is opened before the Inbox was read', async () => {
    server.folders = [{ path: 'INBOX', messages: others(checked) }, { path: 'Shops', messages: [news()] }]
    const folder = { id: `${account.id}|Shops`, accountId: account.id, remoteId: 'Shops', path: 'Shops', name: 'Shops', role: 'custom', unreadCount: 0, totalCount: 1 } as Folder
    await sync(folder)
    const stored = db.db.prepare('SELECT thread_id FROM messages').all() as { thread_id: string }[]
    expect(stored.map((r) => db.getThreadDetail(r.thread_id)!.messages[0].senderVerified)).toEqual([true])
  })

  it('are judged once the server is known, for the Inbox mail that came before', async () => {
    server.folders = [{ path: 'INBOX', messages: [...others(checked, 6), news()] }]
    await sync()
    expect(verdicts()).toEqual([undefined])
    server.folders[0].messages.push(...others(checked, 6).map((m, i) => ({ ...m, uid: 30 + i, raw: m.raw.replace(/<n/, '<later') })))
    await sync()
    expect(verdicts()).toEqual([true])
  })

  it('are judged anew after an update, and not by the number of another message', async () => {
    server.folders = [{ path: 'INBOX', messages: [...others(checked), news(20), news(21, { auth: 'mx.example.com; dmarc=fail header.from=shop.example' }), news(22)] }]
    await sync()
    // As an older version stored it, believing any server
    db.db.exec('UPDATE messages SET sender_verified = 1')
    expect(new Set(verdicts())).toEqual(new Set([undefined]))
    // Moved here from another folder a moment ago, and still carrying its number there
    db.db.exec("UPDATE messages SET remote_id = '20' WHERE remote_id = '22'")
    restart()
    await sync()
    expect(verdicts().map(String).sort()).toEqual(['false', 'true', 'undefined'])
    const read = server.headerReads
    await sync()
    expect(server.headerReads).toBe(read)
  })

  it('are judged anew in other folders too, and all of a large one over a few syncs', async () => {
    const many = Array.from({ length: 1100 }, (_, i) => news(i + 1, { subject: 'Filed' }))
    server.folders = [{ path: 'INBOX', messages: others(checked) }, { path: 'Archive', specialUse: '\\Archive', messages: many.slice(-20) }]
    await sync()
    // Older mail of the folder, stored long ago
    const [row] = db.db.prepare("SELECT * FROM messages WHERE subject = 'Filed' LIMIT 1").all() as Record<string, string | number>[]
    const cols = Object.keys(row)
    const insert = db.db.prepare(`INSERT INTO messages (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
    for (let uid = 1; uid <= 1080; uid++) {
      insert.run(...cols.map((c) => (c === 'id' ? String(row.id).replace(/\d+$/, String(uid)) : c === 'remote_id' ? String(uid) : row[c])))
    }
    server.folders[1].messages = many
    db.db.exec('UPDATE messages SET sender_verified = 1')
    const left = () => db.listMailWithoutSenderVerdict(account.id, 5000, { role: 'archive', name: 'Archive' }).length
    expect(left()).toBe(1100)
    restart()
    const after: number[] = []
    for (let i = 0; i < 3; i++) {
      await sync()
      after.push(left())
    }
    // 500 at each sync, and what the sync downloads again
    expect(after[0]).toBeGreaterThan(500)
    expect(after[1]).toBeGreaterThan(0)
    expect(after[2]).toBe(0)
  }, 60_000)

  it('are still known when the Inbox has been emptied', async () => {
    server.folders = [{ path: 'INBOX', messages: others(checked) }, { path: 'Junk', specialUse: '\\Junk', messages: [] }]
    await sync()
    server.folders[0].messages = []
    server.folders[1].messages = [news()]
    restart()
    await sync()
    const [junk] = db.listThreads({ mailbox: 'junk', limit: 5, offset: 0 })
    expect(db.getThreadDetail(junk.id)!.messages[0].senderVerified).toBe(true)
  })

  it('are learned anew when the account moves to another mail server', async () => {
    server.folders = [{ path: 'INBOX', messages: others(checked) }]
    await sync()
    server.folders = [{ path: 'INBOX', uidValidity: 2, messages: [news()] }]
    await syncImapAccount({ ...account, imapHost: 'imap.other.example' }, secrets, db, 50)
    expect(verdicts()).toEqual([undefined])
    db.deleteAccount(account.id)
    expect(db.db.prepare("SELECT key FROM kv_settings WHERE key LIKE 'imap_%'").all()).toEqual([])
  })

  it('are read from a server that writes a header for each check', async () => {
    const auth = 'bimi.example.com; bimi=skipped\r\nAuthentication-Results: dmarc.example.com; dmarc=pass header.from=shop.example'
    server.folders = [{ path: 'INBOX', messages: [...others(checked), news(20, { auth }), news(21, { auth: 'spf.example.com; spf=none', below: pass })] }]
    await sync()
    expect(verdicts().map(String).sort()).toEqual(['false', 'true'])
  })
})

describe('a reply without references', () => {
  const thread = (auth: string) => {
    server.folders = [{
      path: 'INBOX',
      messages: [
        ...Array.from({ length: 12 }, (_, i) => mail(i + 1, { id: `<n${i}@example.org>`, from: `p${i}@example.org`, auth, daysAgo: i % 5 })),
        mail(20, { id: '<x1@example.org>', from: 'sam@example.org', subject: 'Plan', auth }),
        mail(21, { id: '<x2@example.org>', from: 'sam@example.org', subject: 'Re: Plan', auth })
      ]
    }]
  }
  const conversations = () => inbox().filter((t) => /Plan/.test(t.subject)).length

  it('joins its conversation when the server says nothing about senders in its first header', async () => {
    thread('bimi.example.com; bimi=skipped')
    await sync()
    expect(conversations()).toBe(1)
  })

  it('does not when the server could not vouch for the sender', async () => {
    thread('mx.example.com; dkim=none; spf=none')
    await sync()
    expect(conversations()).toBe(2)
  })
})

describe('sending', () => {
  const store = (id: string, over: object) =>
    db.upsertMessageAndThread(
      {
        id, accountId: account.id, threadId: `${account.id}|t`, remoteId: id, from: { name: 'P', email: 'pat@example.org' }, to: [], cc: [], bcc: [], subject: 'S',
        snippet: '', bodyText: '', bodyHtml: '', date: 1, isRead: true, isStarred: false, isDraft: false, isSent: false, folderRole: 'inbox', folderName: 'Inbox',
        labels: [], category: 'people', hasAttachments: false, attachments: [], ...over
      } as never,
      't'
    )
  const send = (sync: InstanceType<typeof SyncManager>, over: object) =>
    sync.sendEmail({ accountId: 'demo', to: ['sam@example.org'], subject: 'S', bodyText: 'x', bodyHtml: '', ...over })
  const scheduled = (id: string, accountId: string, sendAt = 1) =>
    db.insertScheduledEmail({ id, accountId, to: ['sam@example.org'], cc: [], bcc: [], subject: id, bodyHtml: '', bodyText: '', sendAt, status: 'pending' })

  it('leaves out a scheduled message that was cancelled while an earlier one was being sent', async () => {
    scheduled('first', account.id, 1)
    scheduled('second', account.id, 2)
    const manager = new SyncManager(db, secrets, () => undefined)
    const sent: string[] = []
    manager.sendEmail = async (p) => {
      sent.push(p.subject)
      if (p.subject === 'first') db.updateScheduledStatus('second', 'cancelled')
      return { ok: true }
    }
    await manager.processScheduledEmails()
    expect(sent).toEqual(['first'])
    expect(db.getScheduledEmail('second')?.status).toBe('cancelled')
  })

  it('keeps a message cancelled during its own failed attempt cancelled', async () => {
    scheduled('one', account.id)
    const manager = new SyncManager(db, secrets, () => undefined)
    manager.sendEmail = async () => {
      db.updateScheduledStatus('one', 'cancelled')
      return { ok: false, error: 'timeout' }
    }
    await manager.processScheduledEmails()
    expect(db.getScheduledEmail('one')?.status).toBe('cancelled')
  })

  it('cannot be undone by cancelling a message that already went out', () => {
    scheduled('waiting', account.id)
    scheduled('gone', account.id)
    db.updateScheduledStatus('gone', 'sent')
    expect(db.cancelScheduledEmail('waiting')).toMatchObject({ id: 'waiting', status: 'cancelled' })
    expect([db.cancelScheduledEmail('waiting'), db.cancelScheduledEmail('gone'), db.cancelScheduledEmail('none')]).toEqual([null, null, null])
    expect(db.getScheduledEmail('gone')?.status).toBe('sent')
  })

  it('names the message that is going out, until it has', async () => {
    scheduled('one', account.id)
    const manager = new SyncManager(db, secrets, () => undefined)
    manager.sendEmail = async () => {
      expect(manager.isSendingScheduled('one')).toBe(true)
      return { ok: true }
    }
    await manager.processScheduledEmails()
    expect(manager.isSendingScheduled('one')).toBe(false)
  })

  it('is not held up by the mail server of another account', async () => {
    db.upsertAccount({ ...account, id: 'acc-2', email: 'two@example.com' })
    scheduled('stuck', account.id, 1)
    scheduled('other', 'acc-2', 2)
    const manager = new SyncManager(db, secrets, () => undefined)
    const sent: string[] = []
    let release = (): void => undefined
    manager.sendEmail = async (p) => {
      sent.push(p.subject)
      if (p.subject === 'stuck') await new Promise<void>((done) => (release = done))
      return { ok: true }
    }
    const pass = manager.processScheduledEmails()
    await new Promise((done) => setImmediate(done))
    expect(sent).toEqual(['stuck', 'other'])
    scheduled('later', 'acc-2', 3)
    await manager.processScheduledEmails()
    expect(sent).toEqual(['stuck', 'other', 'later'])
    release()
    await pass
  })

  it('removes the draft it came from, also one another program saved without marking it', async () => {
    const manager = new SyncManager(db, secrets, () => undefined)
    vi.spyOn(manager, 'syncAccount').mockResolvedValue({ ok: true, synced: 0 } as never)
    server.folders = [
      { path: 'INBOX', messages: [] },
      { path: 'Drafts', specialUse: '\\Drafts', messages: [mail(5, { id: '<d@example.com>', from: 'Me <me@example.com>', subject: 'Plan' }), mail(6, { id: '<r@example.org>', subject: 'Received' })] }
    ]
    await sync()
    const nodemailer = (await import('nodemailer')).default
    vi.spyOn(nodemailer, 'createTransport').mockReturnValue({
      sendMail: async (_mail: unknown, done?: (err: null, info: object) => void) => done?.(null, { message: Buffer.from('x') })
    } as never)
    await send(manager, { accountId: account.id, draftRemoteId: '6' })
    await send(manager, { accountId: account.id, draftRemoteId: '5' })
    expect(subjectsIn('Drafts')).toEqual(['Received'])
    vi.restoreAllMocks()
  })

  it('does not send a scheduled message again when the connection broke after it was handed over', async () => {
    const nodemailer = (await import('nodemailer')).default
    let commands: string[] = []
    let sends = 0
    vi.spyOn(nodemailer, 'createTransport').mockImplementation(((options: { logger?: { debug: (entry: object, text: string) => void } }) => ({
      sendMail: async () => {
        sends += 1
        for (const c of commands) options.logger?.debug({ tnx: 'client' }, c)
        throw Object.assign(new Error('Timeout'), { code: 'ETIMEDOUT', command: 'CONN' })
      }
    })) as never)
    const manager = new SyncManager(db, secrets, () => undefined)
    scheduled('early', account.id)
    commands = ['EHLO x', 'MAIL FROM:<me@example.com>']
    await manager.processScheduledEmails()
    expect(db.getScheduledEmail('early')).toMatchObject({ status: 'pending', attempts: 1 })
    db.updateScheduledStatus('early', 'cancelled')
    scheduled('late', account.id)
    commands.push('DATA')
    await manager.processScheduledEmails()
    expect(db.getScheduledEmail('late')).toMatchObject({ status: 'failed', error: expect.stringMatching(/may have been sent.*Sent/) })
    await manager.processScheduledEmails()
    expect(sends).toBe(2)
    vi.restoreAllMocks()
  })

  it('removes only a conversation made of drafts of the same account', async () => {
    const manager = new SyncManager(db, secrets, () => undefined)
    vi.spyOn(manager, 'syncAccount').mockResolvedValue({ ok: true, synced: 0 } as never)
    server.folders = [{ path: 'INBOX', messages: [] }, { path: 'Drafts', specialUse: '\\Drafts', messages: [] }]
    const nodemailer = (await import('nodemailer')).default
    vi.spyOn(nodemailer, 'createTransport').mockReturnValue({
      sendMail: async (_mail: unknown, done?: (err: null, info: object) => void) => done?.(null, { message: Buffer.from('x') })
    } as never)
    store('received', {})
    expect(await send(manager, { accountId: account.id, draftThreadId: `${account.id}|t` })).toEqual({ ok: true })
    expect(db.getThreadMetadata(`${account.id}|t`)?.messages).toHaveLength(1)
    store('draft', { threadId: `${account.id}|d`, isDraft: true, folderRole: 'drafts' })
    await send(manager, { accountId: account.id, draftThreadId: `${account.id}|d` })
    expect(db.getThreadMetadata(`${account.id}|d`)).toBeNull()
    vi.restoreAllMocks()
  })
})

describe('deleting a folder', () => {
  it('refuses a way that does something else than the question said', async () => {
    server.folders = [{ path: 'INBOX', messages: [] }, { path: 'Receipts', messages: [mail(1)] }]
    await sync()
    const folder = db.listFolders([account.id]).find((f) => f.name === 'Receipts')!
    const res = await new SyncManager(db, secrets, () => undefined).deleteFolder({ folderId: folder.id, strategy: 'remove-label' })
    expect(res).toEqual({ ok: false, error: 'A folder of this account cannot be deleted that way.' })
    expect(uidsIn('Receipts')).toEqual([1])
  })
})
