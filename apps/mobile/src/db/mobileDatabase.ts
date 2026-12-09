import * as Crypto from 'expo-crypto'
import * as SQLite from 'expo-sqlite'
import {
  cleanEmailAddress,
  stripHiddenCharacters,
  type Account,
  type AccountIconId,
  type AccountRowStyle,
  type CalendarEvent,
  type ThemeId
} from '@everybox/shared'
import type { MobileCalendarItem, MobileThreadItem } from '../data/demoData'
import { getSecret, setSecret } from '../../modules/everybox-mail-native/src'
import type { LocalDraft } from '../compose/composerUtils'
import {
  DRAFTS_TABLE_SQL,
  deleteDraftByIdInDb,
  getDraftByIdFromDb,
  listDraftsFromDb,
  upsertDraftInDb
} from './draftsDb'
import { openEncryptedDatabase } from './encryptedOpen'

export interface StoredAccount extends Account {
  username?: string
  specialFoldersJson?: string
  imapSyncStateJson?: string
  oauthClientId?: string
  gmailHistoryId?: string
  graphDeltaLinksJson?: string
  syncBackoffUntil?: number
  lastError?: string
}

export interface OfflineQueueItem {
  id: string
  accountId: string
  entityType: 'thread' | 'message' | 'send'
  entityId: string
  action: 'archive' | 'trash' | 'delete' | 'read' | 'unread' | 'star' | 'unstar' | 'send'
  payloadJson: string
  status: 'pending' | 'in_flight' | 'failed'
  attempts: number
  nextRetryAt: number
  lastError?: string | null
  createdAt: number
}

export interface MutationGuard {
  guardKey: string
  accountId: string
  folderRole?: string | null
  isDeleted: number
  isRead?: number | null
  isStarred?: number | null
  queueId?: string | null
  recordedAt: number
  expiresAt?: number | null
}

export interface StoredMessageRecord {
  id: string
  threadId: string
  accountId: string
  remoteUid: number
  remoteId?: string
  remoteFolder: string
  messageIdHeader: string
  fromName: string
  fromEmail: string
  toLabel: string
  subject: string
  snippet: string
  bodyText: string
  bodyHtml: string
  bodyOmitted?: boolean
  attachmentsJson: string
  sentAt: number
  isSelf: boolean
  isRead: boolean
  isStarred: boolean
  isReplied: boolean
}

export interface StoredThreadRecord {
  id: string
  accountId: string
  subject: string
  snippet: string
  latestFromName: string
  latestFromEmail: string
  lastMessageAt: number
  messageCount: number
  isRead: boolean
  isStarred: boolean
  isReplied: boolean
  hasAttachments: boolean
  category: 'people' | 'updates'
  folderRole: 'inbox' | 'sent' | 'archive' | 'trash' | 'junk'
  signInCode?: string | null
  trackersBlocked: number
}

// Older builds kept an unencrypted database under this name; it is migrated once and then deleted
const LEGACY_DB_NAME = 'everybox.sqlite'
const DB_NAME = 'everybox-encrypted.sqlite'
const CURRENT_SCHEMA_VERSION = 5

let dbInstance: SQLite.SQLiteDatabase | null = null
let opening: Promise<void> | null = null

// Opens the encrypted database once per launch; every other function here needs it to have finished
export function openMobileDb(): Promise<void> {
  opening ??= openEncryptedDatabase({
    vault: { getSecret, setSecret },
    randomHex: () => Array.from(Crypto.getRandomBytes(32), (b) => b.toString(16).padStart(2, '0')).join(''),
    open: () => SQLite.openDatabaseSync(DB_NAME),
    legacyPath: `${SQLite.defaultDatabaseDirectory}/${LEGACY_DB_NAME}`,
    removeLegacy: () => SQLite.deleteDatabaseSync(LEGACY_DB_NAME)
  }).then((db) => {
    db.execSync('PRAGMA journal_mode = WAL;')
    db.execSync('PRAGMA foreign_keys = ON;')
    db.execSync('PRAGMA busy_timeout = 5000;')
    runMigrations(db)
    dbInstance = db
  })
  return opening
}

export function getMobileDb(): SQLite.SQLiteDatabase {
  if (!dbInstance) throw new Error('The mail database is not open.')
  return dbInstance
}

function runMigrations(db: SQLite.SQLiteDatabase): void {
  const row = db.getFirstSync<{ user_version: number }>('PRAGMA user_version;')
  const version = row?.user_version ?? 0
  if (version >= CURRENT_SCHEMA_VERSION) return

  db.withTransactionSync(() => {
    if (version < 1) {
      db.execSync(`
        CREATE TABLE IF NOT EXISTS kv_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS accounts (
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
          last_error TEXT
        );

        CREATE TABLE IF NOT EXISTS threads (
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
          trackers_blocked INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_threads_account_folder
          ON threads(account_id, folder_role, last_message_at DESC);

        CREATE TABLE IF NOT EXISTS messages (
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
          is_replied INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, sent_at ASC);
        CREATE INDEX IF NOT EXISTS idx_messages_account_uid ON messages(account_id, remote_folder, remote_uid);

        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
          message_id UNINDEXED,
          thread_id UNINDEXED,
          account_id UNINDEXED,
          from_name,
          from_email,
          subject,
          body_text,
          tokenize='unicode61'
        );

        CREATE TRIGGER IF NOT EXISTS trg_messages_ai AFTER INSERT ON messages BEGIN
          INSERT INTO messages_fts(message_id, thread_id, account_id, from_name, from_email, subject, body_text)
          VALUES (new.id, new.thread_id, new.account_id, new.from_name, new.from_email, new.subject, new.body_text);
        END;

        CREATE TRIGGER IF NOT EXISTS trg_messages_ad AFTER DELETE ON messages BEGIN
          DELETE FROM messages_fts WHERE message_id = old.id;
        END;

        CREATE TRIGGER IF NOT EXISTS trg_messages_au AFTER UPDATE OF from_name, from_email, subject, body_text ON messages
        WHEN old.from_name IS NOT new.from_name
          OR old.from_email IS NOT new.from_email
          OR old.subject IS NOT new.subject
          OR old.body_text IS NOT new.body_text
        BEGIN
          DELETE FROM messages_fts WHERE message_id = old.id;
          INSERT INTO messages_fts(message_id, thread_id, account_id, from_name, from_email, subject, body_text)
          VALUES (new.id, new.thread_id, new.account_id, new.from_name, new.from_email, new.subject, new.body_text);
        END;

        CREATE TABLE IF NOT EXISTS offline_queue (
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
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_offline_queue_drain
          ON offline_queue(account_id, status, next_retry_at, created_at ASC);

        CREATE TABLE IF NOT EXISTS mutation_guards (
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
        CREATE INDEX IF NOT EXISTS idx_mutation_guards_exp ON mutation_guards(expires_at);
      `)
    }
    if (version < 2) {
      try { db.execSync('ALTER TABLE accounts ADD COLUMN oauth_client_id TEXT;') } catch {}
      try { db.execSync('ALTER TABLE accounts ADD COLUMN gmail_history_id TEXT;') } catch {}
      try { db.execSync('ALTER TABLE accounts ADD COLUMN graph_delta_links_json TEXT;') } catch {}
      try { db.execSync('ALTER TABLE accounts ADD COLUMN sync_backoff_until INTEGER;') } catch {}
      try { db.execSync("ALTER TABLE messages ADD COLUMN remote_id TEXT NOT NULL DEFAULT '';") } catch {}
    }
    if (version < 3) {
      db.execSync(`
        CREATE TABLE IF NOT EXISTS calendar_events (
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
        CREATE INDEX IF NOT EXISTS idx_calendar_events_range ON calendar_events(start_at, end_at);

        CREATE TABLE IF NOT EXISTS calendar_feeds (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          url TEXT NOT NULL,
          color TEXT NOT NULL DEFAULT '#3B82F6',
          last_sync_at INTEGER
        );
      `)
    }
    if (version < 4) {
      db.execSync(`
        DROP TRIGGER IF EXISTS trg_messages_au;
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
      `)
    }
    if (version < 5) {
      db.execSync(DRAFTS_TABLE_SQL)
    }
    db.execSync(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`)
  })
}

export function getKvSetting(key: string): string | null {
  const db = getMobileDb()
  const row = db.getFirstSync<{ value: string }>('SELECT value FROM kv_settings WHERE key = ?;', [key])
  return row?.value ?? null
}

export function setKvSetting(key: string, value: string): void {
  const db = getMobileDb()
  db.runSync(
    'INSERT INTO kv_settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value;',
    [key, value]
  )
}

export function loadSavedPreferences(): { themeId: ThemeId; rowStyle: AccountRowStyle } {
  const savedTheme = getKvSetting('themeId') as ThemeId | null
  const savedRowStyle = getKvSetting('rowStyle') as AccountRowStyle | null
  return {
    themeId: savedTheme ?? 'dark',
    rowStyle: savedRowStyle ?? 'gradient'
  }
}

export function listAccounts(): StoredAccount[] {
  const db = getMobileDb()
  const rows = db.getAllSync<Record<string, unknown>>('SELECT * FROM accounts ORDER BY rowid ASC;')
  return rows.map((r) => ({
    id: String(r.id),
    provider: String(r.provider) as Account['provider'],
    name: String(r.name),
    email: String(r.email),
    color: String(r.color),
    icon: (String(r.icon || 'home') as AccountIconId),
    signatureHtml: String(r.signature_html || ''),
    isEnabled: Boolean(r.is_enabled),
    username: r.username ? String(r.username) : undefined,
    imapHost: r.imap_host ? String(r.imap_host) : undefined,
    imapPort: r.imap_port != null ? Number(r.imap_port) : undefined,
    imapSecure: r.imap_secure != null ? Boolean(r.imap_secure) : true,
    smtpHost: r.smtp_host ? String(r.smtp_host) : undefined,
    smtpPort: r.smtp_port != null ? Number(r.smtp_port) : undefined,
    smtpSecure: r.smtp_secure != null ? Boolean(r.smtp_secure) : true,
    specialFoldersJson: r.special_folders_json ? String(r.special_folders_json) : undefined,
    imapSyncStateJson: r.imap_sync_state_json ? String(r.imap_sync_state_json) : undefined,
    oauthClientId: r.oauth_client_id ? String(r.oauth_client_id) : undefined,
    gmailHistoryId: r.gmail_history_id ? String(r.gmail_history_id) : undefined,
    graphDeltaLinksJson: r.graph_delta_links_json ? String(r.graph_delta_links_json) : undefined,
    syncBackoffUntil: r.sync_backoff_until != null ? Number(r.sync_backoff_until) : undefined,
    calendarEnabled: Boolean(r.calendar_enabled),
    lastSyncAt: r.last_sync_at != null ? Number(r.last_sync_at) : undefined,
    syncStatus: (String(r.sync_status || 'idle') as Account['syncStatus']),
    lastError: r.last_error ? String(r.last_error) : undefined
  }))
}

export function upsertAccount(account: StoredAccount): void {
  const db = getMobileDb()
  db.runSync(
    `INSERT INTO accounts (
      id, provider, name, email, color, icon, signature_html, is_enabled,
      username, imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
      special_folders_json, imap_sync_state_json, oauth_client_id, gmail_history_id,
      graph_delta_links_json, sync_backoff_until, calendar_enabled, last_sync_at, sync_status, last_error
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      provider = excluded.provider,
      name = excluded.name,
      email = excluded.email,
      color = excluded.color,
      icon = excluded.icon,
      signature_html = excluded.signature_html,
      is_enabled = excluded.is_enabled,
      username = excluded.username,
      imap_host = excluded.imap_host,
      imap_port = excluded.imap_port,
      imap_secure = excluded.imap_secure,
      smtp_host = excluded.smtp_host,
      smtp_port = excluded.smtp_port,
      smtp_secure = excluded.smtp_secure,
      special_folders_json = excluded.special_folders_json,
      imap_sync_state_json = excluded.imap_sync_state_json,
      oauth_client_id = excluded.oauth_client_id,
      gmail_history_id = excluded.gmail_history_id,
      graph_delta_links_json = excluded.graph_delta_links_json,
      sync_backoff_until = excluded.sync_backoff_until,
      calendar_enabled = excluded.calendar_enabled,
      last_sync_at = excluded.last_sync_at,
      sync_status = excluded.sync_status,
      last_error = excluded.last_error;`,
    [
      account.id,
      account.provider,
      account.name,
      account.email,
      account.color,
      account.icon ?? 'home',
      account.signatureHtml || '',
      account.isEnabled ? 1 : 0,
      account.username ?? account.email,
      account.imapHost ?? null,
      account.imapPort ?? 993,
      account.imapSecure === false ? 0 : 1,
      account.smtpHost ?? null,
      account.smtpPort ?? 465,
      account.smtpSecure === false ? 0 : 1,
      account.specialFoldersJson ?? null,
      account.imapSyncStateJson ?? null,
      account.oauthClientId ?? null,
      account.gmailHistoryId ?? null,
      account.graphDeltaLinksJson ?? null,
      account.syncBackoffUntil ?? null,
      account.calendarEnabled === false ? 0 : 1,
      account.lastSyncAt ?? null,
      account.syncStatus ?? 'idle',
      account.lastError ?? null
    ]
  )
}

export function updateAccountAppearance(
  accountId: string,
  patch: { name?: string; color?: string; icon?: AccountIconId }
): void {
  const db = getMobileDb()
  const sets: string[] = []
  const params: Array<string | number | null> = []
  if (patch.name !== undefined && patch.name.trim().length > 0) {
    sets.push('name = ?')
    params.push(patch.name.trim())
  }
  if (patch.color !== undefined) {
    sets.push('color = ?')
    params.push(patch.color)
  }
  if (patch.icon !== undefined) {
    sets.push('icon = ?')
    params.push(patch.icon)
  }
  if (sets.length === 0) return
  params.push(accountId)
  db.runSync(`UPDATE accounts SET ${sets.join(', ')} WHERE id = ?;`, params)
}

export function deleteAccountById(accountId: string): void {
  const db = getMobileDb()
  db.withTransactionSync(() => {
    db.runSync('DELETE FROM mutation_guards WHERE account_id = ?;', [accountId])
    // Calendar events have no foreign key to the account, so they are removed with it here
    db.runSync('DELETE FROM calendar_events WHERE account_id = ?;', [accountId])
    db.runSync('DELETE FROM accounts WHERE id = ?;', [accountId])
  })
}

export function updateAccountSyncMeta(
  accountId: string,
  meta: {
    syncStatus: Account['syncStatus']
    lastSyncAt?: number
    lastError?: string | null
    specialFoldersJson?: string
    imapSyncStateJson?: string
    gmailHistoryId?: string | null
    graphDeltaLinksJson?: string | null
    syncBackoffUntil?: number | null
  }
): void {
  const db = getMobileDb()
  db.runSync(
    `UPDATE accounts
     SET sync_status = ?,
         last_sync_at = COALESCE(?, last_sync_at),
         last_error = ?,
         special_folders_json = COALESCE(?, special_folders_json),
         imap_sync_state_json = COALESCE(?, imap_sync_state_json),
         gmail_history_id = COALESCE(?, gmail_history_id),
         graph_delta_links_json = COALESCE(?, graph_delta_links_json),
         sync_backoff_until = ?
     WHERE id = ?;`,
    [
      meta.syncStatus,
      meta.lastSyncAt ?? null,
      meta.lastError ?? null,
      meta.specialFoldersJson ?? null,
      meta.imapSyncStateJson ?? null,
      meta.gmailHistoryId ?? null,
      meta.graphDeltaLinksJson ?? null,
      meta.syncBackoffUntil ?? null,
      accountId
    ]
  )
}

export function pruneExpiredMutationGuards(now = Date.now()): void {
  const db = getMobileDb()
  db.runSync('DELETE FROM mutation_guards WHERE expires_at IS NOT NULL AND expires_at < ?;', [now])
}

export function getActiveMutationGuard(guardKey: string, now = Date.now()): MutationGuard | null {
  const db = getMobileDb()
  const r = db.getFirstSync<Record<string, unknown>>(
    `SELECT * FROM mutation_guards
     WHERE guard_key = ? AND (expires_at IS NULL OR expires_at >= ?);`,
    [guardKey, now]
  )
  if (!r) return null
  return {
    guardKey: String(r.guard_key),
    accountId: String(r.account_id),
    folderRole: r.folder_role ? String(r.folder_role) : null,
    isDeleted: Number(r.is_deleted || 0),
    isRead: r.is_read != null ? Number(r.is_read) : null,
    isStarred: r.is_starred != null ? Number(r.is_starred) : null,
    queueId: r.queue_id ? String(r.queue_id) : null,
    recordedAt: Number(r.recorded_at),
    expiresAt: r.expires_at != null ? Number(r.expires_at) : null
  }
}

export function enqueueThreadMutation(opts: {
  accountId: string
  threadId: string
  action: 'archive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar'
}): string {
  const db = getMobileDb()
  const now = Date.now()
  const queueId = `q-${now}-${Math.random().toString(36).slice(2, 8)}`

  db.withTransactionSync(() => {
    // Capture message folder/UID and remoteId snapshot for IMAP/Gmail/Graph actions
    const msgs = db.getAllSync<{ remote_uid: number; remote_id: string; remote_folder: string }>(
      'SELECT remote_uid, remote_id, remote_folder FROM messages WHERE thread_id = ?;',
      [opts.threadId]
    )
    const payload = JSON.stringify({
      threadId: opts.threadId,
      targets: msgs.map((m) => ({
        uid: m.remote_uid,
        remoteId: m.remote_id,
        folderPath: m.remote_folder
      }))
    })

    if (opts.action === 'archive') {
      db.runSync("UPDATE threads SET folder_role = 'archive' WHERE id = ?;", [opts.threadId])
    } else if (opts.action === 'trash') {
      db.runSync("UPDATE threads SET folder_role = 'trash' WHERE id = ?;", [opts.threadId])
    } else if (opts.action === 'read') {
      db.runSync('UPDATE threads SET is_read = 1 WHERE id = ?;', [opts.threadId])
      db.runSync('UPDATE messages SET is_read = 1 WHERE thread_id = ?;', [opts.threadId])
    } else if (opts.action === 'unread') {
      db.runSync('UPDATE threads SET is_read = 0 WHERE id = ?;', [opts.threadId])
      db.runSync('UPDATE messages SET is_read = 0 WHERE thread_id = ?;', [opts.threadId])
    } else if (opts.action === 'star') {
      db.runSync('UPDATE threads SET is_starred = 1 WHERE id = ?;', [opts.threadId])
    } else if (opts.action === 'unstar') {
      db.runSync('UPDATE threads SET is_starred = 0 WHERE id = ?;', [opts.threadId])
    }

    db.runSync(
      `INSERT INTO offline_queue (id, account_id, entity_type, entity_id, action, payload_json, status, attempts, next_retry_at, created_at)
       VALUES (?, ?, 'thread', ?, ?, ?, 'pending', 0, 0, ?);`,
      [queueId, opts.accountId, opts.threadId, opts.action, payload, now]
    )

    const guardFolder =
      opts.action === 'archive' ? 'archive' : opts.action === 'trash' ? 'trash' : null
    const guardRead = opts.action === 'read' ? 1 : opts.action === 'unread' ? 0 : null
    const guardStar = opts.action === 'star' ? 1 : opts.action === 'unstar' ? 0 : null

    db.runSync(
      `INSERT INTO mutation_guards (guard_key, account_id, folder_role, is_deleted, is_read, is_starred, queue_id, recorded_at, expires_at)
       VALUES (?, ?, ?, 0, ?, ?, ?, ?, NULL)
       ON CONFLICT(guard_key) DO UPDATE SET
         folder_role = COALESCE(excluded.folder_role, mutation_guards.folder_role),
         is_read = COALESCE(excluded.is_read, mutation_guards.is_read),
         is_starred = COALESCE(excluded.is_starred, mutation_guards.is_starred),
         queue_id = excluded.queue_id,
         recorded_at = excluded.recorded_at,
         expires_at = NULL;`,
      [`thread:${opts.threadId}`, opts.accountId, guardFolder, guardRead, guardStar, queueId, now]
    )
  })

  return queueId
}

export function cancelQueuedMutation(queueId: string, threadId: string, restore: {
  folderRole?: 'inbox' | 'archive' | 'trash' | 'junk'
  isRead?: boolean
  isStarred?: boolean
}): void {
  const db = getMobileDb()
  db.withTransactionSync(() => {
    db.runSync('DELETE FROM offline_queue WHERE id = ?;', [queueId])
    db.runSync('DELETE FROM mutation_guards WHERE queue_id = ?;', [queueId])
    if (restore.folderRole) {
      db.runSync('UPDATE threads SET folder_role = ? WHERE id = ?;', [restore.folderRole, threadId])
    }
    if (typeof restore.isRead === 'boolean') {
      db.runSync('UPDATE threads SET is_read = ? WHERE id = ?;', [restore.isRead ? 1 : 0, threadId])
    }
    if (typeof restore.isStarred === 'boolean') {
      db.runSync('UPDATE threads SET is_starred = ? WHERE id = ?;', [
        restore.isStarred ? 1 : 0,
        threadId
      ])
    }
  })
}

export function enqueueSendEmail(opts: {
  accountId: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  bodyText: string
  inReplyTo?: string
  references?: string
  threadId?: string
}): string {
  const db = getMobileDb()
  const now = Date.now()
  const queueId = `send-${now}-${Math.random().toString(36).slice(2, 8)}`
  db.runSync(
    `INSERT INTO offline_queue (id, account_id, entity_type, entity_id, action, payload_json, status, attempts, next_retry_at, created_at)
     VALUES (?, ?, 'send', ?, 'send', ?, 'pending', 0, 0, ?);`,
    [queueId, opts.accountId, opts.threadId || queueId, JSON.stringify(opts), now]
  )
  return queueId
}

export function listPendingQueueForAccount(accountId: string, now = Date.now()): OfflineQueueItem[] {
  const db = getMobileDb()
  const rows = db.getAllSync<Record<string, unknown>>(
    `SELECT * FROM offline_queue
     WHERE account_id = ? AND status IN ('pending', 'failed') AND next_retry_at <= ?
     ORDER BY created_at ASC;`,
    [accountId, now]
  )
  return rows.map((r) => ({
    id: String(r.id),
    accountId: String(r.account_id),
    entityType: String(r.entity_type) as OfflineQueueItem['entityType'],
    entityId: String(r.entity_id),
    action: String(r.action) as OfflineQueueItem['action'],
    payloadJson: String(r.payload_json),
    status: String(r.status) as OfflineQueueItem['status'],
    attempts: Number(r.attempts || 0),
    nextRetryAt: Number(r.next_retry_at || 0),
    lastError: r.last_error ? String(r.last_error) : null,
    createdAt: Number(r.created_at)
  }))
}

export function markQueueItemComplete(queueId: string, now = Date.now()): void {
  const db = getMobileDb()
  db.withTransactionSync(() => {
    db.runSync('DELETE FROM offline_queue WHERE id = ?;', [queueId])
    db.runSync(
      'UPDATE mutation_guards SET queue_id = NULL, expires_at = ? WHERE queue_id = ?;',
      [now + 90_000, queueId]
    )
  })
}

export function markQueueItemRetry(queueId: string, attempts: number, errorMessage: string): void {
  const db = getMobileDb()
  const backoffMs = Math.min(300_000, 5_000 * Math.pow(2, Math.min(attempts, 5)))
  db.runSync(
    `UPDATE offline_queue
     SET status = 'failed', attempts = ?, next_retry_at = ?, last_error = ?
     WHERE id = ?;`,
    [attempts + 1, Date.now() + backoffMs, errorMessage.slice(0, 300), queueId]
  )
}

export function upsertSyncedThreadsAndMessages(
  threads: StoredThreadRecord[],
  messages: StoredMessageRecord[]
): void {
  const db = getMobileDb()
  db.withTransactionSync(() => {
    for (const t of threads) {
      // Sender-written names and addresses lose characters that reorder or hide the text beside them
      const latestFrom = cleanEmailAddress({ name: t.latestFromName, email: t.latestFromEmail })
      db.runSync(
        `INSERT INTO threads (
          id, account_id, subject, snippet, latest_from_name, latest_from_email,
          last_message_at, message_count, is_read, is_starred, is_replied,
          has_attachments, category, folder_role, sign_in_code, trackers_blocked
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          subject = excluded.subject,
          snippet = excluded.snippet,
          latest_from_name = excluded.latest_from_name,
          latest_from_email = excluded.latest_from_email,
          last_message_at = excluded.last_message_at,
          message_count = excluded.message_count,
          is_read = excluded.is_read,
          is_starred = excluded.is_starred,
          is_replied = excluded.is_replied,
          has_attachments = excluded.has_attachments,
          category = excluded.category,
          folder_role = excluded.folder_role,
          sign_in_code = excluded.sign_in_code,
          trackers_blocked = excluded.trackers_blocked
        WHERE threads.subject IS NOT excluded.subject
           OR threads.snippet IS NOT excluded.snippet
           OR threads.latest_from_name IS NOT excluded.latest_from_name
           OR threads.latest_from_email IS NOT excluded.latest_from_email
           OR threads.last_message_at IS NOT excluded.last_message_at
           OR threads.message_count IS NOT excluded.message_count
           OR threads.is_read IS NOT excluded.is_read
           OR threads.is_starred IS NOT excluded.is_starred
           OR threads.is_replied IS NOT excluded.is_replied
           OR threads.has_attachments IS NOT excluded.has_attachments
           OR threads.category IS NOT excluded.category
           OR threads.folder_role IS NOT excluded.folder_role
           OR threads.sign_in_code IS NOT excluded.sign_in_code
           OR threads.trackers_blocked IS NOT excluded.trackers_blocked;`,
        [
          t.id,
          t.accountId,
          t.subject,
          t.snippet,
          latestFrom.name,
          latestFrom.email,
          t.lastMessageAt,
          t.messageCount,
          t.isRead ? 1 : 0,
          t.isStarred ? 1 : 0,
          t.isReplied ? 1 : 0,
          t.hasAttachments ? 1 : 0,
          t.category,
          t.folderRole,
          t.signInCode ?? null,
          t.trackersBlocked
        ]
      )
    }

    for (const m of messages) {
      const from = cleanEmailAddress({ name: m.fromName, email: m.fromEmail })
      if (m.bodyOmitted) {
        // Metadata-only refresh for a message whose body is already stored locally: never blank out body_text/body_html
        db.runSync(
          `UPDATE messages SET
             remote_uid = ?,
             remote_id = ?,
             remote_folder = ?,
             snippet = ?,
             is_read = ?,
             is_starred = ?,
             is_replied = ?
           WHERE id = ?
             AND (remote_uid IS NOT ? OR remote_id IS NOT ? OR remote_folder IS NOT ? OR snippet IS NOT ? OR is_read IS NOT ? OR is_starred IS NOT ? OR is_replied IS NOT ?);`,
          [
            m.remoteUid,
            m.remoteId ?? '',
            m.remoteFolder,
            m.snippet,
            m.isRead ? 1 : 0,
            m.isStarred ? 1 : 0,
            m.isReplied ? 1 : 0,
            m.id,
            m.remoteUid,
            m.remoteId ?? '',
            m.remoteFolder,
            m.snippet,
            m.isRead ? 1 : 0,
            m.isStarred ? 1 : 0,
            m.isReplied ? 1 : 0
          ]
        )
        continue
      }
      db.runSync(
        `INSERT INTO messages (
          id, thread_id, account_id, remote_uid, remote_id, remote_folder, message_id_header,
          from_name, from_email, to_label, subject, snippet, body_text, body_html,
          attachments_json, sent_at, is_self, is_read, is_starred, is_replied
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          remote_uid = excluded.remote_uid,
          remote_id = excluded.remote_id,
          remote_folder = excluded.remote_folder,
          snippet = excluded.snippet,
          body_text = excluded.body_text,
          body_html = excluded.body_html,
          attachments_json = excluded.attachments_json,
          is_read = excluded.is_read,
          is_starred = excluded.is_starred,
          is_replied = excluded.is_replied
        WHERE messages.remote_uid IS NOT excluded.remote_uid
           OR messages.remote_id IS NOT excluded.remote_id
           OR messages.remote_folder IS NOT excluded.remote_folder
           OR messages.snippet IS NOT excluded.snippet
           OR messages.body_text IS NOT excluded.body_text
           OR messages.body_html IS NOT excluded.body_html
           OR messages.attachments_json IS NOT excluded.attachments_json
           OR messages.is_read IS NOT excluded.is_read
           OR messages.is_starred IS NOT excluded.is_starred
           OR messages.is_replied IS NOT excluded.is_replied;`,
        [
          m.id,
          m.threadId,
          m.accountId,
          m.remoteUid,
          m.remoteId ?? '',
          m.remoteFolder,
          m.messageIdHeader,
          from.name,
          from.email,
          stripHiddenCharacters(m.toLabel),
          m.subject,
          m.snippet,
          m.bodyText,
          m.bodyHtml,
          m.attachmentsJson,
          m.sentAt,
          m.isSelf ? 1 : 0,
          m.isRead ? 1 : 0,
          m.isStarred ? 1 : 0,
          m.isReplied ? 1 : 0
        ]
      )
    }
  })
}

export function listKnownMessageKeysForAccount(accountId: string, limit = 600): string[] {
  const db = getMobileDb()
  const rows = db.getAllSync<{ id: string; message_id_header: string }>(
    `SELECT id, message_id_header FROM messages
     WHERE account_id = ? AND (body_text <> '' OR body_html <> '')
     ORDER BY sent_at DESC LIMIT ?;`,
    [accountId, limit]
  )
  const keys = new Set<string>()
  const prefix = `${accountId}|`
  for (const r of rows) {
    if (r.id.startsWith(prefix)) {
      const suffix = r.id.slice(prefix.length)
      if (suffix) keys.add(suffix)
    }
    if (r.message_id_header) keys.add(r.message_id_header)
  }
  return Array.from(keys).slice(0, 1000)
}

export function listKnownImapUidsByFolder(
  accountId: string,
  previousStates: Record<string, { uidValidity?: number }>
): Record<string, { uidValidity: number; uids: number[] }> {
  const db = getMobileDb()
  const out: Record<string, { uidValidity: number; uids: number[] }> = {}
  for (const [folderPath, state] of Object.entries(previousStates)) {
    const uidValidity = Number(state?.uidValidity ?? 0)
    if (!uidValidity) continue
    const prefix = `${accountId}|${folderPath}|${uidValidity}|`
    const rows = db.getAllSync<{ remote_uid: number }>(
      `SELECT remote_uid FROM messages
       WHERE account_id = ? AND remote_folder = ? AND substr(id, 1, ?) = ? AND remote_uid > 0;`,
      [accountId, folderPath, prefix.length, prefix]
    )
    if (rows.length > 0) {
      out[folderPath] = { uidValidity, uids: rows.map((r) => Number(r.remote_uid)) }
    }
  }
  return out
}

export function updateImapMessageFlags(
  accountId: string,
  updates: Array<{ id: string; isRead: boolean; isStarred: boolean; isReplied: boolean }>
): number {
  if (updates.length === 0) return 0
  const db = getMobileDb()
  let changed = 0
  const touchedThreads = new Set<string>()
  db.withTransactionSync(() => {
    for (const u of updates) {
      const existing = db.getFirstSync<{
        thread_id: string
        is_read: number
        is_starred: number
        is_replied: number
      }>(
        'SELECT thread_id, is_read, is_starred, is_replied FROM messages WHERE id = ? AND account_id = ?;',
        [u.id, accountId]
      )
      if (!existing) continue
      const nextRead = u.isRead ? 1 : 0
      const nextStar = u.isStarred ? 1 : 0
      const nextReply = u.isReplied ? 1 : 0
      if (
        existing.is_read === nextRead &&
        existing.is_starred === nextStar &&
        existing.is_replied === nextReply
      ) {
        continue
      }
      db.runSync(
        'UPDATE messages SET is_read = ?, is_starred = ?, is_replied = ? WHERE id = ?;',
        [nextRead, nextStar, nextReply, u.id]
      )
      touchedThreads.add(existing.thread_id)
      changed += 1
    }

    for (const tid of touchedThreads) {
      const guard = getActiveMutationGuard(`thread:${tid}`)
      const msgs = db.getAllSync<{ is_read: number; is_starred: number; is_replied: number; is_self: number }>(
        'SELECT is_read, is_starred, is_replied, is_self FROM messages WHERE thread_id = ?;',
        [tid]
      )
      if (msgs.length === 0) continue
      let isRead = msgs.every((m) => Boolean(m.is_read) || Boolean(m.is_self))
      let isStarred = msgs.some((m) => Boolean(m.is_starred))
      const isReplied = msgs.some((m) => Boolean(m.is_replied) || Boolean(m.is_self))
      if (guard) {
        if (guard.isRead !== null && guard.isRead !== undefined) isRead = Boolean(guard.isRead)
        if (guard.isStarred !== null && guard.isStarred !== undefined) isStarred = Boolean(guard.isStarred)
      }
      db.runSync(
        'UPDATE threads SET is_read = ?, is_starred = ?, is_replied = ? WHERE id = ?;',
        [isRead ? 1 : 0, isStarred ? 1 : 0, isReplied ? 1 : 0, tid]
      )
    }
  })
  return changed
}

export function reconcileInboxThreads(
  accountId: string,
  remoteInboxThreadIds: Set<string>,
  opts?: { truncated?: boolean }
): number {
  const db = getMobileDb()
  const localInboxRows = db.getAllSync<{ id: string; last_message_at: number }>(
    "SELECT id, last_message_at FROM threads WHERE account_id = ? AND folder_role = 'inbox';",
    [accountId]
  )
  let oldestRemoteInboxAt: number | null = null
  const truncated = Boolean(opts?.truncated)
  if (truncated) {
    for (const row of localInboxRows) {
      if (remoteInboxThreadIds.has(row.id)) {
        if (oldestRemoteInboxAt === null || row.last_message_at < oldestRemoteInboxAt) {
          oldestRemoteInboxAt = row.last_message_at
        }
      }
    }
  }
  const staleIds: string[] = []
  for (const row of localInboxRows) {
    if (remoteInboxThreadIds.has(row.id)) continue
    if (getActiveMutationGuard(`thread:${row.id}`)) continue
    if (!truncated || oldestRemoteInboxAt === null || row.last_message_at >= oldestRemoteInboxAt) {
      staleIds.push(row.id)
    }
  }
  if (staleIds.length > 0) {
    db.withTransactionSync(() => {
      for (const tid of staleIds) {
        db.runSync("UPDATE threads SET folder_role = 'archive' WHERE id = ? AND folder_role = 'inbox';", [tid])
      }
    })
  }
  return staleIds.length
}

function initialsFor(name: string, email: string): string {
  const src = (name || email || '?').trim()
  const parts = src.split(/\s+/).filter(Boolean)
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase()
  }
  return src.slice(0, 2).toUpperCase()
}

function formatGroup(ts: number): 'Today' | 'Yesterday' | 'Earlier' {
  const now = new Date()
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startYesterday = startToday - 86_400_000
  if (ts >= startToday) return 'Today'
  if (ts >= startYesterday) return 'Yesterday'
  return 'Earlier'
}

function formatTimeLabel(ts: number): string {
  const d = new Date(ts)
  const grp = formatGroup(ts)
  if (grp === 'Today') {
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  }
  if (grp === 'Yesterday') return 'Yesterday'
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' })
}

function formatSizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function loadThreadMessages(threadId: string): MobileThreadItem['messages'] {
  const db = getMobileDb()
  const msgRows = db.getAllSync<Record<string, unknown>>(
    'SELECT * FROM messages WHERE thread_id = ? ORDER BY sent_at ASC;',
    [threadId]
  )
  return msgRows.map((r) => {
    let att: { filename: string; sizeLabel: string } | undefined
    try {
      const parsedAtts = JSON.parse(String(r.attachments_json || '[]')) as Array<{
        filename: string
        size: number
      }>
      if (parsedAtts.length > 0) {
        att = {
          filename: parsedAtts[0].filename,
          sizeLabel: formatSizeLabel(parsedAtts[0].size || 0)
        }
      }
    } catch {
      // Ignore malformed attachment JSON
    }

    const fromName = String(r.from_name || r.from_email || 'Unknown')
    const fromEmail = String(r.from_email || '')
    const sentAt = Number(r.sent_at || Date.now())
    return {
      id: String(r.id),
      fromName,
      fromEmail,
      initials: initialsFor(fromName, fromEmail),
      toLabel: String(r.to_label || 'to you'),
      timeLabel: formatTimeLabel(sentAt),
      dateLabel: new Date(sentAt).toLocaleDateString([], { month: 'short', day: 'numeric' }),
      snippet: String(r.snippet || ''),
      body: String(r.body_text || r.snippet || ''),
      bodyHtml: r.body_html ? String(r.body_html) : undefined,
      isSelf: Boolean(r.is_self),
      messageIdHeader: r.message_id_header ? String(r.message_id_header) : undefined,
      attachment: att
    }
  })
}

export function getLatestExternalSenderEmail(threadId: string): string | null {
  const db = getMobileDb()
  const row = db.getFirstSync<{ from_email: string }>(
    `SELECT from_email FROM messages
     WHERE thread_id = ? AND is_self = 0 AND from_email <> ''
     ORDER BY sent_at DESC LIMIT 1;`,
    [threadId]
  )
  return row?.from_email ?? null
}

export function loadThreadsForUi(accounts: StoredAccount[]): MobileThreadItem[] {
  const db = getMobileDb()
  const accountMap = new Map(accounts.map((a) => [a.id, a]))
  const threadRows = db.getAllSync<Record<string, unknown>>(
    'SELECT * FROM threads ORDER BY last_message_at DESC LIMIT 300;'
  )

  const out: MobileThreadItem[] = []
  for (const r of threadRows) {
    const acc = accountMap.get(String(r.account_id))
    if (!acc) continue
    const tid = String(r.id)
    const lastMessageAt = Number(r.last_message_at || Date.now())
    const fromName = String(r.latest_from_name || r.latest_from_email || 'Unknown')
    const fromEmail = String(r.latest_from_email || '')
    const rawRole = String(r.folder_role || 'inbox')
    const folderRole: MobileThreadItem['folderRole'] =
      rawRole === 'archive' || rawRole === 'trash' || rawRole === 'junk' ? rawRole : 'inbox'

    out.push({
      id: tid,
      accountId: acc.id,
      accountColor: acc.color,
      accountIcon: acc.icon,
      accountEmail: acc.email,
      accountName: acc.name,
      group: formatGroup(lastMessageAt),
      subject: String(r.subject || '(No subject)'),
      snippet: String(r.snippet || ''),
      latestFrom: { name: fromName, email: fromEmail },
      initials: initialsFor(fromName, fromEmail),
      lastMessageAt,
      timeLabel: formatTimeLabel(lastMessageAt),
      messageCount: Number(r.message_count || 1),
      isRead: Boolean(r.is_read),
      isStarred: Boolean(r.is_starred),
      isReplied: Boolean(r.is_replied),
      hasAttachments: Boolean(r.has_attachments),
      category: String(r.category) === 'updates' ? 'updates' : 'people',
      folderRole,
      signInCode: r.sign_in_code ? String(r.sign_in_code) : undefined,
      trackersBlocked: Number(r.trackers_blocked || 0),
      // Full messages & HTML bodies are loaded lazily from SQLite when a thread is opened
      messages: []
    })
  }

  return out
}

export function searchThreadIdsFts(textQuery: string): Set<string> | null {
  const trimmed = textQuery.trim()
  if (!trimmed) return null
  const db = getMobileDb()
  const safeTerms = trimmed
    .split(/\s+/)
    .map((term) => term.replace(/["'*^()-]/g, '').trim())
    .filter(Boolean)
  if (safeTerms.length === 0) return null
  const matchExpr = safeTerms.map((t) => `"${t}"*`).join(' AND ')
  try {
    const rows = db.getAllSync<{ thread_id: string }>(
      'SELECT DISTINCT thread_id FROM messages_fts WHERE messages_fts MATCH ? LIMIT 100;',
      [matchExpr]
    )
    return new Set(rows.map((r) => r.thread_id))
  } catch {
    return null
  }
}

export interface StoredCalendarEventRow {
  id: string
  accountId: string
  calendarId: string
  calendarName: string
  remoteId: string
  title: string
  description: string
  location: string
  startAt: number
  endAt: number
  allDay: boolean
  meetingUrl?: string
  attendees: Array<{ name?: string; email: string }>
  source: 'google' | 'microsoft' | 'ics' | 'local'
}

export interface StoredCalendarFeed {
  id: string
  name: string
  url: string
  color: string
  lastSyncAt?: number
}

export function upsertCalendarEvents(events: StoredCalendarEventRow[]): void {
  if (events.length === 0) return
  const db = getMobileDb()
  const now = Date.now()
  db.withTransactionSync(() => {
    for (const ev of events) {
      db.runSync(
        `INSERT INTO calendar_events (
          id, account_id, calendar_id, calendar_name, remote_id, title, description,
          location, start_at, end_at, all_day, meeting_url, attendees_json, source, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          calendar_name = excluded.calendar_name,
          title = excluded.title,
          description = excluded.description,
          location = excluded.location,
          start_at = excluded.start_at,
          end_at = excluded.end_at,
          all_day = excluded.all_day,
          meeting_url = excluded.meeting_url,
          attendees_json = excluded.attendees_json,
          updated_at = excluded.updated_at;`,
        [
          ev.id,
          ev.accountId,
          ev.calendarId,
          ev.calendarName,
          ev.remoteId,
          ev.title,
          ev.description || '',
          ev.location || '',
          ev.startAt,
          ev.endAt,
          ev.allDay ? 1 : 0,
          ev.meetingUrl ?? null,
          JSON.stringify(ev.attendees || []),
          ev.source,
          now
        ]
      )
    }
  })
}

export function deleteCalendarEventById(id: string): void {
  const db = getMobileDb()
  db.runSync('DELETE FROM calendar_events WHERE id = ?;', [id])
}

export function listCalendarFeeds(): StoredCalendarFeed[] {
  const db = getMobileDb()
  const rows = db.getAllSync<Record<string, unknown>>(
    'SELECT * FROM calendar_feeds ORDER BY rowid ASC;'
  )
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    url: String(r.url),
    color: String(r.color || '#3B82F6'),
    lastSyncAt: r.last_sync_at != null ? Number(r.last_sync_at) : undefined
  }))
}

export function upsertCalendarFeed(feed: StoredCalendarFeed): void {
  const db = getMobileDb()
  db.runSync(
    `INSERT INTO calendar_feeds (id, name, url, color, last_sync_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       url = excluded.url,
       color = excluded.color,
       last_sync_at = excluded.last_sync_at;`,
    [feed.id, feed.name, feed.url, feed.color, feed.lastSyncAt ?? null]
  )
}

export function deleteCalendarFeedById(id: string): void {
  const db = getMobileDb()
  db.withTransactionSync(() => {
    db.runSync('DELETE FROM calendar_events WHERE calendar_id = ?;', [id])
    db.runSync('DELETE FROM calendar_feeds WHERE id = ?;', [id])
  })
}

function formatDuration(startAt: number, endAt: number, allDay: boolean): string {
  if (allDay) return 'All day'
  const mins = Math.max(15, Math.round((endAt - startAt) / 60_000))
  if (mins < 60) return `${mins}m`
  const h = Math.floor(mins / 60)
  const rem = mins % 60
  return rem === 0 ? `${h}h` : `${h}h ${rem}m`
}

export function loadCalendarEventsForUi(accounts: StoredAccount[]): MobileCalendarItem[] {
  const db = getMobileDb()
  const accountMap = new Map(accounts.map((a) => [a.id, a]))
  const feedMap = new Map(listCalendarFeeds().map((f) => [f.id, f]))
  const now = Date.now()
  const rangeStart = now - 14 * 86_400_000
  const rangeEnd = now + 60 * 86_400_000

  const rows = db.getAllSync<Record<string, unknown>>(
    `SELECT * FROM calendar_events
     WHERE end_at >= ? AND start_at <= ?
     ORDER BY all_day DESC, start_at ASC;`,
    [rangeStart, rangeEnd]
  )

  return rows.map((r) => {
    const accountId = String(r.account_id)
    const acc = accountMap.get(accountId)
    const feed = feedMap.get(String(r.calendar_id))
    const startAt = Number(r.start_at)
    const endAt = Number(r.end_at)
    const allDay = Boolean(r.all_day)
    const startDate = new Date(startAt)
    const endDate = new Date(endAt)

    let attendees: CalendarEvent['attendees'] = []
    try {
      attendees = JSON.parse(String(r.attendees_json || '[]')) as CalendarEvent['attendees']
    } catch {}

    const dowNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    const dayLabel = dowNames[startDate.getDay()] || 'Today'

    return {
      id: String(r.id),
      accountId: acc?.id ?? accountId,
      accountName: acc?.name ?? feed?.name ?? 'Local',
      accountEmail: acc?.email ?? '',
      accountColor: acc?.color ?? feed?.color ?? '#3B82F6',
      accountIcon: acc?.icon ?? 'home',
      calendarId: String(r.calendar_id || 'primary'),
      calendarName: String(r.calendar_name || acc?.name || 'Calendar'),
      remoteId: String(r.remote_id || r.id),
      title: String(r.title || '(No title)'),
      description: String(r.description || ''),
      location: String(r.location || ''),
      startAt,
      endAt,
      allDay,
      meetingUrl: r.meeting_url ? String(r.meeting_url) : undefined,
      attendees,
      status: 'confirmed',
      source: (String(r.source || 'local') as CalendarEvent['source']),
      readOnly: String(r.source) === 'ics',
      dayKey: 'thu',
      dayLabel,
      startLabel: allDay
        ? 'All day'
        : startDate.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
      endLabel: allDay
        ? ''
        : endDate.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
      durationLabel: formatDuration(startAt, endAt, allDay)
    }
  })
}

export function listDrafts(): LocalDraft[] {
  return listDraftsFromDb(getMobileDb())
}

export function getDraftById(id: string): LocalDraft | null {
  return getDraftByIdFromDb(getMobileDb(), id)
}

export function upsertDraft(draft: LocalDraft): void {
  upsertDraftInDb(getMobileDb(), draft)
}

export function deleteDraftById(id: string): void {
  deleteDraftByIdInDb(getMobileDb(), id)
}
