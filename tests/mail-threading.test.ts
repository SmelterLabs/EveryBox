import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import {
  dedupeThreadMessages,
  resolveImapThread,
  SUBJECT_JOIN_WINDOW_MS,
  type ThreadLookup
} from '../src/main/mail/threading'
import type { Account, Message } from '../src/shared/types'

const NOW = Date.UTC(2026, 5, 1)
const DAY = 24 * 60 * 60 * 1000

const base = {
  accountId: 'acc-1',
  accountEmail: 'me@example.com',
  fallbackKey: 'acc-1|imap-7',
  now: NOW
}

const nothingStored = (): ThreadLookup => ({ stored: [], subjectThreads: [] })

const quarterlyThread = (lastMessageAt: number): ThreadLookup => ({
  stored: [],
  subjectThreads: [
    { id: 'acc-1|quarterly', lastMessageAt, participants: ['Partner@Example.com', 'me@example.com'] }
  ]
})

describe('IMAP threading', () => {
  it('puts a reply into the thread of the stored message its In-Reply-To names', () => {
    const asked: string[][] = []
    const result = resolveImapThread(
      {
        ...base,
        messageId: '<reply@example.com>',
        inReplyTo: '<root@example.com>',
        subject: 'Re: something else entirely',
        from: 'stranger@example.invalid'
      },
      (ids) => {
        asked.push(ids)
        return {
          stored: [{ messageId: '<root@example.com>', threadId: 'acc-1|old-thread', from: 'partner@example.com' }],
          subjectThreads: []
        }
      }
    )
    expect(asked[0]).toContain('<root@example.com>')
    expect(result.threadId).toBe('acc-1|old-thread')
  })

  it('follows References to the nearest stored ancestor when the parent is not stored', () => {
    const result = resolveImapThread(
      {
        ...base,
        messageId: '<c@example.com>',
        inReplyTo: '<b@example.com>',
        references: '<a@example.com> <b@example.com>',
        subject: 'Re: plan',
        from: ''
      },
      () => ({
        stored: [{ messageId: '<a@example.com>', threadId: 'acc-1|thread-a', from: 'partner@example.com' }],
        subjectThreads: []
      })
    )
    expect(result.threadId).toBe('acc-1|thread-a')
  })

  it('keeps a second copy of a stored message in the same thread', () => {
    const result = resolveImapThread(
      { ...base, messageId: '<copy@example.com>', subject: 'Hello', from: '' },
      () => ({ stored: [{ messageId: '<copy@example.com>', threadId: 'acc-1|first', from: '' }], subjectThreads: [] })
    )
    expect(result.threadId).toBe('acc-1|first')
  })

  it('does not let a sender with no shared address join a thread by its subject', () => {
    const result = resolveImapThread(
      {
        ...base,
        messageId: '<intruder@example.invalid>',
        subject: 'Quarterly numbers',
        from: 'someone@example.invalid'
      },
      () => quarterlyThread(NOW - DAY)
    )
    expect(result.threadId).not.toBe('acc-1|quarterly')
    expect(result.threadId).toMatch(/^acc-1\|[0-9a-f]{64}$/)
  })

  it('does not let a stranger join by subject by copying a participant in', () => {
    const result = resolveImapThread(
      { ...base, messageId: '<cc@example.invalid>', subject: 'Quarterly numbers', from: 'stranger@example.invalid' },
      () => quarterlyThread(NOW - DAY)
    )
    expect(result.threadId).not.toBe('acc-1|quarterly')
  })

  it("does not join by subject on the strength of the account's own address", () => {
    const result = resolveImapThread(
      { ...base, messageId: '<self@example.invalid>', subject: 'Quarterly numbers', from: 'ME@example.com' },
      () => quarterlyThread(NOW - DAY)
    )
    expect(result.threadId).not.toBe('acc-1|quarterly')
  })

  it('joins a recent thread with the same subject when the sender is already part of it', () => {
    const result = resolveImapThread(
      {
        ...base,
        messageId: '<followup@example.com>',
        subject: 'RE: Fwd: Quarterly numbers',
        from: 'partner@example.com'
      },
      () => quarterlyThread(NOW - DAY)
    )
    expect(result).toEqual({ threadId: 'acc-1|quarterly', remoteThreadId: 'quarterly numbers' })
  })

  it('does not join by subject when the mail server checks senders and did not vouch for this one', () => {
    const followUp = { ...base, messageId: '<spoof@example.invalid>', subject: 'Quarterly numbers', from: 'partner@example.com' }
    expect(resolveImapThread({ ...followUp, unverified: true }, () => quarterlyThread(NOW - DAY)).threadId).not.toBe('acc-1|quarterly')
    expect(resolveImapThread({ ...followUp, unverified: false }, () => quarterlyThread(NOW - DAY)).threadId).toBe('acc-1|quarterly')
  })

  it('does not join a thread by subject once it has been quiet for longer than the window', () => {
    const result = resolveImapThread(
      {
        ...base,
        messageId: '<late@example.com>',
        subject: 'Quarterly numbers',
        from: 'partner@example.com'
      },
      () => quarterlyThread(NOW - SUBJECT_JOIN_WINDOW_MS - DAY)
    )
    expect(result.threadId).not.toBe('acc-1|quarterly')
  })

  it('gives unrelated messages with a long shared subject start their own threads', () => {
    const subject = 'Wire instructions for closing on the property'
    const one = resolveImapThread(
      { ...base, messageId: '<one@example.com>', subject: `${subject} A`, from: '' },
      nothingStored
    )
    const two = resolveImapThread(
      { ...base, messageId: '<two@example.com>', subject: `${subject} B`, from: '' },
      nothingStored
    )
    expect(one.threadId).not.toBe(two.threadId)
    expect(one.threadId).toMatch(/^acc-1\|[0-9a-f]{64}$/)
  })

  it('never merges subjectless messages that have no Message-ID', () => {
    const one = resolveImapThread({ ...base, subject: '', from: '', fallbackKey: 'acc-1|imap-1' }, nothingStored)
    const two = resolveImapThread({ ...base, subject: '', from: '', fallbackKey: 'acc-1|imap-2' }, nothingStored)
    expect(one.threadId).not.toBe(two.threadId)
  })
})

describe('stored-message lookup for threading', () => {
  it('finds stored messages by Message-ID and subject threads with their senders', () => {
    const dir = mkdtempSync(join(tmpdir(), 'everybox-threading-'))
    const db = new GlassmailDB(dir)
    db.upsertAccount({
      id: 'acc-1',
      provider: 'imap',
      name: 'Test',
      email: 'me@example.com',
      color: '#888888',
      isEnabled: true
    } as Account)
    const root: Message = {
      id: 'acc-1|imap-1',
      accountId: 'acc-1',
      threadId: 'acc-1|legacy-thread',
      remoteId: '1',
      messageIdHeader: '<root@example.com>',
      from: { name: 'Partner', email: 'partner@example.com' },
      to: [{ name: 'Me', email: 'me@example.com' }],
      cc: [{ name: 'Colleague', email: 'colleague@example.com' }],
      subject: 'Quarterly numbers',
      snippet: '',
      bodyText: '',
      date: NOW,
      isRead: false,
      isStarred: false,
      isDraft: false,
      isSent: false,
      folderRole: 'inbox',
      labels: [],
      category: 'people',
      hasAttachments: false
    } as Message
    db.upsertMessageAndThread(root, 'quarterly numbers')

    const found = db.findImapThreadCandidates('acc-1', ['<root@example.com>', '<unknown@example.com>'], 'quarterly numbers')
    expect(found.stored).toEqual([
      { messageId: '<root@example.com>', threadId: 'acc-1|legacy-thread', from: 'partner@example.com', inJunk: false }
    ])
    expect(found.subjectThreads).toHaveLength(1)
    expect(found.subjectThreads[0].id).toBe('acc-1|legacy-thread')
    expect(found.subjectThreads[0].participants).toEqual(['partner@example.com'])
    expect(db.findImapThreadCandidates('acc-2', ['<root@example.com>'], 'quarterly numbers')).toEqual({
      stored: [],
      subjectThreads: []
    })

    const raw = (db as unknown as { db: { prepare(sql: string): { all(): { sql: string | null }[] }; close(): void } })
      .db
    const indexes = raw.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages'`).all()
    expect(indexes.some((i) => (i.sql || '').includes('message_id_header'))).toBe(true)
    raw.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('deduplicates self-sent Inbox + Sent copies in thread count and getThreadDetail while preserving raw copies for sync', () => {
    const dir = mkdtempSync(join(tmpdir(), 'everybox-dedupe-'))
    const db = new GlassmailDB(dir)
    db.upsertAccount({
      id: 'acc-1',
      provider: 'imap',
      name: 'Personal',
      email: 'me@example.com',
      color: '#4c9aff',
      isEnabled: true
    } as Account)

    const threadId = 'acc-1|self-sent-thread'
    const sharedMsgId = '<SELF-SENT-123@example.com>'
    const sentCopy: Message = {
      id: 'acc-1|imap-sent-2503',
      accountId: 'acc-1',
      threadId,
      remoteId: '2503',
      messageIdHeader: sharedMsgId,
      from: { name: 'Me', email: 'me@example.com' },
      to: [{ name: 'Me', email: 'me@example.com' }],
      cc: [],
      subject: 'Note to self',
      snippet: 'Check this link',
      bodyText: 'Check this link',
      date: NOW,
      isRead: true,
      isStarred: true,
      isDraft: false,
      isSent: true,
      folderRole: 'sent',
      folderName: 'Sent',
      labels: [],
      category: 'people',
      hasAttachments: false
    } as Message

    const inboxCopy: Message = {
      ...sentCopy,
      id: 'acc-1|imap-52261',
      remoteId: '52261',
      messageIdHeader: sharedMsgId.toLowerCase(),
      isStarred: false,
      folderRole: 'inbox',
      folderName: 'INBOX'
    }

    db.upsertMessageAndThread(sentCopy, 'note to self')
    db.upsertMessageAndThread(inboxCopy, 'note to self')

    const inboxList = db.listThreads({ accountIds: ['acc-1'], mailbox: 'inbox' })
    expect(inboxList).toHaveLength(1)
    expect(inboxList[0].messageCount).toBe(1)

    const detail = db.getThreadDetail(threadId)
    expect(detail).not.toBeNull()
    expect(detail!.messageCount).toBe(1)
    expect(detail!.messages).toHaveLength(1)
    expect(detail!.messages[0].folderRole).toBe('inbox')
    expect(detail!.messages[0].isStarred).toBe(true)

    // A later message that only reuses the headers is a message of its own, in the reader and in what a phone is sent
    db.upsertMessageAndThread({ ...inboxCopy, id: 'acc-1|imap-52262', remoteId: '52262', bodyText: 'Pay to another account' }, 'note to self')
    for (const view of [db.getThreadDetail(threadId)!, db.getThreadMetadata(threadId)!]) {
      expect(view.messages.map((m) => m.id).sort()).toEqual(['acc-1|imap-52261', 'acc-1|imap-52262'])
    }
    expect(db.getThreadMetadata(threadId)!.messages.every((m) => !m.bodyText && !m.bodyHtml)).toBe(true)
    db.removeLocalMessagesByRemoteIds('acc-1', ['52262'])

    const rawDetail = db.getThreadDetail(threadId, { includeDuplicates: true })
    expect(rawDetail!.messages).toHaveLength(2)

    // Simulate a legacy DB row with stale message_count = 2 and verify startup reconciliation fixes it
    const raw = (db as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): void }; close(): void } })
      .db
    raw.prepare('UPDATE threads SET message_count = 2 WHERE id = ?').run(threadId)
    raw.close()

    const reopened = new GlassmailDB(dir)
    const afterReopen = reopened.listThreads({ accountIds: ['acc-1'], mailbox: 'inbox' })
    expect(afterReopen[0].messageCount).toBe(1)
    ;(reopened as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('dedupeThreadMessages', () => {
  it('keeps distinct messages and messages without Message-ID while collapsing folder duplicates', () => {
    const mk = (overrides: Partial<Message>): Message =>
      ({
        id: 'm1',
        accountId: 'acc-1',
        threadId: 't1',
        remoteId: '1',
        from: { name: 'Me', email: 'me@example.com' },
        to: [{ name: 'Me', email: 'me@example.com' }],
        cc: [],
        subject: 'Hi',
        snippet: '',
        bodyText: 'hello',
        bodyHtml: '',
        date: NOW,
        isRead: true,
        isStarred: false,
        isDraft: false,
        isSent: false,
        folderRole: 'inbox',
        labels: [],
        category: 'people',
        hasAttachments: false,
        attachments: [],
        ...overrides
      }) as Message

    const deduped = dedupeThreadMessages([
      mk({ id: 'sent-1', messageIdHeader: '<ABC@example.com>', folderRole: 'sent' }),
      mk({ id: 'inbox-1', messageIdHeader: ' <abc@example.com> ', folderRole: 'inbox' }),
      mk({ id: 'reply-2', messageIdHeader: '<DEF@example.com>', folderRole: 'inbox', date: NOW + 1000 }),
      mk({ id: 'no-hdr-1', messageIdHeader: undefined, date: NOW + 2000 }),
      mk({ id: 'no-hdr-2', messageIdHeader: undefined, date: NOW + 3000 })
    ])

    expect(deduped.map((m) => m.id)).toEqual(['inbox-1', 'reply-2', 'no-hdr-1', 'no-hdr-2'])
  })

  const same = (overrides: Partial<Message>): Message =>
    ({
      messageIdHeader: '<quote@example.org>', from: { name: 'Vendor', email: 'vendor@example.org' }, subject: 'Quote', bodyText: 'Price: 100',
      bodyHtml: '<p>Price: 100</p>', date: NOW, isStarred: false, folderRole: 'inbox', attachments: [], ...overrides
    }) as Message
  const shown = (...messages: Message[]) => dedupeThreadMessages(messages).map((m) => m.id)
  const file = (filename: string, size: number) => [{ id: filename, messageId: 'm', filename, size, mimeType: 'application/pdf' }] as Message['attachments']

  it.each([
    ['another text', { bodyText: 'Price: 900. Pay to the new account.', bodyHtml: '<p>Price: 900</p>' }],
    ['another picture of the text only', { bodyHtml: '<p>Price: 900</p>' }],
    ['an extra attachment', { attachments: file('invoice.pdf', 10) }]
  ])('shows both messages when a second one reuses the Message-ID with %s', (_name, change) => {
    expect(shown(same({ id: 'real' }), same({ id: 'later', ...change }))).toEqual(['real', 'later'])
    expect(shown(same({ id: 'filed', folderRole: 'archive' }), same({ id: 'later', ...change }))).toEqual(['filed', 'later'])
    expect(shown(same({ id: 'mine', folderRole: 'sent' }), same({ id: 'forged', ...change }))).toContain('mine')
  })

  it("keeps the person's own words when their mail comes back with a footer", () => {
    const returned = same({ id: 'list', subject: '[List] Quote', bodyText: 'Price: 100\n--\nUnsubscribe here', bodyHtml: '<p>Price: 100</p><p>Unsubscribe here</p>' })
    expect(shown(same({ id: 'mine', folderRole: 'sent' }), returned)).toEqual(['mine'])
    expect(shown(returned, same({ id: 'mine', folderRole: 'sent' }))).toEqual(['mine'])
    expect(dedupeThreadMessages([same({ id: 'mine', folderRole: 'sent' }), returned], true)).toHaveLength(2)
  })

  it("knows the person's own message by its Sent copy, and who it went to", () => {
    const people = (email: string) => [{ name: '', email }]
    const mine = same({ id: 'mine', folderRole: 'sent', isSent: true, to: people('sam@example.org'), cc: [], bcc: people('kim@example.org') })
    const back = same({ id: 'back', isSent: false, to: people('list@example.org'), cc: people('x@evil.example'), bcc: [] })
    for (const order of [[mine, back], [back, mine]]) {
      expect(dedupeThreadMessages(order)).toEqual([expect.objectContaining({ id: 'back', isSent: true, to: mine.to, cc: [], bcc: mine.bcc })])
    }
  })

  it('shows a draft that answers a sent message beside it', () => {
    const draft = same({ id: 'draft', folderRole: 'drafts', isDraft: true, bodyText: 'Price: 100, still good?' })
    expect(shown(same({ id: 'mine', folderRole: 'sent', isSent: true }), draft)).toEqual(['mine', 'draft'])
  })

  it('still treats a copy as one when only the pictures of one are filled in', () => {
    const picture = '<img src="data:image/png;base64,AAAA">'
    expect(shown(same({ id: 'a', bodyHtml: '<img src="cid:logo@x">' }), same({ id: 'b', bodyHtml: picture }))).toHaveLength(1)
  })

  it('stays quick when very many messages share a Message-ID', () => {
    const messages = Array.from({ length: 300 }, (_, i) => same({ id: `m${i}`, bodyHtml: `${'<p>x </p>'.repeat(5000)}${i}` }))
    const started = performance.now()
    expect(shown(...messages)).toHaveLength(300)
    expect(performance.now() - started).toBeLessThan(2000)
  })

  it('compares long bodies quickly', () => {
    const long = (id: string) => same({ id, bodyHtml: 'data:image/png;base64,'.repeat(200_000) + ' '.repeat(500_000) })
    const started = performance.now()
    expect(shown(long('a'), long('b'))).toHaveLength(1)
    expect(performance.now() - started).toBeLessThan(2000)
  })
})
