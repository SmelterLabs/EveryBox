import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { gmail_v1 } from 'googleapis'

// A small in-memory mail server behind the real IMAP code. Nothing here opens a connection.
interface ServerMessage {
  uid: number
  id: string
  raw: string
}
interface ServerFolder {
  path: string
  specialUse?: string
  messages: ServerMessage[]
}
const server = vi.hoisted(() => ({
  folders: [] as { path: string; specialUse?: string; messages: { uid: number; id: string; raw: string }[] }[],
  capabilities: new Map<string, boolean>([['MOVE', true]]),
  // What the server does with a request to move or copy mail
  transfer: 'ok' as 'ok' | 'refused' | 'half',
  lockFails: false,
  offline: false,
  connectMs: 0,
  // Runs after each transfer, as another mail client or an arriving message would
  afterTransfer: undefined as (() => void) | undefined,
  longestCommand: 0,
  flagged: [] as string[],
  nextUid: 1000
}))

vi.mock('imapflow', () => {
  class ImapFlow {
    mailbox: { path: string; exists: number; uidValidity: bigint } | false = false
    capabilities = server.capabilities
    on(): this {
      return this
    }
    async connect(): Promise<void> {
      if (server.offline) throw new Error('connect ECONNREFUSED')
      if (server.connectMs) await new Promise((done) => setTimeout(done, server.connectMs))
    }
    async logout(): Promise<void> {}
    close(): void {}
    private find(path: string) {
      const folder = server.folders.find((f) => f.path.toLowerCase() === path.toLowerCase())
      if (!folder) throw new Error(`No such mailbox: ${path}`)
      return folder
    }
    private open() {
      if (!this.mailbox) throw new Error('No mailbox selected')
      return this.find(this.mailbox.path)
    }
    private pick(range: string, uid?: boolean) {
      const { messages } = this.open()
      const spans = range.split(',').map((part) => part.split(':').map((n) => (n === '*' ? Infinity : Number(n))))
      return messages.filter((m, i) => spans.some(([from, to = from]) => (uid ? m.uid : i + 1) >= from && (uid ? m.uid : i + 1) <= to))
    }
    async list() {
      return server.folders.map((f) => ({
        path: f.path,
        name: f.path.split('/').pop()!,
        specialUse: f.specialUse,
        delimiter: '/',
        flags: new Set<string>()
      }))
    }
    async getMailboxLock(path: string) {
      if (server.lockFails) throw new Error('Mailbox is locked')
      const folder = this.find(path)
      this.mailbox = { path: folder.path, exists: folder.messages.length, uidValidity: 1n }
      return { release: () => undefined }
    }
    async status(path: string) {
      const { messages } = this.find(path)
      return { path, messages: messages.length, unseen: messages.length }
    }
    async search(query: { all?: boolean; uid?: string; from?: string; header?: Record<string, string> }) {
      return this.pick(query.uid ?? '1:*', true)
        .filter((m) => !query.header || m.id === query.header['message-id'])
        .filter((m) => !query.from || /^From: (.*)$/m.exec(m.raw)![1].includes(query.from))
        .map((m) => m.uid)
    }
    async *fetch(range: string, query: { source?: boolean; headers?: string[] }, opts?: { uid?: boolean }) {
      for (const m of this.pick(range, opts?.uid)) {
        const lines = m.raw.split('\r\n\r\n')[0].split('\r\n')
        yield {
          headers: query.headers
            ? Buffer.from(lines.filter((l) => query.headers!.includes(l.split(':')[0].toLowerCase())).join('\r\n') + '\r\n\r\n')
            : undefined,
          uid: m.uid,
          flags: new Set(['\\Seen']),
          internalDate: new Date(),
          source: query.source ? Buffer.from(m.raw) : undefined
        }
      }
    }
    async messageFlagsAdd(range: string, _flags: string[], opts?: { uid?: boolean }) {
      server.flagged.push(...this.pick(range, opts?.uid).map((m) => m.id))
      return true
    }
    async messageCopy(range: string, dest: string, opts?: { uid?: boolean }) {
      if (server.transfer === 'refused') return false
      server.longestCommand = Math.max(server.longestCommand, range.length)
      const uidMap = new Map<number, number>()
      for (const m of this.pick(range, opts?.uid)) {
        const uid = (server.nextUid += 1)
        this.find(dest).messages.push({ ...m, uid })
        uidMap.set(m.uid, uid)
      }
      return { path: this.open().path, destination: dest, uidMap }
    }
    async messageDelete(range: string, opts?: { uid?: boolean }) {
      const gone = this.pick(range, opts?.uid)
      const folder = this.open()
      folder.messages = folder.messages.filter((m) => !gone.includes(m))
      return true
    }
    // Like the real library: without MOVE it copies, then deletes the originals whatever the copy returned
    async messageMove(range: string, dest: string, opts?: { uid?: boolean }) {
      if (!server.capabilities.has('MOVE')) {
        const copied = await this.messageCopy(range, dest, opts)
        await this.messageDelete(range, opts)
        return copied
      }
      if (server.transfer === 'refused') return false
      const moving = this.pick(range, opts?.uid)
      const uids = (server.transfer === 'half' ? moving.slice(0, 1) : moving).map((m) => m.uid).join(',')
      const copied = await this.messageCopy(uids, dest, { uid: true })
      await this.messageDelete(uids, { uid: true })
      server.afterTransfer?.()
      return copied
    }
    async mailboxDelete(path: string) {
      this.find(path)
      server.folders = server.folders.filter((f) => f.path !== path)
      return { path }
    }
  }
  return { ImapFlow }
})

const { GlassmailDB } = await import('../src/main/db/database')
const { deleteImapFolder, mutateImapMessages, syncImapAccountWithClient } = await import('../src/main/mail/imap-sync')
const { ImapFlow } = await import('imapflow')
const { parseAddressList, resetGmailSyncRuntimeCache, syncGmailAccountWithClient } = await import('../src/main/mail/gmail-sync')
const { SyncManager, moveSnapshot } = await import('../src/main/mail/sync-manager')
const { parseIcsInvite } = await import('../src/main/mail/classifier')
const { ingestIcsText } = await import('../src/main/calendar/caldav-sync')
const { htmlToText } = await import('../packages/shared/src/html-text')
const { decodeHtmlEntities } = await import('../packages/shared/src/html-entities')
const { extensionFromMimeType } = await import('../src/shared/attachmentUtils')
const { parseCssColor } = await import('../src/renderer/src/utils/emailDarkMode')
type Account = import('../src/shared/types').Account
type SecretStore = import('../src/main/security/secrets').SecretStore

const secrets = { get: () => 'app-password' } as unknown as SecretStore
const account = {
  id: 'acc-1',
  provider: 'imap',
  name: 'Test User',
  email: 'user@example.com',
  color: '#888888',
  signatureHtml: '',
  imapHost: 'imap.example.com',
  isEnabled: true,
  calendarEnabled: false,
  syncStatus: 'idle'
} as Account

function mail(uid: number, id: string, opts: { from?: string; subject?: string; references?: string; daysAgo?: number } = {}): ServerMessage {
  const lines = [
    `From: ${opts.from ?? 'pat@example.org'}`,
    'To: user@example.com',
    `Subject: ${opts.subject ?? 'Contract'}`,
    `Message-ID: ${id}`,
    `Date: ${new Date(Date.now() - (opts.daysAgo ?? 1) * 86_400_000).toUTCString()}`,
    ...(opts.references ? [`References: ${opts.references}`] : []),
    'Content-Type: text/plain; charset=utf-8',
    '',
    `Body of ${id}`
  ]
  return { uid, id, raw: lines.join('\r\n') }
}
const idsIn = (path: string): string[] => server.folders.find((f) => f.path === path)?.messages.map((m) => m.id) ?? []
const setServer = (folders: ServerFolder[]): void => {
  server.folders = folders
  server.capabilities.set('MOVE', true)
  server.transfer = 'ok'
  server.lockFails = false
  server.offline = false
  server.connectMs = 0
  server.afterTransfer = undefined
  server.longestCommand = 0
  server.flagged = []
}

let dir: string
let db: InstanceType<typeof GlassmailDB>
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-mail-safety-'))
  db = new GlassmailDB(dir)
  db.upsertAccount(account)
})
afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('deleting a folder keeps the mail that was to be kept', () => {
  const receipts = (): ServerFolder[] => [
    { path: 'INBOX', messages: [] },
    { path: 'Archive', messages: [] },
    { path: 'Trash', specialUse: '\\Trash', messages: [] },
    { path: 'Receipts', messages: [mail(1, '<a@example.org>'), mail(2, '<b@example.org>')] }
  ]

  it('moves everything, then deletes the folder', async () => {
    setServer(receipts())
    await deleteImapFolder(account, secrets, 'Receipts', { moveMessagesToRole: 'archive' })
    expect(idsIn('Archive')).toEqual(['<a@example.org>', '<b@example.org>'])
    expect(server.folders.some((f) => f.path === 'Receipts')).toBe(false)
  })

  it.each([
    ['the server refuses the move', () => void (server.transfer = 'refused')],
    ['only part of the mail was moved', () => void (server.transfer = 'half')],
    ['the folder cannot be opened', () => void (server.lockFails = true)],
    [
      'a server without MOVE refuses the copy',
      () => {
        server.capabilities.delete('MOVE')
        server.transfer = 'refused'
      }
    ]
  ])('keeps the folder when %s', async (_name, arrange) => {
    setServer(receipts())
    arrange()
    await expect(deleteImapFolder(account, secrets, 'Receipts', { moveMessagesToRole: 'archive' })).rejects.toThrow()
    expect([...idsIn('Receipts'), ...idsIn('Archive')].sort()).toEqual(['<a@example.org>', '<b@example.org>'])
    expect(server.folders.some((f) => f.path === 'Receipts')).toBe(true)
  })

  it('still moves mail on a server without MOVE', async () => {
    setServer(receipts())
    server.capabilities.delete('MOVE')
    await deleteImapFolder(account, secrets, 'Receipts', { moveMessagesToRole: 'archive' })
    expect(idsIn('Archive')).toEqual(['<a@example.org>', '<b@example.org>'])
  })

  it('never chooses the folder being deleted, or one inside it, as the place to keep the mail', async () => {
    setServer([
      { path: 'INBOX', messages: [] },
      { path: 'Archive', messages: [mail(1, '<a@example.org>')] }
    ])
    await deleteImapFolder(account, secrets, 'Archive', { moveMessagesToRole: 'archive' })
    expect(idsIn('INBOX')).toEqual(['<a@example.org>'])

    setServer([
      { path: 'INBOX', messages: [] },
      { path: 'Old', messages: [mail(1, '<a@example.org>')] },
      { path: 'Old/Archive', messages: [mail(2, '<b@example.org>')] }
    ])
    await deleteImapFolder(account, secrets, 'Old', { moveMessagesToRole: 'archive' })
    expect(idsIn('INBOX').sort()).toEqual(['<a@example.org>', '<b@example.org>'])
  })

  it('deletes nothing when there is no Trash to move the mail to', async () => {
    setServer(receipts().filter((f) => f.path !== 'Trash'))
    await expect(deleteImapFolder(account, secrets, 'Receipts', { moveMessagesToRole: 'trash' })).rejects.toThrow(/Trash/)
    expect(idsIn('Receipts')).toHaveLength(2)
  })

  it('deletes no subfolder until the mail of every folder is safe', async () => {
    setServer([
      { path: 'INBOX', messages: [] },
      { path: 'Archive', messages: [] },
      { path: 'Old', messages: [mail(1, '<a@example.org>'), mail(3, '<c@example.org>')] },
      { path: 'Old/2024', messages: [mail(2, '<b@example.org>')] }
    ])
    server.transfer = 'half'
    await expect(deleteImapFolder(account, secrets, 'Old', { moveMessagesToRole: 'archive' })).rejects.toThrow()
    expect(server.folders.map((f) => f.path)).toEqual(['INBOX', 'Archive', 'Old', 'Old/2024'])
  })

  it('moves a very large folder in commands a server accepts', async () => {
    setServer(receipts())
    const many = Array.from({ length: 2500 }, (_, i) => mail(100_000 + i * 2, `<n${i}@example.org>`))
    server.folders.find((f) => f.path === 'Receipts')!.messages = many
    await deleteImapFolder(account, secrets, 'Receipts', { moveMessagesToRole: 'archive' })
    expect(idsIn('Archive')).toHaveLength(2500)
    expect(server.longestCommand).toBeLessThan(8000)
  })

  it('keeps a subfolder that receives mail while a later one is being moved', async () => {
    setServer([
      { path: 'INBOX', messages: [] },
      { path: 'Archive', messages: [] },
      { path: 'Old', messages: [mail(1, '<a@example.org>')] },
      { path: 'Old/2024', messages: [mail(2, '<b@example.org>')] }
    ])
    let transfers = 0
    server.afterTransfer = () => {
      transfers += 1
      if (transfers === 2) server.folders.find((f) => f.path === 'Old/2024')!.messages.push(mail(9, '<late@example.org>'))
    }
    await expect(deleteImapFolder(account, secrets, 'Old', { moveMessagesToRole: 'archive' })).rejects.toThrow()
    expect(idsIn('Old/2024')).toEqual(['<late@example.org>'])
  })

  it('still deletes the mail when that is what was chosen', async () => {
    setServer(receipts())
    await deleteImapFolder(account, secrets, 'Receipts', {})
    expect(server.folders.some((f) => f.path === 'Receipts')).toBe(false)
  })
})

describe('moving mail on a server without MOVE', () => {
  it('keeps the original when the copy is refused', async () => {
    setServer([
      { path: 'INBOX', messages: [mail(1, '<a@example.org>')] },
      { path: 'Archive', messages: [] }
    ])
    server.capabilities.delete('MOVE')
    server.transfer = 'refused'
    await expect(
      mutateImapMessages(account, secrets, {
        uids: [1],
        messageIdHeaders: ['<a@example.org>'],
        sourceRole: 'inbox',
        action: 'archive'
      })
    ).rejects.toThrow()
    expect(idsIn('INBOX')).toEqual(['<a@example.org>'])
  })
})

describe('emptying Junk or Trash', () => {
  const syncAll = () => syncImapAccountWithClient(account, new (ImapFlow as unknown as new () => never)(), db)
  const arrives = async (path: string, message: ServerMessage): Promise<void> => {
    server.folders.find((f) => f.path === path)!.messages.push(message)
    await syncAll()
  }
  const emptied = async (role: 'junk' | 'trash', sync = new SyncManager(db, secrets, () => undefined)): Promise<void> => {
    const ids = db.listThreads({ mailbox: role, limit: 100, offset: 0 }).map((t) => t.id)
    const snapshots = db.deleteMessagesInFolder(ids, role)
    await sync.syncThreadMutationToRemote(
      snapshots.map((s) => s.threadId),
      'delete',
      undefined,
      snapshots
    )
  }

  it('keeps a filed conversation that a junk message names', async () => {
    setServer([
      { path: 'INBOX', messages: [] },
      { path: 'Archive', specialUse: '\\Archive', messages: [mail(5, '<real@example.org>', { daysAgo: 9 })] },
      { path: 'Sent', specialUse: '\\Sent', messages: [mail(7, '<mine@example.com>', { from: 'user@example.com', references: '<real@example.org>', daysAgo: 8 })] },
      { path: 'Junk', specialUse: '\\Junk', messages: [] }
    ])
    await syncAll()
    await arrives('Junk', mail(5, '<spam@example.net>', { from: 'x@example.net', references: '<real@example.org>' }))
    // The conversation is still where it was filed, and the junk message stands alone
    expect(db.listThreads({ mailbox: 'junk', limit: 10, offset: 0 })).toHaveLength(1)
    expect(db.listThreads({ mailbox: 'junk', limit: 10, offset: 0 })[0].messageCount).toBe(1)

    await emptied('junk')
    expect(idsIn('Junk')).toEqual([])
    expect(idsIn('Archive')).toEqual(['<real@example.org>'])
    expect(idsIn('Sent')).toEqual(['<mine@example.com>'])
    expect(db.listThreads({ mailbox: 'junk', limit: 10, offset: 0 })).toEqual([])
  })

  it('takes only the junk messages out of a conversation that already mixes folders', async () => {
    setServer([
      { path: 'INBOX', messages: [] },
      { path: 'Archive', specialUse: '\\Archive', messages: [mail(5, '<real@example.org>', { daysAgo: 9 })] },
      { path: 'Trash', specialUse: '\\Trash', messages: [] }
    ])
    await syncAll()
    await arrives('Trash', mail(8, '<later@example.org>', { references: '<real@example.org>' }))
    expect(db.listThreads({ mailbox: 'trash', limit: 10, offset: 0 })[0].messageCount).toBe(2)

    await emptied('trash')
    expect(idsIn('Trash')).toEqual([])
    expect(idsIn('Archive')).toEqual(['<real@example.org>'])
    const [kept] = db.listThreads({ mailbox: 'archive', limit: 10, offset: 0 })
    expect(kept.messageCount).toBe(1)
    expect(db.listThreads({ mailbox: 'trash', limit: 10, offset: 0 })).toEqual([])
  })

  // What the desktop does when a conversation is moved
  it.each([
    ['after the server moved it', false],
    ['before the server heard of it', true]
  ])('takes back a delete %s without the message that was in Trash before', async (_name, offline) => {
    setServer([
      { path: 'INBOX', messages: [mail(6, '<new@example.org>', { references: '<old@example.org>', daysAgo: 1 })] },
      { path: 'Trash', specialUse: '\\Trash', messages: [mail(5, '<old@example.org>', { daysAgo: 9 })] }
    ])
    await syncAll()
    const [{ id, messageCount }] = inInbox()
    expect(messageCount).toBe(2)
    const sync = new SyncManager(db, secrets, () => undefined)
    server.offline = offline
    await moved(id, 'trash', sync)
    if (!offline) expect(idsIn('Trash').sort()).toEqual(['<new@example.org>', '<old@example.org>'])
    const undo = moveSnapshot(db.getThreadMetadata(id, { includeDuplicates: true })!, db.messagesTrashedBefore(id))
    db.moveThreads([id], 'inbox', 'Inbox', { undo: true })
    await sync.syncThreadMutationToRemote([id], 'move', 'inbox', [undo], 'Inbox')
    server.offline = false
    await sync.drainRemoteMutationOutbox(account.id)
    for (let i = 0; i < 2; i++) {
      expect(idsIn('INBOX')).toEqual(['<new@example.org>'])
      expect(idsIn('Trash')).toEqual(['<old@example.org>'])
      const shown = db.getThreadMetadata(id)!.messages.map((m) => `${m.messageIdHeader} ${m.folderRole}`)
      expect(shown.sort()).toEqual(['<new@example.org> inbox', '<old@example.org> trash'])
      await syncAll()
    }
    // A plain move out of Trash, not an undo, still takes the whole conversation
    await moved(id, 'trash', sync)
    await moved(id, 'inbox', sync)
    expect(idsIn('Trash')).toEqual([])
  })

  const moved = async (
    threadId: string,
    role: 'inbox' | 'archive' | 'trash' | 'junk',
    sync = new SyncManager(db, secrets, () => undefined)
  ): Promise<void> => {
    const d = db.getThreadMetadata(threadId, { includeDuplicates: true })!
    const snapshot = {
      threadId,
      accountId: d.accountId,
      folderRole: d.folderRole,
      folderName: d.folderName,
      messageRemoteIds: d.messages.map((m) => m.remoteId),
      messageFolders: d.messages.map((m) => ({
        id: m.id,
        remoteId: m.remoteId,
        messageIdHeader: m.messageIdHeader,
        folderRole: m.folderRole,
        folderName: m.folderName
      }))
    }
    db.moveThreads([threadId], role)
    await sync.syncThreadMutationToRemote([threadId], 'move', role, [snapshot])
  }
  const inInbox = () => db.listThreads({ mailbox: 'inbox', limit: 10, offset: 0 })
  const replied = (): ServerFolder[] => [
    { path: 'INBOX', messages: [mail(5, '<real@example.org>', { daysAgo: 2 })] },
    { path: 'Sent', specialUse: '\\Sent', messages: [mail(7, '<mine@example.com>', { from: 'user@example.com', references: '<real@example.org>', daysAgo: 3 })] },
    { path: 'Trash', specialUse: '\\Trash', messages: [] }
  ]

  it('keeps the reply in Sent when Trash is emptied before the move to Trash reached the server', async () => {
    setServer(replied())
    await syncAll()
    const [thread] = inInbox()
    expect(thread.messageCount).toBe(2)
    server.offline = true
    await moved(thread.id, 'trash')
    server.offline = false
    await emptied('trash')
    expect(idsIn('INBOX')).toEqual([])
    expect(idsIn('Trash')).toEqual([])
    expect(idsIn('Sent')).toEqual(['<mine@example.com>'])
  })

  const sentCopies = () => db.listThreads({ mailbox: 'sent', limit: 10, offset: 0 }).map((t) => t.messageCount)

  it('still shows the reply under Sent after its conversation was trashed and Trash emptied', async () => {
    setServer(replied())
    await syncAll()
    expect(sentCopies()).toEqual([2])
    await moved(inInbox()[0].id, 'trash')
    await emptied('trash')
    expect(sentCopies()).toEqual([1])
    await syncAll()
    expect(sentCopies()).toEqual([1])
    expect(idsIn('Sent')).toEqual(['<mine@example.com>'])
  })

  it('leaves the reply in Sent when the conversation goes to Trash and back', async () => {
    setServer(replied())
    await syncAll()
    const [{ id }] = inInbox()
    await moved(id, 'trash')
    await moved(id, 'inbox')
    expect(idsIn('INBOX')).toEqual(['<real@example.org>'])
    expect(idsIn('Sent')).toEqual(['<mine@example.com>'])
    expect(db.getThreadMetadata(id)!.messages.map((m) => m.folderRole).sort()).toEqual(['inbox', 'sent'])
    await syncAll()
    expect(inInbox().map((t) => t.messageCount)).toEqual([2])
  })

  it.each(['archive', 'trash', 'junk'] as const)('keeps a conversation in %s when its newest message is a sent reply', async (role) => {
    setServer([
      { path: 'INBOX', messages: [mail(5, '<real@example.org>', { daysAgo: 4 })] },
      { path: 'Sent', specialUse: '\\Sent', messages: [mail(7, '<mine@example.com>', { from: 'user@example.com', references: '<real@example.org>', daysAgo: 2 })] },
      { path: 'Archive', specialUse: '\\Archive', messages: [] },
      { path: 'Trash', specialUse: '\\Trash', messages: [] },
      { path: 'Junk', specialUse: '\\Junk', messages: [] }
    ])
    await syncAll()
    await moved(inInbox()[0].id, role)
    // As after a restart, when nothing but the stored messages says where it is
    ;(db as unknown as { recentMutations: Map<string, unknown> }).recentMutations.clear()
    const shown = () => db.listThreads({ mailbox: role, limit: 10, offset: 0 }).map((t) => t.messageCount)
    await syncAll()
    await syncAll()
    expect(shown()).toEqual([2])
    expect(sentCopies()).toEqual([2])
    await arrives('Sent', mail(8, '<mine2@example.com>', { from: 'user@example.com', references: '<real@example.org>', daysAgo: 1 }))
    expect(shown()).toEqual([3])
    if (role === 'archive') return
    await emptied(role)
    expect(idsIn(role === 'trash' ? 'Trash' : 'Junk')).toEqual([])
    expect(idsIn('Sent')).toHaveLength(2)
    expect(sentCopies()).toEqual([2])
  })

  it('moves the reply to Trash too once the rest of its conversation is there, and finds it by search until then', async () => {
    setServer(replied())
    await syncAll()
    const [{ id }] = inInbox()
    const found = () => db.searchThreads({ textQuery: 'mine' } as never).map((t) => t.id)
    await moved(id, 'trash')
    await syncAll()
    expect(idsIn('Sent')).toEqual(['<mine@example.com>'])
    expect(found()).toEqual([id])
    // Delete again, from the Sent list
    await moved(id, 'trash')
    expect(idsIn('Sent')).toEqual([])
    expect(idsIn('Trash').sort()).toEqual(['<mine@example.com>', '<real@example.org>'])
    expect(sentCopies()).toEqual([])
    expect(found()).toEqual([])
  })

  it('moves a message to Trash from the Sent list', async () => {
    setServer([
      { path: 'INBOX', messages: [] },
      { path: 'Sent', specialUse: '\\Sent', messages: [mail(7, '<mine@example.com>', { from: 'user@example.com' })] },
      { path: 'Trash', specialUse: '\\Trash', messages: [] }
    ])
    await syncAll()
    await moved(db.listThreads({ mailbox: 'sent', limit: 10, offset: 0 })[0].id, 'trash')
    expect(idsIn('Trash')).toEqual(['<mine@example.com>'])
  })

  it('keeps every reply when Trash is emptied while several moves are still under way', async () => {
    const n = [1, 2, 3, 4, 5, 6]
    setServer([
      { path: 'INBOX', messages: n.map((i) => mail(i, `<real${i}@example.org>`, { subject: `Topic ${i}` })) },
      { path: 'Sent', specialUse: '\\Sent', messages: n.map((i) => mail(i, `<mine${i}@example.com>`, { from: 'user@example.com', subject: `Topic ${i}`, references: `<real${i}@example.org>`, daysAgo: 3 })) },
      { path: 'Trash', specialUse: '\\Trash', messages: [mail(1, '<older@example.org>', { subject: 'Older' })] }
    ])
    await syncAll()
    const sync = new SyncManager(db, secrets, () => undefined)
    server.connectMs = 25
    const moves = inInbox().map((t) => moved(t.id, 'trash', sync))
    await new Promise((done) => setTimeout(done, 60))
    await Promise.all([...moves, emptied('trash', sync)])
    expect(idsIn('Sent').sort()).toEqual(n.map((i) => `<mine${i}@example.com>`))
    expect(idsIn('INBOX')).toEqual([])
    expect(idsIn('Trash')).not.toContain('<older@example.org>')
  })

  it.each(['trash', 'junk'] as const)('never reaches into the Inbox when the %s folder is gone from the server', async (role) => {
    const path = role === 'trash' ? 'Trash' : 'Junk'
    const both = mail(5, '<copy@example.org>')
    setServer([
      { path: 'INBOX', messages: [] },
      { path, specialUse: `\\${path}`, messages: [both] }
    ])
    await syncAll()
    setServer([{ path: 'INBOX', messages: [{ ...both, uid: 9 }] }])
    await emptied(role)
    expect(idsIn('INBOX')).toEqual(['<copy@example.org>'])
  })

  it.each(['delete', 'trash', 'read'] as const)('never does a %s to an Inbox message because the folder of the chosen one was renamed', async (action) => {
    const unrelated = mail(5, '<unrelated@example.org>')
    setServer([
      { path: 'INBOX', messages: [unrelated] },
      { path: 'Filed 2025', messages: [mail(5, '<chosen@example.org>')] },
      { path: 'Trash', specialUse: '\\Trash', messages: [] }
    ])
    // The chosen message came without a Message-ID, so only its number is known
    await mutateImapMessages(account, secrets, {
      uids: [5], messageIdHeaders: [''], senders: ['pat@example.org'], sourceRole: 'custom', sourceFolderName: 'Filed', action
    })
    expect(idsIn('INBOX')).toEqual(['<unrelated@example.org>'])
    expect(server.folders[0].messages).toEqual([unrelated])
    expect(server.flagged).toEqual([])
  })

  it('leaves the message of another sender that copied the Message-ID', async () => {
    setServer([
      { path: 'INBOX', messages: [] },
      { path: 'Trash', specialUse: '\\Trash', messages: [mail(5, '<copy@example.org>')] }
    ])
    await syncAll()
    setServer([
      { path: 'INBOX', messages: [mail(9, '<copy@example.org>')] },
      { path: 'Trash', specialUse: '\\Trash', messages: [mail(8, '<copy@example.org>', { from: 'other@example.net' })] }
    ])
    await emptied('trash')
    expect(idsIn('Trash')).toEqual(['<copy@example.org>'])
    expect(idsIn('INBOX')).toEqual(['<copy@example.org>'])
  })

  it('says at once that an account has no Trash folder instead of retrying', async () => {
    setServer([{ path: 'INBOX', messages: [mail(5, '<two@example.org>')] }])
    await syncAll()
    await moved(inInbox()[0].id, 'trash')
    const failed = db.listRemoteMutations({ accountIds: [account.id], status: 'failed' })
    expect(failed.map((m) => m.lastError)).toEqual([expect.stringMatching(/no Trash folder/)])
  })

  it('keeps a message that is already in Trash when the rest of its conversation is moved there', async () => {
    setServer([
      { path: 'INBOX', messages: [mail(5, '<two@example.org>', { references: '<one@example.org>' })] },
      { path: 'Trash', specialUse: '\\Trash', messages: [mail(5, '<one@example.org>', { daysAgo: 3 })] }
    ])
    await syncAll()
    const [thread] = inInbox()
    expect(thread.messageCount).toBe(2)
    await moved(thread.id, 'trash')
    expect(idsIn('Trash').sort()).toEqual(['<one@example.org>', '<two@example.org>'])
  })

  it('leaves mail where it is when the account has no Trash folder', async () => {
    setServer([{ path: 'INBOX', messages: [mail(5, '<two@example.org>')] }])
    await expect(
      mutateImapMessages(account, secrets, { uids: [5], messageIdHeaders: ['<two@example.org>'], sourceRole: 'inbox', action: 'trash' })
    ).rejects.toThrow(/no Trash folder/)
    expect(idsIn('INBOX')).toEqual(['<two@example.org>'])
  })

  it('empties Trash on the server even when the message has a newer number there', async () => {
    setServer([{ path: 'INBOX', messages: [mail(5, '<real@example.org>')] }, { path: 'Trash', specialUse: '\\Trash', messages: [mail(5, '<other@example.org>', { subject: 'Other' })] }])
    await syncAll()
    const [{ id }] = inInbox()
    const known = db.getThreadMetadata(id)!.messages[0]
    await moved(id, 'trash')
    await mutateImapMessages(account, secrets, { uids: [Number(known.remoteId)], messageIdHeaders: ['<real@example.org>'], senders: ['pat@example.org'], sourceRole: 'trash', action: 'delete' })
    expect(idsIn('Trash')).toEqual(['<other@example.org>'])
  })

  it('applies the same rule to a delete that was queued before this rule existed', async () => {
    setServer([
      { path: 'INBOX', messages: [] },
      { path: 'Archive', specialUse: '\\Archive', messages: [mail(5, '<real@example.org>')] },
      { path: 'Trash', specialUse: '\\Trash', messages: [mail(8, '<later@example.org>')] }
    ])
    const row = (id: string, uid: string, messageIdHeader: string, folderRole: 'archive' | 'trash') => ({ id, remoteId: uid, messageIdHeader, folderRole, folderName: folderRole })
    const rows = [row('r1', '5', '<real@example.org>', 'archive'), row('r2', '8', '<later@example.org>', 'trash')]
    db.enqueueRemoteMutation({
      accountId: account.id,
      threadId: `${account.id}|old`,
      action: 'delete',
      snapshotJson: JSON.stringify({ threadId: `${account.id}|old`, accountId: account.id, folderRole: 'trash', messageRemoteIds: ['5', '8'], messageFolders: rows })
    })
    await new SyncManager(db, secrets, () => undefined).drainRemoteMutationOutbox(account.id)
    expect(idsIn('Trash')).toEqual([])
    expect(idsIn('Archive')).toEqual(['<real@example.org>'])
  })

  const spamJoins = async (): Promise<string> => {
    setServer([
      { path: 'INBOX', messages: [] },
      { path: 'Archive', specialUse: '\\Archive', messages: [mail(5, '<real@example.org>', { daysAgo: 9 })] },
      { path: 'Trash', specialUse: '\\Trash', messages: [] },
      { path: 'Junk', specialUse: '\\Junk', messages: [] }
    ])
    await syncAll()
    await arrives('INBOX', mail(3, '<spam@example.net>', { from: 'x@example.net', references: '<real@example.org>' }))
    expect(inInbox()[0].messageCount).toBe(2)
    return inInbox()[0].id
  }

  it.each([
    ['Junk is emptied at once', async () => {}],
    ['Junk is emptied after a sync', syncAll]
  ])('marks only the Inbox message as junk when it joined a filed conversation, and %s', async (_name, between) => {
    const threadId = await spamJoins()
    await moved(threadId, 'junk')
    expect(idsIn('Junk')).toEqual(['<spam@example.net>'])
    expect(idsIn('Archive')).toEqual(['<real@example.org>'])
    await between()
    await emptied('junk')
    expect(idsIn('Junk')).toEqual([])
    expect(idsIn('Archive')).toEqual(['<real@example.org>'])
    expect(db.listThreads({ mailbox: 'archive', limit: 10, offset: 0 }).map((t) => t.messageCount)).toEqual([1])
  })

  it.each(['inbox', 'trash'] as const)('leaves the filed message alone when the junk one goes from Junk to %s', async (role) => {
    const threadId = await spamJoins()
    await moved(threadId, 'junk')
    await moved(threadId, role)
    expect(idsIn(role === 'inbox' ? 'INBOX' : 'Trash')).toEqual(['<spam@example.net>'])
    expect(idsIn('Archive')).toEqual(['<real@example.org>'])
    const roles = db.getThreadMetadata(threadId)!.messages.map((m) => m.folderRole).sort()
    expect(roles).toEqual(['archive', role].sort())
  })

  it('shows a conversation marked as junk once after the next sync', async () => {
    setServer([
      { path: 'INBOX', messages: [mail(5, '<one@example.org>', { daysAgo: 3 }), mail(6, '<two@example.org>', { references: '<one@example.org>' })] },
      { path: 'Junk', specialUse: '\\Junk', messages: [] }
    ])
    await syncAll()
    await moved(inInbox()[0].id, 'junk')
    await syncAll()
    await syncAll()
    expect(db.listThreads({ mailbox: 'junk', limit: 10, offset: 0 })).toHaveLength(1)
  })

  it('shows a conversation with a sent reply once after it was marked as junk', async () => {
    setServer([
      { path: 'INBOX', messages: [mail(5, '<one@example.org>', { daysAgo: 4 }), mail(6, '<two@example.org>', { references: '<one@example.org>', daysAgo: 2 })] },
      { path: 'Sent', specialUse: '\\Sent', messages: [mail(7, '<mine@example.com>', { from: 'user@example.com', references: '<one@example.org>', daysAgo: 3 })] },
      { path: 'Junk', specialUse: '\\Junk', messages: [] }
    ])
    await syncAll()
    await moved(inInbox()[0].id, 'junk')
    await syncAll()
    await syncAll()
    expect(db.listThreads({ mailbox: 'junk', limit: 10, offset: 0 })).toHaveLength(1)
    await emptied('junk')
    expect(idsIn('Sent')).toEqual(['<mine@example.com>'])
    expect(db.listThreads({ mailbox: 'sent', limit: 10, offset: 0 })).toHaveLength(1)
  })

  it('lets go of a trashed conversation after a while even when it was trashed while being marked read', async () => {
    setServer(replied())
    await syncAll()
    const [{ id }] = inInbox()
    db.enqueueRemoteMutation({ accountId: account.id, threadId: id, action: 'read', snapshotJson: '{}' })
    db.moveThreads([id], 'trash')
    for (const m of db.listRemoteMutations({ accountIds: [account.id], status: 'all' })) db.deleteRemoteMutation(m.id)
    const guards = (db as unknown as { recentMutations: Map<string, { expiresAt: number }> }).recentMutations
    expect(guards.get(id)!.expiresAt).toBeLessThan(Date.now() + 10 * 60_000)
  })

  it('removes only the rows of the conversation being deleted, whatever numbers others have', () => {
    const at = (threadId: string, id: string, remoteId: string, folderRole: 'archive' | 'trash', date: number) =>
      db.upsertMessageAndThread(
        {
          id, accountId: account.id, threadId, remoteId, from: { name: 'P', email: 'pat@example.org' }, to: [], cc: [], bcc: [],
          subject: id, snippet: '', bodyText: '', bodyHtml: '', date, isRead: true, isStarred: false, isDraft: false, isSent: false,
          folderRole, folderName: folderRole, labels: [], category: 'people', hasAttachments: false, attachments: []
        } as never,
        threadId
      )
    at('t1', 'filed', '5', 'archive', 1000)
    at('t1', 'gone', '6', 'trash', 2000)
    at('t2', 'other', '6', 'trash', 3000)
    db.deleteMessagesInFolder(['t1'], 'trash')
    expect(db.getThreadMetadata('t1')!.messages.map((m) => m.id)).toEqual(['filed'])
    expect(db.getThreadMetadata('t2')!.messages.map((m) => m.id)).toEqual(['other'])
  })

  it('gives a junk message its own conversation even when it copies a stored Message-ID', async () => {
    setServer([
      { path: 'INBOX', messages: [] },
      { path: 'Archive', specialUse: '\\Archive', messages: [mail(5, '<real@example.org>', { daysAgo: 9 })] },
      { path: 'Junk', specialUse: '\\Junk', messages: [] }
    ])
    await syncAll()
    await arrives('Junk', mail(6, '<real@example.org>'))
    expect(db.listThreads({ mailbox: 'archive', limit: 10, offset: 0 })).toHaveLength(1)
    expect(db.listThreads({ mailbox: 'junk', limit: 10, offset: 0 })).toHaveLength(1)
  })
})

describe('one odd email cannot stop Gmail sync', () => {
  const body = (html: string) => ({ mimeType: 'text/html', body: { data: Buffer.from(html).toString('base64url') } })

  it('reads names every JavaScript object has as plain tags, entities and colours', () => {
    for (const name of ['constructor', 'valueof', 'hasownproperty', '__proto__']) {
      expect(htmlToText(`<p>Hello</p><${name}>there</${name}>`)).toMatch(/^Hello\s+.*there/s)
      expect(decodeHtmlEntities(`&${name};`)).toBe(`&${name};`)
      expect(parseCssColor(name, true)).toBeNull()
      expect(extensionFromMimeType(name)).toBe('')
    }
  })

  it('reads a very long list of recipients quickly', async () => {
    const started = performance.now()
    expect(parseAddressList(','.repeat(400_000))).toEqual([])
    expect(parseAddressList('"'.repeat(400_001))).toHaveLength(1)
    expect(parseAddressList(' '.repeat(400_000) + '<')).toHaveLength(1)
    expect(performance.now() - started).toBeLessThan(500)
    expect(parseAddressList('"Lee, Pat" <pat@example.org>, sam@example.org,, Kim <kim@example.org>')).toEqual([
      { name: 'Lee, Pat', email: 'pat@example.org' },
      { name: 'sam', email: 'sam@example.org' },
      { name: 'Kim', email: 'kim@example.org' }
    ])
    for (const stray of ['"Pat <pat@example.org>, sam@example.org, "Kim, Jr" <kim@example.org>', 'Pat 5" <pat@example.org>, sam@example.org, kim@example.org']) {
      expect(parseAddressList(stray).map((a) => a.email)).toContain('sam@example.org')
    }
  })

  it('stores the odd message and the ones after it, and moves on', async () => {
    const gmailAccount = { ...account, id: 'gm-1', provider: 'gmail', email: 'me@example.com' } as Account
    db.upsertAccount(gmailAccount)
    db.setGmailHistoryId('gm-1', '100')
    resetGmailSyncRuntimeCache()
    const get = async ({ id }: { id: string }) => {
      const payload: Record<string, unknown> = {
        ...body(id === 'm1' ? '<constructor>one</constructor>' : '<p>two</p>'),
        headers: [{ name: 'From', value: 'pat@example.org' }, { name: 'Subject', value: id }]
      }
      // A part no parser can read, whatever the reason
      if (id === 'm2') Object.defineProperty(payload, 'mimeType', { get: () => { throw new Error('unreadable part') } })
      return { data: { id, threadId: id, labelIds: ['INBOX'], internalDate: String(Date.now()), snippet: `Snippet ${id}`, payload } }
    }
    const added = ['m1', 'm2', 'm3'].map((id) => ({ message: { id, labelIds: ['INBOX'] } }))
    const gmail = {
      users: {
        getProfile: async () => ({ data: { historyId: '200' } }),
        labels: { list: async () => ({ data: { labels: [] } }) },
        history: { list: async () => ({ data: { historyId: '200', history: [{ id: '150', messagesAdded: added }] } }) },
        messages: { list: async () => ({ data: { messages: added.map((a) => a.message) } }), get }
      }
    } as unknown as gmail_v1.Gmail
    await syncGmailAccountWithClient(gmailAccount, gmail, db)
    const stored = db.listThreads({ accountIds: ['gm-1'], mailbox: 'inbox', limit: 10, offset: 0 })
    expect(stored.map((t) => t.subject).sort()).toEqual(['m1', 'm2', 'm3'])
    expect(db.getThreadDetail('gm-1|m2')?.messages[0].bodyText).toBe('Snippet m2')
    expect(db.getGmailHistoryId('gm-1')).toBe('200')
  })
})

describe('calendar times are worked out within a limit', () => {
  const calendar = (zone: string[], event: string[]) =>
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      ...(zone.length
        ? ['BEGIN:VTIMEZONE', 'TZID:Z', 'BEGIN:STANDARD', 'TZOFFSETFROM:-0500', 'TZOFFSETTO:-0600', ...zone, 'END:STANDARD', 'END:VTIMEZONE']
        : []),
      'BEGIN:VEVENT',
      'UID:one@example.org',
      'SUMMARY:Lunch',
      ...event,
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n')
  const inZone = ['DTSTART;TZID=Z:20270105T120000', 'DTEND;TZID=Z:20270105T130000']
  const under = (ms: number, work: () => void): void => {
    const start = performance.now()
    work()
    expect(performance.now() - start).toBeLessThan(ms)
  }

  it.each([
    ['a zone that changes every second', ['DTSTART:19700101T000000', 'RRULE:FREQ=SECONDLY'], inZone],
    ['a zone rule that never matches', ['DTSTART:19700101T000000', 'RRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30'], inZone],
    ['a zone rule with an endless step', ['DTSTART:19700101T000000', 'RRULE:FREQ=DAILY;INTERVAL=999999999999'], inZone],
    ['a zone rule whose first month never comes', ['DTSTART:20230201T000000', 'RRULE:FREQ=MONTHLY;INTERVAL=48;BYDAY=5MO'], inZone],
    ['an event of absurd length', [], ['DTSTART:20270105T120000Z', 'DURATION:P999999999999999W']],
    ['an event of absurd negative length', [], ['DTSTART:20270105T120000Z', 'DURATION:-P999999999999999D']],
    ['an event that repeats with an endless step', [], ['DTSTART:20270105T120000Z', 'RRULE:FREQ=DAILY;INTERVAL=999999999999']],
    ['an event with an endless step in hours', [], ['DTSTART:20270105T120000Z', 'RRULE:FREQ=HOURLY;INTERVAL=999999999999']],
    ['an event with the longest step allowed', [], ['DTSTART:20270105T120000Z', 'RRULE:FREQ=HOURLY;INTERVAL=1000000;BYMONTHDAY=31;BYMONTH=2']]
  ])('returns quickly for %s', (_name, zone, event) => {
    under(1500, () => void parseIcsInvite(calendar(zone, event)))
    under(2500, () => void ingestIcsText(calendar(zone, event), account, 'cal', 'Cal', 'ics', true, db))
  })

  it('stays quick when a calendar holds many such zones and events', () => {
    const zones = Array.from({ length: 300 }, (_, i) =>
      ['BEGIN:VTIMEZONE', `TZID:Z${i}`, 'BEGIN:STANDARD', 'TZOFFSETFROM:-0500', 'TZOFFSETTO:-0600', 'DTSTART:19700101T000000', 'RRULE:FREQ=SECONDLY;BYSECOND=59,3,41,0', 'END:STANDARD', 'END:VTIMEZONE'].join('\r\n')
    )
    const events = Array.from({ length: 1500 }, (_, i) =>
      ['BEGIN:VEVENT', `UID:${i}@example.org`, `DTSTART;TZID=Z${i % 300}:20270105T120000`, 'END:VEVENT'].join('\r\n')
    )
    const plain = ['BEGIN:VEVENT', 'UID:plain@example.org', 'DTSTART:20270105T120000Z', 'SUMMARY:Plain', 'END:VEVENT'].join('\r\n')
    const ics = ['BEGIN:VCALENDAR', ...zones, ...events, plain, 'END:VCALENDAR'].join('\r\n')
    let stored = 0
    under(8000, () => void (stored = ingestIcsText(ics, account, 'cal', 'Cal', 'ics', true, db)))
    expect(stored).toBeGreaterThan(0)
  })

  const event = (uid: string, ...lines: string[]) => ['BEGIN:VEVENT', `UID:${uid}@example.org`, ...lines, 'END:VEVENT']
  const wrap = (...parts: string[][]) => ['BEGIN:VCALENDAR', ...parts.flat(), 'END:VCALENDAR'].join('\r\n')
  const store = (ics: string): number => ingestIcsText(ics, account, 'cal', 'Cal', 'ics', true, db)

  it.each([
    [
      'very many changed occurrences',
      () => wrap(
        Array.from({ length: 1900 }, (_, i) => event(`e${i}`, 'DTSTART:20270105T120000Z')).flat(),
        Array.from({ length: 20_000 }, () => ['BEGIN:VEVENT', 'RECURRENCE-ID:20270101T000000Z', 'END:VEVENT']).flat()
      )
    ],
    [
      'a zone with very many parts',
      () => wrap(
        ['BEGIN:VTIMEZONE', 'TZID:Z', ...Array.from({ length: 1000 }, (_, i) => ['BEGIN:STANDARD', `DTSTART:${1000 + i}0101T000000`, 'TZOFFSETFROM:-0500', 'TZOFFSETTO:-0600', 'END:STANDARD']).flat(), 'END:VTIMEZONE'],
        Array.from({ length: 1300 }, (_, i) => event(`e${i}`, `DTSTART;TZID=Z:${2027 + i}0105T120000`)).flat()
      )
    ],
    [
      'an event with very many excluded dates',
      () => wrap(event('e', 'DTSTART:20270105T120000Z', 'RRULE:FREQ=DAILY', `EXDATE:${Array.from({ length: 290_000 }, (_, i) => `2027${String(1 + (i % 12)).padStart(2, '0')}05T120000Z`).join(',')}`))
    ],
    [
      'very many zones and events',
      () => wrap(
        Array.from({ length: 25_000 }, (_, i) => ['BEGIN:VTIMEZONE', `TZID:Z${i}`, 'BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:-0500', 'TZOFFSETTO:-0600', 'END:STANDARD', 'END:VTIMEZONE']).flat(),
        Array.from({ length: 2000 }, (_, i) => event(`e${i}`, `DTSTART;TZID=Z${24_999 - i}:20270105T120000`)).flat()
      )
    ],
    ['a line with very many parameters', () => wrap(event('e', 'DTSTART:20270105T120000Z', `DESCRIPTION${';X=Y'.repeat(1_200_000)}:x`))],
    ['one very long line', () => wrap(event('e', 'DTSTART:20270105T120000Z', `DESCRIPTION:${'a'.repeat(5_000_000)}`))],
    ['one very long folded line', () => wrap(event('e', 'DTSTART:20270105T120000Z', `DESCRIPTION:${Array.from({ length: 65_000 }, () => 'a'.repeat(70)).join('\r\n ')}`))],
    [
      'excluded dates in a zone it does not define and very many empty ones',
      () => wrap(
        Array.from({ length: 90_000 }, (_, i) => ['BEGIN:VTIMEZONE', `TZID:Z${i}`, 'END:VTIMEZONE']).flat(),
        event('e', 'DTSTART:20270105T120000Z', 'RRULE:FREQ=DAILY', ...Array.from({ length: 3000 }, (_, i) => `EXDATE;TZID=Nowhere:2027${String(1 + (i % 12)).padStart(2, '0')}05T120000`))
      )
    ]
  ])('stays quick with %s', (_name, build) => {
    const ics = build()
    expect(ics.length).toBeLessThan(5 * 1024 * 1024 * 1.4)
    under(6000, () => void store(ics.slice(0, 5 * 1024 * 1024)))
  })

  it('keeps single events of a large ordinary calendar', () => {
    const zone = (id: string, from: string, to: string) => [
      'BEGIN:VTIMEZONE', `TZID:${id}`,
      'BEGIN:STANDARD', 'DTSTART:16010101T020000', `TZOFFSETFROM:${to}`, `TZOFFSETTO:${from}`, 'RRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=11', 'END:STANDARD',
      'BEGIN:DAYLIGHT', 'DTSTART:16010101T020000', `TZOFFSETFROM:${from}`, `TZOFFSETTO:${to}`, 'RRULE:FREQ=YEARLY;BYDAY=2SU;BYMONTH=3', 'END:DAYLIGHT',
      'END:VTIMEZONE'
    ]
    const ics = wrap(
      zone('Central', '-0600', '-0500'),
      zone('Pacific', '-0800', '-0700'),
      Array.from({ length: 1500 }, (_, i) => event(`s${i}`, 'DTSTART;TZID=Central:20150105T090000', 'RRULE:FREQ=WEEKLY')).flat(),
      Array.from({ length: 100 }, (_, i) => event(`one${i}`, 'DTSTART;TZID=Pacific:20270112T090000')).flat()
    )
    expect(store(ics)).toBeGreaterThanOrEqual(100)
  })

  const newYork = [
    'BEGIN:VTIMEZONE', 'TZID:NY',
    'BEGIN:DAYLIGHT', 'DTSTART:20070311T020000', 'TZOFFSETFROM:-0500', 'TZOFFSETTO:-0400', 'RRULE:FREQ=YEARLY;BYDAY=2SU;BYMONTH=3', 'END:DAYLIGHT',
    'BEGIN:STANDARD', 'DTSTART:16010101T020000', 'TZOFFSETFROM:-0400', 'TZOFFSETTO:-0500', 'RRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=11', 'END:STANDARD',
    'END:VTIMEZONE'
  ]
  const stored = (ics: string): Map<string, string> => {
    const rows: { remoteId: string; startAt: number }[] = []
    ingestIcsText(ics, account, 'cal', 'Cal', 'ics', true, { upsertCalendarEventsBatch: (r: typeof rows) => void rows.push(...r) } as never)
    // Of a series, the latest occurrence
    rows.sort((a, b) => a.startAt - b.startAt)
    return new Map(rows.map((r) => [r.remoteId.split('@')[0], new Date(r.startAt).toISOString()]))
  }

  it('keeps the right hour for events around one dated in the far future', () => {
    const got = stored(wrap(
      newYork,
      event('before', 'DTSTART;TZID=NY:20261201T100000'),
      ...Array.from({ length: 20 }, (_, i) => event(`far${i}`, `DTSTART;TZID=NY:${9999 - i}0101T100000`)),
      event('winter', 'DTSTART;TZID=NY:20261215T100000'),
      event('summer', 'DTSTART;TZID=NY:20270715T100000')
    ))
    expect(got.get('before')).toBe('2026-12-01T15:00:00.000Z')
    expect(got.get('winter')).toBe('2026-12-15T15:00:00.000Z')
    expect(got.get('summer')).toBe('2027-07-15T14:00:00.000Z')
    expect(got.size).toBe(23)
  })

  it('never reads a zone that was only half worked out', () => {
    const parts = Array.from({ length: 30_000 }, () => ['BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:-0500', 'TZOFFSETTO:-0600', 'END:STANDARD']).flat()
    const got = stored(wrap([...newYork.slice(0, -1), ...parts, 'END:VTIMEZONE'], event('a', 'DTSTART;TZID=NY:20261215T100000'), event('b', 'DTSTART;TZID=NY:20261216T100000'), event('utc', 'DTSTART:20261216T100000Z')))
    expect([...got.keys()]).toEqual(['utc'])
  })

  it('shows a repeating event however long ago it began', () => {
    const start = (years: number) => `${new Date().getUTCFullYear() - years}0106T150000Z`
    const got = stored(wrap(event('daily', `DTSTART:${start(3)}`, 'RRULE:FREQ=DAILY'), event('weekly', `DTSTART:${start(12)}`, 'RRULE:FREQ=WEEKLY')))
    expect([...got.keys()].sort()).toEqual(['daily', 'weekly'])
    expect(Date.parse(got.get('daily')!)).toBeGreaterThan(Date.now())
  })

  it('shows what is coming up in a series that repeats many times a day', () => {
    const rows: { remoteId: string; startAt: number }[] = []
    // Far more hours than are kept for one series, but few enough to work out on a slow computer
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().replace(/-|:|\.\d+/g, '')
    ingestIcsText(
      wrap(event('hourly', `DTSTART:${daysAgo(60)}`, 'RRULE:FREQ=HOURLY'), event('daily', `DTSTART:${daysAgo(400)}`, 'RRULE:FREQ=DAILY')),
      account, 'cal', 'Cal', 'ics', true, { upsertCalendarEventsBatch: (r: typeof rows) => void rows.push(...r) } as never
    )
    const days = (id: string) => rows.filter((r) => r.remoteId.startsWith(id)).map((r) => (r.startAt - Date.now()) / 86_400_000)
    expect(days('hourly').some((d) => d > 0 && d < 1)).toBe(true)
    expect(Math.max(...days('daily'))).toBeGreaterThan(240)
    expect(Math.min(...days('daily'))).toBeLessThan(-100)
  })

  it('gives the time to what is coming up before what has passed', () => {
    const rows: { remoteId: string; startAt: number }[] = []
    const year = new Date().getUTCFullYear() - 2
    ingestIcsText(
      wrap(Array.from({ length: 90 }, (_, i) => event(`w${i}`, `DTSTART:${year}0106T150000Z`, 'RRULE:FREQ=WEEKLY')).flat()),
      account, 'cal', 'Cal', 'ics', true, { upsertCalendarEventsBatch: (r: typeof rows) => void rows.push(...r) } as never
    )
    expect(new Set(rows.filter((r) => r.startAt > Date.now()).map((r) => r.remoteId)).size).toBe(90)
  })

  it('keeps an invite that carries a large attachment', () => {
    const invite = parseIcsInvite(wrap(['METHOD:REQUEST'], event('e', 'SUMMARY:Lunch', 'DTSTART:20270105T120000Z', `ATTACH;ENCODING=BASE64;VALUE=BINARY:${Array.from({ length: 8000 }, () => 'QUJD'.repeat(18)).join('\r\n ')}`)))
    expect(invite).toMatchObject({ summary: 'Lunch', startIso: '2027-01-05T12:00:00.000Z' })
  })

  it('lets a changed occurrence replace the one its series would give', () => {
    const upserted: { id: string; title: string }[] = []
    const fake = { upsertCalendarEventsBatch: (rows: { id: string; title: string }[]) => void upserted.push(...rows) } as never
    const start = new Date(Date.now() + 7 * 86_400_000).toISOString().replace(/[-:]|\.\d+/g, '')
    ingestIcsText(
      wrap(event('s', `RECURRENCE-ID:${start}`, `DTSTART:${start}`, 'SUMMARY:Changed'), event('s', `DTSTART:${start}`, 'RRULE:FREQ=WEEKLY;COUNT=3', 'SUMMARY:Series')),
      account, 'cal', 'Cal', 'ics', true, fake
    )
    const final = new Map(upserted.map((r) => [r.id, r.title]))
    expect([...final.values()].sort()).toEqual(['Changed', 'Series', 'Series'])
  })

  it('still reads ordinary zones, including rules that start in 1601', () => {
    const outlook = [
      'BEGIN:VCALENDAR', 'METHOD:REQUEST',
      'BEGIN:VTIMEZONE', 'TZID:Central Standard Time',
      'BEGIN:STANDARD', 'DTSTART:16010101T020000', 'TZOFFSETFROM:-0500', 'TZOFFSETTO:-0600', 'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11', 'END:STANDARD',
      'BEGIN:DAYLIGHT', 'DTSTART:16010101T020000', 'TZOFFSETFROM:-0600', 'TZOFFSETTO:-0500', 'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3', 'END:DAYLIGHT',
      'END:VTIMEZONE',
      'BEGIN:VEVENT', 'UID:o@example.org', 'SUMMARY:Review', 'DTSTART;TZID=Central Standard Time:20270705T090000', 'DURATION:P1DT2H', 'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n')
    expect(parseIcsInvite(outlook)).toMatchObject({
      summary: 'Review',
      startIso: '2027-07-05T14:00:00.000Z',
      endIso: '2027-07-06T16:00:00.000Z'
    })
  })
})
