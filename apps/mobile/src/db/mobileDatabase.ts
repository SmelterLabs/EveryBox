import * as Crypto from 'expo-crypto'
import * as SQLite from 'expo-sqlite'
import {
  cleanEmailAddress,
  stripHiddenCharacters,
  type Account,
  type AccountIconId,
  type AccountRowStyle,
  type ArrivedMessage,
  type CalendarEvent,
  type InboxCategory,
  type ThemeId
} from '@everybox/shared'
import type {
  MobileCalendarItem,
  MobileFolder,
  MobileImplicitEvent,
  MobileInvite,
  MobileFolderRole,
  MobileFolderView,
  MobileThreadItem
} from '../data/demoData'
import { getSecret, setSecret } from '../../modules/everybox-mail-native/src'
import { openEncryptedDatabase } from './encryptedOpen'
import { mayHaveBeenSent, sendFailureReason, type SourceDraftRef } from '../data/composeLogic'
import { parseSavedListPaneWidth } from '../data/paneLayout'

export interface StoredAccount extends Account {
  /** For an account synced through the desktop: what kind it is there, once the desktop has said */
  desktopProvider?: string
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
  action:
    | 'archive'
    | 'unarchive'
    | 'trash'
    | 'delete'
    | 'read'
    | 'unread'
    | 'star'
    | 'unstar'
    | 'move'
    | 'send'
  payloadJson: string
  status: 'pending' | 'in_flight' | 'failed'
  attempts: number
  nextRetryAt: number
  sendAfter?: number
  lastError?: string | null
  createdAt: number
}

export interface MutationGuard {
  guardKey: string
  accountId: string
  folderRole?: string | null
  folderName?: string | null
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
  folderRole?: MobileFolderRole
  /** The custom folder's name when `folderRole` is `custom`; left undefined by sources that do not know it. */
  folderName?: string | null
  /** JSON array of label names; left undefined by sources that do not know it. */
  labelsJson?: string
  /** The message's meeting invite as JSON; null clears it, undefined leaves the stored one alone. */
  calendarInviteJson?: string | null
  messageIdHeader: string
  fromName: string
  fromEmail: string
  toLabel: string
  toJson?: string
  ccJson?: string
  bccJson?: string
  listUnsubscribe?: string | null
  subject: string
  snippet: string
  bodyText: string
  bodyHtml: string
  bodyOmitted?: boolean
  attachmentsJson: string
  sentAt: number
  isSelf: boolean
  /** Whether the receiving mail server vouched for the sender's domain; undefined leaves the stored answer alone. */
  senderVerified?: boolean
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
  folderRole: MobileFolderRole
  folderName?: string | null
  labelsJson?: string
  /** A meeting found in the conversation's text, as JSON; null clears it, undefined leaves it alone. */
  implicitEventJson?: string | null
  signInCode?: string | null
  scamWarning?: string | null
  listUnsubscribe?: string | null
  trackersBlocked: number
}

export interface StoredDraft {
  id: string
  accountId: string
  threadId?: string | null
  mode?: string | null
  toText: string
  ccText: string
  bccText: string
  subject: string
  bodyText: string
  inReplyTo?: string | null
  referencesHeader?: string | null
  updatedAt: number
}

// Older builds kept an unencrypted database under this name; it is migrated once and then deleted
const LEGACY_DB_NAME = 'everybox.sqlite'
const DB_NAME = 'everybox-encrypted.sqlite'
const CURRENT_SCHEMA_VERSION = 15
export const MAX_QUEUE_ATTEMPTS = 5

const VALID_FOLDER_ROLES = new Set<MobileFolderRole>([
  'inbox',
  'sent',
  'drafts',
  'archive',
  'trash',
  'junk',
  'custom'
])

const VALID_FOLDER_VIEWS = new Set<MobileFolderView>([
  'inbox',
  'sent',
  'drafts',
  'archive',
  'trash',
  'junk',
  'starred',
  'all'
])

function normalizeFolderRole(raw: unknown, fallback: MobileFolderRole = 'inbox'): MobileFolderRole {
  const s = String(raw || '').toLowerCase() as MobileFolderRole
  return VALID_FOLDER_ROLES.has(s) ? s : fallback
}

function addColumnIfMissing(
  db: SQLite.SQLiteDatabase,
  table: string,
  column: string,
  definition: string
): void {
  const cols = db.getAllSync<{ name: string }>(`PRAGMA table_info(${table});`)
  if (!cols.some((c) => c.name === column)) {
    db.execSync(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`)
  }
}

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
    db.execSync('PRAGMA synchronous = NORMAL;')
    db.execSync('PRAGMA cache_size = -16000;')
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
      addColumnIfMissing(db, 'messages', 'folder_role', "TEXT NOT NULL DEFAULT 'inbox'")
      addColumnIfMissing(db, 'messages', 'to_json', "TEXT NOT NULL DEFAULT '[]'")
      addColumnIfMissing(db, 'messages', 'cc_json', "TEXT NOT NULL DEFAULT '[]'")
      addColumnIfMissing(db, 'messages', 'bcc_json', "TEXT NOT NULL DEFAULT '[]'")
      addColumnIfMissing(db, 'messages', 'list_unsubscribe', 'TEXT')

      addColumnIfMissing(db, 'threads', 'scam_warning', 'TEXT')
      addColumnIfMissing(db, 'threads', 'list_unsubscribe', 'TEXT')

      addColumnIfMissing(db, 'offline_queue', 'send_after', 'INTEGER NOT NULL DEFAULT 0')

      db.execSync(`
        CREATE TABLE IF NOT EXISTS drafts (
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
        CREATE INDEX IF NOT EXISTS idx_drafts_account_updated ON drafts(account_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_messages_account_remote_id ON messages(account_id, remote_id);
      `)

      // Backfill messages.folder_role for existing rows from remote_folder or parent threads.folder_role
      db.execSync(`
        UPDATE messages
        SET folder_role = CASE
          WHEN LOWER(remote_folder) LIKE '%sent%' THEN 'sent'
          WHEN LOWER(remote_folder) LIKE '%draft%' THEN 'drafts'
          WHEN LOWER(remote_folder) LIKE '%trash%' OR LOWER(remote_folder) LIKE '%deleted%' THEN 'trash'
          WHEN LOWER(remote_folder) LIKE '%junk%' OR LOWER(remote_folder) LIKE '%spam%' THEN 'junk'
          ELSE COALESCE(
            (SELECT t.folder_role FROM threads t WHERE t.id = messages.thread_id),
            'inbox'
          )
        END;
      `)
    }
    if (version < 9) {
      // Added ahead of the version 6 step below: it recomputes threads, which reads these columns
      addColumnIfMissing(db, 'threads', 'folder_name', 'TEXT')
      addColumnIfMissing(db, 'threads', 'labels_json', "TEXT NOT NULL DEFAULT '[]'")
      addColumnIfMissing(db, 'messages', 'folder_name', 'TEXT')
      addColumnIfMissing(db, 'messages', 'labels_json', "TEXT NOT NULL DEFAULT '[]'")
      addColumnIfMissing(db, 'mutation_guards', 'folder_name', 'TEXT')
    }
    if (version < 6) {
      // Re-classify any stored messages whose remote_folder clearly indicates a non-inbox folder,
      // recompute every existing thread's folder_role/aggregates from its stored messages, and
      // clear incremental sync cursors once so the next sync reconciles Inbox/Sent cleanly.
      db.execSync(`
        UPDATE messages
        SET folder_role = CASE
          WHEN LOWER(remote_folder) LIKE '%sent%' THEN 'sent'
          WHEN LOWER(remote_folder) LIKE '%draft%' THEN 'drafts'
          WHEN LOWER(remote_folder) LIKE '%trash%' OR LOWER(remote_folder) LIKE '%deleted%' THEN 'trash'
          WHEN LOWER(remote_folder) LIKE '%junk%' OR LOWER(remote_folder) LIKE '%spam%' THEN 'junk'
          WHEN LOWER(remote_folder) LIKE '%archive%' OR LOWER(remote_folder) LIKE '%all mail%' THEN 'archive'
          ELSE folder_role
        END;
      `)
      if (typeof db.getAllSync === 'function') {
        const allThreads = db.getAllSync<{ id: string }>('SELECT id FROM threads;')
        if (allThreads.length > 0) {
          recomputeThreadsFromMessages(
            db,
            allThreads.map((t) => t.id)
          )
        }
      }
      db.execSync(
        'UPDATE accounts SET gmail_history_id = NULL, graph_delta_links_json = NULL, imap_sync_state_json = NULL;'
      )
    }
    if (version < 7) {
      db.execSync(`
        CREATE TABLE IF NOT EXISTS messages_fts_rowids (
          message_id TEXT PRIMARY KEY,
          fts_rowid INTEGER NOT NULL
        );

        DELETE FROM messages_fts_rowids;
        INSERT OR REPLACE INTO messages_fts_rowids (message_id, fts_rowid)
        SELECT message_id, rowid FROM messages_fts;

        DROP TRIGGER IF EXISTS trg_messages_ai;
        DROP TRIGGER IF EXISTS trg_messages_ad;
        DROP TRIGGER IF EXISTS trg_messages_au;

        CREATE TRIGGER trg_messages_ai AFTER INSERT ON messages BEGIN
          DELETE FROM messages_fts_rowids WHERE message_id = new.id;
          INSERT INTO messages_fts(message_id, thread_id, account_id, from_name, from_email, subject, body_text)
          VALUES (new.id, new.thread_id, new.account_id, new.from_name, new.from_email, new.subject, new.body_text);
          INSERT INTO messages_fts_rowids(message_id, fts_rowid)
          VALUES (new.id, last_insert_rowid());
        END;

        CREATE TRIGGER trg_messages_ad AFTER DELETE ON messages BEGIN
          DELETE FROM messages_fts
          WHERE rowid = (SELECT fts_rowid FROM messages_fts_rowids WHERE message_id = old.id);
          DELETE FROM messages_fts_rowids WHERE message_id = old.id;
        END;

        CREATE TRIGGER trg_messages_au AFTER UPDATE OF from_name, from_email, subject, body_text ON messages
        WHEN old.from_name IS NOT new.from_name
          OR old.from_email IS NOT new.from_email
          OR old.subject IS NOT new.subject
          OR old.body_text IS NOT new.body_text
        BEGIN
          DELETE FROM messages_fts
          WHERE rowid = (SELECT fts_rowid FROM messages_fts_rowids WHERE message_id = old.id);
          DELETE FROM messages_fts_rowids WHERE message_id = old.id;
          INSERT INTO messages_fts(message_id, thread_id, account_id, from_name, from_email, subject, body_text)
          VALUES (new.id, new.thread_id, new.account_id, new.from_name, new.from_email, new.subject, new.body_text);
          INSERT INTO messages_fts_rowids(message_id, fts_rowid)
          VALUES (new.id, last_insert_rowid());
        END;
      `)
    }
    if (version < 8) {
      db.execSync(`
        CREATE INDEX IF NOT EXISTS idx_messages_account_msgid
          ON messages(account_id, message_id_header);
        CREATE INDEX IF NOT EXISTS idx_threads_account_last_msg
          ON threads(account_id, last_message_at DESC);
      `)
    }
    if (version < 9) {
      // Custom folders per account, and where each message and conversation is filed
      db.execSync(`
        CREATE TABLE IF NOT EXISTS folders (
          id TEXT PRIMARY KEY,
          account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          remote_id TEXT NOT NULL,
          name TEXT NOT NULL,
          path TEXT NOT NULL DEFAULT '',
          role TEXT NOT NULL DEFAULT 'custom',
          parent_path TEXT,
          delimiter TEXT NOT NULL DEFAULT '/',
          unread_count INTEGER NOT NULL DEFAULT 0,
          total_count INTEGER NOT NULL DEFAULT 0,
          color TEXT,
          sort_order INTEGER NOT NULL DEFAULT 0,
          is_pinned INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_folders_account ON folders(account_id, sort_order, name);
      `)
      db.execSync(`
        CREATE INDEX IF NOT EXISTS idx_messages_custom_folder
          ON messages(account_id, folder_name) WHERE folder_role = 'custom';
      `)
    }
    if (version < 10) {
      // Meeting invites on messages, and meetings found in a conversation's text
      addColumnIfMissing(db, 'messages', 'calendar_invite_json', 'TEXT')
      addColumnIfMissing(db, 'threads', 'implicit_event_json', 'TEXT')
    }
    if (version >= 1 && version < 11) {
      // New installs follow the device's region. An install from before that setting keeps the Sunday
      // week start and AM/PM hour labels it has always shown
      db.execSync(`
        INSERT OR IGNORE INTO kv_settings (key, value) VALUES ('firstDayOfWeek', 'sunday');
        INSERT OR IGNORE INTO kv_settings (key, value) VALUES ('hourLabels', 'us');
      `)
    }
    if (version < 12) {
      // NULL until the mail server was asked: mail stored before this is judged by the next syncs
      addColumnIfMissing(db, 'messages', 'sender_verified', 'INTEGER')
    }
    if (version < 13) {
      addColumnIfMissing(db, 'accounts', 'desktop_provider', 'TEXT')
      // Earlier versions did not tell a refused message from one whose confirmation was lost
      db.execSync(`
        UPDATE offline_queue SET last_error = 'This message failed in an older version of the app, so it may have been sent.'
        WHERE action = 'send' AND status = 'failed';
      `)
    }
    if (version < 14) {
      db.execSync(`
        CREATE TABLE IF NOT EXISTS contacts_cache (
          email_lower TEXT PRIMARY KEY,
          from_email TEXT NOT NULL,
          from_name TEXT,
          search_names TEXT NOT NULL DEFAULT '',
          msg_count INTEGER NOT NULL,
          last_sent_at INTEGER NOT NULL,
          dirty INTEGER NOT NULL DEFAULT 0
        );

        DROP INDEX IF EXISTS idx_contacts_cache_rank;
        CREATE INDEX IF NOT EXISTS idx_contacts_cache_rank
          ON contacts_cache(msg_count DESC, last_sent_at DESC, email_lower, from_name, search_names, from_email);

        CREATE INDEX IF NOT EXISTS idx_contacts_cache_dirty
          ON contacts_cache(email_lower)
          WHERE dirty = 1;

        CREATE INDEX IF NOT EXISTS idx_messages_contacts_cover
          ON messages(LOWER(from_email), sent_at, from_name, from_email)
          WHERE is_self = 0 AND from_email LIKE '%@%';

        DELETE FROM contacts_cache;
        INSERT INTO contacts_cache (email_lower, from_email, from_name, search_names, msg_count, last_sent_at, dirty)
        SELECT
          LOWER(from_email) AS email_lower,
          MAX(from_email) AS from_email,
          MAX(from_name) AS from_name,
          COALESCE(GROUP_CONCAT(DISTINCT NULLIF(from_name, '')), '') AS search_names,
          COUNT(*) AS msg_count,
          MAX(sent_at) AS last_sent_at,
          0 AS dirty
        FROM messages
        WHERE is_self = 0 AND from_email LIKE '%@%'
        GROUP BY LOWER(from_email);

        DROP TRIGGER IF EXISTS trg_contacts_ai;
        DROP TRIGGER IF EXISTS trg_contacts_ad;
        DROP TRIGGER IF EXISTS trg_contacts_au;

        CREATE TRIGGER trg_contacts_ai AFTER INSERT ON messages
        WHEN new.is_self = 0 AND new.from_email LIKE '%@%'
        BEGIN
          INSERT INTO contacts_cache (email_lower, from_email, from_name, search_names, msg_count, last_sent_at, dirty)
          VALUES (
            LOWER(new.from_email),
            new.from_email,
            new.from_name,
            COALESCE(new.from_name, ''),
            1,
            new.sent_at,
            0
          )
          ON CONFLICT(email_lower) DO UPDATE SET
            from_email = CASE
              WHEN excluded.from_email > contacts_cache.from_email THEN excluded.from_email
              ELSE contacts_cache.from_email
            END,
            from_name = CASE
              WHEN COALESCE(excluded.from_name, '') > COALESCE(contacts_cache.from_name, '') THEN excluded.from_name
              ELSE contacts_cache.from_name
            END,
            search_names = CASE
              WHEN excluded.from_name IS NULL OR excluded.from_name = '' THEN contacts_cache.search_names
              WHEN contacts_cache.search_names = '' THEN excluded.from_name
              WHEN INSTR(',' || contacts_cache.search_names || ',', ',' || excluded.from_name || ',') > 0 THEN contacts_cache.search_names
              ELSE contacts_cache.search_names || ',' || excluded.from_name
            END,
            msg_count = contacts_cache.msg_count + 1,
            last_sent_at = MAX(contacts_cache.last_sent_at, excluded.last_sent_at);
        END;

        CREATE TRIGGER trg_contacts_ad AFTER DELETE ON messages
        WHEN old.is_self = 0 AND old.from_email LIKE '%@%'
        BEGIN
          UPDATE contacts_cache
          SET
            msg_count = msg_count - 1,
            dirty = 1
          WHERE email_lower = LOWER(old.from_email);
          DELETE FROM contacts_cache
          WHERE email_lower = LOWER(old.from_email) AND msg_count <= 0;
        END;

        CREATE TRIGGER trg_contacts_au AFTER UPDATE OF from_email, from_name, sent_at, is_self ON messages
        WHEN old.from_email IS NOT new.from_email
          OR old.from_name IS NOT new.from_name
          OR old.sent_at IS NOT new.sent_at
          OR old.is_self IS NOT new.is_self
        BEGIN
          DELETE FROM contacts_cache WHERE email_lower IN (LOWER(old.from_email), LOWER(new.from_email));
          INSERT INTO contacts_cache (email_lower, from_email, from_name, search_names, msg_count, last_sent_at, dirty)
          SELECT
            LOWER(from_email),
            MAX(from_email),
            MAX(from_name),
            COALESCE(GROUP_CONCAT(DISTINCT NULLIF(from_name, '')), ''),
            COUNT(*),
            MAX(sent_at),
            0
          FROM messages
          WHERE is_self = 0 AND from_email LIKE '%@%' AND LOWER(from_email) = LOWER(old.from_email)
          GROUP BY LOWER(from_email);
          INSERT OR REPLACE INTO contacts_cache (email_lower, from_email, from_name, search_names, msg_count, last_sent_at, dirty)
          SELECT
            LOWER(from_email),
            MAX(from_email),
            MAX(from_name),
            COALESCE(GROUP_CONCAT(DISTINCT NULLIF(from_name, '')), ''),
            COUNT(*),
            MAX(sent_at),
            0
          FROM messages
          WHERE is_self = 0 AND from_email LIKE '%@%' AND LOWER(from_email) = LOWER(new.from_email)
          GROUP BY LOWER(from_email);
        END;

        CREATE INDEX IF NOT EXISTS idx_messages_known_with_body
          ON messages(account_id, sent_at DESC, id)
          WHERE body_text <> '' OR body_html <> '';

        CREATE INDEX IF NOT EXISTS idx_messages_inbox_unverified
          ON messages(account_id, sent_at DESC, id, remote_id, from_email)
          WHERE folder_role = 'inbox' AND sender_verified IS NULL;

        CREATE INDEX IF NOT EXISTS idx_threads_folder_last_msg
          ON threads(folder_role, last_message_at DESC);

        CREATE INDEX IF NOT EXISTS idx_threads_other_last_msg
          ON threads(last_message_at DESC)
          WHERE folder_role NOT IN ('inbox', 'custom');

        CREATE INDEX IF NOT EXISTS idx_threads_inbox_unread
          ON threads(folder_role, is_read, account_id)
          WHERE folder_role = 'inbox' AND is_read = 0;

        CREATE INDEX IF NOT EXISTS idx_threads_starred
          ON threads(is_starred, account_id, folder_role)
          WHERE is_starred = 1 AND folder_role NOT IN ('trash', 'junk');

        CREATE INDEX IF NOT EXISTS idx_messages_custom_folder_cover
          ON messages(thread_id, folder_name)
          WHERE folder_role = 'custom' AND folder_name IS NOT NULL AND folder_name <> '';

        CREATE INDEX IF NOT EXISTS idx_messages_thread_recompute
          ON messages(
            thread_id, sent_at ASC, id, from_name, from_email, snippet,
            attachments_json, is_self, is_read, is_starred, is_replied,
            folder_role, folder_name, list_unsubscribe
          );

        CREATE INDEX IF NOT EXISTS idx_cal_events_account_source
          ON calendar_events(account_id, source);
      `)
    }
    if (version < 15) {
      addColumnIfMissing(db, 'calendar_events', 'status', "TEXT NOT NULL DEFAULT 'confirmed'")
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

export interface SavedPreferences {
  themeId: ThemeId
  rowStyle: AccountRowStyle
  activeFolder: MobileFolderView
  focusAccountId: string | null
  category: InboxCategory
  unreadOnly: boolean
  /** Thread list width the person dragged the tablet divider to; null means the layout's default */
  listPaneWidth: number | null
}

export function loadSavedPreferences(): SavedPreferences {
  const savedTheme = getKvSetting('themeId') as ThemeId | null
  const savedRowStyle = getKvSetting('rowStyle') as AccountRowStyle | null
  const rawFolder = getKvSetting('activeFolder') as MobileFolderView | null
  const activeFolder: MobileFolderView =
    rawFolder && VALID_FOLDER_VIEWS.has(rawFolder) ? rawFolder : 'inbox'
  const rawFocus = getKvSetting('focusAccountId')
  const focusAccountId = rawFocus && rawFocus.trim().length > 0 ? rawFocus.trim() : null
  const rawCategory = getKvSetting('category')
  const category: InboxCategory =
    rawCategory === 'people' || rawCategory === 'updates' || rawCategory === 'all'
      ? rawCategory
      : 'all'
  const rawUnread = getKvSetting('unreadOnly')
  const unreadOnly = rawUnread === '1' || rawUnread === 'true'
  return {
    themeId: savedTheme ?? 'dark',
    rowStyle: savedRowStyle ?? 'gradient',
    activeFolder,
    focusAccountId,
    category,
    unreadOnly,
    listPaneWidth: parseSavedListPaneWidth(getKvSetting('listPaneWidth'))
  }
}

export function savePreference(
  key: keyof SavedPreferences,
  value: string | boolean | null
): void {
  const db = getMobileDb()
  if (value === null) {
    db.runSync('DELETE FROM kv_settings WHERE key = ?;', [key])
    return
  }
  const serialized = typeof value === 'boolean' ? (value ? '1' : '0') : String(value)
  setKvSetting(key, serialized)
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
    lastError: r.last_error ? String(r.last_error) : undefined,
    desktopProvider: r.desktop_provider ? String(r.desktop_provider) : undefined
  }))
}

export function setDesktopProvider(accountId: string, provider: string): void {
  getMobileDb().runSync('UPDATE accounts SET desktop_provider = ? WHERE id = ?;', [provider, accountId])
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

export function setAccountEnabled(accountId: string, enabled: boolean): void {
  const db = getMobileDb()
  db.runSync('UPDATE accounts SET is_enabled = ? WHERE id = ?;', [enabled ? 1 : 0, accountId])
}

export function deleteAccountById(accountId: string): void {
  const db = getMobileDb()
  db.withTransactionSync(() => {
    db.runSync('DELETE FROM mutation_guards WHERE account_id = ?;', [accountId])
    // Calendar events have no foreign key to the account, so they are removed with it here
    db.runSync('DELETE FROM calendar_events WHERE account_id = ?;', [accountId])
    db.runSync('DELETE FROM accounts WHERE id = ?;', [accountId])
    db.runSync('DELETE FROM kv_settings WHERE key = ?;', [`senderJudged:${accountId}`])
    const rawHolds = db.getFirstSync<{ value: string }>('SELECT value FROM kv_settings WHERE key = ?;', ['schedulingHolds'])?.value
    if (rawHolds) {
      try {
        const parsed = JSON.parse(rawHolds)
        if (Array.isArray(parsed)) {
          const kept = parsed.filter((b) => !b || typeof b !== 'object' || (b as { accountId?: unknown }).accountId !== accountId)
          if (kept.length !== parsed.length) {
            db.runSync('INSERT OR REPLACE INTO kv_settings (key, value) VALUES (?, ?);', ['schedulingHolds', JSON.stringify(kept)])
          }
        }
      } catch {
        // Ignore malformed kv value
      }
    }
    rebuildContactsCache(db)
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

function getActiveMutationGuardWithDb(
  db: SQLite.SQLiteDatabase,
  guardKey: string,
  now = Date.now()
): MutationGuard | null {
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
    folderName: r.folder_name ? String(r.folder_name) : null,
    isDeleted: Number(r.is_deleted || 0),
    isRead: r.is_read != null ? Number(r.is_read) : null,
    isStarred: r.is_starred != null ? Number(r.is_starred) : null,
    queueId: r.queue_id ? String(r.queue_id) : null,
    recordedAt: Number(r.recorded_at),
    expiresAt: r.expires_at != null ? Number(r.expires_at) : null
  }
}

export function getActiveMutationGuard(guardKey: string, now = Date.now()): MutationGuard | null {
  return getActiveMutationGuardWithDb(getMobileDb(), guardKey, now)
}

export function enqueueThreadMutation(opts: {
  accountId: string
  threadId: string
  action: 'archive' | 'unarchive' | 'trash' | 'delete' | 'read' | 'unread' | 'star' | 'unstar'
}): string {
  const db = getMobileDb()
  const now = Date.now()
  const queueId = `q-${now}-${Math.random().toString(36).slice(2, 8)}`

  db.withTransactionSync(() => {
    const accountRow = db.getFirstSync<{ provider: string }>(
      'SELECT provider FROM accounts WHERE id = ?;',
      [opts.accountId]
    )
    const isImap = accountRow?.provider === 'imap'

    // Capture message folder/UID and remoteId snapshot for IMAP/Gmail/Graph actions.
    // For IMAP archive/trash, only snapshot inbox messages so Sent messages are never moved out of IMAP Sent.
    // Deleting for good takes only the messages that are in Trash: mail of the conversation filed elsewhere stays.
    let msgs: Array<{ remote_uid: number; remote_id: string; remote_folder: string }> = []
    if (isImap && (opts.action === 'archive' || opts.action === 'trash')) {
      msgs = db.getAllSync<{ remote_uid: number; remote_id: string; remote_folder: string }>(
        "SELECT remote_uid, remote_id, remote_folder FROM messages WHERE thread_id = ? AND folder_role = 'inbox';",
        [opts.threadId]
      )
    }
    // Only these are asked of the server, so only these are marked here; without any, all messages are
    const onlyInbox = msgs.length > 0
    // Except on IMAP, moving a conversation to Trash takes its Sent messages along; here they are marked
    // so only by the next sync, and until then the guard of that move tells.
    const inTrash =
      !isImap && getActiveMutationGuardWithDb(db, `thread:${opts.threadId}`, now)?.folderRole === 'trash'
        ? "folder_role IN ('trash', 'sent')"
        : "folder_role = 'trash'"
    if (opts.action === 'delete') {
      msgs = db.getAllSync<{ remote_uid: number; remote_id: string; remote_folder: string }>(
        `SELECT remote_uid, remote_id, remote_folder FROM messages WHERE thread_id = ? AND ${inTrash};`,
        [opts.threadId]
      )
    } else if (msgs.length === 0) {
      msgs = db.getAllSync<{ remote_uid: number; remote_id: string; remote_folder: string }>(
        'SELECT remote_uid, remote_id, remote_folder FROM messages WHERE thread_id = ?;',
        [opts.threadId]
      )
    }

    const payload = JSON.stringify({
      threadId: opts.threadId,
      targets: msgs.map((m) => ({
        uid: m.remote_uid,
        remoteId: m.remote_id,
        folderPath: m.remote_folder
      })),
      // For undo
      before: db.getAllSync<{ id: string; folder_role: string }>('SELECT id, folder_role FROM messages WHERE thread_id = ?;', [
        opts.threadId
      ])
    })

    // Where the rest of the conversation is after its trashed messages were deleted, if any is left
    let keptFolder: string | null = null
    if (opts.action === 'archive') {
      db.runSync("UPDATE threads SET folder_role = 'archive' WHERE id = ?;", [opts.threadId])
      db.runSync(
        "UPDATE messages SET folder_role = 'archive' WHERE thread_id = ? AND folder_role = 'inbox';",
        [opts.threadId]
      )
    } else if (opts.action === 'unarchive') {
      db.runSync("UPDATE threads SET folder_role = 'inbox' WHERE id = ?;", [opts.threadId])
      const nonSentCount = db.getFirstSync<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM messages WHERE thread_id = ? AND folder_role != 'sent';",
        [opts.threadId]
      )
      if ((nonSentCount?.cnt ?? 0) > 0) {
        db.runSync(
          "UPDATE messages SET folder_role = 'inbox' WHERE thread_id = ? AND folder_role != 'sent';",
          [opts.threadId]
        )
      } else {
        db.runSync("UPDATE messages SET folder_role = 'inbox' WHERE thread_id = ?;", [opts.threadId])
      }
    } else if (opts.action === 'trash') {
      db.runSync("UPDATE threads SET folder_role = 'trash' WHERE id = ?;", [opts.threadId])
      const moved = onlyInbox ? "folder_role = 'inbox'" : isImap ? '1 = 1' : "folder_role != 'sent'"
      db.runSync(`UPDATE messages SET folder_role = 'trash' WHERE thread_id = ? AND ${moved};`, [opts.threadId])
    } else if (opts.action === 'delete') {
      const affectedContactEmails = db
        .getAllSync<{ from_email: string }>(
          `SELECT DISTINCT from_email FROM messages WHERE thread_id = ? AND ${inTrash} AND is_self = 0 AND from_email LIKE '%@%';`,
          [opts.threadId]
        )
        .map((r) => r.from_email)
      db.runSync(`DELETE FROM messages WHERE thread_id = ? AND ${inTrash};`, [opts.threadId])
      keptFolder =
        db.getFirstSync<{ folder_role: string }>(
          'SELECT folder_role FROM messages WHERE thread_id = ? ORDER BY sent_at DESC LIMIT 1;',
          [opts.threadId]
        )?.folder_role ?? null
      if (keptFolder) {
        db.runSync(
          'UPDATE threads SET folder_role = ?, message_count = (SELECT COUNT(*) FROM messages WHERE thread_id = ?) WHERE id = ?;',
          [keptFolder, opts.threadId, opts.threadId]
        )
      } else {
        db.runSync('DELETE FROM threads WHERE id = ?;', [opts.threadId])
      }
      refreshContactsCacheForEmails(db, affectedContactEmails)
    } else if (opts.action === 'read') {
      db.runSync('UPDATE threads SET is_read = 1 WHERE id = ?;', [opts.threadId])
      db.runSync('UPDATE messages SET is_read = 1 WHERE thread_id = ?;', [opts.threadId])
    } else if (opts.action === 'unread') {
      db.runSync('UPDATE threads SET is_read = 0 WHERE id = ?;', [opts.threadId])
      db.runSync('UPDATE messages SET is_read = 0 WHERE thread_id = ?;', [opts.threadId])
    } else if (opts.action === 'star') {
      db.runSync('UPDATE threads SET is_starred = 1 WHERE id = ?;', [opts.threadId])
      db.runSync('UPDATE messages SET is_starred = 1 WHERE thread_id = ?;', [opts.threadId])
    } else if (opts.action === 'unstar') {
      db.runSync('UPDATE threads SET is_starred = 0 WHERE id = ?;', [opts.threadId])
      db.runSync('UPDATE messages SET is_starred = 0 WHERE thread_id = ?;', [opts.threadId])
    }

    db.runSync(
      `INSERT INTO offline_queue (id, account_id, entity_type, entity_id, action, payload_json, status, attempts, next_retry_at, send_after, created_at)
       VALUES (?, ?, 'thread', ?, ?, ?, 'pending', 0, 0, 0, ?);`,
      [queueId, opts.accountId, opts.threadId, opts.action, payload, now]
    )

    const guardFolder =
      opts.action === 'archive'
        ? 'archive'
        : opts.action === 'unarchive'
          ? 'inbox'
          : opts.action === 'trash'
            ? 'trash'
            : keptFolder
    const guardDeleted = opts.action === 'delete' && !keptFolder ? 1 : 0
    const guardRead = opts.action === 'read' ? 1 : opts.action === 'unread' ? 0 : null
    const guardStar = opts.action === 'star' ? 1 : opts.action === 'unstar' ? 0 : null

    db.runSync(
      `INSERT INTO mutation_guards (guard_key, account_id, folder_role, is_deleted, is_read, is_starred, queue_id, recorded_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(guard_key) DO UPDATE SET
         folder_role = COALESCE(excluded.folder_role, mutation_guards.folder_role),
         is_deleted = CASE WHEN excluded.is_deleted = 1 THEN 1 ELSE mutation_guards.is_deleted END,
         is_read = COALESCE(excluded.is_read, mutation_guards.is_read),
         is_starred = COALESCE(excluded.is_starred, mutation_guards.is_starred),
         queue_id = excluded.queue_id,
         recorded_at = excluded.recorded_at,
         expires_at = NULL;`,
      [
        `thread:${opts.threadId}`,
        opts.accountId,
        guardFolder,
        guardDeleted,
        guardRead,
        guardStar,
        queueId,
        now
      ]
    )
  })

  return queueId
}

export function cancelQueuedMutation(queueId: string, threadId: string, restore: {
  folderRole?: MobileFolderRole
  isRead?: boolean
  isStarred?: boolean
}): void {
  const db = getMobileDb()
  db.withTransactionSync(() => {
    const queued = db.getFirstSync<{ payload_json: string }>('SELECT payload_json FROM offline_queue WHERE id = ?;', [queueId])
    db.runSync('DELETE FROM offline_queue WHERE id = ?;', [queueId])
    db.runSync('DELETE FROM mutation_guards WHERE queue_id = ?;', [queueId])
    if (restore.folderRole) {
      db.runSync('UPDATE threads SET folder_role = ? WHERE id = ?;', [restore.folderRole, threadId])
      // Each message goes back to where it was: the conversation can have some that were filed before the change
      const before = queued
        ? (JSON.parse(queued.payload_json) as { before?: Array<{ id: string; folder_role: string }> }).before
        : undefined
      if (before) {
        for (const m of before) db.runSync('UPDATE messages SET folder_role = ? WHERE id = ?;', [m.folder_role, m.id])
      } else if (restore.folderRole === 'inbox') {
        db.runSync(
          "UPDATE messages SET folder_role = 'inbox' WHERE thread_id = ? AND folder_role IN ('archive', 'trash');",
          [threadId]
        )
      }
    }
    if (typeof restore.isRead === 'boolean') {
      db.runSync('UPDATE threads SET is_read = ? WHERE id = ?;', [restore.isRead ? 1 : 0, threadId])
      db.runSync('UPDATE messages SET is_read = ? WHERE thread_id = ?;', [
        restore.isRead ? 1 : 0,
        threadId
      ])
    }
    if (typeof restore.isStarred === 'boolean') {
      db.runSync('UPDATE threads SET is_starred = ? WHERE id = ?;', [
        restore.isStarred ? 1 : 0,
        threadId
      ])
      db.runSync('UPDATE messages SET is_starred = ? WHERE thread_id = ?;', [
        restore.isStarred ? 1 : 0,
        threadId
      ])
    }
  })
}

/** Where a conversation and each of its messages was filed before a move, so Undo puts it all back. */
export interface ThreadFolderSnapshot {
  threadId: string
  folderRole: MobileFolderRole
  folderName: string | null
  messages: Array<{ id: string; folderRole: MobileFolderRole; folderName: string | null }>
}

function snapshotThreadFolders(db: SQLite.SQLiteDatabase, threadId: string): ThreadFolderSnapshot | null {
  const t = db.getFirstSync<{ folder_role: string; folder_name: string | null }>(
    'SELECT folder_role, folder_name FROM threads WHERE id = ?;',
    [threadId]
  )
  if (!t) return null
  const msgs = db.getAllSync<{ id: string; folder_role: string; folder_name: string | null }>(
    'SELECT id, folder_role, folder_name FROM messages WHERE thread_id = ?;',
    [threadId]
  )
  return {
    threadId,
    folderRole: normalizeFolderRole(t.folder_role),
    folderName: t.folder_name ?? null,
    messages: msgs.map((m) => ({
      id: m.id,
      folderRole: normalizeFolderRole(m.folder_role),
      folderName: m.folder_name ?? null
    }))
  }
}

/**
 * Files a conversation in any folder of its own account: applied here at once, queued for the
 * account's server (or desktop), and guarded so a sync that still sees the old folder does not undo it.
 * The person's own sent copies stay in Sent, as with Archive and Trash.
 */
export function enqueueThreadMove(opts: {
  accountId: string
  threadId: string
  targetRole: Exclude<MobileFolderRole, 'sent' | 'drafts'>
  targetFolderName?: string | null
  /** The person said the mail is spam (true) or is not (false), and the mail service is told so */
  spam?: boolean
  /** Only these messages of it */
  messageIds?: readonly string[]
  /** How long the move can still be undone; until then it is not sent, whoever syncs */
  holdMs?: number
}): { queueId: string; snapshot: ThreadFolderSnapshot | null } {
  const db = getMobileDb()
  const now = Date.now()
  const queueId = `q-${now}-${Math.random().toString(36).slice(2, 8)}`
  const folderName = opts.targetRole === 'custom' ? (opts.targetFolderName || '').trim() : ''
  if (opts.targetRole === 'custom' && !folderName) {
    throw new Error('Choose a folder to move to.')
  }
  let snapshot: ThreadFolderSnapshot | null = null

  db.withTransactionSync(() => {
    snapshot = snapshotThreadFolders(db, opts.threadId)
    const ids = opts.messageIds ?? (snapshot && messagesMovedThroughJunk(snapshot, opts.targetRole))
    let moving = '1 = 1'
    if (ids) moving = 'id IN (SELECT value FROM json_each(?))'
    else if (snapshot?.messages.some((m) => m.folderRole !== 'sent')) moving = "folder_role != 'sent'"
    const movingIds = ids ? [JSON.stringify(ids)] : []
    const msgs = db.getAllSync<{ remote_uid: number; remote_id: string; remote_folder: string }>(
      `SELECT remote_uid, remote_id, remote_folder FROM messages WHERE thread_id = ?${ids ? ` AND ${moving}` : ''};`,
      [opts.threadId, ...movingIds]
    )
    const payload = JSON.stringify({
      threadId: opts.threadId,
      targetRole: opts.targetRole,
      targetFolderName: folderName || null,
      ...(opts.spam === undefined ? {} : { spam: opts.spam }),
      targets: msgs.map((m) => ({
        uid: m.remote_uid,
        remoteId: m.remote_id,
        folderPath: m.remote_folder
      }))
    })

    const storedName = folderName || null
    db.runSync(
      `UPDATE messages SET folder_role = ?, folder_name = ? WHERE thread_id = ? AND ${moving};`,
      [opts.targetRole, storedName, opts.threadId, ...movingIds]
    )
    // A conversation with a message left in the Inbox goes on showing there
    const inInbox =
      opts.targetRole === 'junk' &&
      db.getFirstSync("SELECT 1 FROM messages WHERE thread_id = ? AND folder_role = 'inbox' LIMIT 1;", [opts.threadId]) !== null
    const shownIn = inInbox ? 'inbox' : opts.targetRole
    db.runSync('UPDATE threads SET folder_role = ?, folder_name = ? WHERE id = ?;', [shownIn, storedName, opts.threadId])

    db.runSync(
      `INSERT INTO offline_queue (id, account_id, entity_type, entity_id, action, payload_json, status, attempts, next_retry_at, send_after, created_at)
       VALUES (?, ?, 'thread', ?, 'move', ?, 'pending', 0, 0, ?, ?);`,
      [queueId, opts.accountId, opts.threadId, payload, opts.holdMs ? now + opts.holdMs : 0, now]
    )
    db.runSync(
      `INSERT INTO mutation_guards (guard_key, account_id, folder_role, folder_name, is_deleted, is_read, is_starred, queue_id, recorded_at, expires_at)
       VALUES (?, ?, ?, ?, 0, NULL, NULL, ?, ?, NULL)
       ON CONFLICT(guard_key) DO UPDATE SET
         folder_role = excluded.folder_role,
         folder_name = excluded.folder_name,
         queue_id = excluded.queue_id,
         recorded_at = excluded.recorded_at,
         expires_at = NULL;`,
      [`thread:${opts.threadId}`, opts.accountId, shownIn, storedName, queueId, now]
    )
  })

  return { queueId, snapshot }
}

/**
 * Which messages of a conversation a move into or out of Junk takes: the Inbox ones in, the junk ones out, and without
 * any those of the folder it is shown in. Mail filed elsewhere is not carried along, not even when that leaves nothing
 * to move. Null for any other move.
 */
function messagesMovedThroughJunk(thread: ThreadFolderSnapshot, targetRole: MobileFolderRole): string[] | null {
  if (targetRole !== 'junk' && thread.folderRole !== 'junk') return null
  const first = targetRole === 'junk' ? 'inbox' : 'junk'
  const inFirst = thread.messages.filter((m) => m.folderRole === first)
  const nameOf = (f: { folderName: string | null }): string => (f.folderName || '').toLowerCase()
  const found =
    inFirst.length > 0
      ? inFirst
      : thread.messages.filter(
          (m) => m.folderRole === thread.folderRole && (m.folderRole !== 'custom' || nameOf(m) === nameOf(thread))
        )
  return found.map((m) => m.id)
}

/** Who wrote the messages that Spam or Not spam moves, oldest first. */
export function loadMarkedSenders(threadId: string, spam: boolean): ArrivedMessage[] {
  const thread = snapshotThreadFolders(getMobileDb(), threadId)
  const ids = thread && messagesMovedThroughJunk(thread, spam ? 'junk' : 'inbox')
  return loadSenderFacts(threadId).filter((m) => !m.own && (!ids || ids.includes(m.id)))
}

/** Who wrote each message of a conversation, oldest first, as the list of blocked and allowed senders asks for it. */
export function loadSenderFacts(threadId: string): ArrivedMessage[] {
  return getMobileDb()
    .getAllSync<{
      id: string
      message_id_header: string
      from_email: string
      sender_verified: number | null
      sent_at: number
      folder_role: string
      is_self: number
    }>(
      `SELECT id, message_id_header, from_email, sender_verified, sent_at, folder_role, is_self
       FROM messages WHERE thread_id = ? ORDER BY sent_at ASC;`,
      [threadId]
    )
    .map((m) => ({
      id: m.id,
      key: m.message_id_header || m.id,
      email: m.from_email,
      verified: m.sender_verified == null ? undefined : Number(m.sender_verified) === 1,
      receivedAt: Number(m.sent_at),
      folderRole: m.folder_role,
      own: Number(m.is_self) === 1 || m.folder_role === 'drafts'
    }))
}

/**
 * On IMAP and at Microsoft a moved message is a new one in the folder it went to. Once that one is stored, this removes
 * the row that stood for it since the move: filed here in a folder it is not in on the server. A move that is still
 * waiting to go out keeps its row.
 */
export function forgetMovedCopies(
  accountId: string,
  arrived: Array<{ id: string; messageId: string; fromEmail: string; folderRole: string }>,
  /** The folders by their paths, where messages are named by folder (IMAP) */
  pathOf?: (folderRole: string) => string | undefined
): void {
  const db = getMobileDb()
  db.withTransactionSync(() => {
    const touched: string[] = []
    for (const m of arrived) {
      if (!m.messageId) continue
      // Anyone can reuse a Message-ID, so a copy also has the same sender
      const path = pathOf?.(m.folderRole)
      const copies = db.getAllSync<{ id: string; thread_id: string }>(
        `SELECT id, thread_id FROM messages
         WHERE account_id = ? AND message_id_header = ? AND LOWER(from_email) = ? AND folder_role = ? AND id <> ?
           AND ${path === undefined ? "folder_role = 'inbox' AND thread_id = account_id || '::junk-' || remote_id" : 'remote_folder <> ?'}
           AND NOT EXISTS (SELECT 1 FROM mutation_guards WHERE guard_key = 'thread:' || thread_id AND expires_at IS NULL);`,
        [accountId, m.messageId, m.fromEmail.toLowerCase(), m.folderRole, m.id, ...(path === undefined ? [] : [path])]
      )
      for (const copy of copies) {
        db.runSync('DELETE FROM messages WHERE id = ?;', [copy.id])
        touched.push(copy.thread_id)
      }
    }
    recomputeThreadsFromMessages(db, touched)
  })
}

/** The Junk of a Microsoft account as it was read from there, by message id; not what was only filed in Junk here. */
export function listStoredJunk(accountId: string): string[] {
  return getMobileDb()
    .getAllSync<{ remote_id: string }>(
      `SELECT remote_id FROM messages
       WHERE account_id = ? AND folder_role = 'junk' AND thread_id = account_id || '::junk-' || remote_id;`,
      [accountId]
    )
    .map((r) => r.remote_id)
}

/** Lets a move go out that was held back while it could be undone. */
export function releaseQueuedMoves(queueIds: readonly string[]): void {
  const db = getMobileDb()
  for (const id of queueIds) db.runSync('UPDATE offline_queue SET send_after = 0 WHERE id = ?;', [id])
}

/** Undo of a queued move: drops the queue entry and its guard and files every message where it was. */
export function cancelQueuedMove(queueId: string, snapshot: ThreadFolderSnapshot | null): void {
  const db = getMobileDb()
  db.withTransactionSync(() => {
    db.runSync('DELETE FROM offline_queue WHERE id = ?;', [queueId])
    db.runSync('DELETE FROM mutation_guards WHERE queue_id = ?;', [queueId])
    if (!snapshot) return
    db.runSync('UPDATE threads SET folder_role = ?, folder_name = ? WHERE id = ?;', [
      snapshot.folderRole,
      snapshot.folderName,
      snapshot.threadId
    ])
    for (const m of snapshot.messages) {
      db.runSync('UPDATE messages SET folder_role = ?, folder_name = ? WHERE id = ?;', [
        m.folderRole,
        m.folderName,
        m.id
      ])
    }
  })
}

/** Removes conversations that now live in another account; they return under that account's sync. */
export function deleteThreadsLocally(threadIds: string[]): void {
  if (threadIds.length === 0) return
  const db = getMobileDb()
  db.withTransactionSync(() => {
    const affectedEmails: string[] = []
    for (const tid of threadIds) {
      if (typeof db.getAllSync === 'function') {
        const rows = db.getAllSync<{ from_email: string }>(
          "SELECT DISTINCT from_email FROM messages WHERE thread_id = ? AND is_self = 0 AND from_email LIKE '%@%';",
          [tid]
        )
        for (const r of rows) affectedEmails.push(r.from_email)
      }
      db.runSync('DELETE FROM mutation_guards WHERE guard_key = ?;', [`thread:${tid}`])
      db.runSync('DELETE FROM threads WHERE id = ?;', [tid])
    }
    refreshContactsCacheForEmails(db, affectedEmails)
  })
}

function mapFolderRow(r: Record<string, unknown>): MobileFolder {
  return {
    id: String(r.id),
    accountId: String(r.account_id),
    remoteId: String(r.remote_id),
    name: String(r.name),
    path: String(r.path || r.name),
    role: normalizeFolderRole(r.role, 'custom'),
    parentPath: r.parent_path ? String(r.parent_path) : null,
    delimiter: String(r.delimiter || '/'),
    unreadCount: Number(r.unread_count || 0),
    totalCount: Number(r.total_count || 0),
    color: r.color ? String(r.color) : null,
    sortOrder: Number(r.sort_order || 0),
    isPinned: Boolean(r.is_pinned)
  }
}

/** Every stored folder, pinned first, then in the account's own order. */
export function listFolders(accountId?: string | null): MobileFolder[] {
  const db = getMobileDb()
  const rows = accountId
    ? db.getAllSync<Record<string, unknown>>(
        'SELECT * FROM folders WHERE account_id = ? ORDER BY is_pinned DESC, sort_order ASC, name COLLATE NOCASE ASC;',
        [accountId]
      )
    : db.getAllSync<Record<string, unknown>>(
        'SELECT * FROM folders ORDER BY account_id, is_pinned DESC, sort_order ASC, name COLLATE NOCASE ASC;'
      )
  return rows.map(mapFolderRow)
}

/** Stores an account's folder list as its source now reports it: folders it no longer lists are dropped. */
export function replaceFoldersForAccount(accountId: string, folders: MobileFolder[]): boolean {
  const db = getMobileDb()
  const fingerprint = (list: MobileFolder[]): string =>
    list
      .map(
        (f) =>
          `${f.id}|${f.name}|${f.path}|${f.role}|${f.parentPath ?? ''}|${f.unreadCount}|${f.totalCount}|${f.color ?? ''}|${f.sortOrder}|${f.isPinned ? 1 : 0}`
      )
      .sort()
      .join('\n')
  if (fingerprint(listFolders(accountId)) === fingerprint(folders)) return false
  db.withTransactionSync(() => {
    db.runSync('DELETE FROM folders WHERE account_id = ?;', [accountId])
    for (const f of folders) {
      db.runSync(
        `INSERT OR REPLACE INTO folders (
           id, account_id, remote_id, name, path, role, parent_path, delimiter,
           unread_count, total_count, color, sort_order, is_pinned
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
        [
          f.id,
          accountId,
          f.remoteId,
          f.name,
          f.path,
          f.role,
          f.parentPath,
          f.delimiter,
          f.unreadCount,
          f.totalCount,
          f.color,
          f.sortOrder,
          f.isPinned ? 1 : 0
        ]
      )
    }
  })
  return true
}

/** Follows a folder's rename on this device: mail filed in it, or in a folder inside it, keeps its place. */
export function renameFolderLocally(accountId: string, oldName: string, newName: string, delimiter = '/'): void {
  if (!oldName || !newName || oldName === newName) return
  const db = getMobileDb()
  const childPrefix = `${oldName}${delimiter}`
  db.withTransactionSync(() => {
    for (const table of ['threads', 'messages']) {
      db.runSync(`UPDATE ${table} SET folder_name = ? WHERE account_id = ? AND folder_name = ?;`, [
        newName,
        accountId,
        oldName
      ])
      db.runSync(
        `UPDATE ${table} SET folder_name = ? || substr(folder_name, ?)
         WHERE account_id = ? AND substr(folder_name, 1, ?) = ?;`,
        [newName, oldName.length + 1, accountId, childPrefix.length, childPrefix]
      )
    }
  })
}

/**
 * Conversations stored as filed in a folder that the folder's source no longer lists there are
 * refiled under Archive on this device, like Inbox mail archived elsewhere. Guarded moves are left alone.
 */
export function reconcileFolderThreads(
  accountId: string,
  folderName: string,
  remoteThreadIds: Set<string>,
  opts?: { truncated?: boolean }
): number {
  const db = getMobileDb()
  const local = db.getAllSync<{ id: string; last_message_at: number }>(
    "SELECT id, last_message_at FROM threads WHERE account_id = ? AND folder_role = 'custom' AND folder_name = ?;",
    [accountId, folderName]
  )
  let oldestRemoteAt: number | null = null
  if (opts?.truncated) {
    for (const row of local) {
      if (remoteThreadIds.has(row.id) && (oldestRemoteAt === null || row.last_message_at < oldestRemoteAt)) {
        oldestRemoteAt = row.last_message_at
      }
    }
  }
  const stale = local.filter(
    (row) =>
      !remoteThreadIds.has(row.id) &&
      !getActiveMutationGuard(`thread:${row.id}`) &&
      (!opts?.truncated || oldestRemoteAt === null || row.last_message_at >= oldestRemoteAt)
  )
  if (stale.length === 0) return 0
  db.withTransactionSync(() => {
    for (const row of stale) {
      db.runSync(
        "UPDATE messages SET folder_role = 'archive', folder_name = NULL WHERE thread_id = ? AND folder_role = 'custom' AND folder_name = ?;",
        [row.id, folderName]
      )
    }
    recomputeThreadsFromMessages(
      db,
      stale.map((r) => r.id)
    )
  })
  return stale.length
}

export interface QueuedSend {
  accountId: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  bodyText: string
  inReplyTo?: string
  references?: string
  threadId?: string
  sendAfter?: number
  attachments?: Array<{ uri: string; name: string; mimeType: string; size: number }>
  scheduleAt?: number
  sourceDraft?: SourceDraftRef
  schedulingHoldBatchIds?: string[]
}

export function enqueueSendEmail(opts: QueuedSend): string {
  const db = getMobileDb()
  const now = Date.now()
  const queueId = `send-${now}-${Math.random().toString(36).slice(2, 8)}`
  const sendAfter = typeof opts.sendAfter === 'number' && Number.isFinite(opts.sendAfter) ? opts.sendAfter : 0
  if (opts.sourceDraft) {
    // Sent again from Drafts: the failed message made from the same draft must not go out as well
    db.runSync(
      "DELETE FROM offline_queue WHERE action = 'send' AND status = 'failed' AND json_extract(payload_json, '$.sourceDraft.messageId') = ?;",
      [opts.sourceDraft.messageId]
    )
  }
  db.runSync(
    `INSERT INTO offline_queue (id, account_id, entity_type, entity_id, action, payload_json, status, attempts, next_retry_at, send_after, created_at)
     VALUES (?, ?, 'send', ?, 'send', ?, 'pending', 0, 0, ?, ?);`,
    [queueId, opts.accountId, opts.threadId || queueId, JSON.stringify(opts), sendAfter, now]
  )
  return queueId
}

export interface FailedSend {
  id: string
  message: QueuedSend
  /** Why it did not go out, in plain words */
  reason: string
  /** It may have gone out after all, so it is not offered to be sent again as it is */
  maybeSent: boolean
}

/** Messages this device has given up sending; each stays until the person decides about it. */
export function listFailedSends(): FailedSend[] {
  return getMobileDb()
    .getAllSync<{ id: string; payload_json: string; last_error: string | null }>(
      `SELECT id, payload_json, last_error FROM offline_queue
       WHERE action = 'send' AND status = 'failed' AND json_valid(payload_json) ORDER BY created_at ASC;`
    )
    .map((r) => ({
      id: r.id,
      message: JSON.parse(r.payload_json) as QueuedSend,
      reason: sendFailureReason(r.last_error ?? ''),
      maybeSent: mayHaveBeenSent(r.last_error ?? '')
    }))
}

/** The saved drafts, by message id, that are on their way out or held by this device to go out later. */
export function listDraftSends(now = Date.now()): Record<string, 'sending' | 'scheduled'> {
  const rows = getMobileDb().getAllSync<{ id: string; send_after: number }>(
    `SELECT json_extract(payload_json, '$.sourceDraft.messageId') AS id, send_after FROM offline_queue
     WHERE action = 'send' AND status IN ('pending', 'in_flight') AND json_valid(payload_json)
       AND json_extract(payload_json, '$.sourceDraft.messageId') IS NOT NULL;`
  )
  return Object.fromEntries(rows.map((r) => [r.id, Number(r.send_after) > now ? 'scheduled' : 'sending']))
}

/** Puts a failed message back in line under the same id; false when it is no longer waiting for a decision. */
export function retryFailedSend(id: string): boolean {
  const res = getMobileDb().runSync(
    `UPDATE offline_queue SET status = 'pending', attempts = 0, next_retry_at = 0, send_after = 0, last_error = NULL
     WHERE id = ? AND action = 'send' AND status = 'failed' AND COALESCE(last_error, '') NOT LIKE '%may have been sent%';`,
    [id]
  )
  return res.changes > 0
}

export function removeFailedSend(id: string): boolean {
  const res = getMobileDb().runSync("DELETE FROM offline_queue WHERE id = ? AND action = 'send' AND status = 'failed';", [id])
  return res.changes > 0
}

/** The files on this device that a message waiting or failed to send still needs. */
export function listQueuedFileUris(): string[] {
  return getMobileDb()
    .getAllSync<{ uri: string }>(
      `SELECT json_extract(f.value, '$.uri') AS uri
       FROM offline_queue AS q, json_each(q.payload_json, '$.attachments') AS f WHERE q.action = 'send';`
    )
    .map((r) => String(r.uri))
}

export interface LocalScheduledSend {
  id: string
  accountId: string
  to: string[]
  subject: string
  preview: string
  sendAt: number
  attachments: Array<{ uri: string }>
}

/** Messages this device is holding to send later (accounts signed in directly on it). */
export function listLocalScheduledSends(now = Date.now()): LocalScheduledSend[] {
  const rows = getMobileDb().getAllSync<Record<string, unknown>>(
    `SELECT id, account_id, payload_json, send_after FROM offline_queue
     WHERE action = 'send' AND status = 'pending' AND send_after > ? ORDER BY send_after ASC;`,
    [now]
  )
  const out: LocalScheduledSend[] = []
  for (const r of rows) {
    try {
      const p = JSON.parse(String(r.payload_json)) as {
        to?: string[]
        subject?: string
        bodyText?: string
        attachments?: Array<{ uri: string }>
      }
      out.push({
        id: String(r.id),
        accountId: String(r.account_id),
        to: Array.isArray(p.to) ? p.to : [],
        subject: p.subject || '',
        preview: (p.bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 160),
        sendAt: Number(r.send_after),
        attachments: Array.isArray(p.attachments) ? p.attachments : []
      })
    } catch {
      // A row that cannot be read is left for the queue to report
    }
  }
  return out
}

/** Takes a waiting scheduled message off this device's queue; false when it has already gone. */
export function cancelLocalScheduledSend(id: string): boolean {
  const res = getMobileDb().runSync(
    "DELETE FROM offline_queue WHERE id = ? AND action = 'send' AND status = 'pending' AND send_after > ?;",
    [id, Date.now()]
  )
  return res.changes > 0
}

function refreshContactsCacheForEmails(
  db: SQLite.SQLiteDatabase,
  emails: Iterable<string>
): void {
  const unique = new Set<string>()
  for (const raw of emails) {
    const lower = String(raw || '').trim().toLowerCase()
    if (lower.includes('@')) unique.add(lower)
  }
  if (unique.size === 0) return
  for (const emailLower of unique) {
    const remaining = db.getFirstSync<{ email_lower: string }>(
      'SELECT email_lower FROM contacts_cache WHERE email_lower = ?;',
      [emailLower]
    )
    if (!remaining) continue
    db.runSync('DELETE FROM contacts_cache WHERE email_lower = ?;', [emailLower])
    db.runSync(
      `INSERT INTO contacts_cache (email_lower, from_email, from_name, search_names, msg_count, last_sent_at, dirty)
       SELECT LOWER(from_email), MAX(from_email), MAX(from_name), COALESCE(GROUP_CONCAT(DISTINCT NULLIF(from_name, '')), ''), COUNT(*), MAX(sent_at), 0
       FROM messages
       WHERE is_self = 0 AND from_email LIKE '%@%' AND LOWER(from_email) = ?
       GROUP BY LOWER(from_email);`,
      [emailLower]
    )
  }
}

function flushDirtyContactsCache(db: SQLite.SQLiteDatabase): void {
  const dirtyRows = db.getAllSync<{ email_lower: string }>(
    'SELECT email_lower FROM contacts_cache WHERE dirty = 1;'
  )
  if (dirtyRows.length === 0) return
  db.withTransactionSync(() => {
    refreshContactsCacheForEmails(
      db,
      dirtyRows.map((r) => r.email_lower)
    )
  })
}

function rebuildContactsCache(db: SQLite.SQLiteDatabase): void {
  db.runSync('DELETE FROM contacts_cache;')
  db.runSync(
    `INSERT INTO contacts_cache (email_lower, from_email, from_name, search_names, msg_count, last_sent_at, dirty)
     SELECT LOWER(from_email), MAX(from_email), MAX(from_name), COALESCE(GROUP_CONCAT(DISTINCT NULLIF(from_name, '')), ''), COUNT(*), MAX(sent_at), 0
     FROM messages
     WHERE is_self = 0 AND from_email LIKE '%@%'
     GROUP BY LOWER(from_email);`
  )
}

/** People this device has mail from, matched on any seen display name or address, most frequent first. */
export function searchLocalContacts(query: string, limit = 8): Array<{ email: string; name: string }> {
  const q = query.trim().toLowerCase().replace(/[%_\\]/g, '')
  if (!q) return []
  const db = getMobileDb()
  flushDirtyContactsCache(db)
  const like = `%${q}%`
  const rows = db.getAllSync<{ email_lower: string; from_name: string | null }>(
    `SELECT email_lower, from_name FROM contacts_cache
     WHERE email_lower LIKE ? OR LOWER(search_names) LIKE ? OR LOWER(COALESCE(from_name, '')) LIKE ?
     ORDER BY msg_count DESC, last_sent_at DESC LIMIT ?;`,
    [like, like, like, limit]
  )
  return rows.map((r) => ({ email: String(r.email_lower), name: String(r.from_name || '') }))
}

function mapQueueRow(r: Record<string, unknown>): OfflineQueueItem {
  return {
    id: String(r.id),
    accountId: String(r.account_id),
    entityType: String(r.entity_type) as OfflineQueueItem['entityType'],
    entityId: String(r.entity_id),
    action: String(r.action) as OfflineQueueItem['action'],
    payloadJson: String(r.payload_json),
    status: String(r.status) as OfflineQueueItem['status'],
    attempts: Number(r.attempts || 0),
    nextRetryAt: Number(r.next_retry_at || 0),
    sendAfter: Number(r.send_after || 0),
    lastError: r.last_error ? String(r.last_error) : null,
    createdAt: Number(r.created_at)
  }
}

export function listPendingQueueForAccount(accountId: string, now = Date.now()): OfflineQueueItem[] {
  const db = getMobileDb()
  const rows = db.getAllSync<Record<string, unknown>>(
    `SELECT * FROM offline_queue
     WHERE account_id = ?
       AND status = 'pending'
       AND attempts < ?
       AND next_retry_at <= ?
       AND send_after <= ?
     ORDER BY created_at ASC;`,
    [accountId, MAX_QUEUE_ATTEMPTS, now, now]
  )
  return rows.map(mapQueueRow)
}

export function listDueOfflineQueueItems(accountId?: string, now = Date.now()): OfflineQueueItem[] {
  if (accountId) return listPendingQueueForAccount(accountId, now)
  const db = getMobileDb()
  const rows = db.getAllSync<Record<string, unknown>>(
    `SELECT * FROM offline_queue
     WHERE status = 'pending'
       AND attempts < ?
       AND next_retry_at <= ?
       AND send_after <= ?
     ORDER BY created_at ASC;`,
    [MAX_QUEUE_ATTEMPTS, now, now]
  )
  return rows.map(mapQueueRow)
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

export function markQueueItemFailedPermanently(queueId: string, errorMessage: string): void {
  const db = getMobileDb()
  db.withTransactionSync(() => {
    db.runSync(
      `UPDATE offline_queue
       SET status = 'failed',
           attempts = CASE WHEN attempts < ? THEN ? ELSE attempts END,
           last_error = ?
       WHERE id = ?;`,
      [MAX_QUEUE_ATTEMPTS, MAX_QUEUE_ATTEMPTS, errorMessage.slice(0, 300), queueId]
    )
    db.runSync('DELETE FROM mutation_guards WHERE queue_id = ?;', [queueId])
  })
}

/** Puts a failed item back in line; true when that was its last attempt and it is given up instead. */
export function markQueueItemRetry(queueId: string, errorMessage: string): boolean
export function markQueueItemRetry(
  queueId: string,
  attempts: number,
  errorMessage: string,
  opts?: { throttleMs?: number }
): boolean
export function markQueueItemRetry(
  queueId: string,
  attemptsOrError: number | string,
  errorMessage?: string,
  opts?: { throttleMs?: number }
): boolean {
  const db = getMobileDb()
  let currentAttempts: number
  let err: string
  if (typeof attemptsOrError === 'number') {
    currentAttempts = attemptsOrError
    err = errorMessage ?? ''
  } else {
    const row = db.getFirstSync<{ attempts: number }>(
      'SELECT attempts FROM offline_queue WHERE id = ?;',
      [queueId]
    )
    currentAttempts = Number(row?.attempts ?? 0)
    err = attemptsOrError
  }

  // Server throttling (HTTP 429): respect Retry-After backoff without burning a failure attempt
  if (typeof opts?.throttleMs === 'number' && opts.throttleMs > 0) {
    const waitMs = Math.min(300_000, Math.max(1_000, opts.throttleMs))
    db.runSync(
      `UPDATE offline_queue
       SET status = 'pending', next_retry_at = ?, last_error = ?
       WHERE id = ?;`,
      [Date.now() + waitMs, err.slice(0, 300), queueId]
    )
    return false
  }

  const nextAttempts = currentAttempts + 1
  if (nextAttempts >= MAX_QUEUE_ATTEMPTS) {
    db.withTransactionSync(() => {
      db.runSync(
        `UPDATE offline_queue
         SET status = 'failed', attempts = ?, last_error = ?
         WHERE id = ?;`,
        [nextAttempts, err.slice(0, 300), queueId]
      )
      db.runSync('DELETE FROM mutation_guards WHERE queue_id = ?;', [queueId])
    })
    return true
  }

  const backoffMs = Math.min(300_000, 5_000 * Math.pow(2, Math.min(currentAttempts, 5)))
  db.runSync(
    `UPDATE offline_queue
     SET status = 'pending', attempts = ?, next_retry_at = ?, last_error = ?
     WHERE id = ?;`,
    [nextAttempts, Date.now() + backoffMs, err.slice(0, 300), queueId]
  )
  return false
}

function inferMessageFolderRole(
  m: StoredMessageRecord,
  threadRoleMap: Map<string, MobileFolderRole>
): MobileFolderRole {
  if (m.folderRole) return normalizeFolderRole(m.folderRole)
  const lower = (m.remoteFolder || '').toLowerCase()
  if (lower.includes('sent')) return 'sent'
  if (lower.includes('draft')) return 'drafts'
  if (lower.includes('trash') || lower.includes('deleted')) return 'trash'
  if (lower.includes('junk') || lower.includes('spam')) return 'junk'
  if (lower === 'inbox') return 'inbox'
  return threadRoleMap.get(m.threadId) ?? 'inbox'
}

export function recomputeThreadsFromMessages(
  db: SQLite.SQLiteDatabase,
  threadIds: Iterable<string>
): void {
  const uniqueIds = new Set<string>()
  for (const tid of threadIds) {
    if (tid) uniqueIds.add(tid)
  }
  if (uniqueIds.size === 0 || typeof db.getAllSync !== 'function') return

  const now = Date.now()
  const deletedContactEmails: string[] = []
  for (const tid of uniqueIds) {
    const msgs = db.getAllSync<{
      id: string
      from_name: string
      from_email: string
      snippet: string
      attachments_json: string
      sent_at: number
      is_self: number
      is_read: number
      is_starred: number
      is_replied: number
      folder_role: string
      folder_name: string | null
      list_unsubscribe: string | null
    }>(
      `SELECT id, from_name, from_email, snippet, attachments_json, sent_at,
              is_self, is_read, is_starred, is_replied, folder_role, folder_name, list_unsubscribe
       FROM messages
       WHERE thread_id = ?
       ORDER BY sent_at ASC;`,
      [tid]
    )

    if (msgs.length === 0) {
      db.runSync('DELETE FROM threads WHERE id = ?;', [tid])
      continue
    }

    const maxSentAt = Math.max(...msgs.map((m) => Number(m.sent_at || 0)))
    const guard = getActiveMutationGuardWithDb(db, `thread:${tid}`, now)
    const guardApplies = guard !== null && guard.recordedAt >= maxSentAt

    if (guardApplies && guard.isDeleted === 1) {
      for (const m of msgs) {
        if (Number(m.is_self) === 0 && m.from_email.includes('@')) {
          deletedContactEmails.push(m.from_email)
        }
      }
      db.runSync('DELETE FROM threads WHERE id = ?;', [tid])
      continue
    }

    const roles = new Set(msgs.map((m) => normalizeFolderRole(m.folder_role)))
    let folderRole: MobileFolderRole = 'archive'
    if (roles.has('inbox')) folderRole = 'inbox'
    else if (roles.has('drafts')) folderRole = 'drafts'
    // A filed conversation stays in its folder when the only other mail in it is the person's own replies
    else if (roles.has('custom')) folderRole = 'custom'
    else if (roles.has('sent')) folderRole = 'sent'
    else if (roles.has('junk')) folderRole = 'junk'
    else if (roles.has('trash')) folderRole = 'trash'
    let folderName: string | null = null
    if (folderRole === 'custom') {
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (normalizeFolderRole(msgs[i].folder_role) === 'custom' && msgs[i].folder_name) {
          folderName = String(msgs[i].folder_name)
          break
        }
      }
    }
    if (guardApplies && guard.folderRole) {
      folderRole = normalizeFolderRole(guard.folderRole, folderRole)
      folderName = folderRole === 'custom' ? guard.folderName || folderName : null
    }

    const nonSelfMsgs = msgs.filter((m) => Number(m.is_self) !== 1)
    let isRead =
      nonSelfMsgs.length > 0
        ? nonSelfMsgs.every((m) => Number(m.is_read) === 1)
        : msgs.every((m) => Number(m.is_read) === 1)
    if (guardApplies && guard.isRead !== null && guard.isRead !== undefined) {
      isRead = Boolean(guard.isRead)
    }

    let isStarred = msgs.some((m) => Number(m.is_starred) === 1)
    if (guardApplies && guard.isStarred !== null && guard.isStarred !== undefined) {
      isStarred = Boolean(guard.isStarred)
    }

    const isReplied = msgs.some((m) => Number(m.is_self) === 1 || Number(m.is_replied) === 1)
    const hasAttachments = msgs.some(
      (m) => Boolean(m.attachments_json) && m.attachments_json !== '[]'
    )

    const newestMsg = msgs[msgs.length - 1]
    const newestNonSelf = nonSelfMsgs.length > 0 ? nonSelfMsgs[nonSelfMsgs.length - 1] : null
    const displayFrom = newestNonSelf ?? newestMsg
    const latestFrom = cleanEmailAddress({
      name: String(displayFrom.from_name || ''),
      email: String(displayFrom.from_email || '')
    })

    let snippet = String(newestMsg.snippet || '')
    if (msgs.length > 1 && Number(newestMsg.is_self) === 1 && snippet && !snippet.startsWith('You: ')) {
      snippet = `You: ${snippet}`
    }

    let msgListUnsub: string | null = null
    for (let i = msgs.length - 1; i >= 0; i--) {
      const candidate = msgs[i].list_unsubscribe
      if (candidate && String(candidate).trim().length > 0) {
        msgListUnsub = String(candidate).trim()
        break
      }
    }

    db.runSync(
      `UPDATE threads SET
         snippet = ?,
         latest_from_name = ?,
         latest_from_email = ?,
         last_message_at = ?,
         message_count = ?,
         is_read = ?,
         is_starred = ?,
         is_replied = ?,
         has_attachments = ?,
         folder_role = ?,
         folder_name = ?,
         list_unsubscribe = COALESCE(?, list_unsubscribe)
       WHERE id = ?;`,
      [
        snippet,
        latestFrom.name,
        latestFrom.email,
        maxSentAt,
        msgs.length,
        isRead ? 1 : 0,
        isStarred ? 1 : 0,
        isReplied ? 1 : 0,
        hasAttachments ? 1 : 0,
        folderRole,
        folderName,
        msgListUnsub,
        tid
      ]
    )
  }
  refreshContactsCacheForEmails(db, deletedContactEmails)
}

export function upsertSyncedThreadsAndMessages(
  threads: StoredThreadRecord[],
  messages: StoredMessageRecord[]
): void {
  const db = getMobileDb()
  const threadRoleMap = new Map<string, MobileFolderRole>()
  for (const t of threads) {
    threadRoleMap.set(t.id, normalizeFolderRole(t.folderRole))
  }

  // Track which threads only received bodyOmitted messages in this batch so we preserve
  // existing body-derived metadata (sign_in_code, trackers_blocked, category, scam_warning, list_unsubscribe).
  const threadMsgStats = new Map<string, { total: number; omitted: number }>()
  for (const m of messages) {
    const stat = threadMsgStats.get(m.threadId) ?? { total: 0, omitted: 0 }
    stat.total += 1
    if (m.bodyOmitted) stat.omitted += 1
    threadMsgStats.set(m.threadId, stat)
  }

  const folderDetailWrites: Array<{ id: string; folderName: string | null; labelsJson: string }> = []
  const inviteWrites: Array<{ id: string; json: string | null }> = []
  const verifiedWrites: Array<{ id: string; verified: number }> = []

  db.withTransactionSync(() => {
    for (const t of threads) {
      // Sender-written names and addresses lose characters that reorder or hide the text beside them
      const latestFrom = cleanEmailAddress({ name: t.latestFromName, email: t.latestFromEmail })
      const stat = threadMsgStats.get(t.id)
      const preserveBodyMeta = Boolean(stat && stat.total > 0 && stat.omitted === stat.total)
      const normalizedRole = normalizeFolderRole(t.folderRole)

      if (preserveBodyMeta) {
        db.runSync(
          `INSERT INTO threads (
            id, account_id, subject, snippet, latest_from_name, latest_from_email,
            last_message_at, message_count, is_read, is_starred, is_replied,
            has_attachments, category, folder_role, sign_in_code, trackers_blocked,
            scam_warning, list_unsubscribe
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
            folder_role = excluded.folder_role,
            sign_in_code = COALESCE(NULLIF(excluded.sign_in_code, ''), threads.sign_in_code),
            trackers_blocked = CASE WHEN excluded.trackers_blocked > 0 THEN excluded.trackers_blocked ELSE threads.trackers_blocked END,
            scam_warning = COALESCE(NULLIF(excluded.scam_warning, ''), threads.scam_warning),
            list_unsubscribe = COALESCE(NULLIF(excluded.list_unsubscribe, ''), threads.list_unsubscribe);`,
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
            normalizedRole,
            t.signInCode ?? null,
            t.trackersBlocked,
            t.scamWarning ?? null,
            t.listUnsubscribe ?? null
          ]
        )
      } else {
        db.runSync(
          `INSERT INTO threads (
            id, account_id, subject, snippet, latest_from_name, latest_from_email,
            last_message_at, message_count, is_read, is_starred, is_replied,
            has_attachments, category, folder_role, sign_in_code, trackers_blocked,
            scam_warning, list_unsubscribe
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
            sign_in_code = COALESCE(NULLIF(excluded.sign_in_code, ''), threads.sign_in_code),
            trackers_blocked = CASE WHEN excluded.trackers_blocked > 0 THEN excluded.trackers_blocked ELSE threads.trackers_blocked END,
            scam_warning = COALESCE(NULLIF(excluded.scam_warning, ''), threads.scam_warning),
            list_unsubscribe = COALESCE(NULLIF(excluded.list_unsubscribe, ''), threads.list_unsubscribe)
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
             OR threads.trackers_blocked IS NOT excluded.trackers_blocked
             OR threads.scam_warning IS NOT excluded.scam_warning
             OR threads.list_unsubscribe IS NOT excluded.list_unsubscribe;`,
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
            normalizedRole,
            t.signInCode ?? null,
            t.trackersBlocked,
            t.scamWarning ?? null,
            t.listUnsubscribe ?? null
          ]
        )
      }
    }

    // Labels are known per conversation only to sources that sync them (the desktop); others leave them alone
    for (const t of threads) {
      if (t.labelsJson === undefined) continue
      db.runSync('UPDATE threads SET labels_json = ? WHERE id = ? AND labels_json IS NOT ?;', [
        t.labelsJson,
        t.id,
        t.labelsJson
      ])
    }

    for (const t of threads) {
      if (t.implicitEventJson === undefined) continue
      db.runSync('UPDATE threads SET implicit_event_json = ? WHERE id = ? AND implicit_event_json IS NOT ?;', [
        t.implicitEventJson,
        t.id,
        t.implicitEventJson
      ])
    }

    const touchedThreadIds = new Set<string>()
    for (const m of messages) {
      touchedThreadIds.add(m.threadId)
      if (m.calendarInviteJson !== undefined) inviteWrites.push({ id: m.id, json: m.calendarInviteJson })
      if (m.senderVerified !== undefined) verifiedWrites.push({ id: m.id, verified: m.senderVerified ? 1 : 0 })
      const from = cleanEmailAddress({ name: m.fromName, email: m.fromEmail })
      const msgFolderRole = inferMessageFolderRole(m, threadRoleMap)
      if (m.folderName !== undefined || m.labelsJson !== undefined) {
        // Runs before the row is written when the message is new, so it is repeated after the loop
        folderDetailWrites.push({
          id: m.id,
          folderName: msgFolderRole === 'custom' ? m.folderName ?? null : null,
          labelsJson: m.labelsJson ?? '[]'
        })
      }
      // A message known only by its preview is stored like any other when it is new
      const previewIsNew =
        m.bodyOmitted && m.bodyText && !db.getFirstSync<{ id: string }>('SELECT id FROM messages WHERE id = ?;', [m.id])
      if (m.bodyOmitted && !previewIsNew) {
        // Metadata-only refresh for a message whose body is already stored locally: never blank out body_text/body_html
        db.runSync(
          `UPDATE messages SET
             remote_uid = ?,
             remote_id = ?,
             remote_folder = ?,
             folder_role = ?,
             snippet = ?,
             is_read = ?,
             is_starred = ?,
             is_replied = ?,
             list_unsubscribe = COALESCE(NULLIF(?, ''), list_unsubscribe)
           WHERE id = ?
             AND (
               remote_uid IS NOT ?
               OR remote_id IS NOT ?
               OR remote_folder IS NOT ?
               OR folder_role IS NOT ?
               OR snippet IS NOT ?
               OR is_read IS NOT ?
               OR is_starred IS NOT ?
               OR is_replied IS NOT ?
               OR (NULLIF(?, '') IS NOT NULL AND list_unsubscribe IS NOT ?)
             );`,
          [
            m.remoteUid,
            m.remoteId ?? '',
            m.remoteFolder,
            msgFolderRole,
            m.snippet,
            m.isRead ? 1 : 0,
            m.isStarred ? 1 : 0,
            m.isReplied ? 1 : 0,
            m.listUnsubscribe ?? null,
            m.id,
            m.remoteUid,
            m.remoteId ?? '',
            m.remoteFolder,
            msgFolderRole,
            m.snippet,
            m.isRead ? 1 : 0,
            m.isStarred ? 1 : 0,
            m.isReplied ? 1 : 0,
            m.listUnsubscribe ?? null,
            m.listUnsubscribe ?? null
          ]
        )
        continue
      }
      db.runSync(
        `INSERT INTO messages (
          id, thread_id, account_id, remote_uid, remote_id, remote_folder, message_id_header,
          from_name, from_email, to_label, subject, snippet, body_text, body_html,
          attachments_json, sent_at, is_self, is_read, is_starred, is_replied,
          folder_role, to_json, cc_json, bcc_json, list_unsubscribe
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          remote_uid = excluded.remote_uid,
          remote_id = excluded.remote_id,
          remote_folder = excluded.remote_folder,
          folder_role = excluded.folder_role,
          to_json = CASE WHEN excluded.to_json <> '[]' THEN excluded.to_json ELSE messages.to_json END,
          cc_json = CASE WHEN excluded.cc_json <> '[]' THEN excluded.cc_json ELSE messages.cc_json END,
          bcc_json = CASE WHEN excluded.bcc_json <> '[]' THEN excluded.bcc_json ELSE messages.bcc_json END,
          list_unsubscribe = COALESCE(NULLIF(excluded.list_unsubscribe, ''), messages.list_unsubscribe),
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
           OR messages.folder_role IS NOT excluded.folder_role
           OR messages.to_json IS NOT excluded.to_json
           OR messages.cc_json IS NOT excluded.cc_json
           OR messages.bcc_json IS NOT excluded.bcc_json
           OR messages.list_unsubscribe IS NOT excluded.list_unsubscribe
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
          m.isReplied ? 1 : 0,
          msgFolderRole,
          m.toJson ?? '[]',
          m.ccJson ?? '[]',
          m.bccJson ?? '[]',
          m.listUnsubscribe ?? null
        ]
      )
    }

    for (const w of folderDetailWrites) {
      db.runSync(
        `UPDATE messages SET folder_name = ?, labels_json = ?
         WHERE id = ? AND (folder_name IS NOT ? OR labels_json IS NOT ?);`,
        [w.folderName, w.labelsJson, w.id, w.folderName, w.labelsJson]
      )
    }

    for (const w of inviteWrites) {
      db.runSync(
        'UPDATE messages SET calendar_invite_json = ? WHERE id = ? AND calendar_invite_json IS NOT ?;',
        [w.json, w.id, w.json]
      )
    }

    for (const w of verifiedWrites) {
      db.runSync('UPDATE messages SET sender_verified = ? WHERE id = ? AND sender_verified IS NOT ?;', [
        w.verified,
        w.id,
        w.verified
      ])
    }

    recomputeThreadsFromMessages(db, touchedThreadIds)
  })
}

function parseJsonObject<T>(raw: unknown): T | undefined {
  if (typeof raw !== 'string' || !raw) return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as T) : undefined
  } catch {
    return undefined
  }
}

/** Stores a change this device made to a message's invite (an answer given, a cancelled meeting removed). */
export function updateMessageInvite(messageId: string, invite: MobileInvite | null): void {
  getMobileDb().runSync('UPDATE messages SET calendar_invite_json = ? WHERE id = ?;', [
    invite ? JSON.stringify(invite) : null,
    messageId
  ])
}

/** Persists resolved HTML (for example after inline cid: images are fetched from Desktop). */
export function updateMessageBodyHtml(messageId: string, bodyHtml: string): void {
  getMobileDb().runSync('UPDATE messages SET body_html = ? WHERE id = ?;', [bodyHtml, messageId])
}

export function updateThreadImplicitEvent(threadId: string, event: MobileImplicitEvent | null): void {
  getMobileDb().runSync('UPDATE threads SET implicit_event_json = ? WHERE id = ?;', [
    event ? JSON.stringify(event) : null,
    threadId
  ])
}

/** Where a stored message lives on its server or desktop, for actions that name it there. */
export function getMessageRemoteRef(messageId: string): { accountId: string; remoteId: string } | null {
  const row = getMobileDb().getFirstSync<{ account_id: string; remote_id: string }>(
    'SELECT account_id, remote_id FROM messages WHERE id = ?;',
    [messageId]
  )
  return row ? { accountId: String(row.account_id), remoteId: String(row.remote_id || '') } : null
}

/**
 * The desktop's own ids of the messages whose bodies are stored here, newest first. Never their Message-ID
 * headers: a sender picks those, and could name another message to keep its body from being sent.
 */
export function listKnownMessageKeysForAccount(accountId: string, limit: number): string[] {
  const db = getMobileDb()
  const rows = db.getAllSync<{ id: string }>(
    `SELECT id FROM messages
     WHERE account_id = ? AND (body_text <> '' OR body_html <> '')
     ORDER BY sent_at DESC LIMIT ?;`,
    [accountId, limit]
  )
  const prefix = `${accountId}|`
  return rows.filter((r) => r.id.startsWith(prefix)).map((r) => r.id.slice(prefix.length)).filter(Boolean)
}

/** Inbox mail, newest first, for which nothing says yet whether the mail server vouched for the sender. */
export function listInboxWithoutSenderVerdict(accountId: string, limit: number): Array<{ id: string; remoteId: string; fromEmail: string }> {
  return getMobileDb()
    .getAllSync<{ id: string; remote_id: string; from_email: string }>(
      `SELECT id, remote_id, from_email FROM messages
       WHERE account_id = ? AND folder_role = 'inbox' AND sender_verified IS NULL
       ORDER BY sent_at DESC LIMIT ?;`,
      [accountId, limit]
    )
    .map((r) => ({ id: r.id, remoteId: r.remote_id, fromEmail: r.from_email }))
}

export function setSenderVerdicts(verdicts: Array<{ id: string; verified: boolean }>): void {
  const db = getMobileDb()
  db.withTransactionSync(() => {
    for (const v of verdicts) db.runSync('UPDATE messages SET sender_verified = ? WHERE id = ?;', [v.verified ? 1 : 0, v.id])
  })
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

    recomputeThreadsFromMessages(db, touchedThreads)
  })
  return changed
}

export function deleteMessagesByRemoteIds(accountId: string, remoteIds: string[]): number {
  const uniqueIds = Array.from(new Set(remoteIds.filter((id) => Boolean(id && id.trim()))))
  if (uniqueIds.length === 0) return 0
  const db = getMobileDb()
  let deleted = 0
  const affectedThreads = new Set<string>()
  const affectedContactEmails: string[] = []
  const CHUNK_SIZE = 400

  db.withTransactionSync(() => {
    for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = db.getAllSync<{ id: string; thread_id: string; from_email: string }>(
        `SELECT id, thread_id, from_email FROM messages WHERE account_id = ? AND remote_id IN (${placeholders});`,
        [accountId, ...chunk]
      )
      if (rows.length === 0) continue
      for (const r of rows) {
        affectedThreads.add(r.thread_id)
        if (r.from_email && r.from_email.includes('@')) {
          affectedContactEmails.push(r.from_email)
        }
      }
      db.runSync(
        `DELETE FROM messages WHERE account_id = ? AND remote_id IN (${placeholders});`,
        [accountId, ...chunk]
      )
      deleted += rows.length
    }

    recomputeThreadsFromMessages(db, affectedThreads)
    refreshContactsCacheForEmails(db, affectedContactEmails)
  })

  return deleted
}

export function listLocalMessagesByRemoteIds(
  accountId: string,
  remoteIds: string[]
): Map<string, { isRead: boolean; isStarred: boolean; folderRole: MobileFolderRole }> {
  const uniqueIds = Array.from(new Set(remoteIds.filter((id) => Boolean(id && id.trim()))))
  const out = new Map<string, { isRead: boolean; isStarred: boolean; folderRole: MobileFolderRole }>()
  if (uniqueIds.length === 0) return out
  const db = getMobileDb()
  const CHUNK_SIZE = 400
  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = db.getAllSync<{
      remote_id: string
      is_read: number
      is_starred: number
      folder_role: string
    }>(
      `SELECT remote_id, is_read, is_starred, folder_role FROM messages
       WHERE account_id = ? AND remote_id IN (${placeholders});`,
      [accountId, ...chunk]
    )
    for (const r of rows) {
      out.set(String(r.remote_id), {
        isRead: Boolean(r.is_read),
        isStarred: Boolean(r.is_starred),
        folderRole: normalizeFolderRole(r.folder_role)
      })
    }
  }
  return out
}

export function updateMessagesByRemoteId(
  accountId: string,
  updates: Array<{
    remoteId: string
    isRead?: boolean
    isStarred?: boolean
    folderRole?: MobileFolderRole
  }>
): number {
  if (updates.length === 0) return 0
  const db = getMobileDb()
  const affectedThreads = new Set<string>()
  let updatedCount = 0

  db.withTransactionSync(() => {
    for (const u of updates) {
      if (!u.remoteId) continue
      const rows = db.getAllSync<{
        id: string
        thread_id: string
        is_read: number
        is_starred: number
        folder_role: string
      }>(
        'SELECT id, thread_id, is_read, is_starred, folder_role FROM messages WHERE account_id = ? AND remote_id = ?;',
        [accountId, u.remoteId]
      )
      for (const row of rows) {
        const nextRead = u.isRead !== undefined ? (u.isRead ? 1 : 0) : row.is_read
        const nextStar = u.isStarred !== undefined ? (u.isStarred ? 1 : 0) : row.is_starred
        const nextRole = u.folderRole !== undefined ? normalizeFolderRole(u.folderRole) : normalizeFolderRole(row.folder_role)
        const currentRole = normalizeFolderRole(row.folder_role)
        if (nextRead === row.is_read && nextStar === row.is_starred && nextRole === currentRole) continue
        if (nextRole !== currentRole) {
          db.runSync(
            nextRole === 'custom'
              ? 'UPDATE messages SET is_read = ?, is_starred = ?, folder_role = ? WHERE id = ?;'
              : 'UPDATE messages SET is_read = ?, is_starred = ?, folder_role = ?, folder_name = NULL WHERE id = ?;',
            [nextRead, nextStar, nextRole, row.id]
          )
        } else {
          db.runSync('UPDATE messages SET is_read = ?, is_starred = ? WHERE id = ?;', [
            nextRead,
            nextStar,
            row.id
          ])
        }
        affectedThreads.add(row.thread_id)
        updatedCount += 1
      }
    }

    recomputeThreadsFromMessages(db, affectedThreads)
  })
  return updatedCount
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
        db.runSync(
          "UPDATE messages SET folder_role = 'archive' WHERE thread_id = ? AND folder_role = 'inbox';",
          [tid]
        )
        db.runSync(
          "UPDATE threads SET folder_role = 'archive' WHERE id = ? AND folder_role = 'inbox';",
          [tid]
        )
      }
      recomputeThreadsFromMessages(db, staleIds)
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

export interface MobileDateFormatContext {
  startToday: number
  startYesterday: number
  endToday: number
  locale: string
  timeZone: string
  timeFmt: Intl.DateTimeFormat
  dateFmt: Intl.DateTimeFormat
}

const MAX_DATE_FORMAT_CACHE_ENTRIES = 16
const dateFormatCache = new Map<string, MobileDateFormatContext>()

/** Clears the cached mobile `Intl.DateTimeFormat` bundle (primarily for tests). */
export function resetDateFormatCacheForTesting(): void {
  dateFormatCache.clear()
}

/**
 * Computes day boundaries (`startToday` / `startYesterday` / `endToday`) and caches
 * `Intl.DateTimeFormat` instances per `(locale, timeZone)`, invalidating automatically
 * when `nowMs` crosses midnight (or falls outside the cached day).
 */
export function getDateFormatContext(opts?: {
  nowMs?: number
  locale?: string
  timeZone?: string
}): MobileDateFormatContext {
  const nowMs = opts?.nowMs ?? Date.now()
  let locale = opts?.locale
  let timeZone = opts?.timeZone
  if (!locale || !timeZone) {
    const resolved = new Intl.DateTimeFormat(locale).resolvedOptions()
    locale = locale ?? resolved.locale
    timeZone = timeZone ?? resolved.timeZone
  }
  const cacheKey = `${locale}|${timeZone}`
  const cached = dateFormatCache.get(cacheKey)
  if (cached && nowMs >= cached.startToday && nowMs < cached.endToday) {
    return cached
  }

  const now = new Date(nowMs)
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startYesterday = startToday - 86_400_000
  const endToday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime()

  const timeOpts: Intl.DateTimeFormatOptions = opts?.timeZone
    ? { hour: 'numeric', minute: '2-digit', timeZone: opts.timeZone }
    : { hour: 'numeric', minute: '2-digit' }
  const dateOpts: Intl.DateTimeFormatOptions = opts?.timeZone
    ? { month: 'short', day: 'numeric', timeZone: opts.timeZone }
    : { month: 'short', day: 'numeric' }

  const entry: MobileDateFormatContext = {
    startToday,
    startYesterday,
    endToday,
    locale,
    timeZone,
    timeFmt: new Intl.DateTimeFormat(opts?.locale, timeOpts),
    dateFmt: new Intl.DateTimeFormat(opts?.locale, dateOpts)
  }
  if (dateFormatCache.size >= MAX_DATE_FORMAT_CACHE_ENTRIES && !dateFormatCache.has(cacheKey)) {
    dateFormatCache.clear()
  }
  dateFormatCache.set(cacheKey, entry)
  return entry
}

export function formatGroup(
  ts: number,
  bounds?: Pick<MobileDateFormatContext, 'startToday' | 'startYesterday'>
): 'Today' | 'Yesterday' | 'Earlier' {
  const ctx = bounds ?? getDateFormatContext()
  if (ts >= ctx.startToday) return 'Today'
  if (ts >= ctx.startYesterday) return 'Yesterday'
  return 'Earlier'
}

/** When a conversation last changed, as its row in the list says it. */
export function formatTimeLabel(ts: number, ctx: MobileDateFormatContext = getDateFormatContext()): string {
  const group = formatGroup(ts, ctx)
  if (group === 'Today') return ctx.timeFmt.format(ts)
  if (group === 'Yesterday') return 'Yesterday'
  return ctx.dateFmt.format(ts)
}

function formatSizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function parseAddressListJson(raw: unknown): Array<{ name?: string; email: string }> {
  try {
    const parsed = JSON.parse(String(raw || '[]'))
    if (!Array.isArray(parsed)) return []
    const out: Array<{ name?: string; email: string }> = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const obj = item as { name?: unknown; email?: unknown }
      const cleaned = cleanEmailAddress({
        name: typeof obj.name === 'string' ? obj.name : '',
        email: typeof obj.email === 'string' ? obj.email : ''
      })
      if (cleaned.email) {
        out.push(cleaned.name ? { name: cleaned.name, email: cleaned.email } : { email: cleaned.email })
      }
    }
    return out
  } catch {
    return []
  }
}

function parseLabelsJson(raw: unknown): string[] {
  if (!raw || raw === '[]') return []
  try {
    const parsed = JSON.parse(String(raw))
    return Array.isArray(parsed) ? parsed.filter((l): l is string => typeof l === 'string' && l.length > 0) : []
  } catch {
    return []
  }
}

const TYPE_BY_EXTENSION = new Map(
  Object.entries({
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    txt: 'text/plain',
    csv: 'text/csv',
    ics: 'text/calendar',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    heic: 'image/heic',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    mp4: 'video/mp4',
    mov: 'video/quicktime',
    zip: 'application/zip'
  })
)

/** A file's type as its mail says, or by its name when the mail says nothing useful; Android picks the app by it. */
function attachmentType(filename: string, stated: string | undefined): string | undefined {
  if (stated && stated !== 'application/octet-stream') return stated
  return TYPE_BY_EXTENSION.get(filename.split('.').pop()!.trim().toLowerCase()) ?? stated
}

export function loadThreadMessages(threadId: string): MobileThreadItem['messages'] {
  const db = getMobileDb()
  const fmtCtx = getDateFormatContext()
  const msgRows = db.getAllSync<Record<string, unknown>>(
    'SELECT * FROM messages WHERE thread_id = ? ORDER BY sent_at ASC;',
    [threadId]
  )
  return msgRows.map((r) => {
    const attachments: NonNullable<MobileThreadItem['messages'][number]['attachments']> = []
    try {
      const parsedAtts = JSON.parse(String(r.attachments_json || '[]')) as Array<{
        id?: string
        filename?: string
        size?: number
        sizeLabel?: string
        mimeType?: string
        contentType?: string
      }>
      if (Array.isArray(parsedAtts)) {
        for (const a of parsedAtts) {
          if (!a || !a.filename) continue
          attachments.push({
            id: a.id ? String(a.id) : undefined,
            filename: String(a.filename),
            sizeLabel: a.sizeLabel ? String(a.sizeLabel) : formatSizeLabel(Number(a.size || 0)),
            size: Number(a.size || 0),
            mimeType: attachmentType(String(a.filename), a.mimeType || a.contentType)
          })
        }
      }
    } catch {
      // Ignore malformed attachment JSON
    }

    const toAddresses = parseAddressListJson(r.to_json)
    const ccAddresses = parseAddressListJson(r.cc_json)
    const bccAddresses = parseAddressListJson(r.bcc_json)

    const fromName = String(r.from_name || r.from_email || 'Unknown')
    const fromEmail = String(r.from_email || '')
    const sentAt = Number(r.sent_at || Date.now())
    const messageIdHeader = r.message_id_header ? String(r.message_id_header) : undefined
    const listUnsubscribe = r.list_unsubscribe ? String(r.list_unsubscribe) : undefined
    return {
      id: String(r.id),
      fromName,
      fromEmail,
      initials: initialsFor(fromName, fromEmail),
      toLabel: String(r.to_label || 'to you'),
      toAddresses,
      ccAddresses,
      bccAddresses,
      // Beside the date, in the reader and in the "On ... wrote:" line of a reply
      timeLabel: fmtCtx.timeFmt.format(sentAt),
      dateLabel: fmtCtx.dateFmt.format(sentAt),
      sentAt,
      snippet: String(r.snippet || ''),
      body: String(r.body_text || r.snippet || ''),
      bodyHtml: r.body_html ? String(r.body_html) : undefined,
      isSelf: Boolean(r.is_self),
      senderVerified: Boolean(r.sender_verified),
      folderRole: normalizeFolderRole(r.folder_role),
      folderName: r.folder_name ? String(r.folder_name) : undefined,
      labels: parseLabelsJson(r.labels_json),
      messageIdHeader,
      isRead: Boolean(r.is_read),
      isStarred: Boolean(r.is_starred),
      listUnsubscribe,
      invite: parseJsonObject<MobileInvite>(r.calendar_invite_json),
      attachment: attachments[0]
        ? { filename: attachments[0].filename, sizeLabel: attachments[0].sizeLabel }
        : undefined,
      attachments: attachments.length > 0 ? attachments : undefined
    }
  })
}

export const loadMessagesForThread = loadThreadMessages

function mapThreadRowToUi(
  r: Record<string, unknown>,
  accountMap: Map<string, StoredAccount>,
  customFoldersByThread?: Map<string, string[]>,
  fmtCtx?: MobileDateFormatContext
): MobileThreadItem | null {
  const acc = accountMap.get(String(r.account_id))
  if (!acc) return null
  const tid = String(r.id)
  const lastMessageAt = Number(r.last_message_at || Date.now())
  const fromName = String(r.latest_from_name || r.latest_from_email || 'Unknown')
  const fromEmail = String(r.latest_from_email || '')
  const folderRole = normalizeFolderRole(r.folder_role)
  const resolvedFmtCtx = fmtCtx ?? getDateFormatContext()
  const group = formatGroup(lastMessageAt, resolvedFmtCtx)

  return {
    id: tid,
    accountId: acc.id,
    accountColor: acc.color,
    accountIcon: acc.icon,
    accountEmail: acc.email,
    accountName: acc.name,
    group,
    subject: String(r.subject || '(No subject)'),
    snippet: String(r.snippet || ''),
    latestFrom: { name: fromName, email: fromEmail },
    initials: initialsFor(fromName, fromEmail),
    lastMessageAt,
    timeLabel: formatTimeLabel(lastMessageAt, resolvedFmtCtx),
    messageCount: Number(r.message_count || 1),
    isRead: Boolean(r.is_read),
    isStarred: Boolean(r.is_starred),
    isReplied: Boolean(r.is_replied),
    hasAttachments: Boolean(r.has_attachments),
    category: String(r.category) === 'updates' ? 'updates' : 'people',
    folderRole,
    folderName: folderRole === 'custom' && r.folder_name ? String(r.folder_name) : undefined,
    labels: parseLabelsJson(r.labels_json),
    customFolders: customFoldersByThread?.get(tid),
    signInCode: r.sign_in_code ? String(r.sign_in_code) : undefined,
    scamWarning: r.scam_warning ? String(r.scam_warning) : undefined,
    listUnsubscribe: r.list_unsubscribe ? String(r.list_unsubscribe) : undefined,
    trackersBlocked: Number(r.trackers_blocked || 0),
    implicitEvent: parseJsonObject<MobileImplicitEvent>(r.implicit_event_json),
    // Full messages & HTML bodies are loaded lazily from SQLite when a thread is opened
    messages: []
  }
}

/** For each conversation, the custom folders its messages are filed in (one query, partial index). */
function loadCustomFoldersByThread(db: SQLite.SQLiteDatabase): Map<string, string[]> {
  const rows = db.getAllSync<{ thread_id: string; folder_name: string }>(
    `SELECT DISTINCT thread_id, folder_name FROM messages
     WHERE folder_role = 'custom' AND folder_name IS NOT NULL AND folder_name <> '';`
  )
  const map = new Map<string, string[]>()
  for (const r of rows) {
    const list = map.get(r.thread_id) ?? []
    list.push(String(r.folder_name))
    map.set(r.thread_id, list)
  }
  return map
}

/** LIKE pattern that finds one label inside a stored JSON array of label names. */
function labelLikePattern(name: string): string {
  const quoted = JSON.stringify(name).replace(/[\\%_]/g, (c) => `\\${c}`)
  return `%${quoted}%`
}

export function loadThreadsForUi(
  accounts: StoredAccount[],
  opts?: {
    openFolder?: { accountId: string; name: string } | null
    /** One conversation to include whatever its age */
    alsoId?: string | null
  }
): MobileThreadItem[] {
  const db = getMobileDb()
  const accountMap = new Map(accounts.map((a) => [a.id, a]))
  // Up to 300 inbox threads, 200 from the other system folders and 300 filed in custom folders, each
  // with its own limit so no folder evicts another
  const threadRows = db.getAllSync<Record<string, unknown>>(
    `SELECT * FROM (
       SELECT * FROM threads WHERE folder_role = 'inbox' ORDER BY last_message_at DESC LIMIT 300
     )
     UNION ALL
     SELECT * FROM (
       SELECT * FROM threads WHERE folder_role NOT IN ('inbox', 'custom') ORDER BY last_message_at DESC LIMIT 200
     )
     UNION ALL
     SELECT * FROM (
       SELECT * FROM threads WHERE folder_role = 'custom' ORDER BY last_message_at DESC LIMIT 300
     )
     ORDER BY last_message_at DESC;`
  )

  // The folder being viewed is loaded in full, whatever the limits above left out (a labelled
  // conversation keeps its own folder, and a filed one may hold newer mail elsewhere)
  const seen = new Set(threadRows.map((r) => String(r.id)))
  if (opts?.openFolder) {
    const { accountId, name } = opts.openFolder
    const folderRows = db.getAllSync<Record<string, unknown>>(
      `SELECT * FROM threads
       WHERE account_id = ?
         AND (
           (folder_role = 'custom' AND folder_name = ?)
           OR id IN (
             SELECT thread_id FROM messages
             WHERE account_id = ? AND folder_role = 'custom' AND folder_name = ?
           )
           OR (labels_json LIKE ? ESCAPE '\\' AND folder_role NOT IN ('trash', 'junk'))
         )
       ORDER BY last_message_at DESC LIMIT 300;`,
      [accountId, name, accountId, name, labelLikePattern(name)]
    )
    for (const r of folderRows) {
      if (seen.has(String(r.id))) continue
      seen.add(String(r.id))
      threadRows.push(r)
    }
    threadRows.sort((a, b) => Number(b.last_message_at || 0) - Number(a.last_message_at || 0))
  }

  if (opts?.alsoId && !threadRows.some((r) => r.id === opts.alsoId)) {
    threadRows.push(...db.getAllSync<Record<string, unknown>>('SELECT * FROM threads WHERE id = ?;', [opts.alsoId]))
    threadRows.sort((a, b) => Number(b.last_message_at || 0) - Number(a.last_message_at || 0))
  }

  const customFoldersByThread = loadCustomFoldersByThread(db)
  const fmtCtx = getDateFormatContext()
  const out: MobileThreadItem[] = []
  for (const r of threadRows) {
    const mapped = mapThreadRowToUi(r, accountMap, customFoldersByThread, fmtCtx)
    if (mapped) out.push(mapped)
  }

  return out
}

export function loadThreadsByIds(
  threadIds: string[],
  accounts?: StoredAccount[]
): MobileThreadItem[] {
  const uniqueIds = Array.from(new Set(threadIds.filter((id) => Boolean(id && id.trim()))))
  if (uniqueIds.length === 0) return []
  const db = getMobileDb()
  const accList = accounts ?? listAccounts()
  const accountMap = new Map(accList.map((a) => [a.id, a]))
  const fmtCtx = getDateFormatContext()
  const out: MobileThreadItem[] = []
  const CHUNK_SIZE = 400

  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = db.getAllSync<Record<string, unknown>>(
      `SELECT * FROM threads WHERE id IN (${placeholders}) ORDER BY last_message_at DESC;`,
      chunk
    )
    for (const r of rows) {
      const mapped = mapThreadRowToUi(r, accountMap, undefined, fmtCtx)
      if (mapped) out.push(mapped)
    }
  }

  out.sort((a, b) => b.lastMessageAt - a.lastMessageAt)
  return out
}

export function loadUnreadCountsByAccount(): Record<string, number> {
  const db = getMobileDb()
  const rows = db.getAllSync<{ account_id: string; cnt: number }>(
    "SELECT account_id, COUNT(*) AS cnt FROM threads WHERE folder_role = 'inbox' AND is_read = 0 GROUP BY account_id;"
  )
  const counts: Record<string, number> = {}
  for (const r of rows) {
    counts[String(r.account_id)] = Number(r.cnt || 0)
  }
  return counts
}

export function loadFolderCounts(accountId?: string | null): Record<MobileFolderView, number> {
  const db = getMobileDb()
  const counts: Record<MobileFolderView, number> = {
    inbox: 0,
    starred: 0,
    sent: 0,
    drafts: 0,
    archive: 0,
    trash: 0,
    junk: 0,
    all: 0
  }

  const hasAccount = Boolean(accountId && accountId.trim().length > 0)
  const accParam = hasAccount ? [String(accountId)] : []

  const roleRows = db.getAllSync<{ folder_role: string; cnt: number }>(
    hasAccount
      ? 'SELECT folder_role, COUNT(*) AS cnt FROM threads WHERE account_id = ? GROUP BY folder_role;'
      : 'SELECT folder_role, COUNT(*) AS cnt FROM threads GROUP BY folder_role;',
    accParam
  )
  for (const r of roleRows) {
    const role = normalizeFolderRole(r.folder_role)
    const cnt = Number(r.cnt || 0)
    if (role !== 'custom') counts[role] += cnt
    if (role !== 'trash' && role !== 'junk') {
      counts.all += cnt
    }
  }

  const starredRow = db.getFirstSync<{ cnt: number }>(
    hasAccount
      ? "SELECT COUNT(*) AS cnt FROM threads WHERE account_id = ? AND is_starred = 1 AND folder_role NOT IN ('trash', 'junk');"
      : "SELECT COUNT(*) AS cnt FROM threads WHERE is_starred = 1 AND folder_role NOT IN ('trash', 'junk');",
    accParam
  )
  counts.starred = Number(starredRow?.cnt || 0)

  const localDraftsRow = db.getFirstSync<{ cnt: number }>(
    hasAccount
      ? 'SELECT COUNT(*) AS cnt FROM drafts WHERE account_id = ?;'
      : 'SELECT COUNT(*) AS cnt FROM drafts;',
    accParam
  )
  counts.drafts += Number(localDraftsRow?.cnt || 0)

  return counts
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
  /** `status` is the guest's answer */
  attendees: Array<{ name?: string; email: string; status?: string; organizer?: boolean }>
  status?: CalendarEvent['status']
  source: 'google' | 'microsoft' | 'ics' | 'local' | 'companion'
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
          location, start_at, end_at, all_day, meeting_url, attendees_json, status, source, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          status = excluded.status,
          source = excluded.source,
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
          ev.status ?? 'confirmed',
          ev.source,
          now
        ]
      )
    }
  })
}

/** Rewrites what one stored event says and when it is; its calendar and source stay as they are. */
export function updateCalendarEventFields(
  id: string,
  fields: {
    title: string
    description: string
    location: string
    startAt: number
    endAt: number
    allDay: boolean
    meetingUrl?: string
    attendees?: Array<{ name?: string; email: string; status?: string }>
  }
): void {
  if (fields.attendees !== undefined) {
    getMobileDb().runSync(
      `UPDATE calendar_events SET title = ?, description = ?, location = ?, start_at = ?, end_at = ?,
         all_day = ?, meeting_url = ?, attendees_json = ?, updated_at = ?
       WHERE id = ?;`,
      [
        fields.title,
        fields.description,
        fields.location,
        fields.startAt,
        fields.endAt,
        fields.allDay ? 1 : 0,
        fields.meetingUrl ?? null,
        JSON.stringify(fields.attendees),
        Date.now(),
        id
      ]
    )
    return
  }
  getMobileDb().runSync(
    `UPDATE calendar_events SET title = ?, description = ?, location = ?, start_at = ?, end_at = ?,
       all_day = ?, meeting_url = ?, updated_at = ?
     WHERE id = ?;`,
    [
      fields.title,
      fields.description,
      fields.location,
      fields.startAt,
      fields.endAt,
      fields.allDay ? 1 : 0,
      fields.meetingUrl ?? null,
      Date.now(),
      id
    ]
  )
}

export function deleteCalendarEventById(id: string): void {
  const db = getMobileDb()
  db.runSync('DELETE FROM calendar_events WHERE id = ?;', [id])
}

export function pruneCalendarEvents(accountId: string, source: string, keepIds: string[]): void {
  const db = getMobileDb()
  if (keepIds.length === 0) {
    db.runSync('DELETE FROM calendar_events WHERE account_id = ? AND source = ?;', [accountId, source])
    return
  }
  const keepSet = new Set(keepIds)
  db.withTransactionSync(() => {
    const existing = db.getAllSync<{ id: string }>(
      'SELECT id FROM calendar_events WHERE account_id = ? AND source = ?;',
      [accountId, source]
    )
    for (const row of existing) {
      if (!keepSet.has(row.id)) {
        db.runSync('DELETE FROM calendar_events WHERE id = ?;', [row.id])
      }
    }
  })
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
  // Wide enough for the month view to page a few months either way
  const rangeStart = now - 62 * 86_400_000
  const rangeEnd = now + 184 * 86_400_000

  const rows = db.getAllSync<Record<string, unknown>>(
    `SELECT * FROM calendar_events
     WHERE end_at >= ? AND start_at <= ?
     ORDER BY all_day DESC, start_at ASC;`,
    [rangeStart, rangeEnd]
  )
  const fmtCtx = getDateFormatContext({ nowMs: now })

  return rows.map((r) => {
    const accountId = String(r.account_id)
    const acc = accountMap.get(accountId)
    const feed = feedMap.get(String(r.calendar_id))
    const startAt = Number(r.start_at)
    const endAt = Number(r.end_at)
    const allDay = Boolean(r.all_day)
    const startDate = new Date(startAt)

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
      status: String(r.status || 'confirmed') as CalendarEvent['status'],
      source: (String(r.source || 'local') as CalendarEvent['source']),
      readOnly: String(r.source) === 'ics',
      dayKey: 'thu',
      dayLabel,
      startLabel: allDay ? 'All day' : fmtCtx.timeFmt.format(startAt),
      endLabel: allDay ? '' : fmtCtx.timeFmt.format(endAt),
      durationLabel: formatDuration(startAt, endAt, allDay)
    }
  })
}

function mapDraftRow(r: Record<string, unknown>): StoredDraft {
  return {
    id: String(r.id),
    accountId: String(r.account_id),
    threadId: r.thread_id != null ? String(r.thread_id) : null,
    mode: r.mode != null ? String(r.mode) : null,
    toText: String(r.to_text || ''),
    ccText: String(r.cc_text || ''),
    bccText: String(r.bcc_text || ''),
    subject: String(r.subject || ''),
    bodyText: String(r.body_text || ''),
    inReplyTo: r.in_reply_to != null ? String(r.in_reply_to) : null,
    referencesHeader: r.references_header != null ? String(r.references_header) : null,
    updatedAt: Number(r.updated_at || Date.now())
  }
}

export function saveDraft(
  draft: Omit<StoredDraft, 'updatedAt'> & { updatedAt?: number }
): StoredDraft {
  const db = getMobileDb()
  const updatedAt = draft.updatedAt ?? Date.now()
  db.runSync(
    `INSERT INTO drafts (
      id, account_id, thread_id, mode, to_text, cc_text, bcc_text,
      subject, body_text, in_reply_to, references_header, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      account_id = excluded.account_id,
      thread_id = excluded.thread_id,
      mode = excluded.mode,
      to_text = excluded.to_text,
      cc_text = excluded.cc_text,
      bcc_text = excluded.bcc_text,
      subject = excluded.subject,
      body_text = excluded.body_text,
      in_reply_to = excluded.in_reply_to,
      references_header = excluded.references_header,
      updated_at = excluded.updated_at;`,
    [
      draft.id,
      draft.accountId,
      draft.threadId ?? null,
      draft.mode ?? null,
      draft.toText ?? '',
      draft.ccText ?? '',
      draft.bccText ?? '',
      draft.subject ?? '',
      draft.bodyText ?? '',
      draft.inReplyTo ?? null,
      draft.referencesHeader ?? null,
      updatedAt
    ]
  )
  return {
    ...draft,
    threadId: draft.threadId ?? null,
    mode: draft.mode ?? null,
    inReplyTo: draft.inReplyTo ?? null,
    referencesHeader: draft.referencesHeader ?? null,
    updatedAt
  }
}

export function listDrafts(accountId?: string | null): StoredDraft[] {
  const db = getMobileDb()
  const hasAccount = Boolean(accountId && accountId.trim().length > 0)
  const rows = db.getAllSync<Record<string, unknown>>(
    hasAccount
      ? 'SELECT * FROM drafts WHERE account_id = ? ORDER BY updated_at DESC;'
      : 'SELECT * FROM drafts ORDER BY updated_at DESC;',
    hasAccount ? [String(accountId)] : []
  )
  return rows.map(mapDraftRow)
}

export function getDraft(id: string): StoredDraft | null {
  const db = getMobileDb()
  const row = db.getFirstSync<Record<string, unknown>>('SELECT * FROM drafts WHERE id = ?;', [id])
  return row ? mapDraftRow(row) : null
}

export function deleteDraft(id: string): void {
  const db = getMobileDb()
  db.runSync('DELETE FROM drafts WHERE id = ?;', [id])
}
