import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { performance } from 'perf_hooks'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import type { Attachment, Message } from '../src/shared/types'

type Raw = {
  exec(sql: string): void
  prepare(sql: string): {
    run(...a: unknown[]): unknown
    get(...a: unknown[]): Record<string, unknown> | undefined
    all(...a: unknown[]): Record<string, unknown>[]
  }
  close(): void
}

let dir: string
let db: GlassmailDB
let raw: Raw

function makeMsg(overrides: Partial<Message> & { id: string; threadId: string; accountId: string; remoteId: string }): Message {
  return {
    id: overrides.id,
    accountId: overrides.accountId,
    threadId: overrides.threadId,
    remoteId: overrides.remoteId,
    from: { name: 'Sender', email: 'sender@example.org' },
    to: [{ name: 'User', email: 'user@example.org' }],
    cc: [],
    bcc: [],
    subject: 'Hello world',
    snippet: 'Hello world',
    bodyText: 'UniqueSearchTokenAlpha',
    bodyHtml: '<p>UniqueSearchTokenAlpha</p>',
    date: Date.now(),
    isRead: false,
    isStarred: false,
    isDraft: false,
    isSent: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: ['Inbox'],
    category: 'people',
    hasAttachments: false,
    attachments: [],
    trackersBlocked: 0,
    ...overrides
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-fts-perf-'))
  db = new GlassmailDB(dir)
  raw = (db as unknown as { db: Raw }).db
  db.upsertAccount({
    id: 'acc-1',
    name: 'Test Account',
    email: 'user@example.org',
    provider: 'imap',
    color: '#3b82f6',
    isEnabled: true,
    calendarEnabled: false
  })
})

afterEach(() => {
  raw.close()
  rmSync(dir, { recursive: true, force: true })
})

const count = (sql: string, ...args: unknown[]): number => Number(raw.prepare(sql).get(...args)?.n)

describe('database FTS rowid index & WAL performance settings', () => {
  it('opens with WAL + synchronous=NORMAL while keeping secure_delete=ON', () => {
    expect(String(raw.prepare('PRAGMA journal_mode').get()?.journal_mode).toLowerCase()).toBe('wal')
    expect(Number(raw.prepare('PRAGMA synchronous').get()?.synchronous)).toBe(1)
    expect(Number(raw.prepare('PRAGMA secure_delete').get()?.secure_delete)).toBe(1)
    expect(Number(raw.prepare('PRAGMA busy_timeout').get()?.timeout)).toBeGreaterThanOrEqual(5000)
  })

  it('keeps messages_fts and messages_fts_rowids in sync across upsert, re-upsert, reconcile, and delete', () => {
    const m1 = makeMsg({ id: 'acc-1|1', threadId: 'acc-1|t1', accountId: 'acc-1', remoteId: '1', bodyText: 'TokenOne' })
    const m2 = makeMsg({ id: 'acc-1|2', threadId: 'acc-1|t2', accountId: 'acc-1', remoteId: '2', bodyText: 'TokenTwo' })
    const m3 = makeMsg({ id: 'acc-1|3', threadId: 'acc-1|t3', accountId: 'acc-1', remoteId: '3', bodyText: 'TokenThree' })

    db.upsertMessageAndThread(m1, 't1')
    db.upsertMessageAndThread(m2, 't2')
    db.upsertMessageAndThread(m3, 't3')

    expect(count('SELECT COUNT(*) AS n FROM messages_fts')).toBe(3)
    expect(count('SELECT COUNT(*) AS n FROM messages_fts_rowids')).toBe(3)
    expect(db.searchThreads({ textQuery: 'TokenOne' }).map((t) => t.id)).toEqual(['acc-1|t1'])

    // Re-upserting m1 replaces its FTS entry without leaving stale rows
    db.upsertMessageAndThread({ ...m1, bodyText: 'TokenReplacedAlpha' }, 't1')
    expect(count('SELECT COUNT(*) AS n FROM messages_fts')).toBe(3)
    expect(count('SELECT COUNT(*) AS n FROM messages_fts_rowids')).toBe(3)
    expect(db.searchThreads({ textQuery: 'TokenOne' })).toEqual([])
    expect(db.searchThreads({ textQuery: 'TokenReplacedAlpha' }).map((t) => t.id)).toEqual(['acc-1|t1'])

    // Reconcile drops m2 from both messages_fts and messages_fts_rowids
    const removed = db.reconcileFolderMessages('acc-1', 'inbox', ['1', '3'])
    expect(removed).toBe(1)
    expect(count('SELECT COUNT(*) AS n FROM messages_fts')).toBe(2)
    expect(count('SELECT COUNT(*) AS n FROM messages_fts_rowids')).toBe(2)
    expect(db.searchThreads({ textQuery: 'TokenTwo' })).toEqual([])

    // Permanent thread deletion drops m1 from both tables
    db.deleteThreadsPermanently(['acc-1|t1'])
    expect(count('SELECT COUNT(*) AS n FROM messages_fts')).toBe(1)
    expect(count('SELECT COUNT(*) AS n FROM messages_fts_rowids')).toBe(1)
    expect(db.searchThreads({ textQuery: 'TokenReplacedAlpha' })).toEqual([])

    // Account deletion clears remaining FTS rows
    db.deleteAccount('acc-1')
    expect(count('SELECT COUNT(*) AS n FROM messages_fts')).toBe(0)
    expect(count('SELECT COUNT(*) AS n FROM messages_fts_rowids')).toBe(0)
  })

  it('backfills messages_fts_rowids when opening an existing database without the migration flag', () => {
    const m1 = makeMsg({ id: 'acc-1|10', threadId: 'acc-1|t10', accountId: 'acc-1', remoteId: '10', bodyText: 'LegacyToken' })
    db.upsertMessageAndThread(m1, 't10')

    // Simulate a pre-migration database: clear messages_fts_rowids and remove the migration flag
    raw.exec('DELETE FROM messages_fts_rowids')
    raw.exec("DELETE FROM kv_settings WHERE key = 'migration:fts_rowids_v1'")
    raw.close()

    // Reopen database — constructor should backfill messages_fts_rowids automatically
    db = new GlassmailDB(dir)
    raw = (db as unknown as { db: Raw }).db
    expect(count('SELECT COUNT(*) AS n FROM messages_fts_rowids')).toBe(1)

    // Subsequent delete must remove the FTS entry via the backfilled rowid
    db.deleteThreadsPermanently(['acc-1|t10'])
    expect(count('SELECT COUNT(*) AS n FROM messages_fts')).toBe(0)
    expect(count('SELECT COUNT(*) AS n FROM messages_fts_rowids')).toBe(0)
  })
})

function makeAttachment(overrides: Partial<Attachment> & { id: string; messageId: string }): Attachment {
  return {
    id: overrides.id,
    messageId: overrides.messageId,
    filename: 'report.pdf',
    mimeType: 'application/pdf',
    size: 2048,
    isInline: false,
    ...overrides
  }
}

describe('attachments(message_id) index & batched thread attachment lookups', () => {
  it('creates idx_attachments_message_id and uses SEARCH in EXPLAIN QUERY PLAN', () => {
    const indexes = raw.prepare("PRAGMA index_list('attachments')").all()
    const indexNames = indexes.map((row) => String(row.name))
    expect(indexNames).toContain('idx_attachments_message_id')

    const eqPlan = raw
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM attachments WHERE message_id = ?')
      .all('acc-1|m1')
      .map((row) => String(row.detail))
      .join(' | ')
    expect(eqPlan).toMatch(/SEARCH attachments USING INDEX idx_attachments_message_id/)

    const inPlan = raw
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM attachments WHERE message_id IN (?, ?)')
      .all('acc-1|m1', 'acc-1|m2')
      .map((row) => String(row.detail))
      .join(' | ')
    expect(inPlan).toMatch(/SEARCH attachments USING INDEX idx_attachments_message_id/)
  })

  it('does not mutate schema on read-only opens and adds idx_attachments_message_id on next read-write open', () => {
    const msg = makeMsg({
      id: 'acc-1|ro-1',
      threadId: 'acc-1|t-ro',
      accountId: 'acc-1',
      remoteId: 'ro-1',
      hasAttachments: true,
      attachments: [makeAttachment({ id: 'att-ro-1', messageId: 'acc-1|ro-1', filename: 'spec.pdf' })]
    })
    db.upsertMessageAndThread(msg, 't-ro')

    // Simulate an existing DB created before idx_attachments_message_id existed
    raw.exec('DROP INDEX idx_attachments_message_id')
    raw.close()

    const roDb = new GlassmailDB(dir, { readOnly: true })
    const roRaw = (roDb as unknown as { db: Raw }).db
    try {
      const roIndexes = roRaw.prepare("PRAGMA index_list('attachments')").all().map((r) => String(r.name))
      expect(roIndexes).not.toContain('idx_attachments_message_id')
      const detail = roDb.getThreadDetail('acc-1|t-ro')
      expect(detail?.messages).toHaveLength(1)
      expect(detail?.messages[0].attachments.map((a) => a.filename)).toEqual(['spec.pdf'])
    } finally {
      roRaw.close()
    }

    // Reopening read-write creates the index idempotently
    db = new GlassmailDB(dir)
    raw = (db as unknown as { db: Raw }).db
    const rwIndexes = raw.prepare("PRAGMA index_list('attachments')").all().map((r) => String(r.name))
    expect(rwIndexes).toContain('idx_attachments_message_id')
  })

  it('preserves getThreadDetail output for multi-message threads, zero-message threads, and >500-message threads', () => {
    const baseTime = Date.now() - 10_000
    const m1 = makeMsg({
      id: 'acc-1|multi-1',
      threadId: 'acc-1|t-multi',
      accountId: 'acc-1',
      remoteId: 'multi-1',
      date: baseTime,
      hasAttachments: true,
      attachments: [
        makeAttachment({
          id: 'att-1',
          messageId: 'acc-1|multi-1',
          filename: 'invoice.pdf',
          mimeType: 'application/pdf',
          size: 4096,
          contentId: 'cid-1',
          isInline: true,
          localPath: '/tmp/invoice.pdf',
          remoteAttachmentId: 'rem-1'
        }),
        makeAttachment({
          id: 'att-2',
          messageId: 'acc-1|multi-1',
          filename: 'notes.txt',
          mimeType: 'text/plain',
          size: 128,
          isInline: false
        })
      ]
    })
    const m2 = makeMsg({
      id: 'acc-1|multi-2',
      threadId: 'acc-1|t-multi',
      accountId: 'acc-1',
      remoteId: 'multi-2',
      date: baseTime + 1000,
      hasAttachments: false,
      attachments: []
    })
    const m3 = makeMsg({
      id: 'acc-1|multi-3',
      threadId: 'acc-1|t-multi',
      accountId: 'acc-1',
      remoteId: 'multi-3',
      date: baseTime + 2000,
      hasAttachments: true,
      attachments: [
        makeAttachment({
          id: 'att-3',
          messageId: 'acc-1|multi-3',
          filename: 'photo.png',
          mimeType: 'image/png',
          size: 8192
        })
      ]
    })

    db.upsertMessageAndThread(m1, 't-multi')
    db.upsertMessageAndThread(m2, 't-multi')
    db.upsertMessageAndThread(m3, 't-multi')

    const detail = db.getThreadDetail('acc-1|t-multi')
    expect(detail).not.toBeNull()
    expect(detail!.messages).toHaveLength(3)
    expect(detail!.messages[0].attachments).toEqual([
      {
        id: 'att-1',
        messageId: 'acc-1|multi-1',
        filename: 'invoice.pdf',
        mimeType: 'application/pdf',
        size: 4096,
        contentId: 'cid-1',
        isInline: true,
        localPath: '/tmp/invoice.pdf',
        remoteAttachmentId: 'rem-1'
      },
      {
        id: 'att-2',
        messageId: 'acc-1|multi-1',
        filename: 'notes.txt',
        mimeType: 'text/plain',
        size: 128,
        contentId: undefined,
        isInline: false,
        localPath: undefined,
        remoteAttachmentId: undefined
      }
    ])
    expect(detail!.messages[1].attachments).toEqual([])
    expect(detail!.messages[2].attachments).toHaveLength(1)
    expect(detail!.messages[2].attachments[0].filename).toBe('photo.png')

    // Zero-message thread skips attachment queries cleanly
    raw
      .prepare(
        `INSERT INTO threads (id, account_id, remote_thread_id, subject, snippet, participants_json, latest_from_json, last_message_at, message_count)
         VALUES (?, ?, ?, ?, ?, '[]', '{}', ?, 0)`
      )
      .run('acc-1|t-empty', 'acc-1', 't-empty', 'Empty thread', '', baseTime)
    const emptyDetail = db.getThreadDetail('acc-1|t-empty')
    expect(emptyDetail).not.toBeNull()
    expect(emptyDetail!.messages).toEqual([])

    // Thread with >500 messages chunks IN (...) queries without hitting SQLite parameter limits
    const totalChunkMessages = 520
    raw
      .prepare(
        `INSERT INTO threads (id, account_id, remote_thread_id, subject, snippet, participants_json, latest_from_json, last_message_at, message_count, has_attachments)
         VALUES (?, ?, ?, ?, ?, '[]', '{}', ?, ?, 1)`
      )
      .run('acc-1|t-large', 'acc-1', 't-large', 'Large thread', '', baseTime, totalChunkMessages)
    const insertMsg = raw.prepare(
      `INSERT INTO messages (id, account_id, thread_id, remote_id, from_json, to_json, cc_json, bcc_json, subject, snippet, date, has_attachments)
       VALUES (?, 'acc-1', 'acc-1|t-large', ?, '{"name":"Sender","email":"sender@example.org"}', '[]', '[]', '[]', 'Large', '', ?, ?)`
    )
    const insertBody = raw.prepare(
      `INSERT INTO message_bodies (message_id, calendar_invite_json, body_text, body_html) VALUES (?, NULL, ?, '')`
    )
    const insertAtt = raw.prepare(
      `INSERT INTO attachments (id, message_id, filename, mime_type, size, is_inline)
       VALUES (?, ?, ?, 'application/octet-stream', 64, 0)`
    )
    raw.exec('BEGIN')
    try {
      for (let i = 0; i < totalChunkMessages; i++) {
        const msgId = `acc-1|large-${i}`
        const hasAtt = i === 0 || i === 499 || i === 500 || i === 519 ? 1 : 0
        insertMsg.run(msgId, `large-${i}`, baseTime + i, hasAtt)
        insertBody.run(msgId, `body-${i}`)
        if (hasAtt) {
          insertAtt.run(`att-large-${i}`, msgId, `chunk-${i}.bin`)
        }
      }
      raw.exec('COMMIT')
    } catch (err) {
      raw.exec('ROLLBACK')
      throw err
    }

    const largeDetail = db.getThreadDetail('acc-1|t-large', { includeDuplicates: true })
    expect(largeDetail).not.toBeNull()
    expect(largeDetail!.messages).toHaveLength(totalChunkMessages)
    expect(largeDetail!.messages[0].attachments.map((a) => a.filename)).toEqual(['chunk-0.bin'])
    expect(largeDetail!.messages[499].attachments.map((a) => a.filename)).toEqual(['chunk-499.bin'])
    expect(largeDetail!.messages[500].attachments.map((a) => a.filename)).toEqual(['chunk-500.bin'])
    expect(largeDetail!.messages[519].attachments.map((a) => a.filename)).toEqual(['chunk-519.bin'])
    expect(largeDetail!.messages[250].attachments).toEqual([])
  })

  it('cascades deleteThreadsPermanently cleanly and benchmarks fast indexed deletes and batched reads', () => {
    const threadCount = 250
    const attachmentsPerThread = 20 // 5,000 attachment rows total
    const baseTime = Date.now() - 1_000_000

    const insertThread = raw.prepare(
      `INSERT INTO threads (id, account_id, remote_thread_id, subject, snippet, participants_json, latest_from_json, last_message_at, message_count, has_attachments)
       VALUES (?, 'acc-1', ?, 'Bench', '', '[]', '{}', ?, 1, 1)`
    )
    const insertMsg = raw.prepare(
      `INSERT INTO messages (id, account_id, thread_id, remote_id, from_json, to_json, cc_json, bcc_json, subject, snippet, date, has_attachments)
       VALUES (?, 'acc-1', ?, ?, '{"name":"Sender","email":"sender@example.org"}', '[]', '[]', '[]', 'Bench', '', ?, 1)`
    )
    const insertBody = raw.prepare(
      `INSERT INTO message_bodies (message_id, calendar_invite_json, body_text, body_html) VALUES (?, NULL, 'body', '')`
    )
    const insertAtt = raw.prepare(
      `INSERT INTO attachments (id, message_id, filename, mime_type, size, is_inline)
       VALUES (?, ?, ?, 'application/pdf', 1024, 0)`
    )

    raw.exec('BEGIN')
    try {
      for (let t = 0; t < threadCount; t++) {
        const threadId = `acc-1|bench-t-${t}`
        const msgId = `acc-1|bench-m-${t}`
        insertThread.run(threadId, `bench-t-${t}`, baseTime + t)
        insertMsg.run(msgId, threadId, `bench-m-${t}`, baseTime + t)
        insertBody.run(msgId)
        for (let a = 0; a < attachmentsPerThread; a++) {
          insertAtt.run(`bench-att-${t}-${a}`, msgId, `file-${t}-${a}.pdf`)
        }
      }
      raw.exec('COMMIT')
    } catch (err) {
      raw.exec('ROLLBACK')
      throw err
    }

    expect(count('SELECT COUNT(*) AS n FROM attachments')).toBe(threadCount * attachmentsPerThread)

    // Benchmark batched getThreadDetail across 60 threads
    const readStart = performance.now()
    for (let t = 0; t < 60; t++) {
      const detail = db.getThreadDetail(`acc-1|bench-t-${t}`)
      expect(detail?.messages[0].attachments).toHaveLength(attachmentsPerThread)
    }
    const readMs = performance.now() - readStart

    // Delete first 200 threads permanently and verify ON DELETE CASCADE removes only their attachments
    const toDelete = Array.from({ length: 200 }, (_, i) => `acc-1|bench-t-${i}`)
    const deleteStart = performance.now()
    db.deleteThreadsPermanently(toDelete)
    const deleteMs = performance.now() - deleteStart

    expect(count('SELECT COUNT(*) AS n FROM threads')).toBe(50)
    expect(count('SELECT COUNT(*) AS n FROM messages')).toBe(50)
    expect(count('SELECT COUNT(*) AS n FROM message_bodies')).toBe(50)
    expect(count('SELECT COUNT(*) AS n FROM attachments')).toBe(50 * attachmentsPerThread)
    // Surviving thread still has all of its attachments intact
    expect(db.getThreadDetail('acc-1|bench-t-249')?.messages[0].attachments).toHaveLength(attachmentsPerThread)

    // Sanity bounds (indexed deletes & batched reads are ~5-30ms; generous threshold prevents CI flakiness)
    expect(readMs).toBeLessThan(2000)
    expect(deleteMs).toBeLessThan(2000)
  })
})
