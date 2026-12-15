import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { performance } from 'perf_hooks'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'

const EXPECTED_KEYS = [
  'inbox',
  'inboxTotal',
  'people',
  'updates',
  'starred',
  'starredUnread',
  'snoozed',
  'snoozedUnread',
  'waiting',
  'waitingUnread',
  'drafts',
  'draftsUnread',
  'sent',
  'sentUnread',
  'archive',
  'archiveUnread',
  'junk',
  'junkUnread',
  'trash',
  'trashUnread',
  'scheduled'
] as const

/**
 * Legacy 19-query waterfall baseline used to verify 100% parity and measure speedup.
 */
function baselineGetMailboxCounts(raw: DatabaseSync, now: number, accountIds?: string[]): Record<string, number> {
  const accFilter =
    accountIds && accountIds.length > 0 ? `AND account_id IN (${accountIds.map(() => '?').join(',')})` : ''
  const params = accountIds && accountIds.length > 0 ? accountIds : []

  const countQuery = (sql: string, extra: (string | number)[] = []) =>
    Number((raw.prepare(sql).get(...extra, ...params) as { c: number }).c)

  return {
    inbox: countQuery(
      `SELECT COUNT(*) AS c FROM threads WHERE folder_role = 'inbox' AND is_read = 0 AND (snoozed_until IS NULL OR snoozed_until <= ?) ${accFilter}`,
      [now]
    ),
    inboxTotal: countQuery(
      `SELECT COUNT(*) AS c FROM threads WHERE folder_role = 'inbox' AND (snoozed_until IS NULL OR snoozed_until <= ?) ${accFilter}`,
      [now]
    ),
    people: countQuery(
      `SELECT COUNT(*) AS c FROM threads WHERE folder_role = 'inbox' AND category = 'people' AND is_read = 0 AND (snoozed_until IS NULL OR snoozed_until <= ?) ${accFilter}`,
      [now]
    ),
    updates: countQuery(
      `SELECT COUNT(*) AS c FROM threads WHERE folder_role = 'inbox' AND category = 'updates' AND is_read = 0 AND (snoozed_until IS NULL OR snoozed_until <= ?) ${accFilter}`,
      [now]
    ),
    starred: countQuery(
      `SELECT COUNT(*) AS c FROM threads WHERE is_starred = 1 AND folder_role NOT IN ('trash', 'junk') ${accFilter}`
    ),
    starredUnread: countQuery(
      `SELECT COUNT(*) AS c FROM threads WHERE is_starred = 1 AND is_read = 0 AND folder_role NOT IN ('trash', 'junk') ${accFilter}`
    ),
    snoozed: countQuery(
      `SELECT COUNT(*) AS c FROM threads WHERE snoozed_until IS NOT NULL AND snoozed_until > ? ${accFilter}`,
      [now]
    ),
    snoozedUnread: countQuery(
      `SELECT COUNT(*) AS c FROM threads WHERE snoozed_until IS NOT NULL AND snoozed_until > ? AND is_read = 0 ${accFilter}`,
      [now]
    ),
    waiting: countQuery(
      `SELECT COUNT(*) AS c FROM threads WHERE waiting_since IS NOT NULL AND folder_role NOT IN ('drafts', 'trash', 'junk') ${accFilter}`
    ),
    waitingUnread: countQuery(
      `SELECT COUNT(*) AS c FROM threads WHERE waiting_since IS NOT NULL AND folder_role NOT IN ('drafts', 'trash', 'junk') AND is_read = 0 ${accFilter}`
    ),
    drafts: countQuery(
      `SELECT COUNT(*) AS c FROM threads WHERE (folder_role = 'drafts' OR EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = threads.id AND m.is_draft = 1)) AND folder_role NOT IN ('trash', 'junk') ${accFilter}`
    ),
    draftsUnread: 0,
    sent: countQuery(
      `SELECT COUNT(*) AS c FROM threads WHERE (folder_role = 'sent' OR EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = threads.id AND m.is_sent = 1)) AND folder_role NOT IN ('trash', 'junk') ${accFilter}`
    ),
    sentUnread: 0,
    archive: countQuery(`SELECT COUNT(*) AS c FROM threads WHERE folder_role = 'archive' ${accFilter}`),
    archiveUnread: countQuery(
      `SELECT COUNT(*) AS c FROM threads WHERE folder_role = 'archive' AND is_read = 0 ${accFilter}`
    ),
    junk: countQuery(`SELECT COUNT(*) AS c FROM threads WHERE folder_role = 'junk' ${accFilter}`),
    junkUnread: countQuery(`SELECT COUNT(*) AS c FROM threads WHERE folder_role = 'junk' AND is_read = 0 ${accFilter}`),
    trash: countQuery(`SELECT COUNT(*) AS c FROM threads WHERE folder_role = 'trash' ${accFilter}`),
    trashUnread: countQuery(
      `SELECT COUNT(*) AS c FROM threads WHERE folder_role = 'trash' AND is_read = 0 ${accFilter}`
    ),
    scheduled: countQuery(`SELECT COUNT(*) AS c FROM scheduled_emails WHERE status = 'pending' ${accFilter}`)
  }
}

interface ThreadSeed {
  id: string
  accountId: string
  folderRole?: string
  isRead?: number
  isStarred?: number
  category?: string
  snoozedUntil?: number | null
  waitingSince?: number | null
}

function insertThread(raw: DatabaseSync, seed: ThreadSeed): void {
  raw
    .prepare(
      `INSERT INTO threads (
        id, account_id, remote_thread_id, subject, snippet, last_message_at,
        message_count, is_read, is_starred, category, folder_role, folder_name,
        snoozed_until, waiting_since
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      seed.id,
      seed.accountId,
      seed.id,
      `Subject ${seed.id}`,
      `Snippet ${seed.id}`,
      1_700_000_000_000,
      seed.isRead ?? 0,
      seed.isStarred ?? 0,
      seed.category ?? 'people',
      seed.folderRole ?? 'inbox',
      seed.folderRole ?? 'inbox',
      seed.snoozedUntil ?? null,
      seed.waitingSince ?? null
    )
}

function insertMessage(
  raw: DatabaseSync,
  opts: { id: string; accountId: string; threadId: string; isDraft?: number; isSent?: number; folderRole?: string }
): void {
  raw
    .prepare(
      `INSERT INTO messages (
        id, account_id, thread_id, remote_id, from_json, subject, snippet, date,
        is_draft, is_sent, folder_role, folder_name
      ) VALUES (?, ?, ?, ?, '{"email":"user@example.org"}', 'Subj', 'Snip', ?, ?, ?, ?, ?)`
    )
    .run(
      opts.id,
      opts.accountId,
      opts.threadId,
      opts.id,
      1_700_000_000_000,
      opts.isDraft ?? 0,
      opts.isSent ?? 0,
      opts.folderRole ?? 'inbox',
      opts.folderRole ?? 'inbox'
    )
}

function insertScheduledEmail(raw: DatabaseSync, id: string, accountId: string, status: string): void {
  raw
    .prepare(
      `INSERT INTO scheduled_emails (
        id, account_id, to_json, subject, body_html, body_text, send_at, status
      ) VALUES (?, ?, '["to@example.org"]', 'Scheduled', '<p>Hi</p>', 'Hi', ?, ?)`
    )
    .run(id, accountId, 1_800_000_000_000, status)
}

let dir: string
let db: GlassmailDB
let raw: DatabaseSync

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-counts-perf-'))
  db = new GlassmailDB(dir)
  raw = db.db
  for (const id of ['acc-1', 'acc-2', 'acc-3']) {
    db.upsertAccount({
      id,
      name: `Account ${id}`,
      email: `${id}@example.org`,
      provider: 'imap',
      color: '#3b82f6',
      isEnabled: true,
      calendarEnabled: false
    })
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  raw.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('GlassmailDB.getMailboxCounts single-pass aggregation', () => {
  it('returns all 21 keys as 0 on an empty database and unmatched account filters', () => {
    const emptyAll = db.getMailboxCounts()
    const emptyFiltered = db.getMailboxCounts(['acc-1'])
    const unmatched = db.getMailboxCounts(['acc-missing'])

    for (const counts of [emptyAll, emptyFiltered, unmatched]) {
      expect(Object.keys(counts).sort()).toEqual([...EXPECTED_KEYS].sort())
      for (const key of EXPECTED_KEYS) {
        expect(counts[key]).toBe(0)
      }
    }
  })

  it('matches the 19-query baseline across all 21 keys for All Accounts and filtered accountIds', () => {
    const fixedNow = 1_750_000_000_000
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow)

    // Account 1: diverse inbox, categories, snooze boundaries, starred, waiting, drafts, sent, archive, junk, trash
    insertThread(raw, { id: 'a1-inbox-people-unread', accountId: 'acc-1', folderRole: 'inbox', category: 'people', isRead: 0 })
    insertThread(raw, { id: 'a1-inbox-people-read', accountId: 'acc-1', folderRole: 'inbox', category: 'people', isRead: 1, isStarred: 1 })
    insertThread(raw, { id: 'a1-inbox-updates-unread', accountId: 'acc-1', folderRole: 'inbox', category: 'updates', isRead: 0, isStarred: 1 })
    insertThread(raw, { id: 'a1-inbox-news-unread', accountId: 'acc-1', folderRole: 'inbox', category: 'newsletters', isRead: 0 })
    // Snooze boundary: snoozed_until === fixedNow counts in inbox, NOT snoozed
    insertThread(raw, { id: 'a1-snooze-boundary', accountId: 'acc-1', folderRole: 'inbox', category: 'people', isRead: 0, snoozedUntil: fixedNow })
    // Snooze expired: snoozed_until < fixedNow counts in inbox, NOT snoozed
    insertThread(raw, { id: 'a1-snooze-past', accountId: 'acc-1', folderRole: 'inbox', category: 'updates', isRead: 0, snoozedUntil: fixedNow - 1 })
    // Active snoozed (unread & read)
    insertThread(raw, { id: 'a1-snooze-future-unread', accountId: 'acc-1', folderRole: 'inbox', category: 'people', isRead: 0, snoozedUntil: fixedNow + 60_000 })
    insertThread(raw, { id: 'a1-snooze-future-read', accountId: 'acc-1', folderRole: 'inbox', category: 'people', isRead: 1, snoozedUntil: fixedNow + 120_000 })
    // Waiting threads (including excluded folders drafts/trash/junk)
    insertThread(raw, { id: 'a1-waiting-inbox-unread', accountId: 'acc-1', folderRole: 'inbox', isRead: 0, waitingSince: fixedNow - 10_000 })
    insertThread(raw, { id: 'a1-waiting-archive-read', accountId: 'acc-1', folderRole: 'archive', isRead: 1, waitingSince: fixedNow - 20_000 })
    insertThread(raw, { id: 'a1-waiting-drafts', accountId: 'acc-1', folderRole: 'drafts', isRead: 0, waitingSince: fixedNow - 30_000 })
    insertThread(raw, { id: 'a1-waiting-trash', accountId: 'acc-1', folderRole: 'trash', isRead: 0, waitingSince: fixedNow - 40_000, isStarred: 1 })
    insertThread(raw, { id: 'a1-waiting-junk', accountId: 'acc-1', folderRole: 'junk', isRead: 0, waitingSince: fixedNow - 50_000, isStarred: 1 })
    // Drafts & Sent via folder_role and via messages.is_draft / messages.is_sent
    insertThread(raw, { id: 'a1-draft-role', accountId: 'acc-1', folderRole: 'drafts', isRead: 0 })
    insertThread(raw, { id: 'a1-sent-role', accountId: 'acc-1', folderRole: 'sent', isRead: 1 })
    insertThread(raw, { id: 'a1-inbox-with-draft-msg', accountId: 'acc-1', folderRole: 'inbox', isRead: 1 })
    insertMessage(raw, { id: 'm-a1-draft', accountId: 'acc-1', threadId: 'a1-inbox-with-draft-msg', isDraft: 1 })
    insertThread(raw, { id: 'a1-inbox-with-sent-msg', accountId: 'acc-1', folderRole: 'inbox', isRead: 1 })
    insertMessage(raw, { id: 'm-a1-sent', accountId: 'acc-1', threadId: 'a1-inbox-with-sent-msg', isSent: 1 })
    // Draft & sent messages inside trash/junk must NOT be counted
    insertMessage(raw, { id: 'm-a1-trash-draft', accountId: 'acc-1', threadId: 'a1-waiting-trash', isDraft: 1, isSent: 1, folderRole: 'trash' })
    insertMessage(raw, { id: 'm-a1-junk-draft', accountId: 'acc-1', threadId: 'a1-waiting-junk', isDraft: 1, isSent: 1, folderRole: 'junk' })
    // Archive, junk, trash read/unread
    insertThread(raw, { id: 'a1-archive-unread', accountId: 'acc-1', folderRole: 'archive', isRead: 0 })
    insertThread(raw, { id: 'a1-junk-read', accountId: 'acc-1', folderRole: 'junk', isRead: 1 })
    insertThread(raw, { id: 'a1-trash-read', accountId: 'acc-1', folderRole: 'trash', isRead: 1 })
    // Scheduled emails
    insertScheduledEmail(raw, 'sched-1', 'acc-1', 'pending')
    insertScheduledEmail(raw, 'sched-2', 'acc-1', 'pending')
    insertScheduledEmail(raw, 'sched-3', 'acc-1', 'sent')
    insertScheduledEmail(raw, 'sched-4', 'acc-1', 'failed')

    // Account 2: distinct distribution
    insertThread(raw, { id: 'a2-inbox-people-unread', accountId: 'acc-2', folderRole: 'inbox', category: 'people', isRead: 0, isStarred: 1 })
    insertThread(raw, { id: 'a2-archive-with-both', accountId: 'acc-2', folderRole: 'archive', isRead: 0 })
    insertMessage(raw, { id: 'm-a2-draft', accountId: 'acc-2', threadId: 'a2-archive-with-both', isDraft: 1 })
    insertMessage(raw, { id: 'm-a2-sent', accountId: 'acc-2', threadId: 'a2-archive-with-both', isSent: 1 })
    insertThread(raw, { id: 'a2-snoozed-unread', accountId: 'acc-2', folderRole: 'inbox', isRead: 0, snoozedUntil: fixedNow + 10_000 })
    insertScheduledEmail(raw, 'sched-5', 'acc-2', 'pending')

    const filterCases: Array<string[] | undefined> = [
      undefined,
      [],
      ['acc-1'],
      ['acc-2'],
      ['acc-3'],
      ['acc-1', 'acc-2'],
      ['acc-1', 'acc-2', 'acc-3'],
      ['acc-unknown']
    ]

    for (const filter of filterCases) {
      const actual = db.getMailboxCounts(filter)
      const expected = baselineGetMailboxCounts(raw, fixedNow, filter)
      expect(actual).toEqual(expected)
      expect(actual.draftsUnread).toBe(0)
      expect(actual.sentUnread).toBe(0)
    }

    // Spot-check key invariants on acc-1
    const acc1 = db.getMailboxCounts(['acc-1'])
    expect(acc1.starred).toBe(2) // excludes starred in trash & junk
    expect(acc1.waiting).toBe(2) // excludes waiting in drafts, trash, junk
    expect(acc1.drafts).toBe(3) // a1-waiting-drafts, a1-draft-role, a1-inbox-with-draft-msg (excludes trash/junk)
    expect(acc1.sent).toBe(2) // a1-sent-role, a1-inbox-with-sent-msg (excludes trash/junk)
    expect(acc1.snoozed).toBe(2) // only strictly > fixedNow
    expect(acc1.scheduled).toBe(2) // only status = 'pending'
  })

  it('caches compiled prepared statements by accountIds placeholder count', () => {
    const cache = (db as unknown as { mailboxCountStmts: Map<number, { threads: StatementSync; scheduled: StatementSync }> })
      .mailboxCountStmts

    db.getMailboxCounts()
    expect(cache.size).toBe(1)
    const entry0 = cache.get(0)

    db.getMailboxCounts([])
    expect(cache.size).toBe(1)
    expect(cache.get(0)).toBe(entry0)

    db.getMailboxCounts(['acc-1'])
    expect(cache.size).toBe(2)
    const entry1 = cache.get(1)

    db.getMailboxCounts(['acc-2'])
    expect(cache.size).toBe(2)
    expect(cache.get(1)).toBe(entry1)

    db.getMailboxCounts(['acc-1', 'acc-2'])
    expect(cache.size).toBe(3)
  })

  it('creates lightweight partial and scheduled indexes on existing databases without adding a wide threads covering index', () => {
    const requiredIndexes = [
      'idx_messages_draft_thread',
      'idx_messages_sent_thread',
      'idx_scheduled_emails_status_account'
    ]

    for (const idx of requiredIndexes) {
      raw.exec(`DROP INDEX IF EXISTS ${idx}`)
    }
    raw.close()

    // Reopen existing database — migrations must recreate the three lightweight indexes
    db = new GlassmailDB(dir)
    raw = db.db

    const present = new Set(
      (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((r) => r.name)
    )
    for (const idx of requiredIndexes) {
      expect(present.has(idx)).toBe(true)
    }
    expect(present.has('idx_threads_counts')).toBe(false)
  })

  it('works on unmigrated read-only databases (e.g. local MCP server) without throwing no such index', () => {
    const fixedNow = 1_750_000_000_000
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow)

    insertThread(raw, { id: 'ro-inbox', accountId: 'acc-1', folderRole: 'inbox', category: 'people', isRead: 0 })
    insertThread(raw, { id: 'ro-draft-thread', accountId: 'acc-1', folderRole: 'inbox', isRead: 1 })
    insertMessage(raw, { id: 'ro-m-draft', accountId: 'acc-1', threadId: 'ro-draft-thread', isDraft: 1 })
    insertThread(raw, { id: 'ro-sent-thread', accountId: 'acc-2', folderRole: 'archive', isRead: 1 })
    insertMessage(raw, { id: 'ro-m-sent', accountId: 'acc-2', threadId: 'ro-sent-thread', isSent: 1 })
    insertScheduledEmail(raw, 'ro-sched-1', 'acc-1', 'pending')

    // Simulate an unmigrated database that predates these indexes
    raw.exec('DROP INDEX IF EXISTS idx_messages_draft_thread')
    raw.exec('DROP INDEX IF EXISTS idx_messages_sent_thread')
    raw.exec('DROP INDEX IF EXISTS idx_scheduled_emails_status_account')

    const expectedAll = baselineGetMailboxCounts(raw, fixedNow)
    const expectedAcc1 = baselineGetMailboxCounts(raw, fixedNow, ['acc-1'])

    const readOnlyDb = new GlassmailDB(dir, { readOnly: true })
    try {
      expect(readOnlyDb.getMailboxCounts()).toEqual(expectedAll)
      expect(readOnlyDb.getMailboxCounts(['acc-1'])).toEqual(expectedAcc1)
    } finally {
      readOnlyDb.db.close()
    }
  })

  it('automatically uses partial covering indexes without INDEXED BY in EXPLAIN QUERY PLAN', () => {
    // Trigger statement compilation for count = 0 and count = 1
    db.getMailboxCounts()
    db.getMailboxCounts(['acc-1'])

    const cache = (db as unknown as { mailboxCountStmts: Map<number, { threads: StatementSync; scheduled: StatementSync }> })
      .mailboxCountStmts

    const explain = (sql: string): string =>
      (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join('\n')

    const allThreadsSql = cache.get(0)!.threads.sourceSQL
    const filteredThreadsSql = cache.get(1)!.threads.sourceSQL
    expect(allThreadsSql).not.toContain('INDEXED BY')
    expect(filteredThreadsSql).not.toContain('INDEXED BY')

    const allThreadsPlan = explain(allThreadsSql)
    expect(allThreadsPlan).toContain('COVERING INDEX idx_messages_draft_thread')
    expect(allThreadsPlan).toContain('COVERING INDEX idx_messages_sent_thread')

    const filteredThreadsPlan = explain(filteredThreadsSql)
    expect(filteredThreadsPlan).toMatch(/SEARCH threads USING INDEX idx_threads_account_/)
    expect(filteredThreadsPlan).toContain('COVERING INDEX idx_messages_draft_thread')
    expect(filteredThreadsPlan).toContain('COVERING INDEX idx_messages_sent_thread')

    const allScheduledPlan = explain(cache.get(0)!.scheduled.sourceSQL)
    expect(allScheduledPlan).toContain('idx_scheduled_emails_status_account')

    const filteredScheduledPlan = explain(cache.get(1)!.scheduled.sourceSQL)
    expect(filteredScheduledPlan).toContain('idx_scheduled_emails_status_account')
  })

  it('outperforms the 19-query baseline on 2,000 threads while preserving exact counts', () => {
    const fixedNow = 1_750_000_000_000
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow)

    const roles = ['inbox', 'inbox', 'inbox', 'archive', 'sent', 'drafts', 'junk', 'trash']
    const categories = ['people', 'updates', 'newsletters']
    const accounts = ['acc-1', 'acc-2', 'acc-3']

    raw.exec('BEGIN')
    for (let i = 0; i < 2000; i++) {
      const accountId = accounts[i % accounts.length]
      const folderRole = roles[i % roles.length]
      const threadId = `bench-t-${i}`
      insertThread(raw, {
        id: threadId,
        accountId,
        folderRole,
        isRead: i % 3 === 0 ? 0 : 1,
        isStarred: i % 11 === 0 ? 1 : 0,
        category: categories[i % categories.length],
        snoozedUntil: i % 25 === 0 ? fixedNow + 60_000 : i % 40 === 0 ? fixedNow - 60_000 : null,
        waitingSince: i % 17 === 0 ? fixedNow - 10_000 : null
      })
      insertMessage(raw, {
        id: `bench-m-${i}`,
        accountId,
        threadId,
        isDraft: i % 31 === 0 ? 1 : 0,
        isSent: i % 5 === 0 ? 1 : 0,
        folderRole
      })
    }
    for (let i = 0; i < 30; i++) {
      insertScheduledEmail(raw, `bench-s-${i}`, accounts[i % accounts.length], i % 3 === 0 ? 'pending' : 'sent')
    }
    raw.exec('COMMIT')

    const medianMs = (fn: () => void, runs = 15): number => {
      // Warmup
      for (let i = 0; i < 3; i++) fn()
      const samples: number[] = []
      for (let i = 0; i < runs; i++) {
        const start = performance.now()
        fn()
        samples.push(performance.now() - start)
      }
      samples.sort((a, b) => a - b)
      return samples[Math.floor(samples.length / 2)]
    }

    // Measure optimized (with partial indexes and cached prepared statements)
    const optimizedCountsAll = db.getMailboxCounts()
    const optimizedCountsFiltered = db.getMailboxCounts(['acc-1'])
    const optimizedAll = medianMs(() => db.getMailboxCounts())
    const optimizedFiltered = medianMs(() => db.getMailboxCounts(['acc-1']))

    // Drop the 3 new indexes to measure the true pre-optimization 19-query waterfall baseline
    raw.exec('DROP INDEX IF EXISTS idx_messages_draft_thread')
    raw.exec('DROP INDEX IF EXISTS idx_messages_sent_thread')
    raw.exec('DROP INDEX IF EXISTS idx_scheduled_emails_status_account')

    expect(optimizedCountsAll).toEqual(baselineGetMailboxCounts(raw, fixedNow))
    expect(optimizedCountsFiltered).toEqual(baselineGetMailboxCounts(raw, fixedNow, ['acc-1']))

    const baselineAll = medianMs(() => baselineGetMailboxCounts(raw, fixedNow))
    const baselineFiltered = medianMs(() => baselineGetMailboxCounts(raw, fixedNow, ['acc-1']))

    expect(optimizedAll).toBeLessThan(baselineAll / 2)
    expect(optimizedFiltered).toBeLessThan(baselineFiltered / 2)
  })
})
