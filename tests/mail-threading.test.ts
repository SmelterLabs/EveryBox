import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { resolveImapThread, SUBJECT_JOIN_WINDOW_MS, type ThreadLookup } from '../src/main/mail/threading'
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
})
