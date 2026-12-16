import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Readable } from 'stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImapFlow, MessageStructureObject } from 'imapflow'
import { GlassmailDB } from '../src/main/db/database'
import {
  fetchImapAttachmentWithClient,
  getImapFolderSyncState,
  mutateImapMessagesWithClient,
  syncImapAccountWithClient,
  upsertImapDraftWithClient
} from '../src/main/mail/imap-sync'
import type { Account, Folder, SendEmailPayload } from '../src/shared/types'

let dir: string
let db: GlassmailDB
let account: Account

function makeRawEmail(opts: { from: string; to: string; subject: string; body: string; messageId: string }): Buffer {
  return Buffer.from(
    [
      `From: ${opts.from}`,
      `To: ${opts.to}`,
      `Subject: ${opts.subject}`,
      `Message-ID: ${opts.messageId}`,
      'Date: Mon, 15 Dec 2026 10:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      opts.body
    ].join('\r\n'),
    'utf8'
  )
}

interface MockMailbox {
  path: string
  name: string
  specialUse?: string
  delimiter?: string
  uidValidity: bigint
  messages: { uid: number; flags: Set<string>; source: Buffer; internalDate: Date }[]
}

function createMockImapClient(mailboxes: MockMailbox[]) {
  const searchCalls: unknown[] = []
  const deleteCalls: { range: string; opts: unknown }[] = []
  const appendCalls: { path: string; raw: Buffer; flags?: string[] }[] = []
  let activeMailbox: MockMailbox | null = null

  const client = {
    get mailbox() {
      if (!activeMailbox) return false
      return {
        path: activeMailbox.path,
        exists: activeMailbox.messages.length,
        uidValidity: activeMailbox.uidValidity
      }
    },
    list: async () =>
      mailboxes.map((mb) => ({
        path: mb.path,
        name: mb.name,
        specialUse: mb.specialUse,
        delimiter: mb.delimiter || '/',
        flags: new Set<string>()
      })),
    getMailboxLock: async (path: string) => {
      const found = mailboxes.find((m) => m.path.toLowerCase() === path.toLowerCase())
      if (!found) throw new Error(`Mailbox not found: ${path}`)
      activeMailbox = found
      return {
        release: () => {
          activeMailbox = null
        }
      }
    },
    status: async (path: string) => {
      const found = mailboxes.find((m) => m.path.toLowerCase() === path.toLowerCase())
      const msgs = found?.messages || []
      return {
        messages: msgs.length,
        unseen: msgs.filter((m) => !m.flags.has('\\Seen')).length
      }
    },
    fetch: async function* (range: string, query: { source?: boolean }, opts?: { uid?: boolean }) {
      if (!activeMailbox) return
      let selected = activeMailbox.messages
      if (opts?.uid) {
        const wanted = new Set(range.split(',').map((s) => Number(s)))
        selected = selected.filter((m) => wanted.has(m.uid))
      } else if (range.includes(':')) {
        const [startStr, endStr] = range.split(':')
        const start = Math.max(1, Number(startStr))
        const end = Number(endStr)
        selected = selected.slice(start - 1, end)
      }
      for (const m of selected) {
        yield {
          uid: m.uid,
          flags: new Set(m.flags),
          internalDate: m.internalDate,
          source: query.source ? m.source : undefined
        }
      }
    },
    search: async (query: { all?: boolean; uid?: string; header?: Record<string, string> }) => {
      searchCalls.push(query)
      if (!activeMailbox) return []
      if (query.all) {
        return activeMailbox.messages.map((m) => m.uid)
      }
      let candidates = activeMailbox.messages
      if (query.uid) {
        if (query.uid.endsWith(':*')) {
          const minUid = Number(query.uid.slice(0, -2))
          candidates = candidates.filter((m) => m.uid >= minUid)
        } else {
          const wanted = new Set(query.uid.split(',').map((s) => Number(s)))
          candidates = candidates.filter((m) => wanted.has(m.uid))
        }
      }
      if (query.header?.['message-id']) {
        const wantedMid = query.header['message-id'].toLowerCase()
        candidates = candidates.filter((m) => m.source.toString('utf8').toLowerCase().includes(`message-id: ${wantedMid}`))
      }
      if (query.uid || query.header) {
        return candidates.map((m) => m.uid)
      }
      return []
    },
    messageDelete: async (range: string, opts?: unknown) => {
      deleteCalls.push({ range, opts })
      if (!activeMailbox) return
      const toDel = new Set(range.split(',').map((s) => Number(s)))
      activeMailbox.messages = activeMailbox.messages.filter((m) => !toDel.has(m.uid))
    },
    append: async (path: string, raw: Buffer, flags?: string[]) => {
      appendCalls.push({ path, raw, flags })
      const found = mailboxes.find((m) => m.path.toLowerCase() === path.toLowerCase())
      const nextUid = found ? Math.max(0, ...found.messages.map((m) => m.uid)) + 1 : 1
      if (found) {
        found.messages.push({
          uid: nextUid,
          flags: new Set(flags || []),
          source: raw,
          internalDate: new Date()
        })
      }
      return { uid: nextUid, uidValidity: found?.uidValidity ?? BigInt(1) }
    }
  } as unknown as ImapFlow

  return { client, searchCalls, deleteCalls, appendCalls }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-imap-hardening-'))
  db = new GlassmailDB(dir)
  account = {
    id: 'imap-test',
    provider: 'imap',
    name: 'IMAP User',
    email: 'user@example.com',
    color: '#4488cc',
    signatureHtml: '',
    isEnabled: true,
    imapHost: 'imap.example.com',
    imapPort: 993,
    imapSecure: true,
    calendarEnabled: false,
    syncStatus: 'idle'
  }
  db.upsertAccount(account)
})

afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('IMAP UIDVALIDITY persistence and invalidation', () => {
  it('persists (uidValidity, highestUid) and purges stale messages + outbox mutations when UIDVALIDITY changes', async () => {
    const inbox: MockMailbox = {
      path: 'INBOX',
      name: 'Inbox',
      specialUse: '\\Inbox',
      uidValidity: BigInt(1001),
      messages: [
        {
          uid: 10,
          flags: new Set(),
          source: makeRawEmail({
            from: 'Alice <alice@example.org>',
            to: 'user@example.com',
            subject: 'Original UID 10',
            body: 'Old epoch message',
            messageId: '<old-10@example.org>'
          }),
          internalDate: new Date('2026-12-15T10:00:00Z')
        },
        {
          uid: 11,
          flags: new Set(['\\Seen']),
          source: makeRawEmail({
            from: 'Bob <bob@example.org>',
            to: 'user@example.com',
            subject: 'Original UID 11',
            body: 'Second old message',
            messageId: '<old-11@example.org>'
          }),
          internalDate: new Date('2026-12-15T10:05:00Z')
        }
      ]
    }
    const { client } = createMockImapClient([inbox])

    await syncImapAccountWithClient(account, client, db)
    const state1 = getImapFolderSyncState(db, account.id, 'INBOX')
    expect(state1?.uidValidity).toBe(1001)
    expect(state1?.highestUid).toBe(11)
    expect(db.listThreads({ accountIds: [account.id], mailbox: 'inbox' }).map((t) => t.subject).sort()).toEqual([
      'Original UID 10',
      'Original UID 11'
    ])

    // Enqueue a pending remote mutation targeting INBOX under the old UIDVALIDITY
    db.enqueueRemoteMutation({
      accountId: account.id,
      threadId: `${account.id}|old-thread`,
      action: 'delete',
      snapshotJson: JSON.stringify({
        threadId: `${account.id}|old-thread`,
        accountId: account.id,
        folderRole: 'inbox',
        messageRemoteIds: ['10']
      })
    })
    expect(db.getDueRemoteMutations(account.id, Date.now() + 1000).length).toBe(1)

    // Server rebuilds mailbox with a new UIDVALIDITY and reuses UID 10 for a completely different email
    inbox.uidValidity = BigInt(2002)
    inbox.messages = [
      {
        uid: 10,
        flags: new Set(),
        source: makeRawEmail({
          from: 'Carol <carol@example.org>',
          to: 'user@example.com',
          subject: 'New Epoch UID 10',
          body: 'Brand new message',
          messageId: '<new-10@example.org>'
        }),
        internalDate: new Date('2026-12-15T11:00:00Z')
      }
    ]

    await syncImapAccountWithClient(account, client, db)
    const state2 = getImapFolderSyncState(db, account.id, 'INBOX')
    expect(state2?.uidValidity).toBe(2002)
    expect(state2?.highestUid).toBe(10)

    // Old messages were purged and replaced by the new epoch's UID 10
    expect(db.listThreads({ accountIds: [account.id], mailbox: 'inbox' }).map((t) => t.subject)).toEqual([
      'New Epoch UID 10'
    ])
    // Pending outbox mutation for stale INBOX UIDs was invalidated
    expect(db.getDueRemoteMutations(account.id, Date.now() + 1000).length).toBe(0)
  })

  it('refuses to delete stale UIDs in mutateImapMessagesWithClient when UIDVALIDITY changed', async () => {
    const inbox: MockMailbox = {
      path: 'INBOX',
      name: 'Inbox',
      specialUse: '\\Inbox',
      uidValidity: BigInt(9999),
      messages: [
        {
          uid: 42,
          flags: new Set(),
          source: makeRawEmail({
            from: 'Safe <safe@example.org>',
            to: 'user@example.com',
            subject: 'Do Not Delete Me',
            body: 'Innocent email',
            messageId: '<innocent@example.org>'
          }),
          internalDate: new Date()
        }
      ]
    }
    const { client, deleteCalls } = createMockImapClient([inbox])

    await mutateImapMessagesWithClient(account, client, {
      uids: [42],
      sourceRole: 'inbox',
      action: 'delete',
      expectedUidValidity: 1001
    })

    expect(deleteCalls).toHaveLength(0)
    expect(inbox.messages).toHaveLength(1)
  })

  it('refuses to delete a UID in mutateImapMessagesWithClient when its Message-ID does not match', async () => {
    const archive: MockMailbox = {
      path: 'Archive',
      name: 'Archive',
      specialUse: '\\Archive',
      uidValidity: BigInt(1001),
      messages: [
        {
          uid: 100,
          flags: new Set(),
          source: makeRawEmail({
            from: 'Unrelated <unrelated@example.org>',
            to: 'user@example.com',
            subject: 'Unrelated Archive Message',
            body: 'Must not be deleted',
            messageId: '<unrelated-archive-100@example.org>'
          }),
          internalDate: new Date()
        }
      ]
    }
    const { client, deleteCalls } = createMockImapClient([archive])

    await mutateImapMessagesWithClient(account, client, {
      uids: [100],
      messageIdHeaders: ['<target-inbox-100@example.org>'],
      sourceRole: 'archive',
      action: 'delete',
      expectedUidValidity: 1001
    })

    expect(deleteCalls).toHaveLength(0)
    expect(archive.messages).toHaveLength(1)
  })
})

describe('IMAP bounded reconciliation and custom folders', () => {
  it('uses bounded UID range search instead of UID SEARCH ALL and reconciles custom folders safely', async () => {
    const customA: MockMailbox = {
      path: 'Projects/Alpha',
      name: 'Alpha',
      uidValidity: BigInt(500),
      messages: [
        {
          uid: 100,
          flags: new Set(),
          source: makeRawEmail({
            from: 'A <a@example.org>',
            to: 'user@example.com',
            subject: 'Alpha 100',
            body: 'keep',
            messageId: '<alpha-100@example.org>'
          }),
          internalDate: new Date('2026-12-15T10:00:00Z')
        },
        {
          uid: 101,
          flags: new Set(),
          source: makeRawEmail({
            from: 'A <a@example.org>',
            to: 'user@example.com',
            subject: 'Alpha 101',
            body: 'will be deleted remotely',
            messageId: '<alpha-101@example.org>'
          }),
          internalDate: new Date('2026-12-15T10:05:00Z')
        }
      ]
    }
    const customB: MockMailbox = {
      path: 'Projects/Beta',
      name: 'Beta',
      uidValidity: BigInt(600),
      messages: [
        {
          // Same numeric UID 101 in a different custom folder — must NOT be affected when Alpha reconciles!
          uid: 101,
          flags: new Set(),
          source: makeRawEmail({
            from: 'B <b@example.org>',
            to: 'user@example.com',
            subject: 'Beta 101',
            body: 'must survive',
            messageId: '<beta-101@example.org>'
          }),
          internalDate: new Date('2026-12-15T10:05:00Z')
        }
      ]
    }
    const folderA: Folder = {
      id: `${account.id}|Projects/Alpha`,
      accountId: account.id,
      remoteId: 'Projects/Alpha',
      name: 'Alpha',
      path: 'Projects/Alpha',
      role: 'custom',
      unreadCount: 0,
      totalCount: 0
    }
    const folderB: Folder = {
      id: `${account.id}|Projects/Beta`,
      accountId: account.id,
      remoteId: 'Projects/Beta',
      name: 'Beta',
      path: 'Projects/Beta',
      role: 'custom',
      unreadCount: 0,
      totalCount: 0
    }

    const { client, searchCalls } = createMockImapClient([customA, customB])
    await syncImapAccountWithClient(account, client, db, 50, [folderA, folderB])

    // Never uses `{ all: true }`
    expect(searchCalls.some((q) => Boolean((q as { all?: boolean }).all))).toBe(false)
    expect(searchCalls.some((q) => (q as { uid?: string }).uid === '100:*')).toBe(true)

    // Delete UID 101 from Alpha on the server
    customA.messages = customA.messages.filter((m) => m.uid !== 101)
    searchCalls.length = 0
    await syncImapAccountWithClient(account, client, db, 50, folderA)

    expect(searchCalls.some((q) => Boolean((q as { all?: boolean }).all))).toBe(false)
    expect(db.listThreads({ accountIds: [account.id], mailbox: 'inbox', folderName: 'Alpha' }).map((t) => t.subject)).toEqual([
      'Alpha 100'
    ])
    // Beta's UID 101 is completely untouched!
    expect(db.listThreads({ accountIds: [account.id], mailbox: 'inbox', folderName: 'Beta' }).map((t) => t.subject)).toEqual([
      'Beta 101'
    ])
  })
})

describe('IMAP Drafts folder upsert', () => {
  const payload: SendEmailPayload = {
    accountId: 'imap-test',
    to: ['recipient@example.org'],
    subject: 'Draft Title',
    bodyHtml: '<p>Hello draft</p>',
    bodyText: 'Hello draft'
  }

  it('appends new draft first and deletes previous draft UID on update', async () => {
    const drafts: MockMailbox = {
      path: 'Drafts',
      name: 'Drafts',
      specialUse: '\\Drafts',
      uidValidity: BigInt(777),
      messages: []
    }
    const { client, appendCalls, deleteCalls } = createMockImapClient([drafts])

    const first = await upsertImapDraftWithClient(account, client, payload)
    expect(first.ok).toBe(true)
    expect(first.uid).toBe(1)
    expect(first.path).toBe('Drafts')
    expect(appendCalls[0].flags).toEqual(['\\Draft', '\\Seen'])
    expect(deleteCalls).toHaveLength(0)

    const second = await upsertImapDraftWithClient(account, client, { ...payload, subject: 'Draft Title v2' }, {
      previousUid: first.uid,
      previousUidValidity: 777
    })
    expect(second.ok).toBe(true)
    expect(second.uid).toBe(2)
    expect(deleteCalls).toHaveLength(1)
    expect(deleteCalls[0].range).toBe('1')
    expect(drafts.messages.map((m) => m.uid)).toEqual([2])
  })

  it('fails loudly if an attachment cannot be read and never appends a broken draft', async () => {
    const drafts: MockMailbox = {
      path: 'Drafts',
      name: 'Drafts',
      specialUse: '\\Drafts',
      uidValidity: BigInt(777),
      messages: []
    }
    const { client, appendCalls } = createMockImapClient([drafts])

    await expect(
      upsertImapDraftWithClient(account, client, {
        ...payload,
        attachments: [
          {
            id: 'att-bad',
            filename: 'missing.docx',
            mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            size: 100,
            localPath: join(dir, 'nonexistent.docx')
          }
        ]
      })
    ).rejects.toThrow(/Failed to read attachment "missing\.docx"/)
    expect(appendCalls).toHaveLength(0)
  })
})

describe('IMAP attachment download size bounds', () => {
  it('downloads only the matched BODYSTRUCTURE part when within size limit', async () => {
    const filePath = join(dir, 'small.txt')
    writeFileSync(filePath, 'small-content')

    const bodyStructure: MessageStructureObject = {
      type: 'multipart/mixed',
      childNodes: [
        { part: '1', type: 'text/plain', size: 20 },
        {
          part: '2',
          type: 'application/pdf',
          disposition: 'attachment',
          dispositionParameters: { filename: 'report.pdf' },
          encoding: 'base64',
          size: 512
        }
      ]
    }
    const fetchOneSpy = vi.fn().mockResolvedValue({ size: 1000, bodyStructure })
    const downloadSpy = vi.fn().mockResolvedValue({
      content: Readable.from([Buffer.from('PDF-BYTES')])
    })
    const client = {
      fetchOne: fetchOneSpy,
      download: downloadSpy
    } as unknown as ImapFlow

    const buf = await fetchImapAttachmentWithClient(client, {
      uid: 55,
      filename: 'report.pdf',
      maxBytes: 1024 * 1024
    })
    expect(buf?.toString('utf8')).toBe('PDF-BYTES')
    expect(downloadSpy).toHaveBeenCalledTimes(1)
    expect(fetchOneSpy).toHaveBeenCalledTimes(1)
    expect(fetchOneSpy).toHaveBeenCalledWith('55', { size: true, bodyStructure: true }, { uid: true })
  })

  it('rejects oversized attachment via BODYSTRUCTURE before downloading', async () => {
    const bodyStructure: MessageStructureObject = {
      type: 'multipart/mixed',
      childNodes: [
        {
          part: '2',
          type: 'application/zip',
          disposition: 'attachment',
          dispositionParameters: { filename: 'huge.zip' },
          encoding: 'base64',
          size: 80 * 1024 * 1024
        }
      ]
    }
    const fetchOneSpy = vi.fn().mockResolvedValue({ size: 80 * 1024 * 1024, bodyStructure })
    const downloadSpy = vi.fn()
    const client = { fetchOne: fetchOneSpy, download: downloadSpy } as unknown as ImapFlow

    await expect(
      fetchImapAttachmentWithClient(client, {
        uid: 56,
        filename: 'huge.zip',
        maxBytes: 10 * 1024 * 1024
      })
    ).rejects.toThrow(/exceeds the maximum download size/)
    expect(downloadSpy).not.toHaveBeenCalled()
    expect(fetchOneSpy).toHaveBeenCalledTimes(1)
  })

  it('rejects oversized message via RFC822.SIZE before falling back to { source: true }', async () => {
    const fetchOneSpy = vi.fn().mockResolvedValue({ size: 60 * 1024 * 1024, bodyStructure: undefined })
    const client = { fetchOne: fetchOneSpy, download: vi.fn() } as unknown as ImapFlow

    await expect(
      fetchImapAttachmentWithClient(client, {
        uid: 57,
        filename: 'mystery.bin',
        maxBytes: 5 * 1024 * 1024
      })
    ).rejects.toThrow(/exceeds the maximum download size/)
    // Only the metadata fetchOne ran; `{ source: true }` was NEVER requested
    expect(fetchOneSpy).toHaveBeenCalledTimes(1)
    expect(fetchOneSpy).toHaveBeenCalledWith('57', { size: true, bodyStructure: true }, { uid: true })
  })
})
