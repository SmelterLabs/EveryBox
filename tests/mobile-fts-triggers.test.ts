import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'os'

// Minimal SQLite adapter matching expo-sqlite's sync API over Node's built-in node:sqlite
class FakeExpoSqliteDb {
  readonly raw: DatabaseSync
  constructor() {
    this.raw = new DatabaseSync(':memory:')
  }
  execSync(sql: string): void {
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
    if (!activeDb) {
      activeDb = new FakeExpoSqliteDb()
    }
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

/**
 * Creates a schema v6 database (pre-migration) with the legacy unindexed FTS5 triggers.
 */
function createSchemaV6Database(): FakeExpoSqliteDb {
  const db = new FakeExpoSqliteDb()
  db.execSync(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE kv_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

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
      sync_backoff_until INTEGER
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
      list_unsubscribe TEXT
    );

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
      list_unsubscribe TEXT
    );

    CREATE VIRTUAL TABLE messages_fts USING fts5(
      message_id UNINDEXED,
      thread_id UNINDEXED,
      account_id UNINDEXED,
      from_name,
      from_email,
      subject,
      body_text,
      tokenize='unicode61'
    );

    CREATE TRIGGER trg_messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(message_id, thread_id, account_id, from_name, from_email, subject, body_text)
      VALUES (new.id, new.thread_id, new.account_id, new.from_name, new.from_email, new.subject, new.body_text);
    END;

    CREATE TRIGGER trg_messages_ad AFTER DELETE ON messages BEGIN
      DELETE FROM messages_fts WHERE message_id = old.id;
    END;

    CREATE TRIGGER trg_messages_au AFTER UPDATE OF from_name, from_email, subject, body_text ON messages
    WHEN old.from_name IS NOT new.from_name
      OR old.from_email IS NOT new.from_email
      OR old.subject IS NOT new.subject
      OR old.body_text IS NOT new.body_text
    BEGIN
      DELETE FROM messages_fts WHERE message_id = old.id;
      INSERT INTO messages_fts(message_id, thread_id, account_id, from_name, from_email, subject, body_text)
      VALUES (new.id, new.thread_id, new.account_id, new.from_name, new.from_email, new.subject, new.body_text);
    END;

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
      expires_at INTEGER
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

    CREATE TABLE calendar_feeds (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT '#3B82F6',
      last_sync_at INTEGER
    );

    CREATE TABLE drafts (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      thread_id TEXT,
      mode TEXT,
      to_text TEXT NOT NULL DEFAULT '',
      cc_text TEXT NOT NULL DEFAULT '',
      bcc_text TEXT NOT NULL DEFAULT '',
      subject TEXT NOT NULL DEFAULT '',
      body_text TEXT NOT NULL DEFAULT '',
      in_reply_to TEXT,
      references_header TEXT,
      updated_at INTEGER NOT NULL
    );

    PRAGMA user_version = 6;
  `)
  return db
}

function seedAccount(mod: MobileDbModule, id: string, email: string): void {
  mod.upsertAccount({
    id,
    provider: 'imap',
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

function countRows(db: FakeExpoSqliteDb, table: string): number {
  const row = db.getFirstSync<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table};`)
  return Number(row?.n ?? 0)
}

afterEach(() => {
  if (activeDb) {
    activeDb.close()
    activeDb = null
  }
})

describe('mobile region settings', () => {
  it('keeps the Sunday week and AM/PM hours on an install from before the settings', async () => {
    const { mod } = await loadFreshMobileDb(createSchemaV6Database())
    expect(mod.getKvSetting('firstDayOfWeek')).toBe('sunday')
    expect(mod.getKvSetting('hourLabels')).toBe('us')
  })

  it("follows the device's region on a new install", async () => {
    const { mod } = await loadFreshMobileDb()
    expect(mod.getKvSetting('firstDayOfWeek')).toBeNull()
    expect(mod.getKvSetting('hourLabels')).toBeNull()
  })
})

describe('mobile DB FTS5 rowid lookup table and triggers', () => {
  it('migrates an existing v6 database to v7, backfills messages_fts_rowids, and maintains sync on subsequent mutations', async () => {
    const v6Db = createSchemaV6Database()
    const now = Date.now()
    v6Db.runSync(
      `INSERT INTO accounts (id, provider, name, email, color) VALUES ('acc-1', 'imap', 'Work', 'me@example.com', '#3B82F6');`
    )
    v6Db.runSync(
      `INSERT INTO threads (id, account_id, subject, last_message_at) VALUES ('t-1', 'acc-1', 'Quarterly Plan', ?), ('t-2', 'acc-1', 'Design Review', ?);`,
      [now - 2000, now - 1000]
    )
    v6Db.runSync(
      `INSERT INTO messages (id, thread_id, account_id, from_name, from_email, subject, body_text, sent_at, remote_id)
       VALUES
         ('m-1', 't-1', 'acc-1', 'Alice', 'alice@example.com', 'Quarterly Plan', 'LegacyAlphaToken content', ?, 'r-1'),
         ('m-2', 't-2', 'acc-1', 'Bob', 'bob@example.com', 'Design Review', 'LegacyBetaToken content', ?, 'r-2');`,
      [now - 2000, now - 1000]
    )

    expect(countRows(v6Db, 'messages_fts')).toBe(2)

    // Opening mobileDb runs migration v6 -> v7
    const { mod, db } = await loadFreshMobileDb(v6Db)

    const version = db.getFirstSync<{ user_version: number }>('PRAGMA user_version;')
    expect(version?.user_version).toBeGreaterThanOrEqual(7)

    // Verify exact 1:1 backfill
    expect(countRows(db, 'messages_fts_rowids')).toBe(2)
    const mappingRows = db.getAllSync<{ message_id: string; fts_rowid: number }>(
      'SELECT message_id, fts_rowid FROM messages_fts_rowids ORDER BY message_id;'
    )
    const ftsRows = db.getAllSync<{ message_id: string; rowid: number }>(
      'SELECT message_id, rowid FROM messages_fts ORDER BY message_id;'
    )
    expect(mappingRows.map((r) => ({ id: r.message_id, rowid: r.fts_rowid }))).toEqual(
      ftsRows.map((r) => ({ id: r.message_id, rowid: r.rowid }))
    )

    // Search works on migrated rows
    expect(Array.from(mod.searchThreadIdsFts('LegacyAlphaToken') ?? [])).toEqual(['t-1'])
    expect(Array.from(mod.searchThreadIdsFts('LegacyBetaToken') ?? [])).toEqual(['t-2'])

    // Deleting a pre-migration message removes both messages_fts and messages_fts_rowids entries
    const deleted = mod.deleteMessagesByRemoteIds('acc-1', ['r-1'])
    expect(deleted).toBe(1)
    expect(countRows(db, 'messages_fts')).toBe(1)
    expect(countRows(db, 'messages_fts_rowids')).toBe(1)
    expect(Array.from(mod.searchThreadIdsFts('LegacyAlphaToken') ?? [])).toEqual([])
    expect(Array.from(mod.searchThreadIdsFts('LegacyBetaToken') ?? [])).toEqual(['t-2'])
  })

  it('uses VIRTUAL TABLE INDEX 0:= and PRIMARY KEY lookup in EXPLAIN QUERY PLAN', async () => {
    const { db } = await loadFreshMobileDb()

    const indexedPlan = db
      .getAllSync<{ detail: string }>(
        `EXPLAIN QUERY PLAN
         DELETE FROM messages_fts
         WHERE rowid = (SELECT fts_rowid FROM messages_fts_rowids WHERE message_id = ?);`,
        ['m-1']
      )
      .map((r) => r.detail)
      .join(' | ')

    expect(indexedPlan).toContain('VIRTUAL TABLE INDEX 0:=')
    expect(indexedPlan).toMatch(
      /SEARCH messages_fts_rowids USING (?:INDEX sqlite_autoindex_messages_fts_rowids_1|PRIMARY KEY) \(message_id=\?\)/i
    )

    const legacyPlan = db
      .getAllSync<{ detail: string }>(
        'EXPLAIN QUERY PLAN DELETE FROM messages_fts WHERE message_id = ?;',
        ['m-1']
      )
      .map((r) => r.detail)
      .join(' | ')

    expect(legacyPlan).not.toContain('VIRTUAL TABLE INDEX 0:=')
  })

  it('handles ON CONFLICT DO UPDATE upserts without UNIQUE constraint errors and respects the WHEN guard', async () => {
    const { mod, db } = await loadFreshMobileDb()
    seedAccount(mod, 'acc-1', 'me@example.com')

    const now = Date.now()
    const thread = {
      id: 't-upsert',
      accountId: 'acc-1',
      subject: 'Project Phoenix',
      snippet: 'Initial snippet',
      latestFromName: 'Carol',
      latestFromEmail: 'carol@example.com',
      lastMessageAt: now,
      messageCount: 1,
      isRead: false,
      isStarred: false,
      isReplied: false,
      hasAttachments: false,
      category: 'people' as const,
      folderRole: 'inbox' as const,
      trackersBlocked: 0
    }
    const msg = {
      id: 'm-upsert-1',
      threadId: 't-upsert',
      accountId: 'acc-1',
      remoteUid: 42,
      remoteId: 'remote-42',
      remoteFolder: 'INBOX',
      folderRole: 'inbox' as const,
      messageIdHeader: '<m-upsert-1@example.com>',
      fromName: 'Carol',
      fromEmail: 'carol@example.com',
      toLabel: 'to you',
      subject: 'Project Phoenix',
      snippet: 'Initial snippet',
      bodyText: 'InitialUniqueBodyToken',
      bodyHtml: '<p>InitialUniqueBodyToken</p>',
      attachmentsJson: '[]',
      sentAt: now,
      isSelf: false,
      isRead: false,
      isStarred: false,
      isReplied: false
    }

    mod.upsertSyncedThreadsAndMessages([thread], [msg])
    expect(countRows(db, 'messages_fts')).toBe(1)
    expect(countRows(db, 'messages_fts_rowids')).toBe(1)
    expect(Array.from(mod.searchThreadIdsFts('InitialUniqueBodyToken') ?? [])).toEqual(['t-upsert'])

    const initialRowid = db.getFirstSync<{ fts_rowid: number }>(
      'SELECT fts_rowid FROM messages_fts_rowids WHERE message_id = ?;',
      ['m-upsert-1']
    )?.fts_rowid
    expect(initialRowid).toBeTypeOf('number')

    // Updating non-FTS flags should NOT fire trg_messages_au or churn fts_rowid
    mod.updateImapMessageFlags('acc-1', [
      { id: 'm-upsert-1', isRead: true, isStarred: true, isReplied: false }
    ])
    const afterFlagRowid = db.getFirstSync<{ fts_rowid: number }>(
      'SELECT fts_rowid FROM messages_fts_rowids WHERE message_id = ?;',
      ['m-upsert-1']
    )?.fts_rowid
    expect(afterFlagRowid).toBe(initialRowid)

    // Re-upserting with updated bodyText fires ON CONFLICT(id) DO UPDATE -> trg_messages_au
    mod.upsertSyncedThreadsAndMessages(
      [{ ...thread, snippet: 'Updated snippet' }],
      [{ ...msg, snippet: 'Updated snippet', bodyText: 'UpdatedUniqueBodyToken', bodyHtml: '<p>UpdatedUniqueBodyToken</p>' }]
    )

    expect(countRows(db, 'messages_fts')).toBe(1)
    expect(countRows(db, 'messages_fts_rowids')).toBe(1)
    expect(Array.from(mod.searchThreadIdsFts('InitialUniqueBodyToken') ?? [])).toEqual([])
    expect(Array.from(mod.searchThreadIdsFts('UpdatedUniqueBodyToken') ?? [])).toEqual(['t-upsert'])

    const updatedRowid = db.getFirstSync<{ fts_rowid: number }>(
      'SELECT fts_rowid FROM messages_fts_rowids WHERE message_id = ?;',
      ['m-upsert-1']
    )?.fts_rowid
    const actualFtsRowid = db.getFirstSync<{ rowid: number }>(
      'SELECT rowid FROM messages_fts WHERE message_id = ?;',
      ['m-upsert-1']
    )?.rowid
    expect(updatedRowid).toBe(actualFtsRowid)
  })

  it('cleans up messages_fts and messages_fts_rowids on ON DELETE CASCADE account removal and survives VACUUM', async () => {
    const { mod, db } = await loadFreshMobileDb()
    seedAccount(mod, 'acc-1', 'one@example.com')
    seedAccount(mod, 'acc-2', 'two@example.com')

    const now = Date.now()
    mod.upsertSyncedThreadsAndMessages(
      [
        {
          id: 't-a1',
          accountId: 'acc-1',
          subject: 'Account One Mail',
          snippet: 'AccOneToken',
          latestFromName: 'Dan',
          latestFromEmail: 'dan@example.com',
          lastMessageAt: now,
          messageCount: 1,
          isRead: false,
          isStarred: false,
          isReplied: false,
          hasAttachments: false,
          category: 'people',
          folderRole: 'inbox',
          trackersBlocked: 0
        },
        {
          id: 't-a2',
          accountId: 'acc-2',
          subject: 'Account Two Mail',
          snippet: 'AccTwoToken',
          latestFromName: 'Eve',
          latestFromEmail: 'eve@example.com',
          lastMessageAt: now,
          messageCount: 1,
          isRead: false,
          isStarred: false,
          isReplied: false,
          hasAttachments: false,
          category: 'people',
          folderRole: 'inbox',
          trackersBlocked: 0
        }
      ],
      [
        {
          id: 'm-a1',
          threadId: 't-a1',
          accountId: 'acc-1',
          remoteUid: 1,
          remoteId: 'r-a1',
          remoteFolder: 'INBOX',
          folderRole: 'inbox',
          messageIdHeader: '<m-a1@example.com>',
          fromName: 'Dan',
          fromEmail: 'dan@example.com',
          toLabel: 'to you',
          subject: 'Account One Mail',
          snippet: 'AccOneToken',
          bodyText: 'AccOneToken body',
          bodyHtml: '',
          attachmentsJson: '[]',
          sentAt: now,
          isSelf: false,
          isRead: false,
          isStarred: false,
          isReplied: false
        },
        {
          id: 'm-a2',
          threadId: 't-a2',
          accountId: 'acc-2',
          remoteUid: 2,
          remoteId: 'r-a2',
          remoteFolder: 'INBOX',
          folderRole: 'inbox',
          messageIdHeader: '<m-a2@example.com>',
          fromName: 'Eve',
          fromEmail: 'eve@example.com',
          toLabel: 'to you',
          subject: 'Account Two Mail',
          snippet: 'AccTwoToken',
          bodyText: 'AccTwoToken body',
          bodyHtml: '',
          attachmentsJson: '[]',
          sentAt: now,
          isSelf: false,
          isRead: false,
          isStarred: false,
          isReplied: false
        }
      ]
    )

    // VACUUM must not break messages_fts_rowids mapping
    db.execSync('VACUUM;')

    // Deleting acc-1 cascades through threads -> messages -> trg_messages_ad
    mod.deleteAccountById('acc-1')

    expect(countRows(db, 'messages')).toBe(1)
    expect(countRows(db, 'messages_fts')).toBe(1)
    expect(countRows(db, 'messages_fts_rowids')).toBe(1)
    expect(Array.from(mod.searchThreadIdsFts('AccOneToken') ?? [])).toEqual([])
    expect(Array.from(mod.searchThreadIdsFts('AccTwoToken') ?? [])).toEqual(['t-a2'])

    // Deleting remaining account clears everything
    mod.deleteAccountById('acc-2')
    expect(countRows(db, 'messages_fts')).toBe(0)
    expect(countRows(db, 'messages_fts_rowids')).toBe(0)
    expect(Array.from(mod.searchThreadIdsFts('AccTwoToken') ?? [])).toEqual([])
  })

  it('eliminates full-table scan slowdown on a 2,000-message dataset for updates and deletes', async () => {
    const MESSAGE_COUNT = 2000
    const SAMPLE_OPS = 400

    function seedBulkMessages(db: FakeExpoSqliteDb): void {
      const now = Date.now()
      db.withTransactionSync(() => {
        db.runSync(
          `INSERT INTO accounts (id, provider, name, email, color) VALUES ('acc-bench', 'imap', 'Bench', 'bench@example.com', '#3B82F6');`
        )
        db.runSync(
          `INSERT INTO threads (id, account_id, subject, last_message_at) VALUES ('t-bench', 'acc-bench', 'Bulk Thread', ?);`,
          [now]
        )
        const insertStmt = db.raw.prepare(
          `INSERT INTO messages (id, thread_id, account_id, from_name, from_email, subject, body_text, sent_at, remote_id)
           VALUES (?, 't-bench', 'acc-bench', 'Sender', 'sender@example.com', ?, ?, ?, ?);`
        )
        for (let i = 0; i < MESSAGE_COUNT; i++) {
          insertStmt.run(
            `m-${i}`,
            `Subject line number ${i}`,
            `Message body payload with searchable keyword token_${i} and padding text for realistic FTS5 indexing.`,
            now + i,
            `remote-${i}`
          )
        }
      })
    }

    // 1. Legacy v6 unindexed triggers
    const legacyDb = createSchemaV6Database()
    seedBulkMessages(legacyDb)

    const legacyUpdateStmt = legacyDb.raw.prepare(
      'UPDATE messages SET body_text = ? WHERE id = ?;'
    )
    const legacyUpdateStart = performance.now()
    legacyDb.withTransactionSync(() => {
      for (let i = 0; i < SAMPLE_OPS; i++) {
        legacyUpdateStmt.run(`Updated body payload updated_token_${i}`, `m-${i}`)
      }
    })
    const legacyUpdateMs = performance.now() - legacyUpdateStart

    const legacyDeleteStmt = legacyDb.raw.prepare('DELETE FROM messages WHERE id = ?;')
    const legacyDeleteStart = performance.now()
    legacyDb.withTransactionSync(() => {
      for (let i = 0; i < SAMPLE_OPS; i++) {
        legacyDeleteStmt.run(`m-${i}`)
      }
    })
    const legacyDeleteMs = performance.now() - legacyDeleteStart
    legacyDb.close()

    // 2. Migrated v7 rowid-indexed triggers via real openMobileDb()
    const { db: indexedDb } = await loadFreshMobileDb()
    seedBulkMessages(indexedDb)

    const indexedUpdateStmt = indexedDb.raw.prepare(
      'UPDATE messages SET body_text = ? WHERE id = ?;'
    )
    const indexedUpdateStart = performance.now()
    indexedDb.withTransactionSync(() => {
      for (let i = 0; i < SAMPLE_OPS; i++) {
        indexedUpdateStmt.run(`Updated body payload updated_token_${i}`, `m-${i}`)
      }
    })
    const indexedUpdateMs = performance.now() - indexedUpdateStart

    const indexedDeleteStmt = indexedDb.raw.prepare('DELETE FROM messages WHERE id = ?;')
    const indexedDeleteStart = performance.now()
    indexedDb.withTransactionSync(() => {
      for (let i = 0; i < SAMPLE_OPS; i++) {
        indexedDeleteStmt.run(`m-${i}`)
      }
    })
    const indexedDeleteMs = performance.now() - indexedDeleteStart

    expect(countRows(indexedDb, 'messages')).toBe(MESSAGE_COUNT - SAMPLE_OPS)
    expect(countRows(indexedDb, 'messages_fts')).toBe(MESSAGE_COUNT - SAMPLE_OPS)
    expect(countRows(indexedDb, 'messages_fts_rowids')).toBe(MESSAGE_COUNT - SAMPLE_OPS)

    // Rowid lookups eliminate O(N) full scans per write, yielding a large speedup on 2,000 rows
    expect(indexedUpdateMs).toBeLessThan(legacyUpdateMs / 2)
    expect(indexedDeleteMs).toBeLessThan(legacyDeleteMs / 3)
  })
})
