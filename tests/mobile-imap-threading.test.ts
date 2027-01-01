import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  createImapThreader,
  extractHeaderMessageIds,
  IMAP_QUERY_CHUNK_SIZE,
  loadImapThreadingCandidates,
  normalizeImapMessageId,
  normalizeImapSubject,
  SUBJECT_JOIN_WINDOW_MS
} from '../apps/mobile/src/sync/imapThreading'

const NOW = Date.UTC(2026, 5, 1)
const DAY = 24 * 60 * 60 * 1000

const stored = (lastMessageAt = NOW - DAY) => [
  {
    threadId: 'acc-1::wire',
    subject: 'Wire instructions',
    lastMessageAt,
    messageIdHeader: '<root@example.com>',
    fromEmail: 'partner@example.com'
  }
]

const threader = (rows = stored()) =>
  createImapThreader({ accountId: 'acc-1', accountEmail: 'me@example.com', now: NOW, stored: rows })

const incoming = (over: Partial<Parameters<ReturnType<typeof threader>>[0]>) => ({
  messageId: '<new@example.invalid>',
  subject: 'Re: Wire instructions',
  from: 'stranger@example.invalid',
  fallbackKey: 'acc-1|INBOX|7',
  sentAt: NOW,
  ...over
})

describe('mobile IMAP threading', () => {
  it('keeps a stranger who copies the subject out of the conversation', () => {
    expect(threader()(incoming({}))).toBe('acc-1::<new@example.invalid>')
  })

  it('puts a reply into the thread of the stored message its In-Reply-To names, whatever the subject', () => {
    expect(threader()(incoming({ subject: 'something else', inReplyTo: '<root@example.com>' }))).toBe('acc-1::wire')
  })

  it('follows References when In-Reply-To names an unknown message', () => {
    const assign = threader()
    expect(
      assign(incoming({ inReplyTo: '<missing@example.com>', references: '<root@example.com> <missing@example.com>' }))
    ).toBe('acc-1::wire')
  })

  it('keeps a stored message in its thread on a later sync', () => {
    expect(threader()(incoming({ messageId: '<root@example.com>', from: 'partner@example.com' }))).toBe(
      'acc-1::wire'
    )
  })

  it('joins by subject only when the sender is already a sender in the thread and it was active recently', () => {
    const known = incoming({ from: 'Partner@Example.com' })
    expect(threader()(known)).toBe('acc-1::wire')
    expect(threader(stored(NOW - SUBJECT_JOIN_WINDOW_MS - DAY))(known)).toBe('acc-1::<new@example.invalid>')
  })

  it('never joins by an empty or placeholder subject', () => {
    const rows = [{ ...stored()[0], subject: '(No subject)' }]
    expect(threader(rows)(incoming({ subject: '(No subject)', from: 'partner@example.com' }))).toBe(
      'acc-1::<new@example.invalid>'
    )
  })

  it('links replies within the same download and uses the local key when there is no Message-ID', () => {
    const assign = threader([])
    const root = assign(incoming({ messageId: '<a@example.com>', subject: 'Plans' }))
    expect(assign(incoming({ messageId: '<b@example.com>', subject: 'Re: Plans', inReplyTo: '<a@example.com>' }))).toBe(root)
    expect(assign(incoming({ messageId: '', subject: 'Hello', from: '' }))).toBe('acc-1::acc-1|INBOX|7')
  })

  it('keeps out a stranger who copies a participant into Cc and does not let that Cc address in later', () => {
    const assign = threader()
    // The stranger writes the real participant into Cc; only the From address is passed to threading
    expect(assign(incoming({ from: 'stranger@example.invalid' }))).toBe('acc-1::<new@example.invalid>')
    expect(
      assign(incoming({ messageId: '<next@example.invalid>', from: 'stranger@example.invalid' }))
    ).toBe('acc-1::<new@example.invalid>')
    expect(assign(incoming({ messageId: '<real@example.com>', from: 'partner@example.com' }))).toBe('acc-1::wire')
  })

  it('links a reused Message-ID as a copy only when the sender matches', () => {
    expect(threader()(incoming({ messageId: '<root@example.com>', from: 'stranger@example.invalid' }))).toBe(
      'acc-1::<root@example.com>'
    )
  })

  it('treats a Message-ID that is not in <...> form as missing, so a local key cannot be matched', () => {
    const rows = [{ ...stored()[0], messageIdHeader: 'uid-INBOX-1234' }]
    expect(threader(rows)(incoming({ messageId: 'uid-INBOX-1234', subject: 'Other', from: 'stranger@example.invalid' }))).toBe(
      'acc-1::acc-1|INBOX|7'
    )
  })

  it('preserves insertion order for subject tie-breaking when multiple threads share a normalized subject', () => {
    const rows = [
      {
        threadId: 'acc-1::first',
        subject: 'Re: Quarterly review',
        lastMessageAt: NOW - 5 * DAY,
        messageIdHeader: '<first-1@example.com>',
        fromEmail: 'partner@example.com'
      },
      {
        threadId: 'acc-1::second',
        subject: 'Fwd: Quarterly review',
        lastMessageAt: NOW - DAY,
        messageIdHeader: '<second-1@example.com>',
        fromEmail: 'partner@example.com'
      },
      {
        threadId: 'acc-1::first',
        subject: 'Re: Quarterly review',
        lastMessageAt: NOW - 2 * DAY,
        messageIdHeader: '<first-2@example.com>',
        fromEmail: 'other@example.com'
      }
    ]
    const assign = threader(rows)
    expect(
      assign(
        incoming({
          messageId: '<reply@example.com>',
          subject: 'RE: Fwd: Quarterly review',
          from: 'partner@example.com'
        })
      )
    ).toBe('acc-1::first')
  })

  it('exports header ID extraction and subject normalization helpers matching threader rules', () => {
    expect(normalizeImapMessageId('  <abc@example.com>  ')).toBe('<abc@example.com>')
    expect(normalizeImapMessageId('uid-INBOX-1234')).toBe('')
    expect(normalizeImapMessageId('<bad id@example.com>')).toBe('')
    expect(extractHeaderMessageIds('<a@example.com> <b@example.com>')).toEqual(['<a@example.com>', '<b@example.com>'])
    expect(normalizeImapSubject('Re: Fwd: FW:  Wire instructions  ')).toBe('wire instructions')
    expect(normalizeImapSubject('Re: (No subject)')).toBe('')
    expect(normalizeImapSubject('no subject')).toBe('')
  })

  it('loads bounded candidate rows in 400-item chunks, skips empty queries, and preserves replies to old threads', () => {
    const raw = new DatabaseSync(':memory:')
    raw.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        last_message_at INTEGER NOT NULL
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        message_id_header TEXT NOT NULL DEFAULT '',
        from_email TEXT NOT NULL DEFAULT '',
        folder_role TEXT NOT NULL DEFAULT 'inbox',
        sent_at INTEGER NOT NULL
      );
      CREATE INDEX idx_messages_thread ON messages(thread_id, sent_at ASC);
      CREATE INDEX idx_messages_account_msgid ON messages(account_id, message_id_header);
      CREATE INDEX idx_threads_account_last_msg ON threads(account_id, last_message_at DESC);
    `)

    const insertThread = raw.prepare('INSERT INTO threads(id, account_id, subject, last_message_at) VALUES (?, ?, ?, ?)')
    const insertMsg = raw.prepare(
      'INSERT INTO messages(id, thread_id, account_id, message_id_header, from_email, sent_at) VALUES (?, ?, ?, ?, ?, ?)'
    )

    // Thread older than 30 days: must still match via header query, never via subject query
    const oldAt = NOW - SUBJECT_JOIN_WINDOW_MS - 10 * DAY
    insertThread.run('acc-1::old', 'acc-1', 'Ancient contract', oldAt)
    insertMsg.run('m-old', 'acc-1::old', 'acc-1', '<old-root@example.com>', 'OldPartner@Example.com', oldAt)

    // Recent thread with mixed-case from_email: must match via subject query
    const recentAt = NOW - 2 * DAY
    insertThread.run('acc-1::recent', 'acc-1', 'Budget update', recentAt)
    insertMsg.run('m-recent', 'acc-1::recent', 'acc-1', '<recent-root@example.com>', 'Finance@Example.com', recentAt)

    // Unrelated thread in same account and another account's thread: must not be returned
    insertThread.run('acc-1::unrelated', 'acc-1', 'Noise', recentAt)
    insertMsg.run('m-unrelated', 'acc-1::unrelated', 'acc-1', '<noise@example.com>', 'noise@example.com', recentAt)
    insertThread.run('acc-2::other', 'acc-2', 'Budget update', recentAt)
    insertMsg.run('m-other', 'acc-2::other', 'acc-2', '<old-root@example.com>', 'Finance@Example.com', recentAt)

    // Seed an extra thread at the far end of a >400-ID chunk batch
    insertThread.run('acc-1::chunk-tail', 'acc-1', 'Chunk tail', oldAt)
    insertMsg.run('m-chunk-tail', 'acc-1::chunk-tail', 'acc-1', '<chunk-849@example.com>', 'tail@example.com', oldAt)

    const executedSql: { sql: string; paramCount: number }[] = []
    const db = {
      getAllSync<T>(sql: string, params: unknown[] = []): T[] {
        executedSql.push({ sql, paramCount: params.length })
        return raw.prepare(sql).all(...(params as never[])) as T[]
      }
    }

    // 1. Empty header IDs and self-only sender -> zero SQL queries
    const selfOnly = loadImapThreadingCandidates(db, {
      accountId: 'acc-1',
      accountEmail: 'me@example.com',
      now: NOW,
      messages: [{ messageId: '', inReplyTo: '', references: '', fromEmail: 'ME@example.com' }]
    })
    expect(selfOnly).toEqual([])
    expect(executedSql).toHaveLength(0)

    // 2. Chunked header query (> 2 * IMAP_QUERY_CHUNK_SIZE unique IDs) + subject query
    const totalIds = IMAP_QUERY_CHUNK_SIZE * 2 + 50
    const batch = Array.from({ length: totalIds }, (_, idx) => ({
      messageId: `<chunk-${idx}@example.com>`,
      inReplyTo: idx === 0 ? '<old-root@example.com>' : null,
      references: null,
      fromEmail: idx === 0 ? 'finance@example.com' : 'me@example.com'
    }))
    const candidates = loadImapThreadingCandidates(db, {
      accountId: 'acc-1',
      accountEmail: 'me@example.com',
      now: NOW,
      messages: batch
    })

    const threadIds = new Set(candidates.map((r) => r.threadId))
    expect(threadIds.has('acc-1::old')).toBe(true)
    expect(threadIds.has('acc-1::recent')).toBe(true)
    expect(threadIds.has('acc-1::chunk-tail')).toBe(true)
    expect(threadIds.has('acc-1::unrelated')).toBe(false)
    expect(threadIds.has('acc-2::other')).toBe(false)

    // 850 IDs -> 3 header chunks (400, 400, 50) + 1 subject query = 4 queries total
    const headerQueries = executedSql.filter((q) => q.sql.includes('m.message_id_header IN'))
    const subjectQueries = executedSql.filter((q) => q.sql.includes('LOWER(m.from_email) IN'))
    expect(headerQueries).toHaveLength(3)
    expect(subjectQueries).toHaveLength(1)
    for (const q of executedSql) {
      expect(q.paramCount).toBeLessThanOrEqual(IMAP_QUERY_CHUNK_SIZE + 2)
    }

    // Confirm SQLite uses the new indexes for both targeted queries
    const headerPlan = raw
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT m.thread_id, t.subject, t.last_message_at, m.message_id_header, m.from_email
           FROM messages m JOIN threads t ON t.id = m.thread_id
          WHERE m.account_id = ? AND m.message_id_header IN (?, ?)`
      )
      .all('acc-1', '<old-root@example.com>', '<chunk-849@example.com>')
      .map((r) => String((r as { detail?: string }).detail ?? ''))
      .join('\n')
    expect(headerPlan).toContain('idx_messages_account_msgid')

    const subjectPlan = raw
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT m.thread_id, t.subject, t.last_message_at, m.message_id_header, m.from_email
           FROM threads t JOIN messages m ON m.thread_id = t.id
          WHERE t.account_id = ? AND t.last_message_at >= ? AND LOWER(m.from_email) IN (?)`
      )
      .all('acc-1', NOW - SUBJECT_JOIN_WINDOW_MS, 'finance@example.com')
      .map((r) => String((r as { detail?: string }).detail ?? ''))
      .join('\n')
    expect(subjectPlan).toContain('idx_threads_account_last_msg')

    raw.close()
  })

  it('scales flatly between 2,000 and 5,000 threads for both header-matched and subject-fallback replies', () => {
    const measureMedianMs = (threadCount: number, mode: 'inReplyTo' | 'subject'): number => {
      const storedRows = Array.from({ length: threadCount }, (_, i) => ({
        threadId: `acc-1::t-${i}`,
        subject: `Project topic ${i}`,
        lastMessageAt: NOW - DAY,
        messageIdHeader: `<root-${i}@example.com>`,
        fromEmail: `sender-${i % 50}@example.com`
      }))
      const assign = createImapThreader({
        accountId: 'acc-1',
        accountEmail: 'me@example.com',
        now: NOW,
        stored: storedRows
      })
      const replies = Array.from({ length: 40 }, (_, i) => {
        const target = threadCount - 1 - i
        return mode === 'inReplyTo'
          ? {
              messageId: `<reply-${threadCount}-${i}@example.com>`,
              inReplyTo: `<root-${target}@example.com>`,
              subject: `Re: Project topic ${target}`,
              from: `sender-${target % 50}@example.com`,
              fallbackKey: `acc-1|INBOX|${i}`,
              sentAt: NOW
            }
          : {
              messageId: `<subj-${threadCount}-${i}@example.com>`,
              subject: `Re: Project topic ${target}`,
              from: `sender-${target % 50}@example.com`,
              fallbackKey: `acc-1|INBOX|${i}`,
              sentAt: NOW
            }
      })

      // Warm up JIT once
      for (const r of replies) assign(r)

      const samples: number[] = []
      for (let run = 0; run < 9; run++) {
        const t0 = performance.now()
        for (const r of replies) {
          const tid = assign(r)
          expect(tid.startsWith('acc-1::t-')).toBe(true)
        }
        samples.push(performance.now() - t0)
      }
      samples.sort((a, b) => a - b)
      return samples[Math.floor(samples.length / 2)]
    }

    const header2k = measureMedianMs(2000, 'inReplyTo')
    const header5k = measureMedianMs(5000, 'inReplyTo')
    const subject2k = measureMedianMs(2000, 'subject')
    const subject5k = measureMedianMs(5000, 'subject')

    // Previously 40 replies took ~7.75ms at 2k and ~20.23ms at 5k; indexed lookups should stay flat (~0.1ms)
    expect(header2k).toBeLessThan(5)
    expect(header5k).toBeLessThan(5)
    expect(subject2k).toBeLessThan(5)
    expect(subject5k).toBeLessThan(5)
  })
})
