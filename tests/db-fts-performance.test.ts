import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import type { Message } from '../src/shared/types'

type Raw = {
  exec(sql: string): void
  prepare(sql: string): {
    run(...a: unknown[]): unknown
    get(...a: unknown[]): Record<string, unknown> | undefined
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
