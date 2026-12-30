import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import type { Message } from '../src/shared/types'

type PrivateCleanups = {
  cleanupMisclassifiedInboxSentMessages(): void
  cleanupDraftWaitingState(): void
  cleanupSubjectlessMergedThreads(): void
}

let dir: string
let db: GlassmailDB
let raw: DatabaseSync

function makeMsg(
  overrides: Partial<Message> & { id: string; threadId: string; accountId: string; remoteId: string }
): Message {
  return {
    id: overrides.id,
    accountId: overrides.accountId,
    threadId: overrides.threadId,
    remoteId: overrides.remoteId,
    from: { name: 'External', email: 'external@example.org' },
    to: [{ name: 'User', email: 'user@example.org' }],
    cc: [],
    bcc: [],
    subject: 'Test subject',
    snippet: 'Test snippet',
    bodyText: 'Hello world',
    bodyHtml: '<p>Hello world</p>',
    date: 1_700_000_000_000,
    isRead: true,
    isStarred: false,
    isDraft: false,
    isSent: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: ['INBOX'],
    category: 'people',
    hasAttachments: false,
    attachments: [],
    trackersBlocked: 0,
    ...overrides
  }
}

function explain(sql: string): string[] {
  const holes = Array.from(sql.matchAll(/\?/g), () => 1)
  return (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...holes) as { detail: string }[]).map((r) => r.detail)
}

function captureStatements(run: () => void): string[] {
  const spy = vi.spyOn(raw, 'prepare')
  try {
    run()
    return spy.mock.calls.map(([sql]) => sql)
  } finally {
    spy.mockRestore()
  }
}

function assertNoFullTableScan(details: string[], table: string): void {
  const bareScan = new RegExp(`\\bSCAN (?:${table}|[a-z]\\b)(?! USING (?:COVERING )?INDEX)`)
  for (const detail of details) {
    if (detail.includes('json_each')) continue
    expect(detail).not.toMatch(bareScan)
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-startup-cleanups-'))
  db = new GlassmailDB(dir)
  raw = db.db
  db.upsertAccount({
    id: 'acc-1',
    name: 'Primary',
    email: 'user@example.org',
    provider: 'gmail',
    color: '#3b82f6',
    isEnabled: true,
    calendarEnabled: false,
    signatureHtml: '',
    syncStatus: 'idle'
  })
})

afterEach(() => {
  try {
    raw.close()
  } catch {
    // Already closed in reopen tests
  }
  rmSync(dir, { recursive: true, force: true })
})

describe('startup cleanup query plans', () => {
  it('creates partial indexes on threads for waiting_since and subjectless remote_thread_id', () => {
    const indexes = (
      raw.prepare("PRAGMA index_list('threads')").all() as { name: string }[]
    ).map((r) => r.name)
    expect(indexes).toContain('idx_threads_waiting_active')
    expect(indexes).toContain('idx_threads_subjectless')
  })

  it('uses idx_messages_sent_folder with top-level folder_role exclusion in cleanupMisclassifiedInboxSentMessages', () => {
    const cleanups = db as unknown as PrivateCleanups
    const stmts = captureStatements(() => cleanups.cleanupMisclassifiedInboxSentMessages())
    expect(stmts).toHaveLength(1)

    const sql = stmts[0]
    expect(sql).toContain("m.folder_role IS NOT 'sent'")
    const plan = explain(sql)
    expect(plan.join(' | ')).toContain('SEARCH m USING INDEX idx_messages_sent_folder (is_sent=?)')
    assertNoFullTableScan(plan, 'messages')

    // Verify SQLite filters folder_role from the index cursor before reading any column from the messages table
    const ops = raw.prepare(`EXPLAIN ${sql}`).all() as { opcode: string; p1: number; p2: number }[]
    const firstIndexCol = ops.findIndex((op) => op.opcode === 'Column' && op.p1 !== 0)
    const firstTableCol = ops.findIndex((op) => op.opcode === 'Column' && op.p1 === 0)
    expect(firstIndexCol).toBeGreaterThan(-1)
    expect(firstTableCol).toBeGreaterThan(firstIndexCol)
  })

  it('uses idx_messages_draft_sent_thread and idx_threads_waiting_active in cleanupDraftWaitingState', () => {
    // Seed one waiting thread so latestNonDraftStmt is also exercised and captured
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m-wait',
        threadId: 'acc-1|t-wait',
        accountId: 'acc-1',
        remoteId: 'm-wait',
        isSent: true,
        folderRole: 'sent',
        folderName: 'Sent'
      }),
      't-wait'
    )
    raw.prepare('UPDATE threads SET waiting_since = ? WHERE id = ?').run(1_700_000_000_000, 'acc-1|t-wait')

    const cleanups = db as unknown as PrivateCleanups
    const stmts = captureStatements(() => cleanups.cleanupDraftWaitingState())
    expect(stmts.length).toBeGreaterThanOrEqual(4)

    // 1) Draft+sent UPDATE uses covering partial index idx_messages_draft_sent_thread, NOT idx_messages_sent_folder
    const draftUpdatePlan = explain(stmts[0])
    expect(draftUpdatePlan.join(' | ')).toContain('USING COVERING INDEX idx_messages_draft_sent_thread')
    expect(draftUpdatePlan.join(' | ')).not.toContain('idx_messages_sent_folder')
    assertNoFullTableScan(draftUpdatePlan, 'messages')

    // 2) Drafts/trash/junk waiting_since clear uses partial index idx_threads_waiting_active (never idx_threads_folder_received)
    const folderWaitingUpdatePlan = explain(stmts[1])
    expect(folderWaitingUpdatePlan.join(' | ')).toContain('USING INDEX idx_threads_waiting_active')
    expect(folderWaitingUpdatePlan.join(' | ')).not.toContain('idx_threads_folder_received')
    assertNoFullTableScan(folderWaitingUpdatePlan, 'threads')

    // 3) Waiting threads lookup uses idx_threads_waiting_active
    const waitingSelectPlan = explain(stmts[2])
    expect(waitingSelectPlan.join(' | ')).toContain('SCAN threads USING INDEX idx_threads_waiting_active')
    assertNoFullTableScan(waitingSelectPlan, 'threads')

    // 4) Latest non-draft check uses covering index on messages
    const latestNonDraftPlan = explain(stmts[3])
    expect(latestNonDraftPlan.join(' | ')).toContain('USING COVERING INDEX idx_messages_thread_draft_date_cover')
    assertNoFullTableScan(latestNonDraftPlan, 'messages')
  })

  it('uses idx_threads_subjectless in cleanupSubjectlessMergedThreads without INDEXED BY', () => {
    const cleanups = db as unknown as PrivateCleanups
    const stmts = captureStatements(() => cleanups.cleanupSubjectlessMergedThreads())
    expect(stmts).toHaveLength(1)
    expect(stmts[0]).not.toMatch(/INDEXED BY/i)

    const plan = explain(stmts[0])
    expect(plan.join(' | ')).toContain('SCAN threads USING INDEX idx_threads_subjectless')
    assertNoFullTableScan(plan, 'threads')

    // Dropping the partial index must not cause the cleanup query to throw
    raw.exec('DROP INDEX idx_threads_subjectless; DROP INDEX idx_threads_waiting_active')
    expect(() => cleanups.cleanupSubjectlessMergedThreads()).not.toThrow()
    expect(() => cleanups.cleanupDraftWaitingState()).not.toThrow()
  })
})

describe('startup cleanup repair correctness', () => {
  it('matches legacy cleanupMisclassifiedInboxSentMessages row-for-row across all folder_role and label cases', () => {
    const seedRow = (opts: {
      id: string
      threadId: string
      isSent: number
      folderRole: string | null
      fromEmail: string
      labels: string[]
    }): void => {
      raw
        .prepare(
          `INSERT INTO threads (id, account_id, remote_thread_id, subject, last_message_at, folder_role, folder_name)
           VALUES (?, 'acc-1', ?, 'Subj', 1700000000000, COALESCE(?, 'inbox'), 'Inbox')`
        )
        .run(opts.threadId, opts.threadId, opts.folderRole)
      raw
        .prepare(
          `INSERT INTO messages (
             id, account_id, thread_id, remote_id, from_json, subject, date,
             is_draft, is_sent, folder_role, folder_name, labels_json
           ) VALUES (?, 'acc-1', ?, ?, ?, 'Subj', 1700000000000, 0, ?, ?, 'Inbox', ?)`
        )
        .run(
          opts.id,
          opts.threadId,
          opts.id,
          JSON.stringify({ name: 'Test', email: opts.fromEmail }),
          opts.isSent,
          opts.folderRole,
          JSON.stringify(opts.labels)
        )
    }

    // 1. Legitimate sent folder message -> MUST NOT be repaired
    seedRow({ id: 'm-sent-ok', threadId: 't-1', isSent: 1, folderRole: 'sent', fromEmail: 'user@example.org', labels: ['SENT'] })
    // 2. Sent folder message from external alias -> MUST NOT be repaired (folder_role='sent')
    seedRow({ id: 'm-sent-alias', threadId: 't-2', isSent: 1, folderRole: 'sent', fromEmail: 'other@example.org', labels: [] })
    // 3. Inbox message from external sender with SENT+INBOX labels -> MUST be repaired (branch 1)
    seedRow({ id: 'm-inbox-ext', threadId: 't-3', isSent: 1, folderRole: 'inbox', fromEmail: 'external@example.org', labels: ['INBOX', 'SENT'] })
    // 4. Inbox message from own address WITH SENT label -> MUST NOT be repaired (self-sent Gmail message)
    seedRow({ id: 'm-inbox-self-sent', threadId: 't-4', isSent: 1, folderRole: 'inbox', fromEmail: 'user@example.org', labels: ['INBOX', 'SENT'] })
    // 5. Inbox message from own address WITHOUT SENT label -> MUST be repaired (branch 2)
    seedRow({ id: 'm-inbox-forged', threadId: 't-5', isSent: 1, folderRole: 'inbox', fromEmail: 'user@example.org', labels: ['INBOX'] })
    // 6. Archive message WITHOUT SENT label -> MUST be repaired (branch 2)
    seedRow({ id: 'm-archive-nosent', threadId: 't-6', isSent: 1, folderRole: 'archive', fromEmail: 'user@example.org', labels: [] })
    // 7. Archive message WITH SENT label -> MUST NOT be repaired
    seedRow({ id: 'm-archive-sent', threadId: 't-7', isSent: 1, folderRole: 'archive', fromEmail: 'user@example.org', labels: ['SENT'] })
    // 8. NULL folder_role WITHOUT SENT label -> MUST be repaired (IS NOT 'sent' keeps NULLs)
    seedRow({ id: 'm-null-nosent', threadId: 't-8', isSent: 1, folderRole: null, fromEmail: 'user@example.org', labels: [] })
    // 9. NULL folder_role WITH SENT label -> MUST NOT be repaired
    seedRow({ id: 'm-null-sent', threadId: 't-9', isSent: 1, folderRole: null, fromEmail: 'user@example.org', labels: ['SENT'] })
    // 10. Normal received inbox message -> MUST NOT be touched
    seedRow({ id: 'm-recv', threadId: 't-10', isSent: 0, folderRole: 'inbox', fromEmail: 'external@example.org', labels: ['INBOX'] })

    const legacyIds = (
      raw
        .prepare(`
          SELECT m.id
          FROM messages m
          JOIN accounts a ON a.id = m.account_id
          WHERE m.is_sent = 1
            AND (
              (m.folder_role = 'inbox'
                AND COALESCE(json_extract(m.from_json, '$.email'), '') != ''
                AND LOWER(json_extract(m.from_json, '$.email')) != LOWER(a.email))
              OR (COALESCE(m.folder_role, '') != 'sent'
                AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(m.labels_json, '[]')) WHERE value = 'SENT'))
            )
          ORDER BY m.id
        `)
        .all() as { id: string }[]
    ).map((r) => r.id)

    expect(legacyIds).toEqual(['m-archive-nosent', 'm-inbox-ext', 'm-inbox-forged', 'm-null-nosent'])

    // Reopen GlassmailDB to run full startup cleanup sequence
    raw.close()
    db = new GlassmailDB(dir)
    raw = db.db

    const isSentById = Object.fromEntries(
      (raw.prepare('SELECT id, is_sent FROM messages').all() as { id: string; is_sent: number }[]).map((r) => [r.id, r.is_sent])
    )
    expect(isSentById).toEqual({
      'm-sent-ok': 1,
      'm-sent-alias': 1,
      'm-inbox-ext': 0,
      'm-inbox-self-sent': 1,
      'm-inbox-forged': 0,
      'm-archive-nosent': 0,
      'm-archive-sent': 1,
      'm-null-nosent': 0,
      'm-null-sent': 1,
      'm-recv': 0
    })
  })

  it('repairs is_draft+is_sent rows, stale waiting_since threads, and subjectless merged threads on startup', () => {
    const now = 1_700_000_000_000

    // 1) Draft erroneously marked is_sent=1 alongside a legitimate sent message
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m-bad-draft',
        threadId: 'acc-1|t-bad-draft',
        accountId: 'acc-1',
        remoteId: 'bad-draft',
        isDraft: true,
        isSent: false,
        folderRole: 'drafts',
        folderName: 'Drafts',
        date: now
      }),
      't-bad-draft'
    )
    raw.prepare("UPDATE messages SET is_sent = 1 WHERE id = 'acc-1|m-bad-draft'").run()

    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m-good-sent',
        threadId: 'acc-1|t-good-sent',
        accountId: 'acc-1',
        remoteId: 'good-sent',
        from: { name: 'User', email: 'user@example.org' },
        isDraft: false,
        isSent: true,
        folderRole: 'sent',
        folderName: 'Sent',
        labels: ['SENT'],
        date: now
      }),
      't-good-sent'
    )

    // 2) Stale waiting_since in trash/drafts/junk and in an inbox thread whose latest non-draft is received
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m-trash-wait',
        threadId: 'acc-1|t-trash-wait',
        accountId: 'acc-1',
        remoteId: 'trash-wait',
        from: { name: 'User', email: 'user@example.org' },
        isSent: true,
        folderRole: 'trash',
        folderName: 'Trash',
        labels: ['SENT'],
        date: now
      }),
      't-trash-wait'
    )
    raw.prepare("UPDATE threads SET waiting_since = ? WHERE id = 'acc-1|t-trash-wait'").run(now)

    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m-stale-wait-sent',
        threadId: 'acc-1|t-stale-wait',
        accountId: 'acc-1',
        remoteId: 'stale-wait-sent',
        from: { name: 'User', email: 'user@example.org' },
        isSent: true,
        folderRole: 'sent',
        folderName: 'Sent',
        labels: ['SENT'],
        date: now - 5_000
      }),
      't-stale-wait'
    )
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m-stale-wait-reply',
        threadId: 'acc-1|t-stale-wait',
        accountId: 'acc-1',
        remoteId: 'stale-wait-reply',
        isSent: false,
        folderRole: 'inbox',
        folderName: 'Inbox',
        date: now - 1_000
      }),
      't-stale-wait'
    )
    raw.prepare("UPDATE threads SET waiting_since = ? WHERE id = 'acc-1|t-stale-wait'").run(now - 5_000)

    // 3) Valid waiting thread (latest non-draft is sent, even with a newer unsent draft) -> MUST keep waiting_since
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m-valid-wait-sent',
        threadId: 'acc-1|t-valid-wait',
        accountId: 'acc-1',
        remoteId: 'valid-wait-sent',
        from: { name: 'User', email: 'user@example.org' },
        isSent: true,
        folderRole: 'sent',
        folderName: 'Sent',
        labels: ['SENT'],
        date: now - 2_000
      }),
      't-valid-wait'
    )
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m-valid-wait-draft',
        threadId: 'acc-1|t-valid-wait',
        accountId: 'acc-1',
        remoteId: 'valid-wait-draft',
        isDraft: true,
        isSent: false,
        folderRole: 'drafts',
        folderName: 'Drafts',
        date: now - 1_000
      }),
      't-valid-wait'
    )
    raw.prepare("UPDATE threads SET folder_role = 'inbox', waiting_since = ? WHERE id = 'acc-1|t-valid-wait'").run(now - 2_000)

    // 4) Subjectless merged thread containing two unrelated messages (mixed-case / padded remote_thread_id)
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m-nosubj-1',
        threadId: 'acc-1|t-nosubj',
        accountId: 'acc-1',
        remoteId: 'nosubj-1',
        messageIdHeader: '<msg-a@example.org>',
        subject: '(No subject)',
        bodyText: 'First unrelated message',
        date: now - 10_000
      }),
      ' (No Subject) '
    )
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m-nosubj-2',
        threadId: 'acc-1|t-nosubj',
        accountId: 'acc-1',
        remoteId: 'nosubj-2',
        messageIdHeader: '<msg-b@example.org>',
        subject: '(No subject)',
        bodyText: 'Second unrelated message',
        date: now - 9_000
      }),
      ' (No Subject) '
    )
    // Also seed an empty remote_thread_id merged thread
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m-empty-1',
        threadId: 'acc-1|t-empty',
        accountId: 'acc-1',
        remoteId: 'empty-1',
        subject: '(No subject)',
        date: now - 8_000
      }),
      ''
    )

    // Reopen GlassmailDB so constructor runs all startup cleanups
    raw.close()
    db = new GlassmailDB(dir)
    raw = db.db

    // Check draft+sent fix
    const badDraft = raw.prepare("SELECT is_draft, is_sent FROM messages WHERE id = 'acc-1|m-bad-draft'").get() as {
      is_draft: number
      is_sent: number
    }
    expect(badDraft).toEqual({ is_draft: 1, is_sent: 0 })

    const goodSent = raw.prepare("SELECT is_draft, is_sent FROM messages WHERE id = 'acc-1|m-good-sent'").get() as {
      is_draft: number
      is_sent: number
    }
    expect(goodSent).toEqual({ is_draft: 0, is_sent: 1 })

    // Check waiting_since cleanup
    const waitingByThread = Object.fromEntries(
      (
        raw
          .prepare("SELECT id, waiting_since FROM threads WHERE id IN ('acc-1|t-trash-wait', 'acc-1|t-stale-wait', 'acc-1|t-valid-wait')")
          .all() as { id: string; waiting_since: number | null }[]
      ).map((r) => [r.id, r.waiting_since])
    )
    expect(waitingByThread).toEqual({
      'acc-1|t-trash-wait': null,
      'acc-1|t-stale-wait': null,
      'acc-1|t-valid-wait': now - 2_000
    })

    // Check subjectless merged threads were split and old merged threads removed
    expect(raw.prepare("SELECT id FROM threads WHERE id IN ('acc-1|t-nosubj', 'acc-1|t-empty')").all()).toHaveLength(0)

    const splitMsgs = raw
      .prepare("SELECT id, thread_id FROM messages WHERE id IN ('acc-1|m-nosubj-1', 'acc-1|m-nosubj-2', 'acc-1|m-empty-1') ORDER BY id")
      .all() as { id: string; thread_id: string }[]
    expect(splitMsgs).toHaveLength(3)
    const distinctThreadIds = new Set(splitMsgs.map((m) => m.thread_id))
    expect(distinctThreadIds.size).toBe(3)
    for (const m of splitMsgs) {
      expect(m.thread_id).not.toBe('acc-1|t-nosubj')
      expect(m.thread_id).not.toBe('acc-1|t-empty')
      // FTS thread_id was also updated to the split thread
      const ftsRow = raw
        .prepare('SELECT thread_id FROM messages_fts WHERE message_id = ?')
        .get(m.id) as { thread_id: string }
      expect(ftsRow.thread_id).toBe(m.thread_id)
    }
  })
})
