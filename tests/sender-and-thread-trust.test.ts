import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, Folder, Message } from '../src/shared/types'
import type { SecretStore } from '../src/main/security/secrets'

// A small in-memory IMAP server standing in for imapflow
const server = vi.hoisted(() => ({
  boxes: {} as Record<string, { uid: number; messageId?: string; from?: string; source?: string; internalDate?: Date }[]>,
  calls: [] as string[]
}))

vi.mock('imapflow', () => ({
  ImapFlow: class {
    mailbox: { exists: number } | false = false
    private path = ''
    on(): void {}
    async connect(): Promise<void> {}
    async logout(): Promise<void> {}
    close(): void {}
    async list() {
      return Object.keys(server.boxes).map((path) => ({ path, name: path, flags: new Set<string>() }))
    }
    async getMailboxLock(path: string) {
      this.path = path
      this.mailbox = { exists: server.boxes[path].length }
      return { release(): void {} }
    }
    async status() {
      return { unseen: 0, messages: server.boxes[this.path].length }
    }
    async *fetch(range: string, query: { source?: boolean }, opts?: { uid?: boolean }) {
      const wanted = opts?.uid ? String(range).split(',').map(Number) : null
      for (const m of server.boxes[this.path]) {
        if (wanted && !wanted.includes(m.uid)) continue
        yield {
          uid: m.uid,
          flags: new Set<string>(),
          headers: Buffer.from(`${m.messageId ? `Message-ID: ${m.messageId}\r\n` : ''}From: ${m.from ?? 'vendor@example.invalid'}\r\n\r\n`),
          internalDate: m.internalDate,
          source: query.source && m.source ? Buffer.from(m.source) : undefined
        }
      }
    }
    async search(q: { all?: boolean; uid?: string; from?: string; header?: Record<string, string> }) {
      const box = server.boxes[this.path]
      if (q.all) return box.map((m) => m.uid)
      if (q.uid) {
        if (String(q.uid).endsWith(':*')) {
          const minUid = Number(String(q.uid).slice(0, -2))
          return box.filter((m) => m.uid >= minUid).map((m) => m.uid)
        }
        const want = String(q.uid).split(',').map(Number)
        return box.filter((m) => want.includes(m.uid)).map((m) => m.uid)
      }
      if (q.header) return box.filter((m) => m.messageId === q.header?.['message-id'] && (!q.from || (m.from ?? 'vendor@example.invalid') === q.from)).map((m) => m.uid)
      return []
    }
    async messageMove(range: string, dest: string) {
      server.calls.push(`move ${this.path} ${range} -> ${dest}`)
      return { uidMap: new Map(String(range).split(',').map((u, i) => [Number(u), 9000 + i])) }
    }
    async messageDelete(range: string) {
      server.calls.push(`delete ${this.path} ${range}`)
    }
    async messageFlagsAdd(range: string, flags: string[]) {
      server.calls.push(`flag ${this.path} ${range} ${flags.join(' ')}`)
    }
    async messageFlagsRemove(range: string, flags: string[]) {
      server.calls.push(`unflag ${this.path} ${range} ${flags.join(' ')}`)
    }
  }
}))

const { GlassmailDB } = await import('../src/main/db/database')
const { mutateImapMessages, syncImapAccount } = await import('../src/main/mail/imap-sync')
const { SyncManager } = await import('../src/main/mail/sync-manager')
const { dedupeThreadMessages, resolveImapThread } = await import('../src/main/mail/threading')

const NOW = Date.UTC(2026, 5, 1)
const account = {
  id: 'acc-1',
  provider: 'imap',
  name: 'Test',
  email: 'me@example.com',
  color: '#888888',
  isEnabled: true,
  imapHost: 'imap.example.invalid',
  imapPort: 993
} as Account
const secrets = { get: () => 'not-a-real-password' } as unknown as SecretStore
const folder = (path: string, role: Folder['role']) =>
  ({ id: `acc-1|${path}`, accountId: 'acc-1', remoteId: path, name: path, path, role, unreadCount: 0, totalCount: 0 }) as Folder
const rfc822 = (headers: string[], body: string) => `${headers.join('\r\n')}\r\n\r\n${body}`
const forgedSelfHeaders = (date: string) => [
  'From: Me <me@example.com>',
  'To: "Jane (CFO)" <jane@example.invalid>',
  'Cc: "Jane (CFO)" <jane@example.invalid>, jane@example.invalid',
  'Subject: Invoice',
  'Message-ID: <forged@example.invalid>',
  `Date: ${date}`
]
const row = (over: Partial<Message>): Message =>
  ({
    id: 'acc-1|imap-1',
    accountId: 'acc-1',
    threadId: 'acc-1|t1',
    remoteId: '1',
    from: { name: 'Partner', email: 'partner@example.com' },
    to: [{ name: 'Me', email: 'me@example.com' }],
    cc: [],
    bcc: [],
    subject: 'Hello',
    snippet: '',
    bodyText: 'A message body long enough to count as a sample',
    bodyHtml: '',
    date: NOW,
    isRead: true,
    isStarred: false,
    isDraft: false,
    isSent: false,
    folderRole: 'inbox',
    folderName: 'INBOX',
    labels: [],
    category: 'people',
    hasAttachments: false,
    attachments: [],
    ...over
  }) as Message

let dir = ''
let db: InstanceType<typeof GlassmailDB>
const sql = <T>(query: string, ...args: unknown[]): T[] =>
  (db as unknown as { db: { prepare(q: string): { all(...a: unknown[]): T[] } } }).db.prepare(query).all(...args)
const sentCount = (email: string) =>
  sql<{ sent_count: number }>('SELECT sent_count FROM contacts WHERE email = ?', email)[0]?.sent_count ?? 0

beforeEach(() => {
  server.boxes = {}
  server.calls = []
  dir = mkdtempSync(join(tmpdir(), 'everybox-trust-'))
  db = new GlassmailDB(dir)
  db.upsertAccount(account)
})

afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('who sent a message', () => {
  it("treats inbox mail whose From names the account's own address as received, dated by the server", async () => {
    const received = new Date(Date.UTC(2026, 0, 5))
    server.boxes.INBOX = [
      { uid: 7, source: rfc822(forgedSelfHeaders('Fri, 01 Jan 2099 00:00:00 +0000'), 'Please pay'), internalDate: received }
    ]
    await syncImapAccount(account, secrets, db, 50, folder('INBOX', 'inbox'))

    const thread = db.listThreads({ accountIds: ['acc-1'], mailbox: 'inbox' })[0]
    const message = db.getThreadDetail(thread.id)!.messages[0]
    expect(message.isSent).toBe(false)
    expect(message.date).toBe(received.getTime())
    expect(thread.lastMessageAt).toBe(received.getTime())
    expect(sentCount('jane@example.invalid')).toBe(0)
    expect(db.getRecentSentBodies('acc-1')).toEqual([])
    expect(db.getKnownCorrespondentEmails().has('jane@example.invalid')).toBe(false)
  })

  it('never dates a message later than now when the server gives no receive time', async () => {
    server.boxes.INBOX = [{ uid: 8, source: rfc822(forgedSelfHeaders('Fri, 01 Jan 2099 00:00:00 +0000'), 'Hi') }]
    const before = Date.now()
    await syncImapAccount(account, secrets, db, 50, folder('INBOX', 'inbox'))
    const thread = db.listThreads({ accountIds: ['acc-1'], mailbox: 'inbox' })[0]
    expect(thread.lastMessageAt).toBeGreaterThanOrEqual(before)
    expect(thread.lastMessageAt).toBeLessThanOrEqual(Date.now())
  })

  it('still counts mail in the Sent folder as sent, once per recipient per message', async () => {
    server.boxes.Sent = [
      {
        uid: 3,
        source: rfc822(forgedSelfHeaders('Mon, 05 Jan 2026 00:00:00 +0000'), 'Thanks, sending it over today'),
        internalDate: new Date(Date.UTC(2026, 0, 5))
      }
    ]
    await syncImapAccount(account, secrets, db, 50, folder('Sent', 'sent'))
    const thread = db.listThreads({ accountIds: ['acc-1'], mailbox: 'sent' })[0]
    expect(db.getThreadDetail(thread.id)!.messages[0].isSent).toBe(true)
    expect(sentCount('jane@example.invalid')).toBe(1)
    expect(db.getRecentSentBodies('acc-1')).toHaveLength(1)
  })

  it('ignores a stored sent mark outside the Sent folder in contacts, writing samples, backfill and the thread view', () => {
    const forged = {
      from: { name: 'Me', email: 'me@example.com' },
      to: [{ name: 'Jane (CFO)', email: 'jane@example.invalid' }],
      cc: [{ name: 'Jane (CFO)', email: 'jane@example.invalid' }],
      isSent: true
    }
    db.upsertMessageAndThread(row({ ...forged, id: 'acc-1|imap-junk-1', folderRole: 'junk', threadId: 'acc-1|j' }), 'j')
    db.upsertMessageAndThread(row({ ...forged, id: 'acc-1|imap-2', threadId: 'acc-1|i' }), 'i')
    expect(sentCount('jane@example.invalid')).toBe(0)
    expect(db.getRecentSentBodies('acc-1')).toEqual([])
    expect(db.getSentSamplesForAccounts(['acc-1'])).toEqual([])

    db.backfillContactsFromMessages(true)
    expect(sentCount('jane@example.invalid')).toBe(0)
  })

  it('clears a sent mark stored by an older version outside the Sent folder when the database opens, keeping server-filed ones', () => {
    const mine = { from: { name: 'Me', email: 'me@example.com' }, isSent: true }
    db.upsertMessageAndThread(row({ ...mine, id: 'acc-1|forged', threadId: 'acc-1|a' }), 'a')
    db.upsertMessageAndThread(row({ ...mine, id: 'acc-1|filed', threadId: 'acc-1|b', folderRole: 'sent', folderName: 'Sent' }), 'b')
    db.upsertMessageAndThread(row({ ...mine, id: 'acc-1|labelled', threadId: 'acc-1|c', labels: ['INBOX', 'SENT'] }), 'c')
    ;(db as unknown as { db: { close(): void } }).db.close()
    db = new GlassmailDB(dir)
    expect(db.getThreadDetail('acc-1|a')!.messages[0].isSent).toBe(false)
    expect(db.getThreadDetail('acc-1|b')!.messages[0].isSent).toBe(true)
    expect(db.getThreadDetail('acc-1|c')!.messages[0].isSent).toBe(true)
  })

  it('keeps an earlier Date header, so mail moved in from another mailbox shows when it was written', async () => {
    server.boxes.INBOX = [
      { uid: 9, source: rfc822(forgedSelfHeaders('Thu, 01 Jan 2015 00:00:00 +0000'), 'Old'), internalDate: new Date(Date.UTC(2026, 0, 5)) }
    ]
    await syncImapAccount(account, secrets, db, 50, folder('INBOX', 'inbox'))
    const thread = db.listThreads({ accountIds: ['acc-1'], mailbox: 'inbox' })[0]
    expect(thread.lastMessageAt).toBe(Date.UTC(2015, 0, 1))
  })

  // Newest first, as each server puts its line above the ones already there
  const hops = (...times: string[]) => times.map((t, i) => `Received: from a${i}.example.invalid by b${i}.example.invalid with ESMTPS id x${i}\r\n for <me@example.com>;\r\n ${t}`)
  it.each([
    ['written in the morning and delivered in the evening shows the evening', new Date(Date.UTC(2026, 0, 6, 1, 4, 14)), Date.UTC(2026, 0, 6, 1, 4, 14)],
    ['moved in from another mailbox later shows when it was first delivered', new Date(Date.UTC(2026, 3, 1)), Date.UTC(2026, 0, 6, 1, 4, 14)],
    ['is never dated later than the server received it', new Date(Date.UTC(2026, 0, 6, 1, 0, 0)), Date.UTC(2026, 0, 6, 1, 0, 0)]
  ])('mail %s', async (_, internalDate, shown) => {
    const headers = [
      ...hops('Tue, 06 Jan 2026 01:04:14 +0000 (UTC)', 'Mon, 05 Jan 2026 10:41:17 +0000'),
      ...forgedSelfHeaders('Mon, 05 Jan 2026 10:41:17 +0000')
    ]
    server.boxes.INBOX = [{ uid: 10, source: rfc822(headers, 'New homes'), internalDate }]
    await syncImapAccount(account, secrets, db, 50, folder('INBOX', 'inbox'))
    expect(db.listThreads({ accountIds: ['acc-1'], mailbox: 'inbox' })[0].lastMessageAt).toBe(shown)
  })
})

describe('mailing lists', () => {
  it('stores the unsubscribe link of IMAP mail, also when it is folded, and files it under Updates', async () => {
    const headers = [
      'From: Homes <recommendations@example.invalid>',
      'To: me@example.com',
      'Subject: A home for you',
      'List-Id: <example.invalid>',
      'List-Unsubscribe: <mailto:leave@example.invalid?subject=unsubscribe>,\r\n <https://example.invalid/leave?id=\r\n 42>',
      'List-Unsubscribe-Post: List-Unsubscribe=One-Click'
    ]
    server.boxes.INBOX = [{ uid: 11, source: rfc822(headers, 'New homes'), internalDate: new Date(Date.UTC(2026, 0, 5)) }]
    await syncImapAccount(account, secrets, db, 50, folder('INBOX', 'inbox'))
    const [thread] = db.listThreads({ accountIds: ['acc-1'], mailbox: 'inbox' })
    expect(thread.category).toBe('updates')
    expect(db.getThreadDetail(thread.id)!.messages[0]).toMatchObject({
      unsubscribeUrl: 'https://example.invalid/leave?id=42',
      unsubscribeMailto: 'mailto:leave@example.invalid?subject=unsubscribe'
    })
  })
})

describe('joining a thread', () => {
  it("does not let a stored message's Cc address join that thread by subject", () => {
    db.upsertMessageAndThread(
      row({
        threadId: 'acc-1|quarterly',
        subject: 'Quarterly numbers',
        cc: [{ name: 'Billing', email: 'billing@example.com' }],
        date: Date.now()
      }),
      'quarterly numbers'
    )
    const lookup = (ids: string[], key: string) => db.findImapThreadCandidates('acc-1', ids, key)
    const base = { accountId: 'acc-1', accountEmail: 'me@example.com', fallbackKey: 'k', now: Date.now() }
    const subject = 'Re: Quarterly numbers'
    expect(resolveImapThread({ ...base, subject, messageId: '<n@example.com>', from: 'billing@example.com' }, lookup).threadId).not.toBe(
      'acc-1|quarterly'
    )
    expect(resolveImapThread({ ...base, subject, messageId: '<p@example.com>', from: 'partner@example.com' }, lookup).threadId).toBe(
      'acc-1|quarterly'
    )
  })

  it('links a reused Message-ID as a copy only when the stored message has the same sender', () => {
    db.upsertMessageAndThread(row({ threadId: 'acc-1|mine', messageIdHeader: '<sent@example.com>', from: account }), 'hello')
    const lookup = (ids: string[], key: string) => db.findImapThreadCandidates('acc-1', ids, key)
    const base = { accountId: 'acc-1', accountEmail: 'me@example.com', fallbackKey: 'k', now: Date.now(), subject: 'Other' }
    expect(resolveImapThread({ ...base, messageId: '<sent@example.com>', from: 'vendor@example.invalid' }, lookup).threadId).not.toBe(
      'acc-1|mine'
    )
    expect(resolveImapThread({ ...base, messageId: '<sent@example.com>', from: 'Me@Example.com' }, lookup).threadId).toBe('acc-1|mine')
    expect(
      resolveImapThread({ ...base, messageId: '<r@example.invalid>', inReplyTo: '<sent@example.com>', from: 'vendor@example.invalid' }, lookup)
        .threadId
    ).toBe('acc-1|mine')
  })

  it('keeps a different message that reuses a Message-ID visible next to the original', () => {
    const sent = row({ id: 'sent', messageIdHeader: '<x@example.com>', folderRole: 'sent', from: account, subject: 'Quote' })
    const forged = row({
      id: 'forged',
      messageIdHeader: '<x@example.com>',
      from: { name: 'Vendor', email: 'vendor@example.invalid' },
      subject: 'Quote',
      attachments: [{ id: 'a', messageId: 'forged', filename: 'a.pdf', mimeType: 'application/pdf', size: 1 }]
    })
    const otherSubject = row({ id: 'other', messageIdHeader: '<x@example.com>', from: account, subject: 'Something else' })
    expect(dedupeThreadMessages([sent, forged]).map((m) => m.id)).toEqual(['sent', 'forged'])
    expect(dedupeThreadMessages([forged, otherSubject]).map((m) => m.id)).toEqual(['forged', 'other'])
    const selfCopy = row({ id: 'inbox-copy', messageIdHeader: '<X@example.com>', from: account, subject: 'Note' })
    expect(dedupeThreadMessages([sent, selfCopy]).map((m) => m.id)).toEqual(['inbox-copy'])
  })
})

describe('acting on IMAP messages', () => {
  const sharedId = '<x@example.com>'
  const seedThread = () => {
    db.upsertMessageAndThread(
      row({ id: 'acc-1|imap-sent-812', threadId: 'acc-1|t', remoteId: '812', messageIdHeader: sharedId, folderRole: 'sent', folderName: 'Sent', from: account, isSent: true }),
      't'
    )
    db.upsertMessageAndThread(
      row({ id: 'acc-1|imap-4031', threadId: 'acc-1|t', remoteId: '4031', messageIdHeader: sharedId, from: { name: 'V', email: 'vendor@example.invalid' }, date: NOW - 1000 }),
      't'
    )
    // An unrelated message elsewhere that happens to have the same UID in its own folder
    db.upsertMessageAndThread(
      row({ id: 'acc-1|imap-sent-4031', threadId: 'acc-1|other', remoteId: '4031', messageIdHeader: '<u@example.com>', folderRole: 'sent', folderName: 'Sent' }),
      'other'
    )
    server.boxes = {
      INBOX: [{ uid: 812, messageId: '<unrelated@example.com>' }, { uid: 4031, messageId: sharedId }],
      Sent: [{ uid: 812, messageId: sharedId }, { uid: 4031, messageId: '<u@example.com>' }],
      Trash: []
    }
  }

  it('uses each copy its own UID in its own folder when two copies share a Message-ID', async () => {
    seedThread()
    await new SyncManager(db, secrets, () => {}).syncThreadMutationToRemote(['acc-1|t'], 'read')
    expect(server.calls.sort()).toEqual(['flag INBOX 4031 \\Seen', 'flag Sent 812 \\Seen'])
  })

  it('records a moved UID only on the moved message row', async () => {
    seedThread()
    const detail = db.getThreadDetail('acc-1|t', { includeDuplicates: true })!
    const snapshot = {
      threadId: detail.id,
      accountId: detail.accountId,
      folderRole: 'inbox' as const,
      folderName: 'INBOX',
      messageRemoteIds: detail.messages.map((m) => m.remoteId),
      messageFolders: detail.messages.map((m) => ({
        remoteId: m.remoteId,
        messageIdHeader: m.messageIdHeader,
        folderRole: m.folderRole,
        folderName: m.folderName
      }))
    }
    await new SyncManager(db, secrets, () => {}).syncThreadMutationToRemote(['acc-1|t'], 'trash', 'trash', [snapshot])
    expect(server.calls).toEqual(['move INBOX 4031 -> Trash'])
    const remoteIds = Object.fromEntries(sql<{ id: string; remote_id: string }>('SELECT id, remote_id FROM messages').map((r) => [r.id, r.remote_id]))
    expect(remoteIds).toEqual({ 'acc-1|imap-sent-812': '812', 'acc-1|imap-4031': '9000', 'acc-1|imap-sent-4031': '4031' })
  })

  it('looks a missing UID up by Message-ID and sender only when exactly one message has both, and never expunges that match', async () => {
    server.boxes = { INBOX: [{ uid: 50, messageId: sharedId }], Trash: [] }
    const stale = { uids: [40], messageIdHeaders: [sharedId], senders: ['vendor@example.invalid'], sourceRole: 'inbox' as const }
    await mutateImapMessages(account, secrets, { ...stale, action: 'delete' })
    await mutateImapMessages(account, secrets, { ...stale, senders: ['someone@example.invalid'], action: 'trash' })
    await mutateImapMessages(account, secrets, { ...stale, senders: undefined, action: 'trash' })
    expect(server.calls).toEqual([])
    const moved = await mutateImapMessages(account, secrets, { ...stale, action: 'trash' })
    expect(server.calls).toEqual(['move INBOX 50 -> Trash'])
    expect([...moved]).toEqual([[40, 9000]])

    server.calls = []
    server.boxes.INBOX.push({ uid: 51, messageId: sharedId })
    await mutateImapMessages(account, secrets, { ...stale, action: 'trash' })
    expect(server.calls).toEqual([])
  })

  it('does not search by Message-ID for a UID that is still there', async () => {
    server.boxes = {
      INBOX: [{ uid: 10, messageId: '<a@example.com>' }, { uid: 50, messageId: sharedId }, { uid: 51, messageId: '<a@example.com>' }],
      Trash: []
    }
    await mutateImapMessages(account, secrets, {
      uids: [10, 40],
      messageIdHeaders: ['<a@example.com>', sharedId],
      senders: ['vendor@example.invalid', 'vendor@example.invalid'],
      sourceRole: 'inbox',
      action: 'trash'
    })
    expect(server.calls).toEqual(['move INBOX 10,50 -> Trash'])
  })
})
