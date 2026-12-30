import { DatabaseSync } from 'node:sqlite'

/**
 * The layout of the `messages` table.
 *
 * SQLite stores a row's columns in declaration order, and a value that does not fit in the row's
 * page continues in a chain of overflow pages. To read a column, SQLite has to walk every page
 * that comes before it. A message body is tens of kilobytes to megabytes, so any column declared
 * after the bodies costs a read of the whole body: listing a folder by date then reads every body
 * in that folder. The large columns are therefore declared last, and a new column is added to
 * `SMALL_COLUMNS`, never appended with ALTER TABLE.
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

/** Columns that can hold a whole email or invite. They are always the last columns of the table. */
const LARGE_COLUMNS: [name: string, definition: string][] = [
  ['calendar_invite_json', 'TEXT'],
  ['body_text', "TEXT DEFAULT ''"],
  ['body_html', "TEXT DEFAULT ''"]
]

const LARGE_NAMES = new Set(LARGE_COLUMNS.map(([name]) => name))
const COPY_BATCH_ROWS = 200

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function createTableSql(table: string, columns: [string, string][], ifNotExists: boolean): string {
  const body = columns.map(([name, def]) => `  ${quoteIdent(name)} ${def}`).join(',\n')
  return `CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${quoteIdent(table)} (\n${body}\n)`
}

/** The statement that creates `messages` in a new database. */
export const CREATE_MESSAGES_TABLE_SQL = createTableSql('messages', [...SMALL_COLUMNS, ...LARGE_COLUMNS], true)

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

function messagesColumns(db: DatabaseSync): ColumnInfo[] {
  return db.prepare('PRAGMA table_info(messages)').all() as unknown as ColumnInfo[]
}

/**
 * True when no small column is stored after a large one (or the table does not exist yet), and
 * every column the app expects is present.
 */
export function messagesLayoutIsCurrent(db: DatabaseSync): boolean {
  const columns = messagesColumns(db).map((c) => c.name)
  if (columns.length === 0) return true
  const firstLarge = columns.findIndex((name) => LARGE_NAMES.has(name))
  if (firstLarge !== -1 && columns.slice(firstLarge).some((name) => !LARGE_NAMES.has(name))) return false
  const present = new Set(columns)
  return [...SMALL_COLUMNS, ...LARGE_COLUMNS].every(([name]) => present.has(name))
}

/**
 * Rewrites `messages` with the large columns last, in one transaction: an interruption or a
 * failure leaves the table exactly as it was. Rows keep their rowid, indexes are recreated from
 * their stored definitions, and a column this version does not know is carried over.
 *
 * Returns false when the layout was already current.
 */
export function relayoutMessagesTable(db: DatabaseSync, onProgress?: (fraction: number) => void): boolean {
  if (messagesLayoutIsCurrent(db)) return false

  const existing = messagesColumns(db)
  const known = new Set([...SMALL_COLUMNS, ...LARGE_COLUMNS].map(([name]) => name))
  const unknown: [string, string][] = existing
    .filter((c) => !known.has(c.name))
    .map((c) => [
      c.name,
      `${c.type}${c.notnull ? ' NOT NULL' : ''}${c.dflt_value !== null ? ` DEFAULT ${c.dflt_value}` : ''}`
    ])
  const target = [...SMALL_COLUMNS, ...unknown, ...LARGE_COLUMNS]
  const existingNames = new Set(existing.map((c) => c.name))
  const copied = target
    .map(([name]) => name)
    .filter((name) => existingNames.has(name))
    .map(quoteIdent)
    .join(', ')

  const indexSql = (
    db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages' AND sql IS NOT NULL")
      .all() as { sql: string }[]
  ).map((r) => r.sql)

  // Dropping the old table must not cascade into attachments, which reference messages(id).
  // The pragma has no effect inside a transaction, so it is switched before BEGIN.
  const foreignKeysWereOn = (db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys === 1
  db.exec('PRAGMA foreign_keys = OFF')
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec('DROP TABLE IF EXISTS messages_relayout')
      db.exec(createTableSql('messages_relayout', target, false))

      const total = Number((db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c)
      const copyBatch = db.prepare(
        `INSERT INTO messages_relayout (rowid, ${copied})
         SELECT rowid, ${copied} FROM messages WHERE rowid > ? ORDER BY rowid LIMIT ${COPY_BATCH_ROWS}`
      )
      const lastCopied = db.prepare('SELECT MAX(rowid) AS r FROM messages_relayout')
      let after = -Number.MAX_SAFE_INTEGER
      let done = 0
      for (;;) {
        const changes = Number(copyBatch.run(after).changes)
        if (changes === 0) break
        done += changes
        after = Number((lastCopied.get() as { r: number | bigint }).r)
        // The copy is most of the work; the last tenth is the drop and the indexes
        onProgress?.(total > 0 ? Math.min(0.9, (done / total) * 0.9) : 0.9)
      }

      db.exec('DROP TABLE messages')
      db.exec('ALTER TABLE messages_relayout RENAME TO messages')
      for (const sql of indexSql) db.exec(sql)

      const broken = db.prepare('PRAGMA foreign_key_check(attachments)').all()
      if (broken.length > 0) throw new Error('attachments lost their messages during the table rewrite')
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
