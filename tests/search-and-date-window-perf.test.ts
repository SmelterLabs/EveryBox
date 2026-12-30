import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { messagesFileNeedsUpdate, updateMessagesFile } from '../src/main/db/messages-layout'
import type { Message, ParsedSearchQuery } from '../src/shared/types'

let dir: string
let db: GlassmailDB
let raw: DatabaseSync

function emptyQuery(overrides: Partial<ParsedSearchQuery> = {}): ParsedSearchQuery {
  return {
    textQuery: '',
    ...overrides
  }
}

function explain(sql: string, params: (string | number)[]): string {
  return (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[])
    .map((r) => r.detail)
    .join(' | ')
}

function captureQueries(fn: () => void): { sql: string; args: (string | number)[] }[] {
  const captured: { sql: string; args: (string | number)[] }[] = []
  const origPrepare = raw.prepare.bind(raw)
  const spy = vi.spyOn(raw, 'prepare').mockImplementation((sql: string) => {
    const stmt = origPrepare(sql)
    const origAll = stmt.all.bind(stmt)
    const origGet = stmt.get.bind(stmt)
    stmt.all = ((...args: (string | number)[]) => {
      captured.push({ sql, args })
      return origAll(...args)
    }) as typeof stmt.all
    stmt.get = ((...args: (string | number)[]) => {
      captured.push({ sql, args })
      return origGet(...args)
    }) as typeof stmt.get
    return stmt
  })
  try {
    fn()
  } finally {
    spy.mockRestore()
  }
  return captured
}

/** Fast bulk-seed of threads, messages, messages_fts, and messages_fts_rowids in one transaction. */
function bulkSeed(
  rows: {
    id: string
    accountId: string
    threadId: string
    date: number
    subject?: string
    bodyText?: string
    folderRole?: string
    folderName?: string
    labels?: string[]
    isRead?: number
    isSent?: number
    isDraft?: number
  }[]
): void {
  const insThread = raw.prepare(`
    INSERT OR IGNORE INTO threads (
      id, account_id, remote_thread_id, subject, snippet, last_message_at,
      message_count, is_read, folder_role, folder_name, labels_json, participants_json, latest_from_json
    ) VALUES (?, ?, ?, ?, '', ?, 1, ?, ?, ?, ?, '[]', '{"name":"Sender","email":"sender@example.org"}')
  `)
  const updateThreadDate = raw.prepare(`
    UPDATE threads
    SET last_message_at = MAX(last_message_at, ?),
        message_count = message_count + 1
    WHERE id = ?
  `)
  const insMsg = raw.prepare(`
    INSERT INTO messages (
      id, account_id, thread_id, remote_id, from_json, subject, snippet, date,
      is_read, is_draft, is_sent, folder_role, folder_name, labels_json
    ) VALUES (?, ?, ?, ?, '{"name":"Sender","email":"sender@example.org"}', ?, '', ?, ?, ?, ?, ?, ?, ?)
  `)
  const insBody = raw.prepare(`
    INSERT INTO message_bodies (message_id, calendar_invite_json, body_text, body_html)
    VALUES (?, NULL, ?, '')
  `)
  const insFts = raw.prepare(`
    INSERT INTO messages_fts (message_id, thread_id, account_id, subject, sender, recipients, body_text)
    VALUES (?, ?, ?, ?, 'sender@example.org', 'user@example.org', ?)
  `)
  const insRowid = raw.prepare(`
    INSERT OR REPLACE INTO messages_fts_rowids (message_id, fts_rowid) VALUES (?, ?)
  `)

  const seenThreads = new Set<string>()
  raw.exec('BEGIN')
  try {
    for (const r of rows) {
      const subject = r.subject ?? 'Status'
      const body = r.bodyText ?? 'Body text'
      const role = r.folderRole ?? 'inbox'
      const folderName = r.folderName ?? (role === 'sent' ? 'Sent' : role === 'trash' ? 'Trash' : role === 'junk' ? 'Junk' : 'Inbox')
      const labelsJson = JSON.stringify(r.labels ?? [])
      const isRead = r.isRead ?? 1
      const isSent = r.isSent ?? 0
      const isDraft = r.isDraft ?? 0

      if (!seenThreads.has(r.threadId)) {
        seenThreads.add(r.threadId)
        insThread.run(r.threadId, r.accountId, r.threadId, subject, r.date, isRead, role, folderName, labelsJson)
      } else {
        updateThreadDate.run(r.date, r.threadId)
      }
      insMsg.run(r.id, r.accountId, r.threadId, r.id, subject, r.date, isRead, isDraft, isSent, role, folderName, labelsJson)
      insBody.run(r.id, body)
      const info = insFts.run(r.id, r.threadId, r.accountId, subject, body)
      insRowid.run(r.id, info.lastInsertRowid)
    }
    raw.exec('COMMIT')
  } catch (err) {
    raw.exec('ROLLBACK')
    throw err
  }
}

function makeMsg(
  overrides: Partial<Message> & { id: string; threadId: string; accountId: string; remoteId: string }
): Message {
  return {
    id: overrides.id,
    accountId: overrides.accountId,
    threadId: overrides.threadId,
    remoteId: overrides.remoteId,
    from: { name: 'Sender', email: 'sender@example.org' },
    to: [{ name: 'User', email: 'user@example.org' }],
    cc: [],
    bcc: [],
    subject: 'Hello',
    snippet: 'Hello',
    bodyText: 'Hello world',
    bodyHtml: '<p>Hello world</p>',
    date: Date.now(),
    isRead: false,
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

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-search-date-perf-'))
  db = new GlassmailDB(dir)
  raw = db.db
  for (const [id, email] of [
    ['acc-1', 'one@example.org'],
    ['acc-2', 'two@example.org']
  ]) {
    db.upsertAccount({
      id,
      name: id,
      email,
      provider: 'imap',
      color: '#3b82f6',
      isEnabled: true,
      calendarEnabled: false,
      signatureHtml: '',
      syncStatus: 'idle'
    })
  }
})

afterEach(() => {
  try {
    raw.close()
  } catch {
    // Already closed
  }
  rmSync(dir, { recursive: true, force: true })
})

describe('messages-layout covering indexes for search and date windows', () => {
  it('builds idx_messages_date_cover and idx_messages_thread_id_id via updateMessagesFile when missing', () => {
    const file = join(dir, 'glassmail.sqlite')
    const indexNames = (): string[] =>
      (raw.prepare("PRAGMA index_list('messages')").all() as { name: string }[]).map((r) => r.name)

    expect(indexNames()).toContain('idx_messages_date_cover')
    expect(indexNames()).toContain('idx_messages_thread_id_id')

    raw.exec('DROP INDEX idx_messages_date_cover; DROP INDEX idx_messages_thread_id_id')
    expect(messagesFileNeedsUpdate(file)).toBe(true)
    expect(updateMessagesFile(file)).toBe(true)
    expect(messagesFileNeedsUpdate(file)).toBe(false)
    expect(indexNames()).toContain('idx_messages_date_cover')
    expect(indexNames()).toContain('idx_messages_thread_id_id')
  })
})

describe('date-window analytics and daily mail volume', () => {
  it('uses idx_messages_date_cover for getMailDateWindowData and getDailyMailVolume with and without account filters', () => {
    const now = Date.now()
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|m1',
        threadId: 'acc-1|t1',
        accountId: 'acc-1',
        remoteId: 'm1',
        date: now - 10_000
      }),
      't1'
    )

    for (const accFilter of [undefined, ['acc-1']]) {
      const windowQueries = captureQueries(() => db.getMailDateWindowData(now - 60_000, now, accFilter))
      expect(windowQueries).toHaveLength(2)

      const statsPlan = explain(windowQueries[0].sql, windowQueries[0].args)
      expect(statsPlan).toContain('SEARCH m USING COVERING INDEX idx_messages_date_cover')
      expect(statsPlan).not.toContain('idx_messages_account')

      const threadsPlan = explain(windowQueries[1].sql, windowQueries[1].args)
      expect(threadsPlan).toContain('SEARCH m USING COVERING INDEX idx_messages_date_cover')
      expect(threadsPlan).toContain('SEARCH t USING INDEX sqlite_autoindex_threads_1 (id=?)')
      expect(windowQueries[1].sql).not.toMatch(/SELECT DISTINCT/i)

      const volumeQueries = captureQueries(() => db.getDailyMailVolume(14, accFilter))
      expect(volumeQueries).toHaveLength(1)

      const volumePlan = explain(volumeQueries[0].sql, volumeQueries[0].args)
      expect(volumePlan).toContain('SEARCH m USING COVERING INDEX idx_messages_date_cover')
      expect(volumePlan).not.toContain('idx_messages_account')
    }
  })

  it('computes accurate date-window counts, deduplicated threads, and daily volume buckets', () => {
    const today = new Date()
    const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 0, 0, 0, 0).getTime()
    const startOfYesterday = startOfToday - 86_400_000
    const startOfWindow = startOfToday - 2 * 86_400_000
    const endOfToday = startOfToday + 86_400_000 - 1

    // acc-1 today: unread inbox msg + second msg in same thread (sent reply)
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|in1',
        threadId: 'acc-1|t1',
        accountId: 'acc-1',
        remoteId: 'in1',
        date: startOfToday + 1_000,
        isRead: false,
        isSent: false,
        folderRole: 'inbox'
      }),
      't1'
    )
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|sent1',
        threadId: 'acc-1|t1',
        accountId: 'acc-1',
        remoteId: 'sent1',
        date: startOfToday + 2_000,
        isRead: true,
        isSent: true,
        folderRole: 'sent',
        folderName: 'Sent'
      }),
      't1'
    )
    // acc-1 today: archived received read message
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|arch1',
        threadId: 'acc-1|t2',
        accountId: 'acc-1',
        remoteId: 'arch1',
        date: startOfToday + 3_000,
        isRead: true,
        isSent: false,
        folderRole: 'archive',
        folderName: 'Archive'
      }),
      't2'
    )
    // acc-1 today: trash & junk (MUST be excluded)
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|trash1',
        threadId: 'acc-1|t-trash',
        accountId: 'acc-1',
        remoteId: 'trash1',
        date: startOfToday + 4_000,
        folderRole: 'trash',
        folderName: 'Trash'
      }),
      't-trash'
    )
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|junk1',
        threadId: 'acc-1|t-junk',
        accountId: 'acc-1',
        remoteId: 'junk1',
        date: startOfToday + 5_000,
        folderRole: 'junk',
        folderName: 'Junk'
      }),
      't-junk'
    )
    // acc-2 yesterday: unread inbox message
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-2|y1',
        threadId: 'acc-2|ty1',
        accountId: 'acc-2',
        remoteId: 'y1',
        date: startOfYesterday + 1_000,
        isRead: false,
        isSent: false,
        folderRole: 'inbox'
      }),
      'ty1'
    )
    // acc-1 outside window (10 days ago)
    db.upsertMessageAndThread(
      makeMsg({
        id: 'acc-1|old1',
        threadId: 'acc-1|told',
        accountId: 'acc-1',
        remoteId: 'old1',
        date: startOfToday - 10 * 86_400_000,
        folderRole: 'inbox'
      }),
      'told'
    )

    const allWindow = db.getMailDateWindowData(startOfWindow, endOfToday)
    expect(allWindow.totalReceived).toBe(3) // in1, arch1, y1
    expect(allWindow.inboxReceived).toBe(2) // in1, y1
    expect(allWindow.totalSent).toBe(1) // sent1
    expect(allWindow.unreadReceived).toBe(2) // in1, y1
    expect(allWindow.threads.map((t) => t.id)).toEqual(['acc-1|t2', 'acc-1|t1', 'acc-2|ty1'])
    expect(allWindow.byAccount).toEqual([
      { email: 'one@example.org', received: 2, inboxReceived: 1, sent: 1, unread: 1 },
      { email: 'two@example.org', received: 1, inboxReceived: 1, sent: 0, unread: 1 }
    ])

    const acc1Window = db.getMailDateWindowData(startOfWindow, endOfToday, ['acc-1'])
    expect(acc1Window.totalReceived).toBe(2)
    expect(acc1Window.inboxReceived).toBe(1)
    expect(acc1Window.totalSent).toBe(1)
    expect(acc1Window.unreadReceived).toBe(1)
    expect(acc1Window.threads.map((t) => t.id)).toEqual(['acc-1|t2', 'acc-1|t1'])

    const dailyAll = db.getDailyMailVolume(3)
    expect(dailyAll).toHaveLength(3)
    // Index 0 is today (reversed order: newest day first)
    expect(dailyAll[0]).toMatchObject({
      received: 2,
      inboxReceived: 1,
      sent: 1,
      unread: 1,
      byAccount: { 'one@example.org': 2 }
    })
    expect(dailyAll[1]).toMatchObject({
      received: 1,
      inboxReceived: 1,
      sent: 0,
      unread: 1,
      byAccount: { 'two@example.org': 1 }
    })

    const dailyAcc2 = db.getDailyMailVolume(3, ['acc-2'])
    expect(dailyAcc2[0]).toMatchObject({ received: 0, sent: 0, unread: 0 })
    expect(dailyAcc2[1]).toMatchObject({ received: 1, inboxReceived: 1, sent: 0, unread: 1 })
  })
})

describe('common-word and rare-word FTS search optimization', () => {
  it('routes >=1000 FTS hits through idx_threads_date + idx_messages_thread_id_id and <1000 hits through FTS-first', () => {
    const base = 1_700_000_000_000
    const seed: Parameters<typeof bulkSeed>[0] = []

    // Seed 1,060 messages matching common word "commonword" across acc-1 and acc-2,
    // plus 4 messages matching rare word "quasartoken"
    for (let i = 0; i < 1060; i++) {
      const accountId = i % 2 === 0 ? 'acc-1' : 'acc-2'
      const isRare = i === 100 || i === 400 || i === 900 || i === 1055
      seed.push({
        id: `${accountId}|m-${i}`,
        accountId,
        threadId: `${accountId}|t-${i}`,
        date: base + i * 1_000,
        subject: `Notice ${i}`,
        bodyText: `commonword payload ${i}${isRare ? ' quasartoken' : ''}`
      })
    }

    // Add edge-case threads at the very newest timestamps to exercise visibility rules on the >=1000 path:
    // 1) Trash-only thread matching commonword -> hidden when includeTrashAndJunk=false, visible when true
    seed.push({
      id: 'acc-1|m-trash-only',
      accountId: 'acc-1',
      threadId: 'acc-1|t-trash-only',
      date: base + 2_000_000,
      folderRole: 'trash',
      folderName: 'Trash',
      bodyText: 'commonword trash only'
    })
    // 2) Trash thread that ALSO has a Sent reply -> visible even when includeTrashAndJunk=false
    seed.push({
      id: 'acc-1|m-trash-sent-1',
      accountId: 'acc-1',
      threadId: 'acc-1|t-trash-with-sent',
      date: base + 2_001_000,
      folderRole: 'trash',
      folderName: 'Trash',
      bodyText: 'initial note'
    })
    seed.push({
      id: 'acc-1|m-trash-sent-2',
      accountId: 'acc-1',
      threadId: 'acc-1|t-trash-with-sent',
      date: base + 2_002_000,
      folderRole: 'sent',
      folderName: 'Sent',
      isSent: 1,
      bodyText: 'commonword sent reply'
    })
    // 3) Hidden-label thread matching commonword -> hidden when hiddenFolders includes 'secret'
    seed.push({
      id: 'acc-1|m-hidden-label',
      accountId: 'acc-1',
      threadId: 'acc-1|t-hidden-label',
      date: base + 2_003_000,
      folderRole: 'inbox',
      folderName: 'Inbox',
      labels: ['INBOX', 'Secret'],
      bodyText: 'commonword under hidden label'
    })
    // 4) Multi-message thread where only the older message contains commonword
    seed.push({
      id: 'acc-2|m-multi-old',
      accountId: 'acc-2',
      threadId: 'acc-2|t-multi',
      date: base + 2_004_000,
      bodyText: 'commonword in earlier message'
    })
    seed.push({
      id: 'acc-2|m-multi-new',
      accountId: 'acc-2',
      threadId: 'acc-2|t-multi',
      date: base + 2_005_000,
      bodyText: 'plain follow up'
    })

    bulkSeed(seed)

    // --- 1) Rare word (<1000 hits): uses FTS-first subquery, both global and per-account ---
    const rareQueries = captureQueries(() => {
      const res = db.searchThreads(emptyQuery({ textQuery: 'quasartoken' }), ['acc-1'])
      // Even indices among [100, 400, 900, 1055] belong to acc-1: 900, 400, 100
      expect(res.map((t) => t.id)).toEqual(['acc-1|t-900', 'acc-1|t-400', 'acc-1|t-100'])
    })
    expect(rareQueries).toHaveLength(3) // thread count + FTS probe + main query
    const rarePlan = explain(rareQueries[2].sql, rareQueries[2].args)
    expect(rarePlan).toContain('SEARCH t USING INDEX sqlite_autoindex_threads_1 (id=?)')
    expect(rarePlan).not.toContain('idx_threads_account')

    // --- 2) Common word (>=1000 hits), global search, includeTrashAndJunk=false ---
    let commonGlobalIds: string[] = []
    const commonGlobalQueries = captureQueries(() => {
      commonGlobalIds = db.searchThreads(emptyQuery({ textQuery: 'commonword' })).map((t) => t.id)
    })
    expect(commonGlobalQueries).toHaveLength(3)
    const commonGlobalPlan = explain(commonGlobalQueries[2].sql, commonGlobalQueries[2].args)
    expect(commonGlobalPlan).toContain('SCAN t USING INDEX idx_threads_date')
    expect(commonGlobalPlan).toContain('SEARCH k USING COVERING INDEX idx_messages_thread_id_id (thread_id=?)')
    expect(commonGlobalPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY')

    expect(commonGlobalIds).toHaveLength(150)
    expect(commonGlobalIds.slice(0, 5)).toEqual([
      'acc-2|t-multi',
      'acc-1|t-hidden-label',
      'acc-1|t-trash-with-sent',
      'acc-2|t-1059',
      'acc-1|t-1058'
    ])
    expect(commonGlobalIds).not.toContain('acc-1|t-trash-only')

    // --- 3) Common word (>=1000 hits), includeTrashAndJunk=true ---
    const withTrashIds = db.searchThreads(emptyQuery({ textQuery: 'commonword' }), undefined, true).map((t) => t.id)
    expect(withTrashIds).toHaveLength(150)
    expect(withTrashIds.slice(0, 5)).toEqual([
      'acc-2|t-multi',
      'acc-1|t-hidden-label',
      'acc-1|t-trash-with-sent',
      'acc-1|t-trash-only',
      'acc-2|t-1059'
    ])

    // --- 4) Common word (>=1000 hits), account filter ['acc-2'] ---
    let acc2Ids: string[] = []
    const commonAcc2Queries = captureQueries(() => {
      acc2Ids = db.searchThreads(emptyQuery({ textQuery: 'commonword' }), ['acc-2']).map((t) => t.id)
    })
    expect(commonAcc2Queries).toHaveLength(3)
    const commonAcc2Plan = explain(commonAcc2Queries[2].sql, commonAcc2Queries[2].args)
    expect(commonAcc2Plan).toContain('SCAN t USING INDEX idx_threads_date')
    expect(commonAcc2Plan).toContain('SEARCH k USING COVERING INDEX idx_messages_thread_id_id (thread_id=?)')
    expect(commonAcc2Plan).not.toContain('idx_threads_account')
    expect(commonAcc2Plan).not.toContain('USE TEMP B-TREE FOR ORDER BY')

    expect(acc2Ids).toHaveLength(150)
    expect(acc2Ids[0]).toBe('acc-2|t-multi')
    expect(acc2Ids[1]).toBe('acc-2|t-1059')
    expect(acc2Ids[2]).toBe('acc-2|t-1057')
    expect(acc2Ids.every((id) => id.startsWith('acc-2|'))).toBe(true)

    // --- 5) Common word (>=1000 hits), hiddenFolders excludes hidden-label thread ---
    let hiddenResIds: string[] = []
    const hiddenQueries = captureQueries(() => {
      hiddenResIds = db.searchThreads(emptyQuery({ textQuery: 'commonword' }), undefined, false, ['secret']).map((t) => t.id)
    })
    expect(hiddenQueries).toHaveLength(3)
    const hiddenPlan = explain(hiddenQueries[2].sql, hiddenQueries[2].args)
    expect(hiddenPlan).toContain('SCAN t USING INDEX idx_threads_date')
    expect(hiddenPlan).toContain('SEARCH k USING COVERING INDEX idx_messages_thread_id_id (thread_id=?)')
    expect(hiddenPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY')

    expect(hiddenResIds).toHaveLength(150)
    expect(hiddenResIds).not.toContain('acc-1|t-hidden-label')
    expect(hiddenResIds.slice(0, 4)).toEqual([
      'acc-2|t-multi',
      'acc-1|t-trash-with-sent',
      'acc-2|t-1059',
      'acc-1|t-1058'
    ])

    // --- 6) Common word paired with a narrowing filter (e.g. isUnread or from:) stays on FTS-first ---
    raw.prepare("UPDATE threads SET is_read = 0 WHERE id IN ('acc-1|t-10', 'acc-1|t-20')").run()
    let narrowIds: string[] = []
    const narrowQueries = captureQueries(() => {
      narrowIds = db.searchThreads(emptyQuery({ textQuery: 'commonword', isUnread: true })).map((t) => t.id)
    })
    expect(narrowQueries).toHaveLength(1) // skips thread count & FTS probe when narrow filter is present
    const narrowPlan = explain(narrowQueries[0].sql, narrowQueries[0].args)
    expect(narrowPlan).toContain('SEARCH t USING INDEX sqlite_autoindex_threads_1 (id=?)')
    expect(narrowIds).toEqual(['acc-1|t-20', 'acc-1|t-10'])

    // --- 7) Scaled threshold on a large mailbox (25k threads -> 5% threshold = 1,250) keeps ~1,065-hit word on FTS-first ---
    const insExtraThread = raw.prepare(`
      INSERT INTO threads (
        id, account_id, remote_thread_id, subject, snippet, last_message_at,
        message_count, is_read, folder_role, folder_name, labels_json, participants_json, latest_from_json
      ) VALUES (?, 'acc-1', ?, 'Other', '', ?, 1, 1, 'inbox', 'Inbox', '[]', '[]', '{}')
    `)
    raw.exec('BEGIN')
    for (let i = 0; i < 24_000; i++) {
      insExtraThread.run(`acc-1|bulk-${i}`, `bulk-${i}`, base + 5_000_000 + i)
    }
    raw.exec('COMMIT')

    let scaledIds: string[] = []
    const scaledQueries = captureQueries(() => {
      scaledIds = db.searchThreads(emptyQuery({ textQuery: 'commonword' })).map((t) => t.id)
    })
    expect(scaledQueries).toHaveLength(3)
    const scaledPlan = explain(scaledQueries[2].sql, scaledQueries[2].args)
    expect(scaledPlan).toContain('SEARCH t USING INDEX sqlite_autoindex_threads_1 (id=?)')
    expect(scaledIds).toEqual(commonGlobalIds)
  })
})
