import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { GlassmailDB } from '../src/main/db/database'
import {
  hasMessageBodiesTable,
  hasSplitMessageBodies,
  MESSAGES_LAYOUT_VERSION,
  messagesFileNeedsUpdate,
  messagesLayoutIsCurrent,
  relayoutMessagesTable,
  updateMessagesFile
} from '../src/main/db/messages-layout'
import { runMessagesUpdateInWorker } from '../src/main/db/messages-layout-runner'
import { handleToolCall } from '../src/main/mcp/tools'
import type { Account, CalendarInvite, Message } from '../src/shared/types'

const BODY_COLS = ['calendar_invite_json', 'body_text', 'body_html']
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
  app.close()
}

function columnNames(db: DatabaseSync, table = 'messages'): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)
}

/**
 * Creates a legacy inline-body database (either v0 with bodies in the middle, or v1 with bodies
 * trailing at the end of `messages`, plus optional FTS5 rows and attachments).
 */
function createOldLayout(
  dbPath: string,
  rows: number,
  opts: { withAppendedColumn?: boolean; variant?: 'v0-middle' | 'v1-trailing'; withFts?: boolean } = {}
): void {
  const withAppendedColumn = opts.withAppendedColumn ?? true
  const variant = opts.variant ?? 'v0-middle'
  const withFts = opts.withFts ?? false
  const db = new DatabaseSync(dbPath)
  const messagesDdl =
    variant === 'v1-trailing'
      ? `CREATE TABLE messages (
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
          sender_verified INTEGER DEFAULT 0,
          calendar_invite_json TEXT,
          body_text TEXT DEFAULT '',
          body_html TEXT DEFAULT ''
        );`
      : `CREATE TABLE messages (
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
        );`
  db.exec(`
    CREATE TABLE accounts (id TEXT PRIMARY KEY);
    CREATE TABLE threads (id TEXT PRIMARY KEY);
    ${messagesDdl}
    CREATE INDEX idx_messages_thread_date ON messages(thread_id, date ASC);
    CREATE INDEX idx_messages_account_remote ON messages(account_id, remote_id);
    CREATE TABLE attachments (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      filename TEXT NOT NULL
    );
    INSERT INTO accounts (id) VALUES ('acc');
  `)
  if (variant === 'v0-middle' && withAppendedColumn) {
    db.exec('ALTER TABLE messages ADD COLUMN sender_verified INTEGER DEFAULT 0')
  }
  if (withFts) {
    db.exec(`
      CREATE VIRTUAL TABLE messages_fts USING fts5(
        message_id UNINDEXED,
        thread_id UNINDEXED,
        account_id UNINDEXED,
        subject,
        sender,
        recipients,
        body_text
      );
      CREATE TABLE messages_fts_rowids (
        message_id TEXT PRIMARY KEY,
        fts_rowid INTEGER NOT NULL
      );
    `)
  }
  const insertThread = db.prepare('INSERT INTO threads (id) VALUES (?)')
  const insertMessage = db.prepare(
    `INSERT INTO messages (id, account_id, thread_id, remote_id, from_json, subject, body_text, body_html, date, is_sent, folder_role, calendar_invite_json)
     VALUES (?, 'acc', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  const insertAttachment = db.prepare('INSERT INTO attachments (id, message_id, filename) VALUES (?, ?, ?)')
  const insertFts = withFts
    ? db.prepare(
        'INSERT INTO messages_fts (message_id, thread_id, account_id, subject, sender, recipients, body_text) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
    : null
  const insertFtsRowid = withFts
    ? db.prepare('INSERT INTO messages_fts_rowids (message_id, fts_rowid) VALUES (?, ?)')
    : null

  db.exec('BEGIN')
  for (let i = 0; i < rows; i++) {
    const bodyText = `text ${i} uniqueToken${i} `.repeat(40)
    const bodyHtml = `<p>${`html ${i} `.repeat(400)}</p>`
    insertThread.run(`t${i}`)
    insertMessage.run(
      `m${i}`,
      `t${i}`,
      `r${i}`,
      JSON.stringify({ name: `Sender ${i}`, email: `sender${i}@example.com` }),
      `Subject ${i}`,
      bodyText,
      bodyHtml,
      1_700_000_000_000 + i,
      i % 2,
      i % 3 === 0 ? 'archive' : 'inbox',
      i % 5 === 0 ? `{"uid":"invite-${i}","summary":"Sync ${i}","startIso":"2026-05-01T10:00:00Z","endIso":"2026-05-01T11:00:00Z"}` : null
    )
    insertAttachment.run(`a${i}`, `m${i}`, `file-${i}.pdf`)
    if (insertFts && insertFtsRowid) {
      const info = insertFts.run(`m${i}`, `t${i}`, 'acc', `Subject ${i}`, `Sender ${i} sender${i}@example.com`, '', bodyText)
      insertFtsRowid.run(`m${i}`, info.lastInsertRowid)
    }
  }
  db.exec('COMMIT')
  db.close()
}

/** Creates a complete legacy inline-body app database (every table GlassmailDB expects) for read-only MCP tests. */
function createFullLegacyAppDb(dir: string): { threadId: string; messageId: string; bodyToken: string } {
  // Bootstrap all non-message tables via GlassmailDB, then swap `messages` back to a legacy inline schema
  const bootstrap = new GlassmailDB(dir)
  bootstrap.upsertAccount({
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
  const settings = bootstrap.getSettings()
  bootstrap.saveSettings({
    ...settings,
    mcp: {
      ...settings.mcp,
      enabled: true,
      hiddenAccountIds: [],
      hiddenFolders: ['junk', 'trash', 'drafts'],
      hiddenSenders: []
    }
  })
  const threadId = 'acc-1|t-legacy'
  const messageId = 'acc-1|m-legacy'
  const bodyToken = 'LegacyBodyPayloadToken9482'
  bootstrap.upsertMessageAndThread(
    {
      id: messageId,
      accountId: 'acc-1',
      threadId,
      remoteId: 'r-legacy',
      messageIdHeader: '<legacy@example.org>',
      from: { name: 'Alex', email: 'alex@partner.example' },
      to: [{ name: 'User', email: 'user@example.org' }],
      cc: [],
      bcc: [],
      subject: 'Legacy schema thread',
      snippet: 'Legacy snippet',
      bodyText: `Hello from legacy DB ${bodyToken}`,
      bodyHtml: `<p>Hello from legacy DB ${bodyToken}</p>`,
      date: Date.now() - 60_000,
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
      calendarInvite: {
        uid: 'legacy-invite-1',
        summary: 'Legacy Planning',
        startIso: '2026-06-01T14:00:00Z',
        endIso: '2026-06-01T15:00:00Z',
        status: 'NEEDS-ACTION'
      } as CalendarInvite
    } as Message,
    't-legacy'
  )
  const raw = bootstrap.db
  const indexSql = (
    raw
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages' AND sql IS NOT NULL")
      .all() as { sql: string }[]
  ).map((r) => r.sql)

  raw.exec('PRAGMA foreign_keys = OFF')
  raw.exec('BEGIN IMMEDIATE')
  raw.exec(`
    CREATE TABLE messages_legacy (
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
      sender_verified INTEGER DEFAULT 0,
      calendar_invite_json TEXT,
      body_text TEXT DEFAULT '',
      body_html TEXT DEFAULT ''
    );
    INSERT INTO messages_legacy (
      id, account_id, thread_id, remote_id, message_id_header,
      from_json, to_json, cc_json, bcc_json, subject, snippet, date,
      is_read, is_starred, is_draft, is_sent, folder_role, folder_name,
      labels_json, category, has_attachments, sign_in_code, trackers_blocked,
      scam_warning, unsubscribe_url, unsubscribe_mailto, sender_verified,
      calendar_invite_json, body_text, body_html
    )
    SELECT
      m.id, m.account_id, m.thread_id, m.remote_id, m.message_id_header,
      m.from_json, m.to_json, m.cc_json, m.bcc_json, m.subject, m.snippet, m.date,
      m.is_read, m.is_starred, m.is_draft, m.is_sent, m.folder_role, m.folder_name,
      m.labels_json, m.category, m.has_attachments, m.sign_in_code, m.trackers_blocked,
      m.scam_warning, m.unsubscribe_url, m.unsubscribe_mailto, m.sender_verified,
      mb.calendar_invite_json, mb.body_text, mb.body_html
    FROM messages m
    LEFT JOIN message_bodies mb ON mb.message_id = m.id;
    DROP TABLE message_bodies;
    DROP TABLE messages;
    ALTER TABLE messages_legacy RENAME TO messages;
  `)
  for (const sql of indexSql) raw.exec(sql)
  raw.exec('COMMIT')
  raw.exec('PRAGMA foreign_keys = ON')
  bootstrap.close()
  return { threadId, messageId, bodyToken }
}

function makeMessage(
  overrides: Partial<Message> & { id: string; accountId: string; threadId: string; remoteId: string }
): Message {
  return {
    from: { name: 'Sender', email: 'sender@example.org' },
    to: [{ name: 'User', email: 'user@example.org' }],
    cc: [],
    bcc: [],
    subject: 'Subject',
    snippet: 'Snippet',
    bodyText: 'Default body text longer than twenty characters for samples',
    bodyHtml: '<p>Default body html</p>',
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

describe('split message_bodies schema & migration', () => {
  it('creates a compact metadata-only messages table and companion message_bodies table on a fresh DB', () => {
    const dir = tempDir()
    openApp(dir)
    const dbPath = join(dir, 'glassmail.sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    const msgCols = columnNames(db, 'messages')
    const bodyCols = columnNames(db, 'message_bodies')

    expect(MESSAGES_LAYOUT_VERSION).toBe(2)
    for (const col of BODY_COLS) {
      expect(msgCols).not.toContain(col)
      expect(bodyCols).toContain(col)
    }
    expect(bodyCols).toEqual(['message_id', 'calendar_invite_json', 'body_text', 'body_html'])
    expect(hasMessageBodiesTable(db)).toBe(true)
    expect(hasSplitMessageBodies(db)).toBe(true)
    expect(messagesLayoutIsCurrent(db)).toBe(true)

    const fks = db.prepare('PRAGMA foreign_key_list(message_bodies)').all() as Array<{
      table: string
      from: string
      to: string
      on_delete: string
    }>
    expect(fks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: 'messages', from: 'message_id', to: 'id', on_delete: 'CASCADE' })
      ])
    )
    db.close()
    expect(messagesFileNeedsUpdate(dbPath)).toBe(false)
  })

  it('reports legacy v0 and v1 inline-body layouts as needing update and leaves missing files alone', () => {
    const dir = tempDir()
    const missingPath = join(dir, 'missing.sqlite')
    expect(messagesFileNeedsUpdate(missingPath)).toBe(false)

    const v0Path = join(dir, 'v0.sqlite')
    createOldLayout(v0Path, 3, { variant: 'v0-middle' })
    expect(messagesFileNeedsUpdate(v0Path)).toBe(true)

    const v1Path = join(dir, 'v1.sqlite')
    createOldLayout(v1Path, 3, { variant: 'v1-trailing' })
    expect(messagesFileNeedsUpdate(v1Path)).toBe(true)
  })

  it.each(['v0-middle', 'v1-trailing'] as const)(
    'migrates legacy %s inline-body DB preserving rows, bodies, invites, FTS5, attachments, indexes, and rowids',
    (variant) => {
      const dir = tempDir()
      const dbPath = join(dir, 'glassmail.sqlite')
      createOldLayout(dbPath, 450, { variant, withFts: true })

      const before = new DatabaseSync(dbPath, { readOnly: true })
      const rowsBefore = before
        .prepare(
          'SELECT rowid AS rid, id, thread_id, subject, body_text, body_html, date, is_sent, folder_role, calendar_invite_json, sender_verified FROM messages ORDER BY id'
        )
        .all()
      const ftsBefore = before.prepare('SELECT message_id, body_text FROM messages_fts ORDER BY message_id').all()
      before.close()

      const seen: number[] = []
      expect(updateMessagesFile(dbPath, (f) => seen.push(f))).toBe(true)
      expect(seen.length).toBeGreaterThan(2)
      expect(seen[seen.length - 1]).toBe(1)
      expect([...seen].sort((a, b) => a - b)).toEqual(seen)

      const db = new DatabaseSync(dbPath)
      const msgCols = columnNames(db, 'messages')
      for (const col of BODY_COLS) expect(msgCols).not.toContain(col)
      expect(columnNames(db, 'message_bodies')).toEqual(['message_id', ...BODY_COLS])
      expect(messagesLayoutIsCurrent(db)).toBe(true)
      expect(hasSplitMessageBodies(db)).toBe(true)

      const rowsAfter = db
        .prepare(
          `SELECT m.rowid AS rid, m.id, m.thread_id, m.subject, mb.body_text, mb.body_html,
                  m.date, m.is_sent, m.folder_role, mb.calendar_invite_json, m.sender_verified
           FROM messages m
           JOIN message_bodies mb ON mb.message_id = m.id
           ORDER BY m.id`
        )
        .all()
      expect(rowsAfter).toEqual(rowsBefore)

      const ftsAfter = db.prepare('SELECT message_id, body_text FROM messages_fts ORDER BY message_id').all()
      expect(ftsAfter).toEqual(ftsBefore)
      expect(() => db.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')")).not.toThrow()
      expect(
        db.prepare("SELECT message_id FROM messages_fts WHERE messages_fts MATCH 'uniqueToken42'").all()
      ).toEqual([{ message_id: 'm42' }])

      expect((db.prepare('SELECT COUNT(*) AS c FROM attachments').get() as { c: number }).c).toBe(450)
      expect((db.prepare('SELECT COUNT(*) AS c FROM message_bodies').get() as { c: number }).c).toBe(450)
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
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('messages_relayout', 'message_bodies_relayout')").all()).toEqual([])

      // Deleting a message cascades to both attachments and message_bodies
      db.exec('PRAGMA foreign_keys = ON')
      db.prepare("DELETE FROM messages WHERE id = 'm7'").run()
      expect(db.prepare("SELECT 1 FROM attachments WHERE message_id = 'm7'").all()).toEqual([])
      expect(db.prepare("SELECT 1 FROM message_bodies WHERE message_id = 'm7'").all()).toEqual([])
      expect(relayoutMessagesTable(db)).toBe(false)
      db.close()
      expect(messagesFileNeedsUpdate(dbPath)).toBe(false)
    },
    120_000
  )

  it('adds a missing small column during legacy migration', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'glassmail.sqlite')
    createOldLayout(dbPath, 5, { withAppendedColumn: false })
    expect(updateMessagesFile(dbPath)).toBe(true)
    const db = new DatabaseSync(dbPath, { readOnly: true })
    expect(columnNames(db, 'messages')).toContain('sender_verified')
    expect(db.prepare('SELECT sender_verified AS v FROM messages LIMIT 1').get()).toEqual({ v: 0 })
    expect((db.prepare('SELECT COUNT(*) AS c FROM message_bodies').get() as { c: number }).c).toBe(5)
    db.close()
  })

  it('preserves unknown future columns on messages while splitting bodies into message_bodies', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'glassmail.sqlite')
    createOldLayout(dbPath, 5)
    const setup = new DatabaseSync(dbPath)
    setup.exec("ALTER TABLE messages ADD COLUMN from_a_later_version TEXT DEFAULT 'kept'")
    setup.exec("UPDATE messages SET from_a_later_version = 'changed' WHERE id = 'm2'")
    setup.close()
    expect(updateMessagesFile(dbPath)).toBe(true)
    const db = new DatabaseSync(dbPath, { readOnly: true })
    const names = columnNames(db, 'messages')
    for (const col of BODY_COLS) expect(names).not.toContain(col)
    expect(names).toContain('from_a_later_version')
    expect(db.prepare("SELECT from_a_later_version AS v FROM messages WHERE id = 'm2'").get()).toEqual({ v: 'changed' })
    expect(db.prepare("SELECT from_a_later_version AS v FROM messages WHERE id = 'm3'").get()).toEqual({ v: 'kept' })
    expect((db.prepare("SELECT body_text FROM message_bodies WHERE message_id = 'm2'").get() as { body_text: string }).body_text).toContain(
      'uniqueToken2'
    )
    db.close()
  })

  it('rolls back atomically if migration fails mid-way, leaving the legacy database untouched', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'glassmail.sqlite')
    createOldLayout(dbPath, 10, { variant: 'v1-trailing', withFts: true })

    // Inject an orphaned attachment so PRAGMA foreign_key_check(attachments) throws right before COMMIT
    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA foreign_keys = OFF')
    db.prepare("INSERT INTO attachments (id, message_id, filename) VALUES ('att-orphan', 'does-not-exist', 'bad.pdf')").run()
    db.exec('PRAGMA foreign_keys = ON')

    const beforeRows = db.prepare('SELECT id, body_text FROM messages ORDER BY id').all()
    expect(() => relayoutMessagesTable(db)).toThrow(/attachments lost their messages/)

    // Original legacy table, rows, and foreign_keys pragma are intact; no relayout or message_bodies left behind
    expect(columnNames(db, 'messages')).toContain('body_text')
    expect(hasMessageBodiesTable(db)).toBe(false)
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%relayout%'").all()).toEqual([])
    expect(db.prepare('SELECT id, body_text FROM messages ORDER BY id').all()).toEqual(beforeRows)
    expect((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1)
    db.close()
  })

  it('opening a legacy inline-body database directly via GlassmailDB migrates cleanly via fallback', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'glassmail.sqlite')
    createOldLayout(dbPath, 20, { variant: 'v0-middle' })
    const pre = new DatabaseSync(dbPath)
    pre.exec('PRAGMA foreign_keys = OFF')
    pre.exec('DROP TABLE attachments; DROP TABLE threads; DROP TABLE accounts;')
    pre.close()

    openApp(dir)
    const db = new DatabaseSync(dbPath, { readOnly: true })
    expect(messagesLayoutIsCurrent(db)).toBe(true)
    expect((db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c).toBe(20)
    expect((db.prepare('SELECT COUNT(*) AS c FROM message_bodies').get() as { c: number }).c).toBe(20)
    expect((db.prepare("SELECT body_text FROM message_bodies WHERE message_id = 'm5'").get() as { body_text: string }).body_text).toContain(
      'uniqueToken5'
    )
    db.close()
  })

  it('preserves existing populated message_bodies across a downgrade-then-upgrade when inline columns reappear', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'glassmail.sqlite')
    const app = new GlassmailDB(dir)
    app.upsertAccount({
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
    app.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|m-existing',
        accountId: 'acc-1',
        threadId: 'acc-1|t-existing',
        remoteId: 'r-existing',
        bodyText: 'Stored v2 body text that must survive downgrade',
        bodyHtml: '<p>Stored v2 body html that must survive downgrade</p>',
        calendarInvite: {
          uid: 'survive-invite-1',
          summary: 'Surviving Meeting',
          startIso: '2026-08-01T10:00:00Z',
          endIso: '2026-08-01T11:00:00Z'
        } as CalendarInvite
      }),
      't-existing'
    )
    app.close()

    // Simulate an older build opening this v2 DB: re-adds empty inline body columns onto `messages`
    // while leaving `message_bodies` intact, and stores one new inline-only message.
    const downgraded = new DatabaseSync(dbPath)
    downgraded.exec("ALTER TABLE messages ADD COLUMN calendar_invite_json TEXT")
    downgraded.exec("ALTER TABLE messages ADD COLUMN body_text TEXT DEFAULT ''")
    downgraded.exec("ALTER TABLE messages ADD COLUMN body_html TEXT DEFAULT ''")
    downgraded
      .prepare(
        `INSERT INTO threads (id, account_id, remote_thread_id, subject, snippet, last_message_at, folder_role, folder_name)
         VALUES ('acc-1|t-new', 'acc-1', 't-new', 'New on old build', '', 1700000001000, 'inbox', 'Inbox')`
      )
      .run()
    downgraded
      .prepare(
        `INSERT INTO messages (id, account_id, thread_id, remote_id, from_json, subject, date, calendar_invite_json, body_text, body_html)
         VALUES ('acc-1|m-new', 'acc-1', 'acc-1|t-new', 'r-new', '{"name":"S","email":"s@example.org"}', 'New on old build', 1700000001000, NULL, 'Inline body from old build', '<p>Inline html</p>')`
      )
      .run()
    downgraded.close()

    expect(messagesFileNeedsUpdate(dbPath)).toBe(true)
    expect(updateMessagesFile(dbPath)).toBe(true)
    expect(messagesFileNeedsUpdate(dbPath)).toBe(false)

    const reopened = new GlassmailDB(dir)
    try {
      const existing = reopened.getThreadDetail('acc-1|t-existing')
      expect(existing?.messages[0].bodyText).toBe('Stored v2 body text that must survive downgrade')
      expect(existing?.messages[0].bodyHtml).toBe('<p>Stored v2 body html that must survive downgrade</p>')
      expect(existing?.messages[0].calendarInvite?.uid).toBe('survive-invite-1')

      const added = reopened.getThreadDetail('acc-1|t-new')
      expect(added?.messages[0].bodyText).toBe('Inline body from old build')
      expect(added?.messages[0].bodyHtml).toBe('<p>Inline html</p>')
    } finally {
      reopened.close()
    }
  })

  it('runs off-main-thread migration via runMessagesUpdateInWorker with progress and tolerates worker failure', async () => {
    const dir = tempDir()
    const builtWorker = resolve(__dirname, '../out/main/messages-layout-worker.js')
    if (existsSync(builtWorker)) {
      const dbPath = join(dir, 'worker-legacy.sqlite')
      createOldLayout(dbPath, 250, { variant: 'v1-trailing', withFts: true })
      const percents: number[] = []
      await runMessagesUpdateInWorker(builtWorker, dbPath, (p) => percents.push(p))
      expect(percents.length).toBeGreaterThan(0)
      expect(percents[percents.length - 1]).toBe(100)
      expect(messagesFileNeedsUpdate(dbPath)).toBe(false)
      const db = new DatabaseSync(dbPath, { readOnly: true })
      expect(hasSplitMessageBodies(db)).toBe(true)
      expect((db.prepare('SELECT COUNT(*) AS c FROM message_bodies').get() as { c: number }).c).toBe(250)
      db.close()
    }

    // Worker error resolves cleanly without rejecting so startup never hangs
    const failingWorker = join(dir, 'failing-worker.cjs')
    writeFileSync(
      failingWorker,
      "const { parentPort } = require('node:worker_threads'); parentPort.postMessage({ type: 'error', message: 'simulated' });"
    )
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await expect(runMessagesUpdateInWorker(failingWorker, join(dir, 'unused.sqlite'), () => undefined)).resolves.toBeUndefined()
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe('security invariants: ON DELETE CASCADE and PRAGMA secure_delete = ON zero-fill', () => {
  it('cascades and zero-fills message_bodies on disk when deleting a message, a thread, or an account', () => {
    const dir = tempDir()
    const db = new GlassmailDB(dir)
    const dbPath = join(dir, 'glassmail.sqlite')
    try {
      expect((db.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1)
      expect((db.db.prepare('PRAGMA secure_delete').get() as { secure_delete: number }).secure_delete).toBe(1)

      for (const id of ['acc-1', 'acc-2']) {
        db.upsertAccount({
          id,
          name: id,
          email: `${id}@example.org`,
          provider: 'imap',
          color: '#3b82f6',
          signatureHtml: '',
          isEnabled: true,
          calendarEnabled: false,
          syncStatus: 'idle'
        } as Account)
      }

      const msgSecret = 'ZEROFILL_MSG_SECRET_ALPHA_7741'
      const threadSecret = 'ZEROFILL_THREAD_SECRET_BETA_8852'
      const accountSecret = 'ZEROFILL_ACCOUNT_SECRET_GAMMA_9963'
      const inviteSecret = 'ZEROFILL_INVITE_SECRET_DELTA_1129'

      db.upsertMessageAndThread(
        makeMessage({
          id: 'acc-1|m-single',
          accountId: 'acc-1',
          threadId: 'acc-1|t-single',
          remoteId: 'r-single',
          bodyText: msgSecret,
          bodyHtml: `<p>${msgSecret}</p>`
        }),
        't-single'
      )
      db.upsertMessageAndThread(
        makeMessage({
          id: 'acc-1|m-thread',
          accountId: 'acc-1',
          threadId: 'acc-1|t-thread',
          remoteId: 'r-thread',
          bodyText: threadSecret,
          bodyHtml: `<p>${threadSecret}</p>`,
          calendarInvite: {
            uid: inviteSecret,
            summary: inviteSecret,
            startIso: '2026-06-01T10:00:00Z',
            endIso: '2026-06-01T11:00:00Z'
          } as CalendarInvite
        }),
        't-thread'
      )
      db.upsertMessageAndThread(
        makeMessage({
          id: 'acc-2|m-acct',
          accountId: 'acc-2',
          threadId: 'acc-2|t-acct',
          remoteId: 'r-acct',
          bodyText: accountSecret,
          bodyHtml: `<p>${accountSecret}</p>`
        }),
        't-acct'
      )

      const tidyAll = (): void => {
        for (let i = 0; i < 200 && db.tidySearchIndex(); i++) {
          // merge FTS tombstones
        }
      }
      const onDisk = (marker: string): boolean => {
        db.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        return readFileSync(dbPath).includes(marker)
      }

      // Confirm all markers exist on disk before deletion
      expect(onDisk(msgSecret)).toBe(true)
      expect(onDisk(threadSecret)).toBe(true)
      expect(onDisk(inviteSecret)).toBe(true)
      expect(onDisk(accountSecret)).toBe(true)

      // 1. Delete single message -> message_bodies cascades + zero-filled
      db.removeLocalMessages([{ id: 'acc-1|m-single', thread_id: 'acc-1|t-single' }])
      expect(db.db.prepare("SELECT 1 FROM message_bodies WHERE message_id = 'acc-1|m-single'").get()).toBeUndefined()
      tidyAll()
      expect(onDisk(msgSecret)).toBe(false)

      // 2. Delete thread permanently -> message_bodies cascades + body & invite zero-filled
      db.deleteThreadsPermanently(['acc-1|t-thread'])
      expect(db.db.prepare("SELECT 1 FROM message_bodies WHERE message_id = 'acc-1|m-thread'").get()).toBeUndefined()
      tidyAll()
      expect(onDisk(threadSecret)).toBe(false)
      expect(onDisk(inviteSecret)).toBe(false)

      // 3. Delete account -> messages and message_bodies cascade + zero-filled
      db.deleteAccount('acc-2')
      expect(db.db.prepare("SELECT 1 FROM message_bodies WHERE message_id = 'acc-2|m-acct'").get()).toBeUndefined()
      tidyAll()
      expect(onDisk(accountSecret)).toBe(false)
    } finally {
      db.close()
    }
  })
})

describe('split message_bodies CRUD, single-UPDATE moveThreads, and read-only MCP compatibility', () => {
  it('supports all body/invite read and write methods against the split schema', () => {
    const dir = tempDir()
    const db = new GlassmailDB(dir)
    try {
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

      const invite: CalendarInvite = {
        uid: 'inv-1',
        summary: 'Design Review',
        startIso: '2026-07-01T15:00:00Z',
        endIso: '2026-07-01T16:00:00Z',
        status: 'NEEDS-ACTION'
      }

      db.upsertMessageAndThread(
        makeMessage({
          id: 'acc-1|m1',
          accountId: 'acc-1',
          threadId: 'acc-1|t1',
          remoteId: 'r1',
          bodyText: 'Initial body text for detail and invite checks',
          bodyHtml: '<p>Initial html</p>',
          calendarInvite: invite
        }),
        't1'
      )

      // getThreadDetail joins message_bodies
      const detail = db.getThreadDetail('acc-1|t1')
      expect(detail?.messages[0].bodyText).toBe('Initial body text for detail and invite checks')
      expect(detail?.messages[0].bodyHtml).toBe('<p>Initial html</p>')
      expect(detail?.messages[0].calendarInvite?.uid).toBe('inv-1')

      // getThreadMetadata omits bodies; getMessageBodies + getMessageCalendarInvites read message_bodies selectively
      const meta = db.getThreadMetadata('acc-1|t1')
      expect(meta?.messages[0].bodyText).toBe('')
      expect(meta?.messages[0].bodyHtml).toBe('')
      expect(meta?.messages[0].calendarInvite).toBeUndefined()
      expect(db.getMessageBodies(['acc-1|m1'], 12).get('acc-1|m1')).toEqual({
        bodyText: 'Initial body',
        bodyHtml: '<p>Initial h'
      })
      expect(db.getMessageCalendarInvites(['acc-1|m1']).get('acc-1|m1')?.summary).toBe('Design Review')

      // updateMessageBodyHtml updates message_bodies and survives conflict re-sync
      db.updateMessageBodyHtml('acc-1|m1', '<p>Resolved CID HTML</p>')
      db.upsertMessageAndThread(
        makeMessage({
          id: 'acc-1|m1',
          accountId: 'acc-1',
          threadId: 'acc-1|t1',
          remoteId: 'r1',
          isRead: true,
          bodyText: 'Initial body text for detail and invite checks',
          bodyHtml: '<p>Stale remote html</p>'
        }),
        't1'
      )
      expect(db.getThreadDetail('acc-1|t1')?.messages[0].bodyHtml).toBe('<p>Resolved CID HTML</p>')

      // Invite status, removal, and senderRefused updates write to message_bodies
      expect(db.getStoredInvite('acc-1|m1')?.status).toBe('NEEDS-ACTION')
      expect(db.updateMessageInviteStatus('acc-1|m1', 'ACCEPTED', 'ev-1')).toBe(true)
      expect(db.getStoredInvite('acc-1|m1')).toMatchObject({ status: 'ACCEPTED', calendarEventId: 'ev-1' })

      db.setSenderVerdict('acc-1|m1', { verified: false, refused: true })
      expect(db.getStoredInvite('acc-1|m1')?.senderRefused).toBe(true)

      expect(db.markMessageInviteRemoved('acc-1|m1')).toBe(true)
      expect(db.getStoredInvite('acc-1|m1')).toMatchObject({ status: 'CANCELLED', removedFromCalendar: true })

      // Sent samples and recent sent bodies join message_bodies
      db.upsertMessageAndThread(
        makeMessage({
          id: 'acc-1|sent-1',
          accountId: 'acc-1',
          threadId: 'acc-1|t-sent',
          remoteId: 'r-sent',
          isSent: true,
          folderRole: 'sent',
          folderName: 'Sent',
          subject: 'Sent Subject',
          bodyText: 'This is a sufficiently long sent email body sample for voice learning.'
        }),
        't-sent'
      )
      expect(db.getRecentSentBodies('acc-1', 5)).toEqual([
        'This is a sufficiently long sent email body sample for voice learning.'
      ])
      expect(db.getSentSamplesForAccounts(['acc-1'], 5)).toHaveLength(1)
      expect(db.getSentSamplesForAccounts([], 5)[0].body).toContain('sufficiently long sent email')

      // removeSentLocalDrafts joins message_bodies
      db.upsertMessageAndThread(
        makeMessage({
          id: 'acc-1|draft-1',
          accountId: 'acc-1',
          threadId: 'acc-1|t-draft',
          remoteId: 'local-draft-1',
          isDraft: true,
          folderRole: 'drafts',
          folderName: 'Drafts',
          subject: 'Sent Subject',
          date: 1_699_999_000_000,
          bodyText: 'This is a sufficiently long sent email'
        }),
        't-draft'
      )
      expect(db.removeSentLocalDrafts('acc-1')).toBe(1)
      expect(db.getThreadDetail('acc-1|t-draft')).toBeNull()
    } finally {
      db.close()
    }
  })

  it('combines custom-folder updates in moveThreads into a single UPDATE messages per thread/message', () => {
    const dir = tempDir()
    const db = new GlassmailDB(dir)
    try {
      db.upsertAccount({
        id: 'acc-gmail',
        name: 'Gmail',
        email: 'gmail@example.org',
        provider: 'gmail',
        color: '#ef4444',
        signatureHtml: '',
        isEnabled: true,
        calendarEnabled: false,
        syncStatus: 'idle'
      } as Account)
      db.upsertAccount({
        id: 'acc-imap',
        name: 'IMAP',
        email: 'imap@example.org',
        provider: 'imap',
        color: '#3b82f6',
        signatureHtml: '',
        isEnabled: true,
        calendarEnabled: false,
        syncStatus: 'idle'
      } as Account)

      // Gmail thread with 2 messages (all move together)
      db.upsertMessageAndThread(
        makeMessage({
          id: 'acc-gmail|m1',
          accountId: 'acc-gmail',
          threadId: 'acc-gmail|t1',
          remoteId: 'g1',
          labels: ['INBOX', 'KeepTag']
        }),
        't1'
      )
      db.upsertMessageAndThread(
        makeMessage({
          id: 'acc-gmail|m2',
          accountId: 'acc-gmail',
          threadId: 'acc-gmail|t1',
          remoteId: 'g2',
          date: 1_700_000_005_000,
          labels: ['INBOX', 'KeepTag']
        }),
        't1'
      )

      // IMAP mixed thread: Inbox message moves, Sent copy stays in Sent
      db.upsertMessageAndThread(
        makeMessage({
          id: 'acc-imap|m1',
          accountId: 'acc-imap',
          threadId: 'acc-imap|t2',
          remoteId: 'i1',
          folderRole: 'inbox',
          folderName: 'Inbox',
          labels: ['INBOX']
        }),
        't2'
      )
      db.upsertMessageAndThread(
        makeMessage({
          id: 'acc-imap|m2',
          accountId: 'acc-imap',
          threadId: 'acc-imap|t2',
          remoteId: 'i2',
          isSent: true,
          folderRole: 'sent',
          folderName: 'Sent',
          date: 1_700_000_006_000,
          labels: ['SENT']
        }),
        't2'
      )

      // Spy on SQL statements during custom move of Gmail thread
      const origPrepare = db.db.prepare.bind(db.db)
      const sqls: string[] = []
      const spy = vi.spyOn(db.db, 'prepare').mockImplementation(((sql: string) => {
        sqls.push(sql)
        return origPrepare(sql)
      }) as typeof db.db.prepare)

      try {
        db.moveThreads(['acc-gmail|t1'], 'custom', 'Projects/Alpha')
      } finally {
        spy.mockRestore()
      }

      // Single UPDATE messages combining folder_role, folder_name, labels_json (never two separate UPDATEs)
      const msgUpdates = sqls.filter((s) => /^\s*UPDATE\s+messages\b/i.test(s))
      const threadUpdates = sqls.filter((s) => /^\s*UPDATE\s+threads\b/i.test(s))
      expect(threadUpdates).toHaveLength(1)
      expect(threadUpdates[0]).toMatch(/folder_role.*folder_name.*labels_json/i)
      // Prepared statements in moveThreads custom branch include combined UPDATE; no separate folder_role-only UPDATE
      expect(msgUpdates.some((s) => /SET\s+folder_role\s*=\s*\?,\s*folder_name\s*=\s*\?\s*WHERE/i.test(s))).toBe(false)
      expect(msgUpdates.some((s) => /SET\s+folder_role\s*=\s*\?,\s*folder_name\s*=\s*\?,\s*labels_json\s*=\s*\?/i.test(s))).toBe(
        true
      )

      // Verify exact state after custom move and custom-to-custom move
      const afterAlpha = db.getThreadDetail('acc-gmail|t1')!
      expect(afterAlpha.folderRole).toBe('custom')
      expect(afterAlpha.folderName).toBe('Projects/Alpha')
      expect(afterAlpha.labels).toEqual(['KeepTag', 'Projects/Alpha'])
      for (const m of afterAlpha.messages) {
        expect(m.folderRole).toBe('custom')
        expect(m.folderName).toBe('Projects/Alpha')
        expect(m.labels).toEqual(['KeepTag', 'Projects/Alpha'])
      }

      // Custom-to-custom move drops previous custom label and sets new one
      db.moveThreads(['acc-gmail|t1'], 'custom', 'Projects/Beta')
      const afterBeta = db.getThreadDetail('acc-gmail|t1')!
      expect(afterBeta.folderName).toBe('Projects/Beta')
      expect(afterBeta.labels).toEqual(['KeepTag', 'Projects/Beta'])
      for (const m of afterBeta.messages) {
        expect(m.folderName).toBe('Projects/Beta')
        expect(m.labels).toEqual(['KeepTag', 'Projects/Beta'])
      }

      // Mixed IMAP thread: received message moves to custom folder, Sent copy stays in Sent, both have updated labels
      db.moveThreads(['acc-imap|t2'], 'custom', 'Clients')
      const mixed = db.getThreadDetail('acc-imap|t2')!
      expect(mixed.folderRole).toBe('custom')
      expect(mixed.folderName).toBe('Clients')
      const recv = mixed.messages.find((m) => m.id === 'acc-imap|m1')!
      const sent = mixed.messages.find((m) => m.id === 'acc-imap|m2')!
      expect(recv.folderRole).toBe('custom')
      expect(recv.folderName).toBe('Clients')
      expect(recv.labels).toContain('Clients')
      expect(sent.folderRole).toBe('sent')
      expect(sent.folderName).toBe('Sent')
      expect(sent.labels).toContain('Clients')
    } finally {
      db.close()
    }
  })

  it('supports read-only MCP queries on both legacy unmigrated DBs and migrated split-body DBs', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'glassmail.sqlite')
    const { threadId, messageId, bodyToken } = createFullLegacyAppDb(dir)

    // Confirm file is genuinely unmigrated (no message_bodies table)
    expect(messagesFileNeedsUpdate(dbPath)).toBe(true)

    // Open in read-only mode (as MCP server does) BEFORE migration
    const ro = new GlassmailDB(dir, { readOnly: true })
    try {
      expect(hasMessageBodiesTable(ro.db)).toBe(false)

      const ctxBefore = handleToolCall(ro, 'get_context', {}) as { counts: { inbox: number } }
      expect(ctxBefore.counts.inbox).toBe(1)

      const searchBefore = handleToolCall(ro, 'search_mail', { query: bodyToken }) as {
        threads: { thread_id: string }[]
      }
      expect(searchBefore.threads.map((t) => t.thread_id)).toEqual([threadId])

      const readBefore = handleToolCall(ro, 'read_thread', { thread_id: threadId }) as {
        thread_id: string
        messages: { body: string }[]
      }
      expect(readBefore.thread_id).toBe(threadId)
      expect(readBefore.messages[0].body).toContain(bodyToken)
      expect(ro.getStoredInvite(messageId)?.uid).toBe('legacy-invite-1')
      expect(ro.getMessageBodies([messageId]).get(messageId)?.bodyText).toContain(bodyToken)

      // Migrate the database file while the read-only connection stays open
      expect(updateMessagesFile(dbPath)).toBe(true)
      expect(messagesFileNeedsUpdate(dbPath)).toBe(false)

      // Read-only connection automatically detects schema change and reads from message_bodies seamlessly
      const readAfterLive = handleToolCall(ro, 'read_thread', { thread_id: threadId }) as {
        thread_id: string
        messages: { body: string }[]
      }
      expect(readAfterLive.messages[0].body).toContain(bodyToken)
      expect(ro.getStoredInvite(messageId)?.uid).toBe('legacy-invite-1')
      expect(ro.getMessageBodies([messageId]).get(messageId)?.bodyText).toContain(bodyToken)
    } finally {
      ro.close()
    }

    // Fresh read-only MCP connection on the migrated split DB never queries message_bodies for list/search/overview
    const roSplit = new GlassmailDB(dir, { readOnly: true })
    try {
      expect(hasSplitMessageBodies(roSplit.db)).toBe(true)
      const origPrepare = roSplit.db.prepare.bind(roSplit.db)
      const sqls: string[] = []
      const spy = vi.spyOn(roSplit.db, 'prepare').mockImplementation(((sql: string) => {
        sqls.push(sql)
        return origPrepare(sql)
      }) as typeof roSplit.db.prepare)

      try {
        handleToolCall(roSplit, 'get_context', {})
        handleToolCall(roSplit, 'overview', { days: 7 })
        handleToolCall(roSplit, 'list_waiting', {})
        handleToolCall(roSplit, 'search_mail', { query: 'from:alex' })
      } finally {
        spy.mockRestore()
      }
      expect(sqls.some((s) => /\bmessage_bodies\b/i.test(s))).toBe(false)

      const readSplit = handleToolCall(roSplit, 'read_thread', { thread_id: threadId }) as {
        thread_id: string
        messages: { body: string }[]
      }
      expect(readSplit.thread_id).toBe(threadId)
      expect(readSplit.messages[0].body).toContain(bodyToken)
    } finally {
      roSplit.close()
    }
  })
})
