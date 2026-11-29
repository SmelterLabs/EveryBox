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

const nothingStored = (): ThreadLookup => ({ threadIdByMessageId: new Map(), subjectThreads: [] })

const quarterlyThread = (lastMessageAt: number): ThreadLookup => ({
  threadIdByMessageId: new Map(),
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
        return { threadIdByMessageId: new Map([['<root@example.com>', 'acc-1|old-thread']]), subjectThreads: [] }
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
        threadIdByMessageId: new Map([['<a@example.com>', 'acc-1|thread-a']]),
        subjectThreads: []
      })
    )
    expect(result.threadId).toBe('acc-1|thread-a')
  })

  it('keeps a second copy of a stored message in the same thread', () => {
    const result = resolveImapThread(
      { ...base, messageId: '<copy@example.com>', subject: 'Hello', from: '' },
      () => ({ threadIdByMessageId: new Map([['<copy@example.com>', 'acc-1|first']]), subjectThreads: [] })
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
  it('finds stored messages by Message-ID and subject threads with their participants', () => {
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
    expect(found.threadIdByMessageId.get('<root@example.com>')).toBe('acc-1|legacy-thread')
    expect(found.threadIdByMessageId.has('<unknown@example.com>')).toBe(false)
    expect(found.subjectThreads).toHaveLength(1)
    expect(found.subjectThreads[0].id).toBe('acc-1|legacy-thread')
    expect(found.subjectThreads[0].participants).toEqual(
      expect.arrayContaining(['partner@example.com', 'me@example.com', 'colleague@example.com'])
    )
    expect(db.findImapThreadCandidates('acc-2', ['<root@example.com>'], 'quarterly numbers')).toEqual({
      threadIdByMessageId: new Map(),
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
})
