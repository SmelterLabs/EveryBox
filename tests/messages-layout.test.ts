import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { GlassmailDB } from '../src/main/db/database'
import {
  messagesFileNeedsUpdate,
  messagesLayoutIsCurrent,
  relayoutMessagesTable,
  updateMessagesFile
} from '../src/main/db/messages-layout'

const LARGE = ['calendar_invite_json', 'body_text', 'body_html']
const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'everybox-layout-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function openApp(dir: string): void {
  const app = new GlassmailDB(dir)
  ;(app as unknown as { db: DatabaseSync }).db.close()
}

function columnNames(db: DatabaseSync): string[] {
  return (db.prepare('PRAGMA table_info(messages)').all() as { name: string }[]).map((c) => c.name)
}

/** The table as older versions created it: bodies in the middle, one column appended later. */
function createOldLayout(dbPath: string, rows: number, withAppendedColumn = true): void {
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE accounts (id TEXT PRIMARY KEY);
    CREATE TABLE threads (id TEXT PRIMARY KEY);
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      remote_id TEXT NOT NULL,
      message_id_header TEXT,
      from_json TEXT NOT NULL,
      to_json TEXT DEFAULT '[]',
      cc_json TEXT DEFAULT '[]',
      bcc_json TEXT DEFAULT '[]',
      subject TEXT NOT NULL,
      snippet TEXT DEFAULT '',
      body_text TEXT DEFAULT '',
      body_html TEXT DEFAULT '',
      date INTEGER NOT NULL,
      is_read INTEGER DEFAULT 0,
      is_starred INTEGER DEFAULT 0,
      is_draft INTEGER DEFAULT 0,
      is_sent INTEGER DEFAULT 0,
      folder_role TEXT DEFAULT 'inbox',
      folder_name TEXT DEFAULT 'Inbox',
      labels_json TEXT DEFAULT '[]',
      category TEXT DEFAULT 'people',
      has_attachments INTEGER DEFAULT 0,
      sign_in_code TEXT,
      trackers_blocked INTEGER DEFAULT 0,
      scam_warning TEXT,
      unsubscribe_url TEXT,
      unsubscribe_mailto TEXT,
      calendar_invite_json TEXT
    );
    CREATE INDEX idx_messages_thread_date ON messages(thread_id, date ASC);
    CREATE INDEX idx_messages_account_remote ON messages(account_id, remote_id);
    CREATE TABLE attachments (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      filename TEXT NOT NULL
    );
    INSERT INTO accounts (id) VALUES ('acc');
  `)
  if (withAppendedColumn) db.exec('ALTER TABLE messages ADD COLUMN sender_verified INTEGER DEFAULT 0')
  const insertThread = db.prepare('INSERT INTO threads (id) VALUES (?)')
  const insertMessage = db.prepare(
    `INSERT INTO messages (id, account_id, thread_id, remote_id, from_json, subject, body_text, body_html, date, is_sent, folder_role, calendar_invite_json)
     VALUES (?, 'acc', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  const insertAttachment = db.prepare('INSERT INTO attachments (id, message_id, filename) VALUES (?, ?, ?)')
  db.exec('BEGIN')
  for (let i = 0; i < rows; i++) {
    insertThread.run(`t${i}`)
    insertMessage.run(
      `m${i}`,
      `t${i}`,
      `r${i}`,
      JSON.stringify({ name: `Sender ${i}`, email: `sender${i}@example.com` }),
      `Subject ${i}`,
      `text ${i} `.repeat(400),
      `<p>${`html ${i} `.repeat(4000)}</p>`,
      1_700_000_000_000 + i,
      i % 2,
      i % 3 === 0 ? 'archive' : 'inbox',
      i % 5 === 0 ? `{"uid":"invite-${i}"}` : null
    )
    insertAttachment.run(`a${i}`, `m${i}`, `file-${i}.pdf`)
  }
  db.exec('COMMIT')
  db.close()
}

describe('messages table layout', () => {
  it('a new database stores every small column ahead of the bodies', () => {
    const dir = tempDir()
    openApp(dir)
    const db = new DatabaseSync(join(dir, 'glassmail.sqlite'), { readOnly: true })
    const names = columnNames(db)
    expect(names.slice(-LARGE.length)).toEqual(LARGE)
    expect(messagesLayoutIsCurrent(db)).toBe(true)
    db.close()
    expect(messagesFileNeedsUpdate(join(dir, 'glassmail.sqlite'))).toBe(false)
  })

  it('reports an old layout and leaves a missing file alone', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'glassmail.sqlite')
    expect(messagesFileNeedsUpdate(dbPath)).toBe(false)
    createOldLayout(dbPath, 3)
    expect(messagesFileNeedsUpdate(dbPath)).toBe(true)
  })

  it('rewrites an old table without losing rows, attachments, indexes or row ids', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'glassmail.sqlite')
    createOldLayout(dbPath, 450)

    const before = new DatabaseSync(dbPath, { readOnly: true })
    const rowsBefore = before
      .prepare('SELECT rowid AS rid, id, thread_id, subject, body_text, body_html, date, is_sent, folder_role, calendar_invite_json, sender_verified FROM messages ORDER BY id')
      .all()
    before.close()

    const seen: number[] = []
    expect(updateMessagesFile(dbPath, (f) => seen.push(f))).toBe(true)
    expect(seen.length).toBeGreaterThan(2)
    expect(seen[seen.length - 1]).toBe(1)
    expect([...seen].sort((a, b) => a - b)).toEqual(seen)

    const db = new DatabaseSync(dbPath)
    expect(columnNames(db).slice(-LARGE.length)).toEqual(LARGE)
    expect(messagesLayoutIsCurrent(db)).toBe(true)
    const rowsAfter = db
      .prepare('SELECT rowid AS rid, id, thread_id, subject, body_text, body_html, date, is_sent, folder_role, calendar_invite_json, sender_verified FROM messages ORDER BY id')
      .all()
    expect(rowsAfter).toEqual(rowsBefore)
    expect((db.prepare('SELECT COUNT(*) AS c FROM attachments').get() as { c: number }).c).toBe(450)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    const indexes = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages' AND sql IS NOT NULL").all() as {
        name: string
      }[]
    ).map((r) => r.name)
    expect(indexes.sort()).toEqual([
      'idx_messages_account_remote',
      'idx_messages_date_cover',
      'idx_messages_nonempty_bcc',
      'idx_messages_sent_account_date',
      'idx_messages_sent_date',
      'idx_messages_thread_date',
      'idx_messages_thread_id_id',
      'idx_messages_unjudged_sender',
      'idx_messages_unsubscribe_cover',
      'idx_messages_with_files'
    ])
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'messages_relayout'").all()).toEqual([])
    // Deleting a message still removes its attachments
    db.exec('PRAGMA foreign_keys = ON')
    db.prepare("DELETE FROM messages WHERE id = 'm7'").run()
    expect(db.prepare("SELECT 1 FROM attachments WHERE message_id = 'm7'").all()).toEqual([])
    expect(relayoutMessagesTable(db)).toBe(false)
    db.close()
    // Writes a whole mailbox: on a busy disk that waits far longer than it works
  }, 120_000)

  it('adds a column the old table never had', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'glassmail.sqlite')
    createOldLayout(dbPath, 5, false)
    expect(updateMessagesFile(dbPath)).toBe(true)
    const db = new DatabaseSync(dbPath, { readOnly: true })
    expect(columnNames(db)).toContain('sender_verified')
    expect(db.prepare('SELECT sender_verified AS v FROM messages LIMIT 1').get()).toEqual({ v: 0 })
    db.close()
  })

  it('keeps a column it does not know, ahead of the bodies', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'glassmail.sqlite')
    createOldLayout(dbPath, 5)
    const setup = new DatabaseSync(dbPath)
    setup.exec("ALTER TABLE messages ADD COLUMN from_a_later_version TEXT DEFAULT 'kept'")
    setup.exec("UPDATE messages SET from_a_later_version = 'changed' WHERE id = 'm2'")
    setup.close()
    expect(updateMessagesFile(dbPath)).toBe(true)
    const db = new DatabaseSync(dbPath, { readOnly: true })
    const names = columnNames(db)
    expect(names.slice(-LARGE.length)).toEqual(LARGE)
    expect(names).toContain('from_a_later_version')
    expect(db.prepare("SELECT from_a_later_version AS v FROM messages WHERE id = 'm2'").get()).toEqual({ v: 'changed' })
    expect(db.prepare("SELECT from_a_later_version AS v FROM messages WHERE id = 'm3'").get()).toEqual({ v: 'kept' })
    db.close()
  })

  it('opening an old database with the app brings it to the current layout', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'glassmail.sqlite')
    createOldLayout(dbPath, 20)
    // The helper's other tables are cut-down stand-ins; the app creates its own
    const pre = new DatabaseSync(dbPath)
    pre.exec('PRAGMA foreign_keys = OFF')
    pre.exec('DROP TABLE attachments; DROP TABLE threads; DROP TABLE accounts;')
    pre.close()
    openApp(dir)
    const db = new DatabaseSync(dbPath, { readOnly: true })
    expect(messagesLayoutIsCurrent(db)).toBe(true)
    expect((db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c).toBe(20)
    db.close()
  })
})
