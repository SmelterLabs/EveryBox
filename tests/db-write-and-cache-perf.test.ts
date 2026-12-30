import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import type { Account, Message } from '../src/shared/types'

let dir: string
let db: GlassmailDB

function makeMessage(
  overrides: Partial<Message> & { id: string; accountId: string; threadId: string; remoteId: string }
): Message {
  return {
    from: { name: 'Alice', email: 'alice@example.org' },
    to: [{ name: 'User', email: 'user@example.org' }],
    cc: [],
    bcc: [],
    subject: 'Quarterly update',
    snippet: 'Quarterly snippet',
    bodyText: 'QuarterlyBodyToken',
    bodyHtml: '<p>QuarterlyBodyToken</p>',
    date: 1_700_000_000_000,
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
  dir = mkdtempSync(join(tmpdir(), 'everybox-write-perf-'))
  db = new GlassmailDB(dir)
  db.upsertAccount({
    id: 'acc-1',
    name: 'Primary',
    email: 'user@example.org',
    provider: 'imap',
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: false,
    syncStatus: 'idle'
  } as Account)
})

afterEach(() => {
  try {
    db.close()
  } catch {
    // already closed by test
  }
  rmSync(dir, { recursive: true, force: true })
})

describe('WAL autocheckpoint and FTS5 skip on unchanged conflict re-sync', () => {
  it('sets PRAGMA wal_autocheckpoint = 8000 on the main RW connection', () => {
    const row = db.db.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number }
    expect(Number(row.wal_autocheckpoint)).toBe(8000)
  })

  it('skips redundant FTS5 re-indexing and row rewrites on unchanged conflict re-syncs, while updating drafts, changed text, and missing FTS rows', () => {
    const totalChanges = (): number =>
      Number((db.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n)
    const ftsRowidOf = (id: string): number | bigint | undefined =>
      (db.db.prepare('SELECT fts_rowid FROM messages_fts_rowids WHERE message_id = ?').get(id) as
        | { fts_rowid: number | bigint }
        | undefined)?.fts_rowid

    const msg = makeMessage({
      id: 'acc-1|m1',
      accountId: 'acc-1',
      threadId: 'acc-1|t1',
      remoteId: 'r1'
    })

    // 1. New message populates FTS
    db.upsertMessageAndThread(msg, 't1')
    const initialRowid = ftsRowidOf('acc-1|m1')
    expect(initialRowid).toBeDefined()
    expect(db.searchThreads({ textQuery: 'QuarterlyBodyToken' }).map((t) => t.id)).toEqual(['acc-1|t1'])

    // 2. 100% unchanged conflict re-sync: neither messages/threads nor messages_fts are rewritten
    // Use no-reply sender to avoid contact counter increment so we can assert exact 0 total_changes on mail tables
    const stableMsg = makeMessage({
      id: 'acc-1|m-stable',
      accountId: 'acc-1',
      threadId: 'acc-1|t-stable',
      remoteId: 'r-stable',
      from: { name: 'Bot', email: 'noreply@example.org' },
      bodyText: 'StableSyncToken'
    })
    db.upsertMessageAndThread(stableMsg, 't-stable')
    const stableRowid = ftsRowidOf('acc-1|m-stable')
    const beforeUnchanged = totalChanges()
    db.upsertMessageAndThread(stableMsg, 't-stable')
    expect(totalChanges() - beforeUnchanged).toBe(0)
    expect(ftsRowidOf('acc-1|m-stable')).toBe(stableRowid)

    // 3. Flag/folder-only conflict re-sync updates message row WITHOUT rewriting FTS5
    db.upsertMessageAndThread({ ...stableMsg, isRead: true, folderRole: 'archive', folderName: 'Archive' }, 't-stable')
    expect(ftsRowidOf('acc-1|m-stable')).toBe(stableRowid)
    expect(db.getThreadMetadata('acc-1|t-stable')?.folderRole).toBe('archive')

    // 4. Non-draft whose text changed DOES update FTS5
    db.upsertMessageAndThread({ ...stableMsg, bodyText: 'UpdatedBodyTokenBeta' }, 't-stable')
    expect(db.searchThreads({ textQuery: 'StableSyncToken' })).toEqual([])
    expect(db.searchThreads({ textQuery: 'UpdatedBodyTokenBeta' }).map((t) => t.id)).toEqual(['acc-1|t-stable'])

    // 5. Draft edited in-place ALWAYS updates FTS5
    const draftMsg = makeMessage({
      id: 'acc-1|d1',
      accountId: 'acc-1',
      threadId: 'acc-1|td1',
      remoteId: 'rd1',
      isDraft: true,
      folderRole: 'drafts',
      folderName: 'Drafts',
      subject: 'Draft v1',
      bodyText: 'DraftAlphaText'
    })
    db.upsertMessageAndThread(draftMsg, 'td1')
    expect(db.searchThreads({ textQuery: 'DraftAlphaText' }).map((t) => t.id)).toEqual(['acc-1|td1'])

    const beforeDraftEdit = totalChanges()
    db.upsertMessageAndThread({ ...draftMsg, subject: 'Draft v2', bodyText: 'DraftBetaText' }, 'td1')
    expect(totalChanges()).toBeGreaterThan(beforeDraftEdit)
    expect(db.searchThreads({ textQuery: 'DraftAlphaText' })).toEqual([])
    expect(db.searchThreads({ textQuery: 'DraftBetaText' }).map((t) => t.id)).toEqual(['acc-1|td1'])

    // 6. Missing messages_fts_rowids entry IS re-indexed even when message columns are unchanged
    db.db.prepare('DELETE FROM messages_fts WHERE rowid = ?').run(ftsRowidOf('acc-1|m1')!)
    db.db.prepare('DELETE FROM messages_fts_rowids WHERE message_id = ?').run('acc-1|m1')
    expect(db.searchThreads({ textQuery: 'QuarterlyBodyToken' })).toEqual([])

    db.upsertMessageAndThread(msg, 't1')
    expect(ftsRowidOf('acc-1|m1')).toBeDefined()
    expect(db.searchThreads({ textQuery: 'QuarterlyBodyToken' }).map((t) => t.id)).toEqual(['acc-1|t1'])
  })
})

describe('prepared statement cache and close() lifecycle', () => {
  it('caches hot static prepared statements across repeated calls and clears them on close()', () => {
    db.upsertMessageAndThread(
      makeMessage({ id: 'acc-1|c1', accountId: 'acc-1', threadId: 'acc-1|tc1', remoteId: 'c1' }),
      'tc1'
    )

    const cache = (db as unknown as { stmtCache: Map<string, unknown> }).stmtCache
    expect(cache.size).toBeGreaterThan(0)

    // Repeated hot reads must reuse cached StatementSync objects without growing the cache
    db.getAccount('acc-1')
    db.getSettings()
    db.getThreadDetail('acc-1|tc1')
    db.getThreadMetadata('acc-1|tc1')
    db.listThreads({ mailbox: 'inbox', accountIds: ['acc-1'] })
    db.getMailboxCounts(['acc-1'])
    const sizeAfterWarmup = cache.size
    const snapshotEntries = new Map(cache)

    for (let i = 0; i < 20; i++) {
      db.getAccount('acc-1')
      db.getSettings()
      db.getThreadDetail('acc-1|tc1')
      db.getThreadMetadata('acc-1|tc1')
      db.listThreads({ mailbox: 'inbox', accountIds: ['acc-1'] })
      db.getMailboxCounts(['acc-1'])
    }

    expect(cache.size).toBe(sizeAfterWarmup)
    for (const [sql, stmtObj] of snapshotEntries) {
      expect(cache.get(sql)).toBe(stmtObj)
    }

    // close() clears the statement cache and closes the underlying SQLite connection
    db.close()
    expect(cache.size).toBe(0)
    expect(() => db.getAccount('acc-1')).toThrow()
  })
})

describe('single-pass recomputeThreadFromMessages parity and query plan', () => {
  it('computes distinct count, flags, folder precedence, waiting_since, merged labels, and unsubscribe in a single ordered pass', () => {
    // Seed a rich multi-message thread:
    // - m1 (inbox, t=1000, read, starred, label INBOX+ProjectA, unsubscribeUrl)
    // - m2 (archive, t=2000, unread, attachment, label ProjectB)
    // - m3 (sent, t=3000, read, same Message-ID as m4 duplicate, isSent=1)
    // - m4 (inbox duplicate copy of m3, t=3000, same Message-ID case-insensitive)
    // - m5 (draft, t=4000, isDraft=1, newest overall -> latest subject/snippet, must NOT clear waiting_since)
    const tid = 'acc-1|t-rich'
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|m1',
        accountId: 'acc-1',
        threadId: tid,
        remoteId: 'r1',
        messageIdHeader: '<msg-1@example.org>',
        date: 1000,
        isRead: true,
        isStarred: true,
        folderRole: 'inbox',
        folderName: 'Inbox',
        labels: ['INBOX', 'ProjectA'],
        unsubscribeUrl: 'https://list.example.org/unsub'
      }),
      't-rich'
    )
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|m2',
        accountId: 'acc-1',
        threadId: tid,
        remoteId: 'r2',
        messageIdHeader: '<msg-2@example.org>',
        date: 2000,
        isRead: false,
        hasAttachments: true,
        folderRole: 'archive',
        folderName: 'Archive',
        labels: ['ProjectB']
      }),
      't-rich'
    )
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|m3',
        accountId: 'acc-1',
        threadId: tid,
        remoteId: 'r3',
        messageIdHeader: '<MSG-3@example.org>',
        date: 3000,
        isRead: true,
        isSent: true,
        folderRole: 'sent',
        folderName: 'Sent',
        labels: ['SENT']
      }),
      't-rich'
    )
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|m4',
        accountId: 'acc-1',
        threadId: tid,
        remoteId: 'r4',
        messageIdHeader: ' <msg-3@example.org> ',
        date: 3000,
        isRead: true,
        isSent: true,
        folderRole: 'archive',
        folderName: 'Archive',
        labels: []
      }),
      't-rich'
    )
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|m5',
        accountId: 'acc-1',
        threadId: tid,
        remoteId: 'r5',
        messageIdHeader: '<draft-5@example.org>',
        date: 4000,
        isRead: true,
        isDraft: true,
        folderRole: 'drafts',
        folderName: 'Drafts',
        subject: 'Latest draft subject',
        snippet: 'Latest draft snippet',
        labels: ['DRAFT']
      }),
      't-rich'
    )

    // Spy on db.prepare while recomputeThreadFromMessages runs via updateLocalMessageLabelsByRemoteId
    const spy = vi.spyOn(db.db, 'prepare')
    db.updateLocalMessageLabelsByRemoteId('acc-1', 'r2', {
      isRead: false,
      isStarred: false,
      isDraft: false,
      folderRole: 'archive',
      folderName: 'Archive',
      labels: ['ProjectB', 'ProjectC']
    })
    const sqls = spy.mock.calls.map(([s]) => String(s))
    spy.mockRestore()

    // Single ordered SELECT on messages (no correlated subqueries, no separate labels or unsubscribe SELECT)
    const msgSelects = sqls.filter((s) => /FROM\s+messages\b/i.test(s) && /WHERE\s+thread_id\s*=\s*\?/i.test(s))
    expect(msgSelects).toHaveLength(1)
    expect(msgSelects[0]).not.toMatch(/\(\s*SELECT\b/i)

    const plan = (
      db.db.prepare(`EXPLAIN QUERY PLAN ${msgSelects[0]}`).all(tid) as { detail: string }[]
    )
      .map((r) => r.detail)
      .join(' | ')
    expect(plan).toContain('idx_messages_thread_date (thread_id=?)')
    expect(plan).not.toContain('TEMP B-TREE')

    // Verify exact thread row values
    const row = db.db.prepare('SELECT * FROM threads WHERE id = ?').get(tid) as Record<string, unknown>
    expect(Number(row.message_count)).toBe(4) // m3 & m4 share normalized <msg-3@example.org>
    expect(Number(row.last_message_at)).toBe(4000)
    expect(Number(row.is_read)).toBe(0) // m2 is unread
    expect(Number(row.is_starred)).toBe(1) // m1 is starred
    expect(Number(row.has_attachments)).toBe(1) // m2 has attachment
    expect(String(row.subject)).toBe('Latest draft subject')
    expect(String(row.snippet)).toBe('Latest draft snippet')
    expect(Number(row.waiting_since)).toBe(3000) // latest non-draft is sent (t=3000)
    expect(String(row.folder_role)).toBe('inbox') // m1 in inbox wins
    expect(String(row.folder_name)).toBe('Inbox')
    expect(JSON.parse(String(row.labels_json)).sort()).toEqual(['DRAFT', 'INBOX', 'ProjectA', 'ProjectB', 'ProjectC', 'SENT'])
    expect(row.unsubscribe_url).toBe('https://list.example.org/unsub')

    // Removing the inbox copy and draft leaves archive + sent -> archive wins over sent (matching ORDER BY folder_role = 'sent', date DESC)
    db.reconcileFolderMessages('acc-1', 'inbox', [])
    expect(
      (db.db.prepare('SELECT folder_role, message_count FROM threads WHERE id = ?').get(tid) as { folder_role: string; message_count: number })
    ).toEqual({ folder_role: 'drafts', message_count: 3 })

    db.removeLocalMessages([{ id: 'acc-1|m5', thread_id: tid }])
    const afterDraftDrop = db.db.prepare('SELECT folder_role, folder_name, message_count FROM threads WHERE id = ?').get(tid) as {
      folder_role: string
      folder_name: string
      message_count: number
    }
    expect(afterDraftDrop.folder_role).toBe('archive')
    expect(afterDraftDrop.folder_name).toBe('Archive')
    expect(afterDraftDrop.message_count).toBe(2)

    // Removing remaining messages deletes the thread row
    db.removeLocalMessages([
      { id: 'acc-1|m2', thread_id: tid },
      { id: 'acc-1|m3', thread_id: tid },
      { id: 'acc-1|m4', thread_id: tid }
    ])
    expect(db.db.prepare('SELECT 1 FROM threads WHERE id = ?').get(tid)).toBeUndefined()
  })
})

describe('bounded TTL sweep for in-memory mutation and delete guards', () => {
  it('evicts expired entries from recentDeletedRemoteIds and recentMutations while retaining active guards', () => {
    const t1 = 'acc-1|t-del-1'
    const t2 = 'acc-1|t-del-2'
    db.upsertMessageAndThread(
      makeMessage({ id: 'acc-1|d-1', accountId: 'acc-1', threadId: t1, remoteId: 'rem-1' }),
      't-del-1'
    )
    db.upsertMessageAndThread(
      makeMessage({ id: 'acc-1|d-2', accountId: 'acc-1', threadId: t2, remoteId: 'rem-2' }),
      't-del-2'
    )

    db.deleteThreadsPermanently([t1])
    const internal = db as unknown as {
      recentMutations: Map<string, { expiresAt: number }>
      recentDeletedRemoteIds: Map<string, number>
    }
    expect(internal.recentMutations.has(t1)).toBe(true)
    expect(internal.recentDeletedRemoteIds.has('acc-1|rem-1')).toBe(true)

    // Sweep before TTL expiry retains both guards
    const now = Date.now()
    db.sweepExpiredGuards(now + 10_000, true)
    expect(internal.recentMutations.has(t1)).toBe(true)
    expect(internal.recentDeletedRemoteIds.has('acc-1|rem-1')).toBe(true)

    // Add a fresh guard with longer TTL, then sweep past t1's expiry
    internal.recentDeletedRemoteIds.set('acc-1|rem-active', now + 500_000)
    db.sweepExpiredGuards(now + 120_000, true)
    expect(internal.recentMutations.has(t1)).toBe(false)
    expect(internal.recentDeletedRemoteIds.has('acc-1|rem-1')).toBe(false)
    expect(internal.recentDeletedRemoteIds.has('acc-1|rem-active')).toBe(true)
  })

  it('never evicts unexpired delete guards even when a large batch exceeds 50,000 messages, then sweeps all once expired', () => {
    const internal = db as unknown as {
      recentDeletedRemoteIds: Map<string, number>
      recordDeletedRemoteIds: (msgs: { account_id: string; remote_id: string }[], ttlMs?: number) => void
    }
    const batch = Array.from({ length: 55_000 }, (_, i) => ({
      account_id: 'acc-1',
      remote_id: `bulk-del-${i}`
    }))
    const startedAt = Date.now()
    internal.recordDeletedRemoteIds(batch, 90_000)

    // Every single unexpired guard (including the first entries in the batch) must remain active
    expect(internal.recentDeletedRemoteIds.size).toBe(55_000)
    expect(internal.recentDeletedRemoteIds.has('acc-1|bulk-del-0')).toBe(true)
    expect(internal.recentDeletedRemoteIds.has('acc-1|bulk-del-54999')).toBe(true)

    // Sweeping before expiry keeps all 55,000 guards intact
    db.sweepExpiredGuards(startedAt + 30_000, true)
    expect(internal.recentDeletedRemoteIds.size).toBe(55_000)

    // Sweeping after the 90s TTL clears all 55,000 expired guards
    db.sweepExpiredGuards(startedAt + 120_000, false)
    expect(internal.recentDeletedRemoteIds.size).toBe(0)
  })
})
