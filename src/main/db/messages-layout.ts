import { DatabaseSync } from 'node:sqlite'

/**
 * Current layout version of the `messages` / `message_bodies` tables.
 * - v1: inline large columns placed last in `messages`.
 * - v2: `calendar_invite_json`, `body_text`, and `body_html` split into companion `message_bodies`
 *   so `messages` holds compact metadata only (eliminating inline-body write amplification under
 *   `PRAGMA secure_delete = ON` and leaf-page scatter).
 */
export const MESSAGES_LAYOUT_VERSION = 2

/**
 * Metadata-only columns of the `messages` table.
 *
 * Message bodies and calendar invites live in the companion `message_bodies` table (1:1 via
 * `message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE`) so updates to flags,
 * folders, labels, or sender verdicts only rewrite small metadata rows instead of overflowing
 * body chains. Add any new message metadata column here.
 */
const SMALL_COLUMNS: [name: string, definition: string][] = [
  ['id', 'TEXT PRIMARY KEY'],
  ['account_id', 'TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE'],
  ['thread_id', 'TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE'],
  ['remote_id', 'TEXT NOT NULL'],
  ['message_id_header', 'TEXT'],
  ['from_json', 'TEXT NOT NULL'],
  ['to_json', "TEXT DEFAULT '[]'"],
  ['cc_json', "TEXT DEFAULT '[]'"],
  ['bcc_json', "TEXT DEFAULT '[]'"],
  ['subject', 'TEXT NOT NULL'],
  ['snippet', "TEXT DEFAULT ''"],
  ['date', 'INTEGER NOT NULL'],
  ['is_read', 'INTEGER DEFAULT 0'],
  ['is_starred', 'INTEGER DEFAULT 0'],
  ['is_draft', 'INTEGER DEFAULT 0'],
  ['is_sent', 'INTEGER DEFAULT 0'],
  ['folder_role', "TEXT DEFAULT 'inbox'"],
  ['folder_name', "TEXT DEFAULT 'Inbox'"],
  ['labels_json', "TEXT DEFAULT '[]'"],
  ['category', "TEXT DEFAULT 'people'"],
  ['has_attachments', 'INTEGER DEFAULT 0'],
  ['sign_in_code', 'TEXT'],
  ['trackers_blocked', 'INTEGER DEFAULT 0'],
  ['scam_warning', 'TEXT'],
  ['unsubscribe_url', 'TEXT'],
  ['unsubscribe_mailto', 'TEXT'],
  ['sender_verified', 'INTEGER DEFAULT 0']
]

/** Large payload columns split out of `messages` into the companion `message_bodies` table. */
const BODY_COLUMNS: [name: string, definition: string][] = [
  ['calendar_invite_json', 'TEXT'],
  ['body_text', "TEXT DEFAULT ''"],
  ['body_html', "TEXT DEFAULT ''"]
]

const MESSAGE_BODIES_COLUMNS: [name: string, definition: string][] = [
  ['message_id', 'TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE'],
  ...BODY_COLUMNS
]

const BODY_NAMES = new Set(BODY_COLUMNS.map(([name]) => name))
const COPY_BATCH_ROWS = 200

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function createTableSql(table: string, columns: [string, string][], ifNotExists: boolean): string {
  const body = columns.map(([name, def]) => `  ${quoteIdent(name)} ${def}`).join(',\n')
  return `CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${quoteIdent(table)} (\n${body}\n)`
}

/** The statement that creates the compact metadata-only `messages` table in a new database. */
export const CREATE_MESSAGES_TABLE_SQL = createTableSql('messages', SMALL_COLUMNS, true)

/** The statement that creates the companion `message_bodies` table in a new database. */
export const CREATE_MESSAGE_BODIES_TABLE_SQL = createTableSql('message_bodies', MESSAGE_BODIES_COLUMNS, true)

/** Received mail that no stored verdict covers. Shared, because SQLite uses a partial index only for its own words. */
export const UNJUDGED_SENDER_SQL = 'is_sent = 0 AND is_draft = 0 AND (sender_verified IS NULL OR sender_verified NOT IN (2, 3))'

/** Received non-trash/junk mail carrying an unsubscribe link or mailto. Shared so SQLite matches the partial index. */
export const UNSUBSCRIBE_MESSAGE_SQL =
  "COALESCE(unsubscribe_url, unsubscribe_mailto) IS NOT NULL AND is_sent = 0 AND folder_role NOT IN ('trash', 'junk')"

/** Messages carrying at least one Bcc recipient. Shared so SQLite matches the partial index. */
export const NONEMPTY_BCC_SQL = "bcc_json IS NOT NULL AND bcc_json != '' AND bcc_json != '[]'"

/**
 * Indexes for reads that every background sync or autopilot pass makes. Without them each of those reads fetches
 * every row of an account (or all sent mail) from all over the file, on the main thread.
 */
const SYNC_INDEXES: [name: string, definition: string][] = [
  ['idx_messages_unjudged_sender', `messages(account_id, date DESC) WHERE ${UNJUDGED_SENDER_SQL}`],
  ['idx_messages_with_files', 'messages(account_id, id, remote_id) WHERE has_attachments = 1'],
  // folder_role leads although it is always 'sent': without it SQLite prefers idx_messages_sent_folder and sorts
  ['idx_messages_sent_date', "messages(folder_role, date DESC) WHERE is_sent = 1 AND folder_role = 'sent'"],
  ['idx_messages_sent_account_date', 'messages(is_sent, is_draft, account_id, date) WHERE is_sent = 1 AND is_draft = 0'],
  [
    'idx_messages_unsubscribe_cover',
    `messages(is_sent, account_id, thread_id, date DESC, from_json, is_draft, folder_role, sender_verified, unsubscribe_url, unsubscribe_mailto) WHERE ${UNSUBSCRIBE_MESSAGE_SQL}`
  ],
  ['idx_messages_nonempty_bcc', `messages(account_id, thread_id) WHERE ${NONEMPTY_BCC_SQL}`],
  // Covers date-window analytics and daily volume queries without reading message rows
  ['idx_messages_date_cover', 'messages(date, account_id, folder_role, is_sent, is_read, thread_id)'],
  // Covers thread->message id lookups for newest-first common-word FTS search
  ['idx_messages_thread_id_id', 'messages(thread_id, id)']
]

function missingSyncIndexes(db: DatabaseSync): [name: string, definition: string][] {
  if (messagesColumns(db).length === 0) return []
  const present = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((r) => r.name)
  )
  return SYNC_INDEXES.filter(([name]) => !present.has(name))
}

/** Builds the sync indexes that are not there yet, each on its own, so an interrupted build goes on where it stopped. */
export function createSyncIndexes(db: DatabaseSync, onProgress?: (fraction: number) => void): boolean {
  const missing = missingSyncIndexes(db)
  missing.forEach(([name, definition], i) => {
    db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${definition}`)
    onProgress?.((i + 1) / missing.length)
  })
  return missing.length > 0
}

interface ColumnInfo {
  name: string
  type: string
  notnull: number
  dflt_value: string | null
}

interface ForeignKeyInfo {
  table: string
  from: string
  to: string
  on_delete: string
}

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table))
}

function tableColumns(db: DatabaseSync, table: string): ColumnInfo[] {
  return db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all() as unknown as ColumnInfo[]
}

function messagesColumns(db: DatabaseSync): ColumnInfo[] {
  return tableColumns(db, 'messages')
}

function messageBodiesSchemaIsCurrent(db: DatabaseSync): boolean {
  const cols = new Set(tableColumns(db, 'message_bodies').map((c) => c.name))
  if (cols.size === 0) return false
  if (!cols.has('message_id') || !BODY_COLUMNS.every(([name]) => cols.has(name))) return false
  const fks = db.prepare('PRAGMA foreign_key_list(message_bodies)').all() as unknown as ForeignKeyInfo[]
  return fks.some(
    (fk) =>
      fk.table === 'messages' &&
      fk.from === 'message_id' &&
      fk.to === 'id' &&
      String(fk.on_delete).toUpperCase() === 'CASCADE'
  )
}

/** True when the companion `message_bodies` table exists in `db`. */
export function hasMessageBodiesTable(db: DatabaseSync): boolean {
  return tableExists(db, 'message_bodies')
}

/**
 * True when `message_bodies` exists AND `messages` no longer holds inline body columns.
 * Used by read-only connections (such as the MCP server) to fall back gracefully on unmigrated DBs.
 */
export function hasSplitMessageBodies(db: DatabaseSync): boolean {
  if (!tableExists(db, 'message_bodies')) return false
  return !messagesColumns(db).some((c) => BODY_NAMES.has(c.name))
}

/**
 * True when `messages` does not exist yet, or when `messages` contains all expected metadata columns
 * with no inline body columns and `message_bodies` exists with its expected schema and `ON DELETE CASCADE` FK.
 */
export function messagesLayoutIsCurrent(db: DatabaseSync): boolean {
  const columns = messagesColumns(db).map((c) => c.name)
  if (columns.length === 0) return true
  const present = new Set(columns)
  if (BODY_COLUMNS.some(([name]) => present.has(name))) return false
  if (!SMALL_COLUMNS.every(([name]) => present.has(name))) return false
  return messageBodiesSchemaIsCurrent(db)
}

/**
 * Migrates `messages` to the split metadata + `message_bodies` layout in one atomic transaction:
 * an interruption or failure rolls back cleanly and leaves the database exactly as it was.
 * Rows keep their `rowid`, indexes are recreated from their stored definitions, any unknown
 * columns are carried over on `messages`, and foreign keys are verified before commit.
 *
 * Returns false when the layout was already current.
 */
export function relayoutMessagesTable(db: DatabaseSync, onProgress?: (fraction: number) => void): boolean {
  if (messagesLayoutIsCurrent(db)) return false

  const existing = messagesColumns(db)
  if (existing.length === 0) return false
  const existingNames = new Set(existing.map((c) => c.name))
  const hasInlineBodies = BODY_COLUMNS.some(([name]) => existingNames.has(name))
  const hasBodiesTable = tableExists(db, 'message_bodies')
  const bodiesSchemaCurrent = hasBodiesTable && messageBodiesSchemaIsCurrent(db)
  const needsMessagesRewrite = hasInlineBodies || !SMALL_COLUMNS.every(([name]) => existingNames.has(name))

  const known = new Set([...SMALL_COLUMNS, ...BODY_COLUMNS].map(([name]) => name))
  const unknown: [string, string][] = existing
    .filter((c) => !known.has(c.name))
    .map((c) => [
      c.name,
      `${c.type}${c.notnull ? ' NOT NULL' : ''}${c.dflt_value !== null ? ` DEFAULT ${c.dflt_value}` : ''}`
    ])
  const targetSmall = [...SMALL_COLUMNS, ...unknown]
  const copiedSmall = targetSmall
    .map(([name]) => name)
    .filter((name) => existingNames.has(name))
    .map(quoteIdent)
    .join(', ')

  const indexSql = (
    db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages' AND sql IS NOT NULL")
      .all() as { sql: string }[]
  ).map((r) => r.sql)

  // Dropping the old table must not cascade into attachments or message_bodies, which reference messages(id).
  // The pragma has no effect inside a transaction, so it is switched before BEGIN.
  const foreignKeysWereOn = (db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys === 1
  db.exec('PRAGMA foreign_keys = OFF')
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      if (hasInlineBodies) {
        db.exec('DROP TABLE IF EXISTS messages_relayout')
        db.exec('DROP TABLE IF EXISTS message_bodies_relayout')
        db.exec(createTableSql('messages_relayout', targetSmall, false))
        db.exec(createTableSql('message_bodies_relayout', MESSAGE_BODIES_COLUMNS, false))

        const total = Number((db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c)
        // If `message_bodies` already exists alongside inline columns (e.g. after a downgrade to an older build
        // that re-added empty inline columns and then upgrading back), preserve any non-empty stored bodies from
        // `message_bodies` while preferring newly written non-empty inline values.
        const existingBodyCols = hasBodiesTable
          ? new Set(tableColumns(db, 'message_bodies').map((c) => c.name))
          : new Set<string>()
        const canMergeExistingBodies = hasBodiesTable && existingBodyCols.has('message_id')

        const calExpr = canMergeExistingBodies
          ? existingNames.has('calendar_invite_json') && existingBodyCols.has('calendar_invite_json')
            ? `COALESCE(NULLIF(m.${quoteIdent('calendar_invite_json')}, ''), mb.${quoteIdent('calendar_invite_json')})`
            : existingBodyCols.has('calendar_invite_json')
              ? `mb.${quoteIdent('calendar_invite_json')}`
              : existingNames.has('calendar_invite_json')
                ? `m.${quoteIdent('calendar_invite_json')}`
                : 'NULL'
          : existingNames.has('calendar_invite_json')
            ? `m.${quoteIdent('calendar_invite_json')}`
            : 'NULL'
        const textExpr = canMergeExistingBodies
          ? existingNames.has('body_text') && existingBodyCols.has('body_text')
            ? `COALESCE(NULLIF(m.${quoteIdent('body_text')}, ''), mb.${quoteIdent('body_text')}, '')`
            : existingBodyCols.has('body_text')
              ? `COALESCE(mb.${quoteIdent('body_text')}, '')`
              : existingNames.has('body_text')
                ? `COALESCE(m.${quoteIdent('body_text')}, '')`
                : "''"
          : existingNames.has('body_text')
            ? `m.${quoteIdent('body_text')}`
            : "''"
        const htmlExpr = canMergeExistingBodies
          ? existingNames.has('body_html') && existingBodyCols.has('body_html')
            ? `COALESCE(NULLIF(m.${quoteIdent('body_html')}, ''), mb.${quoteIdent('body_html')}, '')`
            : existingBodyCols.has('body_html')
              ? `COALESCE(mb.${quoteIdent('body_html')}, '')`
              : existingNames.has('body_html')
                ? `COALESCE(m.${quoteIdent('body_html')}, '')`
                : "''"
          : existingNames.has('body_html')
            ? `m.${quoteIdent('body_html')}`
            : "''"

        const copySmallBatch = db.prepare(
          `INSERT INTO messages_relayout (rowid, ${copiedSmall})
           SELECT rowid, ${copiedSmall} FROM messages WHERE rowid > ? ORDER BY rowid LIMIT ${COPY_BATCH_ROWS}`
        )
        const copyBodiesBatch = db.prepare(
          canMergeExistingBodies
            ? `INSERT INTO message_bodies_relayout (message_id, calendar_invite_json, body_text, body_html)
               SELECT m.id, ${calExpr}, ${textExpr}, ${htmlExpr}
               FROM messages m
               LEFT JOIN message_bodies mb ON mb.message_id = m.id
               WHERE m.rowid > ? AND m.rowid <= ? ORDER BY m.rowid`
            : `INSERT INTO message_bodies_relayout (message_id, calendar_invite_json, body_text, body_html)
               SELECT m.id, ${calExpr}, ${textExpr}, ${htmlExpr}
               FROM messages m WHERE m.rowid > ? AND m.rowid <= ? ORDER BY m.rowid`
        )
        const lastCopied = db.prepare('SELECT MAX(rowid) AS r FROM messages_relayout')
        let after = -Number.MAX_SAFE_INTEGER
        let done = 0
        for (;;) {
          const prevAfter = after
          const changes = Number(copySmallBatch.run(prevAfter).changes)
          if (changes === 0) break
          after = Number((lastCopied.get() as { r: number | bigint }).r)
          copyBodiesBatch.run(prevAfter, after)
          done += changes
          // The copy is most of the work; the last tenth is the drop and the indexes
          onProgress?.(total > 0 ? Math.min(0.9, (done / total) * 0.9) : 0.9)
        }

        db.exec('DROP TABLE messages')
        db.exec('DROP TABLE IF EXISTS message_bodies')
        db.exec('ALTER TABLE messages_relayout RENAME TO messages')
        db.exec('ALTER TABLE message_bodies_relayout RENAME TO message_bodies')
        for (const sql of indexSql) db.exec(sql)

        const msgCount = Number((db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c)
        const bodyCount = Number((db.prepare('SELECT COUNT(*) AS c FROM message_bodies').get() as { c: number }).c)
        if (msgCount !== bodyCount) {
          throw new Error(`message_bodies row count mismatch during migration (${bodyCount} vs ${msgCount})`)
        }
      } else {
        if (needsMessagesRewrite) {
          db.exec('DROP TABLE IF EXISTS messages_relayout')
          db.exec(createTableSql('messages_relayout', targetSmall, false))

          const total = Number((db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c)
          const copyBatch = db.prepare(
            `INSERT INTO messages_relayout (rowid, ${copiedSmall})
             SELECT rowid, ${copiedSmall} FROM messages WHERE rowid > ? ORDER BY rowid LIMIT ${COPY_BATCH_ROWS}`
          )
          const lastCopied = db.prepare('SELECT MAX(rowid) AS r FROM messages_relayout')
          let after = -Number.MAX_SAFE_INTEGER
          let done = 0
          for (;;) {
            const changes = Number(copyBatch.run(after).changes)
            if (changes === 0) break
            done += changes
            after = Number((lastCopied.get() as { r: number | bigint }).r)
            onProgress?.(total > 0 ? Math.min(0.9, (done / total) * 0.9) : 0.9)
          }

          db.exec('DROP TABLE messages')
          db.exec('ALTER TABLE messages_relayout RENAME TO messages')
          for (const sql of indexSql) db.exec(sql)
        }

        if (!hasBodiesTable) {
          db.exec(CREATE_MESSAGE_BODIES_TABLE_SQL)
          db.exec(
            "INSERT OR IGNORE INTO message_bodies (message_id, calendar_invite_json, body_text, body_html) SELECT id, NULL, '', '' FROM messages"
          )
        } else if (!bodiesSchemaCurrent) {
          const existingBodyCols = new Set(tableColumns(db, 'message_bodies').map((c) => c.name))
          const calExpr = existingBodyCols.has('calendar_invite_json') ? quoteIdent('calendar_invite_json') : 'NULL'
          const textExpr = existingBodyCols.has('body_text') ? quoteIdent('body_text') : "''"
          const htmlExpr = existingBodyCols.has('body_html') ? quoteIdent('body_html') : "''"
          db.exec('DROP TABLE IF EXISTS message_bodies_relayout')
          db.exec(createTableSql('message_bodies_relayout', MESSAGE_BODIES_COLUMNS, false))
          if (existingBodyCols.has('message_id')) {
            db.exec(
              `INSERT INTO message_bodies_relayout (message_id, calendar_invite_json, body_text, body_html)
               SELECT message_id, ${calExpr}, ${textExpr}, ${htmlExpr} FROM message_bodies`
            )
          }
          db.exec('DROP TABLE message_bodies')
          db.exec('ALTER TABLE message_bodies_relayout RENAME TO message_bodies')
          db.exec(
            "INSERT OR IGNORE INTO message_bodies (message_id, calendar_invite_json, body_text, body_html) SELECT id, NULL, '', '' FROM messages"
          )
        }
      }

      if (tableExists(db, 'attachments')) {
        const brokenAttachments = db.prepare('PRAGMA foreign_key_check(attachments)').all()
        if (brokenAttachments.length > 0) throw new Error('attachments lost their messages during the table rewrite')
      }
      const brokenBodies = db.prepare('PRAGMA foreign_key_check(message_bodies)').all()
      if (brokenBodies.length > 0) throw new Error('message_bodies lost their messages during the table rewrite')
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  } finally {
    if (foreignKeysWereOn) db.exec('PRAGMA foreign_keys = ON')
  }
  onProgress?.(1)
  return true
}

/** Whether the database file at `dbPath` needs `updateMessagesFile`. A file that cannot be read needs nothing. */
export function messagesFileNeedsUpdate(dbPath: string): boolean {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    return !messagesLayoutIsCurrent(db) || missingSyncIndexes(db).length > 0
  } catch {
    return false
  } finally {
    db?.close()
  }
}

/**
 * Opens the database file on its own connection, rewrites `messages` if its layout is out of date and builds the
 * sync indexes it lacks.
 */
export function updateMessagesFile(dbPath: string, onProgress?: (fraction: number) => void): boolean {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('PRAGMA synchronous = NORMAL;')
    db.exec('PRAGMA cache_size = -64000;')
    db.exec('PRAGMA temp_store = MEMORY;')
    db.exec('PRAGMA busy_timeout = 5000;')
    // The freed pages of the old table are overwritten, as for any deleted mail
    db.exec('PRAGMA secure_delete = ON;')
    const rewritten = relayoutMessagesTable(db, (f) => onProgress?.(f * 0.9))
    const indexed = createSyncIndexes(db, (f) => onProgress?.(rewritten ? 0.9 + f * 0.1 : f))
    if (rewritten && !indexed) onProgress?.(1)
    const changed = rewritten || indexed
    if (changed) db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    return changed
  } finally {
    db.close()
  }
}
