import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'os'

class FakeExpoSqliteDb {
  readonly raw: DatabaseSync
  readonly execLog: string[] = []
  constructor() {
    this.raw = new DatabaseSync(':memory:')
  }
  execSync(sql: string): void {
    this.execLog.push(sql)
    this.raw.exec(sql)
  }
  runSync(sql: string, params?: unknown[]): { changes: number; lastInsertRowId: number } {
    const stmt = this.raw.prepare(sql)
    const res = stmt.run(...((params ?? []) as never[]))
    return { changes: Number(res.changes), lastInsertRowId: Number(res.lastInsertRowid) }
  }
  getFirstSync<T>(sql: string, params?: unknown[]): T | null {
    const stmt = this.raw.prepare(sql)
    return (stmt.get(...((params ?? []) as never[])) as T | undefined) ?? null
  }
  getAllSync<T>(sql: string, params?: unknown[]): T[] {
    const stmt = this.raw.prepare(sql)
    return stmt.all(...((params ?? []) as never[])) as T[]
  }
  withTransactionSync(fn: () => void): void {
    this.raw.exec('BEGIN;')
    try {
      fn()
      this.raw.exec('COMMIT;')
    } catch (err) {
      this.raw.exec('ROLLBACK;')
      throw err
    }
  }
  close(): void {
    this.raw.close()
  }
}

let activeDb: FakeExpoSqliteDb | null = null
const vault = new Map<string, string>()

vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => new Uint8Array(n).fill(0xab)
}))
vi.mock('expo-sqlite', () => ({
  defaultDatabaseDirectory: tmpdir(),
  openDatabaseSync: () => {
    if (!activeDb) activeDb = new FakeExpoSqliteDb()
    return activeDb
  },
  deleteDatabaseSync: () => undefined
}))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  getSecret: async (k: string) => vault.get(k) ?? null,
  setSecret: async (k: string, v: string) => {
    vault.set(k, v)
    return true
  },
  deleteSecret: async (k: string) => void vault.delete(k)
}))

type MobileDbModule = typeof import('../apps/mobile/src/db/mobileDatabase')
type StoredMessageRecord = import('../apps/mobile/src/db/mobileDatabase').StoredMessageRecord
type StoredThreadRecord = import('../apps/mobile/src/db/mobileDatabase').StoredThreadRecord

async function loadFreshMobileDb(preseeded?: FakeExpoSqliteDb): Promise<{
  mod: MobileDbModule
  db: FakeExpoSqliteDb
}> {
  vi.resetModules()
  vault.clear()
  activeDb = preseeded ?? new FakeExpoSqliteDb()
  const mod = await import('../apps/mobile/src/db/mobileDatabase')
  await mod.openMobileDb()
  return { mod, db: activeDb }
}

/** Builds a schema v13 database (before v14 contacts_cache and covering indexes). */
function createSchemaV13Database(): FakeExpoSqliteDb {
  const db = new FakeExpoSqliteDb()
  db.execSync(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE kv_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE accounts (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      color TEXT NOT NULL,
      icon TEXT NOT NULL DEFAULT 'mail',
      signature_html TEXT NOT NULL DEFAULT '',
      is_enabled INTEGER NOT NULL DEFAULT 1,
      username TEXT,
      imap_host TEXT,
      imap_port INTEGER,
      imap_secure INTEGER DEFAULT 1,
      smtp_host TEXT,
      smtp_port INTEGER,
      smtp_secure INTEGER DEFAULT 1,
      special_folders_json TEXT,
      imap_sync_state_json TEXT,
      calendar_enabled INTEGER NOT NULL DEFAULT 1,
      last_sync_at INTEGER,
      sync_status TEXT NOT NULL DEFAULT 'idle',
      last_error TEXT,
      oauth_client_id TEXT,
      gmail_history_id TEXT,
      graph_delta_links_json TEXT,
      sync_backoff_until INTEGER,
      desktop_provider TEXT
    );
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      subject TEXT NOT NULL,
      snippet TEXT NOT NULL DEFAULT '',
      latest_from_name TEXT NOT NULL DEFAULT '',
      latest_from_email TEXT NOT NULL DEFAULT '',
      last_message_at INTEGER NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 1,
      is_read INTEGER NOT NULL DEFAULT 0,
      is_starred INTEGER NOT NULL DEFAULT 0,
      is_replied INTEGER NOT NULL DEFAULT 0,
      has_attachments INTEGER NOT NULL DEFAULT 0,
      category TEXT NOT NULL DEFAULT 'people',
      folder_role TEXT NOT NULL DEFAULT 'inbox',
      sign_in_code TEXT,
      trackers_blocked INTEGER NOT NULL DEFAULT 0,
      scam_warning TEXT,
      list_unsubscribe TEXT,
      folder_name TEXT,
      labels_json TEXT NOT NULL DEFAULT '[]',
      implicit_event_json TEXT
    );
    CREATE INDEX idx_threads_account_folder ON threads(account_id, folder_role, last_message_at DESC);
    CREATE INDEX idx_threads_account_last_msg ON threads(account_id, last_message_at DESC);

    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      remote_uid INTEGER NOT NULL DEFAULT 0,
      remote_folder TEXT NOT NULL DEFAULT 'INBOX',
      message_id_header TEXT NOT NULL DEFAULT '',
      from_name TEXT NOT NULL DEFAULT '',
      from_email TEXT NOT NULL DEFAULT '',
      to_label TEXT NOT NULL DEFAULT '',
      subject TEXT NOT NULL DEFAULT '',
      snippet TEXT NOT NULL DEFAULT '',
      body_text TEXT NOT NULL DEFAULT '',
      body_html TEXT NOT NULL DEFAULT '',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      sent_at INTEGER NOT NULL,
      is_self INTEGER NOT NULL DEFAULT 0,
      is_read INTEGER NOT NULL DEFAULT 0,
      is_starred INTEGER NOT NULL DEFAULT 0,
      is_replied INTEGER NOT NULL DEFAULT 0,
      remote_id TEXT NOT NULL DEFAULT '',
      folder_role TEXT NOT NULL DEFAULT 'inbox',
      to_json TEXT NOT NULL DEFAULT '[]',
      cc_json TEXT NOT NULL DEFAULT '[]',
      bcc_json TEXT NOT NULL DEFAULT '[]',
      list_unsubscribe TEXT,
      folder_name TEXT,
      labels_json TEXT NOT NULL DEFAULT '[]',
      calendar_invite_json TEXT,
      sender_verified INTEGER
    );
    CREATE INDEX idx_messages_thread ON messages(thread_id, sent_at ASC);
    CREATE INDEX idx_messages_account_uid ON messages(account_id, remote_folder, remote_uid);
    CREATE INDEX idx_messages_account_remote_id ON messages(account_id, remote_id);
    CREATE INDEX idx_messages_account_msgid ON messages(account_id, message_id_header);
    CREATE INDEX idx_messages_custom_folder ON messages(account_id, folder_name) WHERE folder_role = 'custom';

    CREATE VIRTUAL TABLE messages_fts USING fts5(
      message_id UNINDEXED, thread_id UNINDEXED, account_id UNINDEXED,
      from_name, from_email, subject, body_text, tokenize='unicode61'
    );
    CREATE TABLE messages_fts_rowids (message_id TEXT PRIMARY KEY, fts_rowid INTEGER NOT NULL);

    CREATE TABLE offline_queue (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      action TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_at INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      send_after INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE mutation_guards (
      guard_key TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      folder_role TEXT,
      is_deleted INTEGER NOT NULL DEFAULT 0,
      is_read INTEGER,
      is_starred INTEGER,
      queue_id TEXT,
      recorded_at INTEGER NOT NULL,
      expires_at INTEGER,
      folder_name TEXT
    );
    CREATE TABLE calendar_events (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      calendar_id TEXT NOT NULL DEFAULT 'primary',
      calendar_name TEXT NOT NULL DEFAULT 'Calendar',
      remote_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      location TEXT NOT NULL DEFAULT '',
      start_at INTEGER NOT NULL,
      end_at INTEGER NOT NULL,
      all_day INTEGER NOT NULL DEFAULT 0,
      meeting_url TEXT,
      attendees_json TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL DEFAULT 'local',
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX idx_calendar_events_range ON calendar_events(start_at, end_at);
    CREATE TABLE calendar_feeds (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT '#3B82F6', last_sync_at INTEGER
    );
    CREATE TABLE drafts (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      thread_id TEXT, mode TEXT,
      to_text TEXT NOT NULL DEFAULT '', cc_text TEXT NOT NULL DEFAULT '',
      bcc_text TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '',
      body_text TEXT NOT NULL DEFAULT '', in_reply_to TEXT,
      references_header TEXT, updated_at INTEGER NOT NULL
    );
    CREATE TABLE folders (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      remote_id TEXT NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'custom', parent_path TEXT, delimiter TEXT NOT NULL DEFAULT '/',
      unread_count INTEGER NOT NULL DEFAULT 0, total_count INTEGER NOT NULL DEFAULT 0,
      color TEXT, sort_order INTEGER NOT NULL DEFAULT 0, is_pinned INTEGER NOT NULL DEFAULT 0
    );
    PRAGMA user_version = 13;
  `)
  return db
}

/** Reference oracle matching the original pre-cache searchLocalContacts query. */
function legacySearchLocalContacts(
  db: FakeExpoSqliteDb,
  query: string,
  limit = 8
): Array<{ email: string; name: string }> {
  const q = query.trim().toLowerCase().replace(/[%_\\]/g, '')
  if (!q) return []
  const rows = db.getAllSync<{ from_email: string; from_name: string }>(
    `SELECT from_email, MAX(from_name) AS from_name FROM messages
     WHERE is_self = 0 AND from_email LIKE '%@%' AND (LOWER(from_email) LIKE ? OR LOWER(from_name) LIKE ?)
     GROUP BY LOWER(from_email) ORDER BY COUNT(*) DESC, MAX(sent_at) DESC LIMIT ?;`,
    [`%${q}%`, `%${q}%`, limit]
  )
  return rows.map((r) => ({ email: String(r.from_email).toLowerCase(), name: String(r.from_name || '') }))
}

function explainBytecode(db: FakeExpoSqliteDb, sql: string, params: unknown[] = []): Array<{ opcode: string; p1: number; p2: number }> {
  return db.getAllSync<{ opcode: string; p1: number; p2: number }>(`EXPLAIN ${sql}`, params)
}

function explain(db: FakeExpoSqliteDb, sql: string, params: unknown[] = []): string {
  return db
    .getAllSync<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params)
    .map((r) => r.detail)
    .join(' | ')
}

function seedAccount(mod: MobileDbModule, id: string, email: string): void {
  mod.upsertAccount({
    id,
    provider: 'companion',
    name: `Account ${id}`,
    email,
    color: '#3B82F6',
    icon: 'mail',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle'
  })
}

function makeThread(
  id: string,
  accountId: string,
  extra: Partial<StoredThreadRecord> = {}
): StoredThreadRecord {
  return {
    id,
    accountId,
    subject: `Subject ${id}`,
    snippet: 'Preview text',
    latestFromName: 'Alex Rivera',
    latestFromEmail: 'alex@example.com',
    lastMessageAt: 1_750_000_000_000,
    messageCount: 1,
    isRead: false,
    isStarred: false,
    isReplied: false,
    hasAttachments: false,
    category: 'people',
    folderRole: 'inbox',
    trackersBlocked: 0,
    ...extra
  }
}

function makeMessage(
  id: string,
  threadId: string,
  accountId: string,
  extra: Partial<StoredMessageRecord> = {}
): StoredMessageRecord {
  return {
    id,
    threadId,
    accountId,
    remoteUid: 0,
    remoteId: `rem-${id}`,
    remoteFolder: 'INBOX',
    folderRole: 'inbox',
    messageIdHeader: `<${id}@example.com>`,
    fromName: 'Alex Rivera',
    fromEmail: 'alex@example.com',
    toLabel: 'to you',
    subject: `Subject ${threadId}`,
    snippet: 'Preview text',
    bodyText: `Body for ${id}`,
    bodyHtml: '',
    attachmentsJson: '[]',
    sentAt: 1_750_000_000_000,
    isSelf: false,
    isRead: false,
    isStarred: false,
    isReplied: false,
    ...extra
  }
}

afterEach(() => {
  if (activeDb) {
    activeDb.close()
    activeDb = null
  }
})

describe('mobile SQLite v14 optimization: PRAGMAs, migration, indexes, and EXPLAIN QUERY PLAN', () => {
  it('sets synchronous = NORMAL and cache_size = -16000 on DB open without disturbing WAL mode', async () => {
    const { db } = await loadFreshMobileDb()
    expect(db.execLog).toContain('PRAGMA journal_mode = WAL;')
    expect(db.execLog).toContain('PRAGMA synchronous = NORMAL;')
    expect(db.execLog).toContain('PRAGMA cache_size = -16000;')
    expect(db.getFirstSync<{ synchronous: number }>('PRAGMA synchronous;')?.synchronous).toBe(1)
    expect(db.getFirstSync<{ cache_size: number }>('PRAGMA cache_size;')?.cache_size).toBe(-16000)
  })

  it('migrates v13 -> v14, creates all covering/partial indexes, and backfills contacts_cache with exact parity', async () => {
    const v13 = createSchemaV13Database()
    v13.runSync(
      `INSERT INTO accounts (id, provider, name, email, color) VALUES ('acc-1', 'companion', 'Work', 'me@example.com', '#3B82F6');`
    )
    v13.runSync(
      `INSERT INTO threads (id, account_id, subject, last_message_at, folder_role, is_read, is_starred) VALUES
         ('t-1', 'acc-1', 'Thread 1', 1000, 'inbox', 0, 1),
         ('t-2', 'acc-1', 'Thread 2', 2000, 'archive', 1, 0),
         ('t-3', 'acc-1', 'Thread 3', 3000, 'custom', 0, 0);`
    )
    // Includes mixed-case duplicate addresses, varying digit lengths on sent_at (900 vs 2500),
    // self-sent mail (must be excluded), and non-email sender (must be excluded).
    v13.runSync(
      `INSERT INTO messages (id, thread_id, account_id, from_name, from_email, sent_at, is_self, body_text, folder_role, folder_name) VALUES
         ('acc-1|m1', 't-1', 'acc-1', '', 'Alex@Example.com', 900, 0, 'hello', 'inbox', NULL),
         ('acc-1|m2', 't-1', 'acc-1', 'Alex Rivera', 'alex@example.com', 2500, 0, 'world', 'inbox', NULL),
         ('acc-1|m3', 't-2', 'acc-1', 'Jordan Lee', 'jordan@example.com', 950, 0, 'hi', 'archive', NULL),
         ('acc-1|m4', 't-2', 'acc-1', 'Sam Taylor', 'sam@example.com', 2000, 0, '', 'archive', NULL),
         ('acc-1|m5', 't-3', 'acc-1', 'Me', 'me@example.com', 5000, 1, 'self', 'sent', NULL),
         ('acc-1|m6', 't-3', 'acc-1', 'System', 'no-at-sign', 6000, 0, 'sys', 'custom', 'Receipts');`
    )

    const { mod, db } = await loadFreshMobileDb(v13)
    expect(db.getFirstSync<{ user_version: number }>('PRAGMA user_version;')?.user_version).toBe(14)

    const indexes = new Set(
      db
        .getAllSync<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index';")
        .map((r) => r.name)
    )
    for (const expectedIdx of [
      'idx_contacts_cache_rank',
      'idx_messages_contacts_cover',
      'idx_messages_known_with_body',
      'idx_messages_inbox_unverified',
      'idx_threads_folder_last_msg',
      'idx_threads_other_last_msg',
      'idx_threads_inbox_unread',
      'idx_threads_starred',
      'idx_messages_custom_folder_cover',
      'idx_messages_thread_recompute',
      'idx_cal_events_account_source'
    ]) {
      expect(indexes.has(expectedIdx), `missing index ${expectedIdx}`).toBe(true)
    }

    // Exact parity against legacy GROUP BY query (including numeric ordering 2000 > 950)
    expect(mod.searchLocalContacts('example.com', 10)).toEqual(
      legacySearchLocalContacts(db, 'example.com', 10)
    )
    expect(mod.searchLocalContacts('example.com', 10)).toEqual([
      { email: 'alex@example.com', name: 'Alex Rivera' },
      { email: 'sam@example.com', name: 'Sam Taylor' },
      { email: 'jordan@example.com', name: 'Jordan Lee' }
    ])
    expect(mod.searchLocalContacts('me@example.com', 10)).toEqual([])
    expect(mod.searchLocalContacts('no-at-sign', 10)).toEqual([])
  })

  it('uses covering/partial indexes in EXPLAIN QUERY PLAN for every hot mobile query', async () => {
    const { mod, db } = await loadFreshMobileDb()
    seedAccount(mod, 'acc-1', 'me@example.com')

    const threads: StoredThreadRecord[] = []
    const messages: StoredMessageRecord[] = []
    const base = 1_750_000_000_000
    for (let i = 0; i < 60; i++) {
      const role = i % 3 === 0 ? 'inbox' : i % 3 === 1 ? 'archive' : 'custom'
      const tid = `acc-1::t-${i}`
      threads.push(
        makeThread(tid, 'acc-1', {
          folderRole: role,
          folderName: role === 'custom' ? 'Projects' : null,
          isRead: i % 2 === 0,
          isStarred: i % 5 === 0,
          lastMessageAt: base + i * 1000
        })
      )
      messages.push(
        makeMessage(`acc-1|m-${i}`, tid, 'acc-1', {
          folderRole: role,
          folderName: role === 'custom' ? 'Projects' : null,
          fromName: `Person ${i % 10}`,
          fromEmail: `person${i % 10}@example.com`,
          sentAt: base + i * 1000,
          bodyText: i % 4 === 0 ? '' : `Payload ${i}`,
          bodyHtml: i % 4 === 0 && i % 8 === 0 ? '<p>HTML only</p>' : '',
          senderVerified: i % 6 === 0 ? undefined : true
        })
      )
    }
    mod.upsertSyncedThreadsAndMessages(threads, messages)
    mod.upsertCalendarEvents([
      {
        id: 'ev-1',
        accountId: 'acc-1',
        calendarId: 'primary',
        calendarName: 'Work',
        remoteId: 'r-ev-1',
        title: 'Standup',
        description: '',
        location: '',
        startAt: base,
        endAt: base + 1_800_000,
        allDay: false,
        attendees: [],
        source: 'companion'
      }
    ])

    // 1. searchLocalContacts reads contacts_cache covering rank index without touching messages or sorting
    const contactsPlan = explain(
      db,
      `SELECT email_lower, from_name FROM contacts_cache
       WHERE email_lower LIKE ? OR LOWER(COALESCE(from_name, '')) LIKE ?
       ORDER BY msg_count DESC, last_sent_at DESC LIMIT ?;`,
      ['%person%', '%person%', 8]
    )
    expect(contactsPlan).toContain('COVERING INDEX idx_contacts_cache_rank')
    expect(contactsPlan).not.toContain('messages')
    expect(contactsPlan).not.toContain('TEMP B-TREE')

    // 2. listKnownMessageKeysForAccount uses partial index and never reads table columns (zero overflow pages)
    const knownSql = `SELECT id FROM messages
       WHERE account_id = ? AND (body_text <> '' OR body_html <> '')
       ORDER BY sent_at DESC LIMIT ?;`
    const knownPlan = explain(db, knownSql, ['acc-1', 100])
    expect(knownPlan).toContain('idx_messages_known_with_body')
    expect(knownPlan).not.toContain('TEMP B-TREE')
    // SQLite uses DeferredSeek for partial indexes whose WHERE columns are not in the key;
    // verify bytecode never executes a table Column read (p1 === 0).
    expect(explainBytecode(db, knownSql, ['acc-1', 100]).filter((op) => op.opcode === 'Column' && op.p1 === 0)).toEqual([])

    // 3. listInboxWithoutSenderVerdict uses partial covering index and never reads table columns
    const unverifiedSql = `SELECT id, remote_id, from_email FROM messages
       WHERE account_id = ? AND folder_role = 'inbox' AND sender_verified IS NULL
       ORDER BY sent_at DESC LIMIT ?;`
    const unverifiedPlan = explain(db, unverifiedSql, ['acc-1', 40])
    expect(unverifiedPlan).toContain('idx_messages_inbox_unverified')
    expect(unverifiedPlan).not.toContain('TEMP B-TREE')
    expect(
      explainBytecode(db, unverifiedSql, ['acc-1', 40]).filter((op) => op.opcode === 'Column' && op.p1 === 0)
    ).toEqual([])

    // 4. loadThreadsForUi UNION ALL branches use folder_last_msg and other_last_msg indexes
    const inboxBranchPlan = explain(
      db,
      `SELECT * FROM threads WHERE folder_role = 'inbox' ORDER BY last_message_at DESC LIMIT 300;`
    )
    expect(inboxBranchPlan).toContain('idx_threads_folder_last_msg')
    expect(inboxBranchPlan).not.toContain('TEMP B-TREE')

    const otherBranchPlan = explain(
      db,
      `SELECT * FROM threads WHERE folder_role NOT IN ('inbox', 'custom') ORDER BY last_message_at DESC LIMIT 200;`
    )
    expect(otherBranchPlan).toContain('idx_threads_other_last_msg')
    expect(otherBranchPlan).not.toContain('TEMP B-TREE')

    const customBranchPlan = explain(
      db,
      `SELECT * FROM threads WHERE folder_role = 'custom' ORDER BY last_message_at DESC LIMIT 300;`
    )
    expect(customBranchPlan).toContain('idx_threads_folder_last_msg')
    expect(customBranchPlan).not.toContain('TEMP B-TREE')

    // 5. loadCustomFoldersByThread uses partial covering index with no temp B-tree and zero table reads
    const customFoldersSql = `SELECT DISTINCT thread_id, folder_name FROM messages
       WHERE folder_role = 'custom' AND folder_name IS NOT NULL AND folder_name <> '';`
    const customFoldersPlan = explain(db, customFoldersSql)
    expect(customFoldersPlan).toContain('idx_messages_custom_folder_cover')
    expect(customFoldersPlan).not.toContain('TEMP B-TREE')
    expect(
      explainBytecode(db, customFoldersSql).filter((op) => op.opcode === 'Column' && op.p1 === 0)
    ).toEqual([])

    // 6. loadUnreadCountsByAccount uses partial covering index with zero table reads
    const unreadSql = `SELECT account_id, COUNT(*) AS cnt FROM threads WHERE folder_role = 'inbox' AND is_read = 0 GROUP BY account_id;`
    const unreadPlan = explain(db, unreadSql)
    expect(unreadPlan).toContain('COVERING INDEX idx_threads_inbox_unread')
    expect(unreadPlan).not.toContain('TEMP B-TREE')
    expect(explainBytecode(db, unreadSql).filter((op) => op.opcode === 'Column' && op.p1 === 0)).toEqual([])

    // 7. loadFolderCounts starred (global & per-account) + role counts (global)
    const starredGlobalSql = `SELECT COUNT(*) AS cnt FROM threads WHERE is_starred = 1 AND folder_role NOT IN ('trash', 'junk');`
    const starredGlobalPlan = explain(db, starredGlobalSql)
    expect(starredGlobalPlan).toContain('COVERING INDEX idx_threads_starred')
    expect(explainBytecode(db, starredGlobalSql).filter((op) => op.opcode === 'Column' && op.p1 === 0)).toEqual([])

    const starredAccSql = `SELECT COUNT(*) AS cnt FROM threads WHERE account_id = ? AND is_starred = 1 AND folder_role NOT IN ('trash', 'junk');`
    const starredAccPlan = explain(db, starredAccSql, ['acc-1'])
    expect(starredAccPlan).toContain('COVERING INDEX idx_threads_starred')
    expect(
      explainBytecode(db, starredAccSql, ['acc-1']).filter((op) => op.opcode === 'Column' && op.p1 === 0)
    ).toEqual([])

    const roleGlobalPlan = explain(
      db,
      `SELECT folder_role, COUNT(*) AS cnt FROM threads GROUP BY folder_role;`
    )
    expect(roleGlobalPlan).toContain('COVERING INDEX idx_threads_folder_last_msg')

    // 8. recomputeThreadsFromMessages uses covering index (zero body overflow reads)
    const recomputePlan = explain(
      db,
      `SELECT id, from_name, from_email, snippet, attachments_json, sent_at,
              is_self, is_read, is_starred, is_replied, folder_role, folder_name, list_unsubscribe
       FROM messages
       WHERE thread_id = ?
       ORDER BY sent_at ASC;`,
      ['acc-1::t-0']
    )
    expect(recomputePlan).toContain('COVERING INDEX idx_messages_thread_recompute')
    expect(recomputePlan).not.toContain('TEMP B-TREE')

    // 9. pruneCalendarEvents uses idx_cal_events_account_source
    const calPrunePlan = explain(
      db,
      `SELECT id FROM calendar_events WHERE account_id = ? AND source = ?;`,
      ['acc-1', 'companion']
    )
    expect(calPrunePlan).toContain('idx_cal_events_account_source')
  })
})

describe('mobile SQLite exact parity across contacts_cache mutations and hot queries', () => {
  it('maintains exact searchLocalContacts parity across insert, metadata-only update, remote delete, thread delete, permanent delete, SQL update, and account delete', async () => {
    const { mod, db } = await loadFreshMobileDb()
    seedAccount(mod, 'acc-1', 'me1@example.com')
    seedAccount(mod, 'acc-2', 'me2@example.com')

    const assertParity = (queries: string[]) => {
      for (const q of queries) {
        expect(mod.searchLocalContacts(q, 20), `parity mismatch for query "${q}"`).toEqual(
          legacySearchLocalContacts(db, q, 20)
        )
      }
    }

    const queries = ['example.com', 'alice', 'bob', 'carol', 'dana', 'smith', '%_']

    // 1. Initial sync inserts across two accounts
    mod.upsertSyncedThreadsAndMessages(
      [
        makeThread('acc-1::t1', 'acc-1', { lastMessageAt: 5000 }),
        makeThread('acc-1::t2', 'acc-1', { lastMessageAt: 4000 }),
        makeThread('acc-1::t3', 'acc-1', { folderRole: 'trash', lastMessageAt: 3000 }),
        makeThread('acc-2::t4', 'acc-2', { lastMessageAt: 6000 })
      ],
      [
        // Alice has 2 messages in acc-1 (newer one has higher name & sentAt) and 1 in acc-2
        makeMessage('acc-1|m1', 'acc-1::t1', 'acc-1', {
          remoteId: 'r-m1',
          fromName: 'Alice Adams',
          fromEmail: 'alice@example.com',
          sentAt: 1000
        }),
        makeMessage('acc-1|m2', 'acc-1::t1', 'acc-1', {
          remoteId: 'r-m2',
          fromName: 'Alice Zebra',
          fromEmail: 'ALICE@example.com',
          sentAt: 5000
        }),
        // Bob has 2 messages in acc-1
        makeMessage('acc-1|m3', 'acc-1::t2', 'acc-1', {
          remoteId: 'r-m3',
          fromName: 'Bob Smith',
          fromEmail: 'bob@example.com',
          sentAt: 3000
        }),
        makeMessage('acc-1|m4', 'acc-1::t2', 'acc-1', {
          remoteId: 'r-m4',
          fromName: 'Bob Smith',
          fromEmail: 'bob@example.com',
          sentAt: 4000
        }),
        // Carol is in Trash in acc-1
        makeMessage('acc-1|m5', 'acc-1::t3', 'acc-1', {
          remoteId: 'r-m5',
          folderRole: 'trash',
          fromName: 'Carol Chen',
          fromEmail: 'carol@example.com',
          sentAt: 3000
        }),
        // Alice also appears in acc-2, plus Dana exclusive to acc-2
        makeMessage('acc-2|m6', 'acc-2::t4', 'acc-2', {
          remoteId: 'r-m6',
          fromName: 'Alice Mid',
          fromEmail: 'alice@example.com',
          sentAt: 2000
        }),
        makeMessage('acc-2|m7', 'acc-2::t4', 'acc-2', {
          remoteId: 'r-m7',
          fromName: 'Dana Brooks',
          fromEmail: 'dana@example.com',
          sentAt: 6000
        }),
        // Self-sent message must never enter contacts_cache
        makeMessage('acc-1|m-self', 'acc-1::t1', 'acc-1', {
          remoteId: 'r-self',
          fromName: 'Me',
          fromEmail: 'me1@example.com',
          isSelf: true,
          sentAt: 9000
        })
      ]
    )
    assertParity(queries)
    expect(mod.searchLocalContacts('example.com', 10).map((c) => c.email)).toEqual([
      'alice@example.com', // count 3
      'bob@example.com', // count 2
      'dana@example.com', // count 1, sentAt 6000
      'carol@example.com' // count 1, sentAt 3000
    ])

    // 2. Re-upserting existing messages (metadata-only / bodyOmitted) must not inflate msg_count
    mod.upsertSyncedThreadsAndMessages(
      [makeThread('acc-1::t1', 'acc-1', { isRead: true, lastMessageAt: 5000 })],
      [
        makeMessage('acc-1|m2', 'acc-1::t1', 'acc-1', {
          remoteId: 'r-m2',
          fromName: 'Alice Zebra',
          fromEmail: 'ALICE@example.com',
          sentAt: 5000,
          isRead: true,
          bodyOmitted: true
        })
      ]
    )
    assertParity(queries)

    // 3. deleteMessagesByRemoteIds removes Alice's newest message (sentAt 5000, name 'Alice Zebra').
    // Surviving messages for Alice are sentAt 1000 ('Alice Adams') and 2000 ('Alice Mid') -> count 2, max sentAt 2000.
    // Bob (count 2, max sentAt 4000) must now rank ahead of Alice!
    expect(mod.deleteMessagesByRemoteIds('acc-1', ['r-m2'])).toBe(1)
    assertParity(queries)
    expect(mod.searchLocalContacts('example.com', 10).slice(0, 2)).toEqual([
      { email: 'bob@example.com', name: 'Bob Smith' },
      { email: 'alice@example.com', name: 'Alice Mid' }
    ])

    // 4. enqueueThreadMutation('delete') permanently deletes Carol's trash thread
    mod.enqueueThreadMutation({ accountId: 'acc-1', threadId: 'acc-1::t3', action: 'delete' })
    assertParity(queries)
    expect(mod.searchLocalContacts('carol', 10)).toEqual([])

    // 5. deleteThreadsLocally removes Bob's thread entirely
    mod.deleteThreadsLocally(['acc-1::t2'])
    assertParity(queries)
    expect(mod.searchLocalContacts('bob', 10)).toEqual([])

    // 6. Direct SQL UPDATE on from_name / sent_at stays synchronized via trg_contacts_au
    db.runSync("UPDATE messages SET from_name = 'Dana Updated', sent_at = 7500 WHERE id = 'acc-2|m7';")
    assertParity(queries)
    expect(mod.searchLocalContacts('dana', 10)).toEqual([
      { email: 'dana@example.com', name: 'Dana Updated' }
    ])

    // 7. deleteAccountById removes acc-2 (Dana disappears, Alice drops to count 1 / 'Alice Adams' from acc-1)
    mod.deleteAccountById('acc-2')
    assertParity(queries)
    expect(mod.searchLocalContacts('example.com', 10)).toEqual([
      { email: 'alice@example.com', name: 'Alice Adams' }
    ])

    // 8. Deleting the final account empties contacts_cache completely
    mod.deleteAccountById('acc-1')
    assertParity(queries)
    expect(mod.searchLocalContacts('example.com', 10)).toEqual([])
  })

  it('finds senders by non-maximal display names and keeps from_name/last_sent_at accurate on direct SQL DELETE via trg_contacts_ad', async () => {
    const { mod, db } = await loadFreshMobileDb()
    seedAccount(mod, 'acc-1', 'me@example.com')

    mod.upsertSyncedThreadsAndMessages(
      [makeThread('acc-1::t-multi', 'acc-1', { lastMessageAt: 9000 })],
      [
        makeMessage('acc-1|m-bob-1', 'acc-1::t-multi', 'acc-1', {
          fromEmail: 'bob@example.com',
          fromName: 'Bob Smith',
          sentAt: 5000
        }),
        makeMessage('acc-1|m-bob-2', 'acc-1::t-multi', 'acc-1', {
          fromEmail: 'bob@example.com',
          fromName: 'Robert',
          sentAt: 9000
        })
      ]
    )

    // MAX(from_name) is 'Robert', yet searching 'smith' MUST still find bob@example.com via search_names
    expect(mod.searchLocalContacts('smith', 10)).toEqual([
      { email: 'bob@example.com', name: 'Robert' }
    ])
    expect(mod.searchLocalContacts('robert', 10)).toEqual([
      { email: 'bob@example.com', name: 'Robert' }
    ])

    // Direct SQL DELETE bypassing JS helpers (e.g. Gmail/IMAP syncCoordinator deletes) marks the
    // contact dirty in O(1) via trg_contacts_ad, and searchLocalContacts flushes it accurately!
    db.runSync('DELETE FROM messages WHERE id = ?;', ['acc-1|m-bob-2'])

    expect(mod.searchLocalContacts('robert', 10)).toEqual([])
    expect(mod.searchLocalContacts('smith', 10)).toEqual([
      { email: 'bob@example.com', name: 'Bob Smith' }
    ])
    const cacheRow = db.getFirstSync<{ from_name: string; msg_count: number; last_sent_at: number; dirty: number }>(
      'SELECT from_name, msg_count, last_sent_at, dirty FROM contacts_cache WHERE email_lower = ?;',
      ['bob@example.com']
    )
    expect(cacheRow).toEqual({ from_name: 'Bob Smith', msg_count: 1, last_sent_at: 5000, dirty: 0 })
  })

  it('returns exact results for listKnownMessageKeysForAccount, listInboxWithoutSenderVerdict, and reloadThreadsFromDb queries', async () => {
    const { mod } = await loadFreshMobileDb()
    seedAccount(mod, 'acc-1', 'me@example.com')

    const now = Date.now()
    mod.upsertSyncedThreadsAndMessages(
      [
        makeThread('acc-1::t-inbox-1', 'acc-1', {
          folderRole: 'inbox',
          isRead: false,
          isStarred: true,
          lastMessageAt: now - 1000
        }),
        makeThread('acc-1::t-inbox-2', 'acc-1', {
          folderRole: 'inbox',
          isRead: true,
          isStarred: false,
          lastMessageAt: now - 2000
        }),
        makeThread('acc-1::t-custom', 'acc-1', {
          folderRole: 'custom',
          folderName: 'Invoices',
          isRead: false,
          isStarred: true,
          lastMessageAt: now - 3000
        }),
        makeThread('acc-1::t-trash', 'acc-1', {
          folderRole: 'trash',
          isRead: false,
          isStarred: true,
          lastMessageAt: now - 4000
        })
      ],
      [
        makeMessage('acc-1|desk-1', 'acc-1::t-inbox-1', 'acc-1', {
          remoteId: 'r-1',
          folderRole: 'inbox',
          fromEmail: 'first@example.com',
          bodyText: 'has plain body',
          bodyHtml: '',
          sentAt: now - 1000,
          isStarred: true,
          senderVerified: undefined
        }),
        makeMessage('acc-1|desk-2', 'acc-1::t-inbox-2', 'acc-1', {
          remoteId: 'r-2',
          folderRole: 'inbox',
          fromEmail: 'second@example.com',
          bodyText: '',
          bodyHtml: '<p>html only body</p>',
          sentAt: now - 2000,
          isRead: true,
          senderVerified: true
        }),
        makeMessage('acc-1|desk-3', 'acc-1::t-custom', 'acc-1', {
          remoteId: 'r-3',
          folderRole: 'custom',
          folderName: 'Invoices',
          fromEmail: 'billing@example.com',
          bodyText: '',
          bodyHtml: '',
          sentAt: now - 3000,
          isStarred: true,
          senderVerified: undefined
        }),
        makeMessage('acc-1|desk-4', 'acc-1::t-trash', 'acc-1', {
          remoteId: 'r-4',
          folderRole: 'trash',
          fromEmail: 'deleted@example.com',
          bodyText: 'trashed body',
          bodyHtml: '',
          sentAt: now - 4000,
          isStarred: true,
          senderVerified: undefined
        })
      ]
    )

    // listKnownMessageKeysForAccount includes plain-body and html-only-body, newest first, excludes empty-body
    expect(mod.listKnownMessageKeysForAccount('acc-1', 10)).toEqual(['desk-1', 'desk-2', 'desk-4'])

    // listInboxWithoutSenderVerdict returns only inbox messages with sender_verified IS NULL
    expect(mod.listInboxWithoutSenderVerdict('acc-1', 10)).toEqual([
      { id: 'acc-1|desk-1', remoteId: 'r-1', fromEmail: 'first@example.com' }
    ])
    mod.setSenderVerdicts([{ id: 'acc-1|desk-1', verified: true }])
    expect(mod.listInboxWithoutSenderVerdict('acc-1', 10)).toEqual([])

    // reloadThreadsFromDb bundle parity
    const accounts = mod.listAccounts()
    const uiThreads = mod.loadThreadsForUi(accounts)
    expect(uiThreads.map((t) => t.id)).toEqual([
      'acc-1::t-inbox-1',
      'acc-1::t-inbox-2',
      'acc-1::t-custom',
      'acc-1::t-trash'
    ])
    expect(uiThreads.find((t) => t.id === 'acc-1::t-custom')?.customFolders).toEqual(['Invoices'])
    expect(mod.loadUnreadCountsByAccount()).toEqual({ 'acc-1': 1 })
    expect(mod.loadFolderCounts()).toEqual({
      inbox: 2,
      starred: 2, // inbox-1 + custom (trash excluded)
      sent: 0,
      drafts: 0,
      archive: 0,
      trash: 1,
      junk: 0,
      all: 3 // inbox-1, inbox-2, custom (trash excluded)
    })
  })
})

describe('mobile date formatting cache, midnight rollover, and locale/timezone keying', () => {
  it('reuses cached Intl.DateTimeFormat instances within the same day and invalidates on midnight rollover', async () => {
    const { mod } = await loadFreshMobileDb()
    mod.resetDateFormatCacheForTesting()

    const day1Morning = new Date(2027, 2, 10, 9, 30, 0).getTime()
    const day1Night = new Date(2027, 2, 10, 23, 59, 59).getTime()
    const day2Midnight = new Date(2027, 2, 11, 0, 0, 0).getTime()
    const day3Morning = new Date(2027, 2, 12, 8, 0, 0).getTime()

    const ctx1 = mod.getDateFormatContext({ nowMs: day1Morning, locale: 'en-US' })
    const ctx2 = mod.getDateFormatContext({ nowMs: day1Night, locale: 'en-US' })

    // Same day + locale -> exact cached context and formatter instances
    expect(ctx2).toBe(ctx1)
    expect(ctx2.timeFmt).toBe(ctx1.timeFmt)
    expect(ctx2.dateFmt).toBe(ctx1.dateFmt)

    // Parity with uncached Intl formatting on Day 1
    expect(mod.formatGroup(day1Morning, ctx1)).toBe('Today')
    expect(mod.formatTimeLabel(day1Morning, ctx1)).toBe(
      new Date(day1Morning).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    )

    // Midnight rollover into Day 2 invalidates cache and shifts Day 1 -> Yesterday
    const ctxDay2 = mod.getDateFormatContext({ nowMs: day2Midnight, locale: 'en-US' })
    expect(ctxDay2).not.toBe(ctx1)
    expect(ctxDay2.startToday).toBe(day2Midnight)
    expect(mod.formatGroup(day1Morning, ctxDay2)).toBe('Yesterday')
    expect(mod.formatTimeLabel(day1Morning, ctxDay2)).toBe('Yesterday')

    // Day 3 shifts Day 1 -> Earlier with short date label
    const ctxDay3 = mod.getDateFormatContext({ nowMs: day3Morning, locale: 'en-US' })
    expect(mod.formatGroup(day1Morning, ctxDay3)).toBe('Earlier')
    expect(mod.formatTimeLabel(day1Morning, ctxDay3)).toBe(
      new Date(day1Morning).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    )
  })

  it('keys cached formatters by locale and timezone independently', async () => {
    const { mod } = await loadFreshMobileDb()
    mod.resetDateFormatCacheForTesting()

    const nowMs = Date.UTC(2027, 2, 10, 15, 45, 0)
    const sampleTs = Date.UTC(2027, 2, 10, 15, 45, 0)

    const usUtc = mod.getDateFormatContext({ nowMs, locale: 'en-US', timeZone: 'UTC' })
    const deUtc = mod.getDateFormatContext({ nowMs, locale: 'de-DE', timeZone: 'UTC' })
    const usNy = mod.getDateFormatContext({ nowMs, locale: 'en-US', timeZone: 'America/New_York' })

    expect(usUtc).not.toBe(deUtc)
    expect(usUtc).not.toBe(usNy)
    expect(mod.getDateFormatContext({ nowMs, locale: 'de-DE', timeZone: 'UTC' })).toBe(deUtc)

    expect(usUtc.timeFmt.format(sampleTs)).toBe(
      new Date(sampleTs).toLocaleTimeString('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        timeZone: 'UTC'
      })
    )
    expect(deUtc.timeFmt.format(sampleTs)).toBe(
      new Date(sampleTs).toLocaleTimeString('de-DE', {
        hour: 'numeric',
        minute: '2-digit',
        timeZone: 'UTC'
      })
    )
    expect(usNy.timeFmt.format(sampleTs)).toBe(
      new Date(sampleTs).toLocaleTimeString('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        timeZone: 'America/New_York'
      })
    )
    expect(usUtc.timeFmt.format(sampleTs)).not.toBe(usNy.timeFmt.format(sampleTs))
  })
})
