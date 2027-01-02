import { DEFAULT_WORKING_HOURS, calendarLocale, cleanDateFormat, cleanFirstDay, cleanWorkingHours } from '../../shared/region'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { createHash, randomUUID } from 'crypto'
import { mkdirSync } from 'fs'
import { dirname, join } from 'path'
import { performance } from 'node:perf_hooks'
import { DEFAULT_WAL_CHECKPOINT_THRESHOLD_BYTES, WalCheckpointSession } from './wal-checkpoint'
import { isHoldTitle } from '../../../packages/shared/src/availability'
import {
  isHighConfidenceHoldThreadBind,
  matchHoldBatchesForThread,
  type FinalizeSchedulingHoldsOnSendPayload
} from '../../../packages/shared/src/scheduling-holds'
import type { ThreadMutationSnapshot } from '../mail/sync-manager'
import type {
  Account,
  AppSettings,
  Attachment,
  AutopilotAction,
  AutopilotLogEntry,
  AutopilotRule,
  CalendarEvent,
  ComposerAttachment,
  ComposerAutosave,
  CreateReminderPayload,
  EmailAddress,
  Folder,
  FolderDeletePreview,
  FolderDeleteStrategy,
  FolderPrefsInput,
  HabitActionType,
  HabitEvent,
  HabitSuggestion,
  HabitSuggestionKind,
  HabitSuggestionSample,
  ImplicitCalendarEvent,
  MailboxId,
  MeetingPrepAttachment,
  MeetingPrepDossier,
  MeetingPrepSummary,
  Message,
  ParsedSearchQuery,
  Reminder,
  RemoteMutationAction,
  RemoteMutationErrorKind,
  RemoteMutationOutboxItem,
  RemoteMutationStatus,
  ScheduledEmail,
  SchedulingHoldBatch,
  SchedulingHoldSlot,
  SenderPreference,
  SenderProfile,
  Snippet,
  SubscriptionGroup,
  SyncErrorKind,
  ThreadAIBundle,
  ThreadAIMeta,
  ThreadAISummary,
  ThreadDetail,
  ThreadPreDraft,
  ThreadSummary,
  VoiceProfile,
  VoiceProfileKind,
  Workspace
} from '../../shared/types'
import { cleanSnippet, repairMojibake } from '../../shared/html-entities'
import { walkHtml } from '../../shared/html-text'
import { summaryText } from '../../shared/thread-summary'
import { dedupeThreadMessages, messagesActedOn, sentCopiesStay, type ThreadLookup } from '../mail/threading'
import { ANTHROPIC_DEFAULT_MODEL, currentAnthropicModel } from '../../../packages/shared/src/anthropic'
import { cleanEmailAddress } from '../../../packages/shared/src/classifier'
import { isRemovedFromMeeting, selfAnswerOnEvent } from '../../../packages/shared/src/invite-actions'
import { isDiscardedDraft } from '../../../packages/shared/src/message-folder'
import { mayActForSender } from '../../../packages/shared/src/sender-verification'
import {
  buildMeetingPrepDossier,
  collectExternalAttendeeEmails,
  extractMeetingTitleKeywords
} from '../../../packages/shared/src/meeting-prep'
import {
  CREATE_MESSAGE_BODIES_TABLE_SQL,
  CREATE_MESSAGES_TABLE_SQL,
  createSyncIndexes,
  hasSplitMessageBodies,
  relayoutMessagesTable,
  UNJUDGED_SENDER_SQL
} from './messages-layout'
import { threadUnsubscribeMessage, unsubscribeMessageOf } from './unsubscribe'
import { inviteDiffersFromEvent, isFromOrganizer } from '../calendar/invite-match'
import { isHiddenFromAgents, parseLabels } from './agent-visibility'
import { tightenPosixPathMode } from '../security/posix-permissions'

// Counts distinct messages in a thread by normalized RFC Message-ID header so
// duplicate folder copies (e.g. a self-sent email present in both Sent and Inbox)
// count as one message rather than inflating the thread badge.
// Metadata-only columns of `messages` (`calendar_invite_json`, `body_text`, and `body_html` live
// in the companion `message_bodies` table per `messages-layout.ts`).
const MESSAGE_METADATA_COLUMNS = `
  id, account_id, thread_id, remote_id, message_id_header,
  from_json, to_json, cc_json, bcc_json, subject, snippet, date,
  is_read, is_starred, is_draft, is_sent, folder_role, folder_name,
  labels_json, category, has_attachments, sign_in_code, trackers_blocked,
  scam_warning, unsubscribe_url, unsubscribe_mailto, sender_verified
`

const DISTINCT_THREAD_MESSAGE_COUNT_SQL = `COUNT(DISTINCT CASE WHEN TRIM(COALESCE(message_id_header, '')) <> '' THEN LOWER(TRIM(message_id_header)) ELSE id END)`

// Shared between idx_threads_subjectless and cleanupSubjectlessMergedThreads so SQLite always matches the partial index.
const SUBJECTLESS_THREAD_SQL = "LOWER(TRIM(COALESCE(remote_thread_id, ''))) IN ('', '(no subject)', 'no subject')"

const SEARCH_INDEX_STATE = 'search_index_state'
const TIDY_PAGES = 32
export const PENDING_ACCOUNT_DELETION_KEY = 'pending_account_deletion'
export const RECONCILE_CHUNK_THRESHOLD = 200
const DEFAULT_CHUNK_TARGET_MS = 20

export interface PendingAccountDeletionRecord {
  accountId: string
  startedAt: number
  accountSenders: string[]
  sendersCollected: boolean
}

function adjustChunkBatchSize(
  current: number,
  elapsedMs: number,
  targetMs: number,
  min: number,
  max: number
): number {
  if (elapsedMs > targetMs * 1.25) return Math.max(min, Math.floor(current * 0.6))
  if (elapsedMs < targetMs * 0.5) return Math.min(max, Math.ceil(current * 1.35))
  return current
}

function extractNormalizedFromEmail(fromJson: unknown): string | null {
  if (typeof fromJson !== 'string' || !fromJson) return null
  try {
    const parsed = JSON.parse(fromJson) as { email?: unknown }
    if (typeof parsed?.email !== 'string') return null
    const trimmed = parsed.email.trim().toLowerCase()
    return trimmed || null
  } catch {
    return null
  }
}
// When an FTS query without extra narrow filters matches at least max(SEARCH_WALK_FROM, 5% of threads),
// walking threads newest-first beats hydrating every FTS hit.
const SEARCH_WALK_FROM = 1000
const SEARCH_WALK_THREAD_RATIO = 0.05

// 320 characters is the longest address there is; checking a far longer one takes time that grows with its square
function isContactAddress(email: string): boolean {
  return email.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
}

// A sender writes their own name, so one that holds an address could pass for the person who has it
function contactName(raw: string | undefined, email: string, kind: 'sent' | 'received'): string {
  const name = (raw || '').replace(/^["']|["']$/g, '').trim()
  return name.toLowerCase() === email || (kind === 'received' && /[@\uFE6B\uFF20]/.test(name)) ? '' : name
}

// More characters than any stored body has
const WHOLE_BODY = 2 ** 31

// Maximum attachment rows before attachmentType search falls back from direct index lookup to date-ordered thread scan
const ATTACHMENT_EXT_SELECTIVE_LIMIT = 500

/** Lowercase file extension after the final dot, or '' when there is none (matches LOWER(filename) LIKE '%.ext'). */
export function extractFileExt(filename: string): string {
  const dot = filename.lastIndexOf('.')
  if (dot < 0 || dot === filename.length - 1) return ''
  return filename.slice(dot + 1).toLowerCase()
}

const MAX_RECIPIENT_FTS_TOKENS = 64
const MAX_RECIPIENT_FTS_DOCS = 15_000
const RECIPIENT_JSON_ENVELOPE = '[{"name":"","email":""}]'

// Bumped whenever recipient_tokens may lack a term the search index holds, so the next start refills it
const RECIPIENT_TOKENS_MIGRATION = 'migration:recipient_tokens_v2'
// Bumped whenever the denormalized thread sort/flag columns or thread_labels table need backfilling
const THREAD_DENORM_MIGRATION_V1 = 'migration:thread_denorm_v1'
const THREAD_DENORM_MIGRATION = 'migration:thread_denorm_v2'
// An ASCII character that is not a letter or digit always ends a search-index token, so each run between them is tokenized on its own
const RECIPIENT_WORD_RE = /[0-9A-Za-z\u0080-\uffff]+/g
const MAX_SEEN_RECIPIENT_WORDS = 5_000

/**
 * Builds an exact (non-prefix) FTS5 MATCH superset expression targeting the `recipients` column by
 * expanding each pattern against the maintained `recipient_tokens` table and checking doc counts via
 * O(log N) B-tree point seeks on `fts5vocab` (never scanning `body_text` terms).
 * Returns null whenever FTS5 pre-filtering cannot guarantee 100% parity with `LOWER(to_json/cc_json) LIKE`
 * or when the expansion is too broad, so callers fall back cleanly to the LIKE-only path.
 */
function buildRecipientFtsQuery(
  patterns: string[],
  tokens: string[] | null,
  getDocCount: (token: string) => number
): string | null {
  if (patterns.length === 0 || !tokens || tokens.length === 0) return null

  const expandedTokens = new Map<string, number>()
  const docCountMemo = new Map<string, number>()
  const lookupDoc = (tok: string): number => {
    let n = docCountMemo.get(tok)
    if (n === undefined) {
      n = getDocCount(tok)
      docCountMemo.set(tok, n)
    }
    return n
  }
  let zeroHitProbeToken: string | null = null

  for (const raw of patterns) {
    const p = raw.toLowerCase()
    if (!p) return null
    // Fall back to LIKE-only for non-ASCII (FTS5 strips diacritics while SQLite LOWER only folds ASCII),
    // SQL LIKE wildcards ('%', '_'), JSON structural/escape chars, or substrings of the JSON envelope keys.
    if (/[^\x00-\x7f]/.test(p) || /[%_"{}[\]:,\\]/.test(p) || RECIPIENT_JSON_ENVELOPE.includes(p)) {
      return null
    }

    const segs = p.split(/[^a-z0-9]+/).filter(Boolean)
    if (segs.length === 0) return null

    const startsWithSep = /[^a-z0-9]/.test(p[0])
    const endsWithSep = /[^a-z0-9]/.test(p[p.length - 1])

    let bestSegMatches: { term: string; doc: number }[] | null = null
    let bestSegDocs = Infinity
    let missedSeg: string | null = null
    let allSegsTooBroad = true

    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]
      const leftBounded = i > 0 || startsWithSep
      const rightBounded = i < segs.length - 1 || endsWithSep

      const candidates: string[] = []
      let tooBroad = false
      for (const t of tokens) {
        let ok: boolean
        if (leftBounded && rightBounded) ok = t === seg
        else if (leftBounded) ok = t.startsWith(seg)
        else if (rightBounded) ok = t.endsWith(seg)
        else ok = t.includes(seg)
        if (ok) {
          candidates.push(t)
          if (candidates.length > MAX_RECIPIENT_FTS_TOKENS) {
            tooBroad = true
            break
          }
        }
      }

      if (tooBroad) continue
      allSegsTooBroad = false

      const activeHits: { term: string; doc: number }[] = []
      let docs = 0
      for (const tok of candidates) {
        const doc = lookupDoc(tok)
        if (doc > 0) {
          activeHits.push({ term: tok, doc })
          docs += doc
        }
      }

      if (activeHits.length === 0) {
        missedSeg = seg
        bestSegMatches = []
        bestSegDocs = 0
        break
      }

      if (docs < bestSegDocs || (docs === bestSegDocs && bestSegMatches && activeHits.length < bestSegMatches.length)) {
        bestSegDocs = docs
        bestSegMatches = activeHits
      }
    }

    if (allSegsTooBroad) return null

    if (!bestSegMatches || bestSegMatches.length === 0) {
      if (!zeroHitProbeToken && missedSeg) zeroHitProbeToken = missedSeg
      continue
    }

    for (const h of bestSegMatches) {
      expandedTokens.set(h.term, h.doc)
    }
    if (expandedTokens.size > MAX_RECIPIENT_FTS_TOKENS) return null
  }

  if (expandedTokens.size === 0) {
    return zeroHitProbeToken ? `recipients : "${zeroHitProbeToken}"` : null
  }

  let totalDocs = 0
  for (const doc of expandedTokens.values()) {
    totalDocs += doc
    if (totalDocs > MAX_RECIPIENT_FTS_DOCS) return null
  }

  const terms = [...expandedTokens.keys()].map((t) => `"${t}"`)
  return terms.length === 1 ? `recipients : ${terms[0]}` : `recipients : (${terms.join(' OR ')})`
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  uiTheme: 'everybox',
  matchSystemTheme: false,
  lightTheme: 'light',
  darkTheme: 'dark',
  readerWidth: 'comfortable',
  showDateGroups: true,
  smartIntentBar: true,
  accountSwitchBehavior: 'first-email',
  accountOrder: [],
  shortcuts: {},
  defaultReplyAll: false,
  undoSendSeconds: 5,
  gmailCheckSeconds: 15,
  demoDismissed: false,
  aiAutoDetectDone: false,
  updateChannel: 'stable',
  dateFormat: 'system',
  firstDayOfWeek: 'system',
  workingHours: DEFAULT_WORKING_HOURS,
  ai: {
    provider: 'unconfigured',
    localOpenAiUrl: '',
    localOpenAiModel: '',
    ollamaUrl: 'http://localhost:11434',
    ollamaModel: '',
    lmStudioUrl: 'http://localhost:1234',
    lmStudioModel: '',
    claudeCliModel: 'sonnet',
    codexCliModel: 'default',
    antigravityCliModel: 'default',
    anthropicModel: ANTHROPIC_DEFAULT_MODEL,
    geminiModel: 'gemini-2.5-flash',
    openaiModel: 'gpt-4.1-mini',
    grokModel: 'grok-3-mini',
    responseLanguage: 'auto',
    decision: {
      enabled: true,
      provider: 'auto',
      autoDraftMinConfidence: 0.8
    }
  },
  privacy: {
    blockRemoteImages: true,
    stripTrackingPixels: true,
    trustedImageSenders: []
  },
  mcp: {
    enabled: false,
    hiddenAccountIds: [],
    hiddenFolders: ['junk', 'trash', 'drafts'],
    hiddenSenders: []
  }
}

// What kv_settings holds for one account, under `<kind>:<account id>`; it goes when the account does
const ACCOUNT_KV_KINDS = [
  'imap_folder_state',
  'imap_server_epoch',
  'imap_auth_servers',
  'outlook_auth_servers',
  'outlook_first_read',
  'microsoft_delta',
  'microsoft_cal_delta',
  'gcal_sync_state',
  'caldav_sync_state',
  'ics_sync_state',
  'gmail_secondary_bootstrap_pending',
  'sender_judged'
]

// messages.sender_verified: 2 the server vouched for the sender, 3 it did not. Anything else is no answer: NULL,
// and the 0 and 1 of versions that believed any server.
const senderVerdict = (stored: unknown): boolean | undefined => (stored === 2 ? true : stored === 3 ? false : undefined)
const storedVerdict = (verified: boolean | undefined): number | null => (verified === undefined ? null : verified ? 2 : 3)

interface UnsubscribeRow {
  from: { name?: string; email?: string }
  date: number
  isSent: boolean
  isDraft: boolean
  folderRole: string
  senderVerified?: boolean
  unsubscribeUrl?: string
  unsubscribeMailto?: string
}

/** Where a stored message is and how it is marked, without its text. */
export interface StoredMail {
  remoteId: string
  folderRole: Folder['role']
  folderName: string
  isRead: boolean
  isStarred: boolean
  isDraft: boolean
  date: number
}

interface RecentThreadMutation {
  folderRole?: Folder['role']
  folderName?: string
  deleted?: boolean
  isRead?: boolean
  isStarred?: boolean
  recordedAt: number
  expiresAt: number
}

// Letters to add, remove or swap to turn a into b; anything above max is reported as max + 1
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = row
  }
  return Math.min(prev[b.length], max + 1)
}

function parseMutationSnapshot(json?: string | null): ThreadMutationSnapshot | null {
  try {
    return JSON.parse(json || 'null') as ThreadMutationSnapshot | null
  } catch {
    return null
  }
}

/**
 * Waiting moves of a conversation and a newer one, when one of them names its messages: each older move keeps those the
 * newer one is not about, and the newer one looks for the others where the server still has them. Null for a side with
 * nothing left to do. Undefined when none names its messages; then the newer move stands for the whole conversation.
 */
function splitWaitingMoves(
  older: { id: string; snapshot: ThreadMutationSnapshot | null }[],
  newer: ThreadMutationSnapshot | null,
  destRole: Folder['role'] | undefined,
  destName: string | undefined
): { older: { id: string; snapshot: ThreadMutationSnapshot | null }[]; newer: ThreadMutationSnapshot | null } | undefined {
  if (!newer?.messageFolders?.length || older.length === 0 || older.some((o) => !o.snapshot?.messageFolders)) return undefined
  if (!newer.byMessage && !older.some((o) => o.snapshot?.byMessage)) return undefined
  type Row = NonNullable<ThreadMutationSnapshot['messageFolders']>[number]
  const keyOf = (m: Row): string => m.id ?? m.remoteId
  const named = (snapshot: ThreadMutationSnapshot, rows: Row[]): ThreadMutationSnapshot | null =>
    rows.length === 0 ? null : { ...snapshot, messageFolders: rows, messageRemoteIds: rows.map((m) => m.remoteId) }
  const inNewer = new Set(newer.messageFolders.map(keyOf))
  const onServer = new Map(older.flatMap((o) => o.snapshot!.messageFolders!.map((m) => [keyOf(m), m] as const)))
  const isThere = (m: Row): boolean =>
    m.folderRole === destRole && (destRole !== 'custom' || (m.folderName || '').toLowerCase() === (destName || '').toLowerCase())
  return {
    older: older.map(({ id, snapshot }) => {
      const rest = snapshot!.messageFolders!.filter((m) => !inNewer.has(keyOf(m)))
      const cut = rest.length < snapshot!.messageFolders!.length
      return { id, snapshot: named(cut ? { ...snapshot!, partial: true, byMessage: true } : snapshot!, rest) }
    }),
    newer: named(
      newer,
      newer.messageFolders
        .map((m) => ({ ...m, ...onServer.get(keyOf(m)) }))
        .filter((m) => !(onServer.has(keyOf(m)) && isThere(m)))
    )
  }
}

const isPartialSnapshot = (json?: string): boolean => Boolean(parseMutationSnapshot(json)?.partial)

// The messages of `json`, each as the server still has it according to the move in `olderJson`
function rebaseMutationSnapshot(json: string | undefined, olderJson: string): string {
  const own = parseMutationSnapshot(json)
  const older = parseMutationSnapshot(olderJson)
  if (!own?.messageFolders?.length) return olderJson
  if (!older?.messageFolders?.length) return json!
  const messageFolders = own.messageFolders.map((m) => ({
    ...m,
    ...older.messageFolders!.find((o) => (m.id && o.id ? o.id === m.id : o.remoteId === m.remoteId))
  }))
  return JSON.stringify({
    ...own,
    folderRole: older.folderRole,
    folderName: older.folderName,
    messageRemoteIds: messageFolders.map((m) => m.remoteId),
    messageFolders
  })
}

export class GlassmailDB {
  public db: DatabaseSync
  public dbPath: string
  // Guards against in-flight background syncs resurrecting freshly deleted/moved/read emails from stale snapshots
  private recentMutations = new Map<string, RecentThreadMutation>()
  private recentDeletedRemoteIds = new Map<string, number>()
  private earliestGuardExpiry = Infinity
  private lastGuardSweepAt = 0
  private static readonly GUARD_SWEEP_INTERVAL_MS = 30_000
  private static readonly GUARD_SWEEP_MAX_SIZE = 2_000
  // Maintained recipients-only token cache (backed by `recipient_tokens`, reloaded only on cross-connection data_version change)
  private hasRecipientTokensTable: boolean | null = null
  private hasRecipientVocabTable = false
  private knownRecipientTokens = new Set<string>()
  // Recipient words with a character outside ASCII that SQLite has already split into tokens
  private seenWideRecipientWords = new Set<string>()
  private hasRecipientTokenizer = false
  private recipientTokensCache: { dataVersion: number; tokens: string[] } | null = null
  private recipientTokensCheckedAt = -1
  private readonly readOnly: boolean
  private splitMessageBodies = true
  private splitBodiesSchemaVersion = -1
  private denormalizedThreads = true
  private denormSchemaVersion = -1
  // Bounded prepared statement cache for hot static SQL queries (cleared on close())
  private stmtCache = new Map<string, StatementSync>()
  private readonly nativePrepare: DatabaseSync['prepare']
  private static readonly MAX_STMT_CACHE_SIZE = 256
  // Messages that were in Trash already when their conversation was moved there, by conversation: Undo leaves them
  private trashedBefore = new Map<string, Set<string>>()
  private recentFolderGuards = new Map<string, { action: 'delete' | 'rename-old' | 'create'; expiresAt: number }>()
  private syncThreadCaptures = new Map<string, Set<string>>()
  private syncMessageProgress = new Map<string, { count: number; onProgress: (count: number) => void }>()
  private accountMailChangeVersion = new Map<string, number>()
  private activeChunkedOps = 0
  private closed = false

  /**
   * Returns a cached prepared statement for hot static SQL strings.
   * Automatically bypasses the cache if `this.db.prepare` has been wrapped/spied on in tests.
   */
  private stmt(sql: string): StatementSync {
    if (this.db.prepare !== this.nativePrepare) {
      return this.db.prepare(sql)
    }
    let cached = this.stmtCache.get(sql)
    if (cached) return cached
    cached = this.db.prepare(sql)
    if (this.stmtCache.size >= GlassmailDB.MAX_STMT_CACHE_SIZE) {
      const firstKey = this.stmtCache.keys().next().value
      if (firstKey !== undefined) this.stmtCache.delete(firstKey)
    }
    this.stmtCache.set(sql, cached)
    return cached
  }

  /**
   * True when `messages` has been compacted and bodies/invites live in `message_bodies`.
   * In `readOnly` mode (used by the built-in MCP server), tracks `PRAGMA schema_version` so a
   * connection opened against an unmigrated legacy DB falls back cleanly and switches over
   * automatically if the desktop app migrates the file.
   */
  private usesSplitBodies(): boolean {
    if (!this.readOnly) return this.splitMessageBodies
    try {
      const row = this.stmt('PRAGMA schema_version').get() as { schema_version?: number } | undefined
      const ver = Number(row?.schema_version ?? 0)
      if (ver !== this.splitBodiesSchemaVersion) {
        this.splitBodiesSchemaVersion = ver
        const next = hasSplitMessageBodies(this.db)
        if (next !== this.splitMessageBodies) {
          this.splitMessageBodies = next
          this.stmtCache.clear()
        }
      }
    } catch {
      // Keep last known schema mode
    }
    return this.splitMessageBodies
  }

  private hasDenormalizedThreadsSchema(): boolean {
    try {
      const flag = this.db
        .prepare('SELECT value FROM kv_settings WHERE key = ?')
        .get(THREAD_DENORM_MIGRATION) as { value?: string } | undefined
      if (flag?.value !== '1') return false
      return Boolean(
        this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_labels'").get()
      )
    } catch {
      return false
    }
  }

  /**
   * True when `threads` has the denormalized sort/flag columns and `thread_labels` backfilled.
   * In `readOnly` mode (MCP server), falls back gracefully if pointed at an unmigrated database.
   */
  private usesDenormalizedThreads(): boolean {
    if (!this.readOnly) return this.denormalizedThreads
    try {
      const row = this.stmt('PRAGMA schema_version').get() as { schema_version?: number } | undefined
      const ver = Number(row?.schema_version ?? 0)
      if (ver !== this.denormSchemaVersion) {
        this.denormSchemaVersion = ver
        const next = this.hasDenormalizedThreadsSchema()
        if (next !== this.denormalizedThreads) {
          this.denormalizedThreads = next
          this.stmtCache.clear()
        }
      }
    } catch {
      // Keep last known schema mode
    }
    return this.denormalizedThreads
  }

  /** Clears cached statements and in-memory guards, then closes the underlying SQLite connection. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.stmtCache.clear()
    this.recentMutations.clear()
    this.recentDeletedRemoteIds.clear()
    this.earliestGuardExpiry = Infinity
    this.forgetRecipientTokenState()
    this.hasRecipientTokensTable = null
    this.db.close()
  }

  /**
   * Coordinates off-main-thread WAL `PASSIVE` checkpoints across a multi-chunk delete operation:
   * temporarily disables synchronous main-thread `wal_autocheckpoint` while active, runs a reusable
   * `worker_threads` PASSIVE checkpoint whenever WAL grows past ~4 MB (pausing asynchronously
   * between chunks until the worker drains WAL), and restores `wal_autocheckpoint = 8000` on exit.
   */
  private async withChunkedWalCheckpoint<T>(
    opts: { walCheckpointThresholdBytes?: number },
    fn: (ctx: {
      yieldToLoop: () => Promise<void>
      maybeCheckpoint: () => Promise<void>
      isClosed: () => boolean
      walSession: WalCheckpointSession
    }) => Promise<T>
  ): Promise<T> {
    const threshold = opts.walCheckpointThresholdBytes ?? DEFAULT_WAL_CHECKPOINT_THRESHOLD_BYTES
    const walSession = new WalCheckpointSession(this.dbPath, threshold)
    this.activeChunkedOps += 1
    if (this.activeChunkedOps === 1 && !this.readOnly && !this.closed) {
      try {
        this.db.exec('PRAGMA wal_autocheckpoint = 0;')
      } catch {
        // non-fatal
      }
    }
    try {
      return await fn({
        yieldToLoop: () => new Promise<void>((resolve) => setImmediate(resolve)),
        maybeCheckpoint: async () => {
          if (this.closed) return
          await walSession.maybeCheckpoint()
        },
        isClosed: () => this.closed,
        walSession
      })
    } finally {
      if (!this.closed) {
        try {
          await walSession.maybeCheckpoint()
        } catch {
          // non-fatal
        }
      }
      await walSession.dispose()
      this.activeChunkedOps = Math.max(0, this.activeChunkedOps - 1)
      if (this.activeChunkedOps === 0 && !this.readOnly && !this.closed) {
        try {
          this.db.exec('PRAGMA wal_autocheckpoint = 8000;')
        } catch {
          // non-fatal
        }
      }
    }
  }

  private ensureRecipientVocabTable(): void {
    if (this.hasRecipientVocabTable) return
    this.db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS temp.messages_fts_vocab USING fts5vocab(main, messages_fts, col)')
    this.hasRecipientVocabTable = true
  }

  /**
   * What this connection remembers about `recipient_tokens` and the temporary tables beside it. A rollback
   * takes back rows and tables alike, so after one nothing remembered here can be trusted.
   */
  private forgetRecipientTokenState(): void {
    this.knownRecipientTokens.clear()
    this.seenWideRecipientWords.clear()
    this.recipientTokensCache = null
    this.hasRecipientVocabTable = false
    this.hasRecipientTokenizer = false
  }

  private isRecipientTokensReady(): boolean {
    if (this.hasRecipientTokensTable !== null) return this.hasRecipientTokensTable
    try {
      const flag = this.db
        .prepare('SELECT value FROM kv_settings WHERE key = ?')
        .get(RECIPIENT_TOKENS_MIGRATION) as { value?: string } | undefined
      const table = this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'recipient_tokens'")
        .get()
      this.hasRecipientTokensTable = Boolean(table && flag?.value === '1')
    } catch {
      this.hasRecipientTokensTable = false
    }
    return this.hasRecipientTokensTable
  }

  /**
   * The exact terms `messages_fts` stores for a piece of text, from SQLite's own tokenizer. Its rules for
   * letters outside ASCII (which ones join a token, which accents are removed, how case is folded) differ
   * from JavaScript's, so they are not copied here. The scratch table must use the tokenizer of `messages_fts`.
   */
  private searchIndexTokens(text: string): string[] {
    if (!this.hasRecipientTokenizer) {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS temp.recipient_tokenizer USING fts5(t, content = '', detail = none, columnsize = 0);
        CREATE VIRTUAL TABLE IF NOT EXISTS temp.recipient_tokenizer_vocab USING fts5vocab(temp, recipient_tokenizer, row);
      `)
      this.hasRecipientTokenizer = true
    }
    this.stmt("INSERT INTO temp.recipient_tokenizer (recipient_tokenizer) VALUES ('delete-all')").run()
    this.stmt('INSERT INTO temp.recipient_tokenizer (rowid, t) VALUES (1, ?)').run(text)
    const rows = this.stmt('SELECT term FROM temp.recipient_tokenizer_vocab').all() as { term: string }[]
    return rows.map((r) => String(r.term))
  }

  /** Adds to `recipient_tokens` every term `messages_fts` stores for this recipients text. */
  private recordRecipientTokens(recipients: string): void {
    if (!recipients || !this.hasRecipientTokensTable) return
    const words = recipients.match(RECIPIENT_WORD_RE)
    if (!words) return
    try {
      for (const word of words) {
        if (!/[\u0080-\uffff]/.test(word)) {
          this.addRecipientToken(word.toLowerCase())
          continue
        }
        if (this.seenWideRecipientWords.has(word)) continue
        for (const tok of this.searchIndexTokens(word)) this.addRecipientToken(tok)
        if (this.seenWideRecipientWords.size >= MAX_SEEN_RECIPIENT_WORDS) this.seenWideRecipientWords.clear()
        this.seenWideRecipientWords.add(word)
      }
    } catch (err) {
      console.warn(
        '[EveryBox db] recipient tokens are incomplete; to: search reads without the search index until restart:',
        err instanceof Error ? err.message : err
      )
      this.withdrawRecipientTokens()
    }
  }

  /** A token table that may lack a term must not narrow a search: to: goes back to LIKE alone until the next start refills the table. */
  private withdrawRecipientTokens(): void {
    this.hasRecipientTokensTable = false
    this.forgetRecipientTokenState()
    try {
      this.db.prepare('DELETE FROM kv_settings WHERE key = ?').run(RECIPIENT_TOKENS_MIGRATION)
    } catch {
      // this connection already ignores the table
    }
  }

  private addRecipientToken(tok: string): void {
    if (this.knownRecipientTokens.has(tok)) return
    this.stmt('INSERT OR IGNORE INTO recipient_tokens (token) VALUES (?)').run(tok)
    this.knownRecipientTokens.add(tok)
    this.recipientTokensCache?.tokens.push(tok)
  }

  /**
   * Returns the recipients-only token list from `recipient_tokens` (cached in memory and reloaded only
   * when another connection commits via `pragma_data_version` — never scanning `messages_fts_vocab`).
   */
  private getRecipientTokens(): string[] | null {
    try {
      const ver = this.stmt('SELECT data_version AS dv FROM pragma_data_version').get() as { dv?: number } | undefined
      const dataVersion = Number(ver?.dv ?? 0)
      // Another connection has written: it may have filled the table, or found it incomplete and withdrawn it
      if (this.readOnly && dataVersion !== this.recipientTokensCheckedAt) this.hasRecipientTokensTable = null
      this.recipientTokensCheckedAt = dataVersion
      if (!this.isRecipientTokensReady()) return null
      if (this.recipientTokensCache && this.recipientTokensCache.dataVersion === dataVersion) {
        return this.recipientTokensCache.tokens
      }
      const rows = this.stmt('SELECT token FROM recipient_tokens').all() as { token: string }[]
      const tokens = rows.map((r) => String(r.token))
      if (tokens.length === 0) {
        const hasAnyFts = Boolean(this.stmt('SELECT 1 FROM messages_fts LIMIT 1').get())
        if (!hasAnyFts) return null
      }
      for (const tok of tokens) this.knownRecipientTokens.add(tok)
      this.recipientTokensCache = { dataVersion, tokens }
      return tokens
    } catch {
      return null
    }
  }

  /** O(log N) B-tree point seek on `temp.messages_fts_vocab` for a single exact recipient token. */
  private getRecipientTokenDocCount(token: string): number {
    this.ensureRecipientVocabTable()
    const row = this.stmt("SELECT doc FROM temp.messages_fts_vocab WHERE term = ? AND col = 'recipients'").get(token) as
      | { doc?: number }
      | undefined
    return Number(row?.doc ?? 0)
  }

  /** Evicts expired entries from in-memory mutation/delete guards so large deletes don't linger in memory. */
  sweepExpiredGuards(now = Date.now(), force = false): void {
    if (!force && now <= this.earliestGuardExpiry) return
    if (
      !force &&
      now - this.lastGuardSweepAt < GlassmailDB.GUARD_SWEEP_INTERVAL_MS &&
      this.recentDeletedRemoteIds.size < GlassmailDB.GUARD_SWEEP_MAX_SIZE &&
      this.recentMutations.size < GlassmailDB.GUARD_SWEEP_MAX_SIZE
    ) {
      return
    }
    this.lastGuardSweepAt = now
    let nextEarliest = Infinity
    for (const [key, exp] of this.recentDeletedRemoteIds) {
      if (now > exp) this.recentDeletedRemoteIds.delete(key)
      else if (exp < nextEarliest) nextEarliest = exp
    }
    for (const [tid, entry] of this.recentMutations) {
      if (now > entry.expiresAt) this.recentMutations.delete(tid)
      else if (entry.expiresAt < nextEarliest) nextEarliest = entry.expiresAt
    }
    this.earliestGuardExpiry = nextEarliest
  }

  private recordDeletedRemoteIds(msgs: { account_id: string; remote_id: string }[], ttlMs = 90_000): void {
    const now = Date.now()
    const exp = now + ttlMs
    let added = false
    for (const m of msgs) {
      if (m.remote_id) {
        this.recentDeletedRemoteIds.set(`${m.account_id}|${m.remote_id}`, exp)
        added = true
      }
    }
    if (added && exp < this.earliestGuardExpiry) this.earliestGuardExpiry = exp
    this.sweepExpiredGuards(now)
  }

  recordFolderGuard(accountId: string, remoteId: string, action: 'delete' | 'rename-old' | 'create', ttlMs = 90_000): void {
    const key = `${accountId}|${remoteId.toLowerCase()}`
    this.recentFolderGuards.set(key, { action, expiresAt: Date.now() + ttlMs })
  }

  private getFolderGuard(accountId: string, remoteId: string): 'delete' | 'rename-old' | 'create' | null {
    const key = `${accountId}|${remoteId.toLowerCase()}`
    const entry = this.recentFolderGuards.get(key)
    if (!entry) return null
    if (Date.now() > entry.expiresAt) {
      this.recentFolderGuards.delete(key)
      return null
    }
    return entry.action
  }

  beginSyncThreadCapture(accountId: string, onMessageStored?: (count: number) => void): void {
    this.syncThreadCaptures.set(accountId, new Set())
    if (onMessageStored) {
      this.syncMessageProgress.set(accountId, { count: 0, onProgress: onMessageStored })
    } else {
      this.syncMessageProgress.delete(accountId)
    }
  }

  endSyncThreadCapture(accountId: string): string[] {
    const set = this.syncThreadCaptures.get(accountId)
    this.syncThreadCaptures.delete(accountId)
    this.syncMessageProgress.delete(accountId)
    return set ? Array.from(set) : []
  }

  /**
   * Monotonic in-memory version bumped whenever local mail or structural folder data changes for
   * `accountId` (flags, labels, deletions, reconciliations, new/pruned/renamed folders, etc.).
   * Used by SyncManager and CompanionBridge to detect changes without extra SQLite reads.
   */
  getAccountMailChangeVersion(accountId: string): number {
    return this.accountMailChangeVersion.get(accountId) ?? 0
  }

  markAccountMailChanged(accountId: string): void {
    if (!accountId) return
    this.accountMailChangeVersion.set(accountId, (this.accountMailChangeVersion.get(accountId) ?? 0) + 1)
  }

  private txDepth = 0

  runTransaction<T>(fn: () => T): T {
    return this.runInTransaction(fn)
  }

  private runInTransaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      return fn()
    }
    this.db.exec('BEGIN')
    this.txDepth++
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // ignore rollback error if already rolled back
      }
      // A withdrawal of recipient_tokens made inside the transaction went with it too
      this.forgetRecipientTokenState()
      if (this.hasRecipientTokensTable === false && !this.readOnly) this.withdrawRecipientTokens()
      throw err
    } finally {
      this.txDepth--
    }
  }

  private deleteMessageFtsByMessageIds(messageIds: string[]): void {
    if (messageIds.length === 0) return
    const CHUNK = 400
    for (let i = 0; i < messageIds.length; i += CHUNK) {
      const slice = messageIds.slice(i, i + CHUNK)
      const ph = slice.map(() => '?').join(',')
      const rows = this.db
        .prepare(`SELECT fts_rowid FROM messages_fts_rowids WHERE message_id IN (${ph})`)
        .all(...slice) as { fts_rowid: number | bigint }[]
      if (rows.length > 0) {
        const rPh = rows.map(() => '?').join(',')
        const rowids = rows.map((r) => r.fts_rowid)
        this.db.prepare(`DELETE FROM messages_fts WHERE rowid IN (${rPh})`).run(...rowids)
        this.db.prepare(`DELETE FROM messages_fts_rowids WHERE message_id IN (${ph})`).run(...slice)
      }
    }
  }

  private tidyingSearchIndex = false

  /**
   * One small step of rewriting the search index without the words of deleted mail, which it otherwise keeps
   * until it happens to merge the parts they are in. (SQLite can erase them with each delete instead, but
   * on a large mailbox that takes about a tenth of a second per message.) Returns false when nothing is
   * left to do; the trigger on messages_fts_rowids notes when there is something again.
   */
  tidySearchIndex(): boolean {
    const merge = (pages: number): number => {
      const changes = (): number => Number((this.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n)
      const before = changes()
      this.db.exec(`INSERT INTO messages_fts(messages_fts, rank) VALUES('merge', ${pages})`)
      return changes() - before
    }
    if (!this.tidyingSearchIndex) {
      if (this.getRawKv(SEARCH_INDEX_STATE) === 'tidy') return false
      this.tidyingSearchIndex = true
      this.setRawKv(SEARCH_INDEX_STATE, 'tidying')
      // A negative number joins every part of the index into one merge, which the next steps carry on
      merge(-TIDY_PAGES)
      return true
    }
    // With nothing left to merge, only the row of the command itself changes
    if (merge(TIDY_PAGES) >= 2) return true
    this.tidyingSearchIndex = false
    if (this.getRawKv(SEARCH_INDEX_STATE) === 'tidying') this.setRawKv(SEARCH_INDEX_STATE, 'tidy')
    return false
  }

  private deleteMessageFtsByThreadIds(threadIds: string[]): void {
    if (threadIds.length === 0) return
    const CHUNK = 400
    const messageIds: string[] = []
    for (let i = 0; i < threadIds.length; i += CHUNK) {
      const slice = threadIds.slice(i, i + CHUNK)
      const ph = slice.map(() => '?').join(',')
      const rows = this.db
        .prepare(`SELECT id FROM messages WHERE thread_id IN (${ph})`)
        .all(...slice) as { id: string }[]
      for (const r of rows) messageIds.push(r.id)
    }
    this.deleteMessageFtsByMessageIds(messageIds)
  }

  private deleteMessageFtsByAccountId(accountId: string): void {
    const rows = this.db
      .prepare('SELECT id FROM messages WHERE account_id = ?')
      .all(accountId) as { id: string }[]
    this.deleteMessageFtsByMessageIds(rows.map((r) => r.id))
  }

  private upsertMessageFts(
    messageId: string,
    threadId: string,
    accountId: string,
    subject: string,
    sender: string,
    recipients: string,
    bodyText: string
  ): void {
    this.deleteMessageFtsByMessageIds([messageId])
    const info = this.stmt(
      'INSERT INTO messages_fts (message_id, thread_id, account_id, subject, sender, recipients, body_text) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(messageId, threadId, accountId, subject, sender, recipients, bodyText)
    this.stmt('INSERT OR REPLACE INTO messages_fts_rowids (message_id, fts_rowid) VALUES (?, ?)').run(
      messageId,
      info.lastInsertRowid
    )
    if (recipients) this.recordRecipientTokens(recipients)
  }

  private updateMessageFtsThreadId(messageId: string, threadId: string): void {
    const row = this.stmt('SELECT fts_rowid FROM messages_fts_rowids WHERE message_id = ?').get(messageId) as
      | { fts_rowid: number | bigint }
      | undefined
    if (row) {
      this.stmt('UPDATE messages_fts SET thread_id = ? WHERE rowid = ?').run(threadId, row.fts_rowid)
    }
  }

  // readOnly is for the local agent server: it may only read, and never creates or migrates tables
  constructor(userDataDir: string, opts: { readOnly?: boolean } = {}) {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the app's own data folder plus a fixed file name
    this.dbPath = join(userDataDir, 'glassmail.sqlite')
    this.readOnly = Boolean(opts.readOnly)
    if (opts.readOnly) {
      this.db = new DatabaseSync(this.dbPath, { readOnly: true })
      this.nativePrepare = this.db.prepare
      this.db.exec('PRAGMA cache_size = -64000;')
      this.db.exec('PRAGMA temp_store = MEMORY;')
      this.db.exec('PRAGMA busy_timeout = 5000;')
      this.splitMessageBodies = hasSplitMessageBodies(this.db)
      this.denormalizedThreads = this.hasDenormalizedThreadsSchema()
      try {
        const sv = this.db.prepare('PRAGMA schema_version').get() as { schema_version?: number } | undefined
        const ver = Number(sv?.schema_version ?? 0)
        this.splitBodiesSchemaVersion = ver
        this.denormSchemaVersion = ver
      } catch {
        this.splitBodiesSchemaVersion = -1
        this.denormSchemaVersion = -1
      }
      return
    }
    mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(this.dbPath)
    this.nativePrepare = this.db.prepare
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA wal_autocheckpoint = 8000;')
    this.db.exec('PRAGMA synchronous = NORMAL;')
    this.db.exec('PRAGMA cache_size = -32000;')
    this.db.exec('PRAGMA temp_store = MEMORY;')
    this.db.exec('PRAGMA busy_timeout = 5000;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    // Deleted mail is overwritten on disk instead of lingering in free pages.
    this.db.exec('PRAGMA secure_delete = ON;')
    this.initSchema()
    this.splitMessageBodies = hasSplitMessageBodies(this.db)
    this.db.exec(
      `CREATE TRIGGER IF NOT EXISTS search_text_deleted AFTER DELETE ON messages_fts_rowids
       WHEN NOT EXISTS (SELECT 1 FROM kv_settings WHERE key = '${SEARCH_INDEX_STATE}' AND value = 'untidy')
       BEGIN INSERT OR REPLACE INTO kv_settings (key, value) VALUES ('${SEARCH_INDEX_STATE}', 'untidy'); END`
    )
    if (process.platform !== 'win32') {
      tightenPosixPathMode(dirname(this.dbPath), 0o700, 'db')
      for (const sqliteFile of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
        tightenPosixPathMode(sqliteFile, 0o600, 'db')
      }
    }
  }

  private getActiveMutation(threadId: string): RecentThreadMutation | undefined {
    const now = Date.now()
    if (this.recentMutations.size > 0) this.sweepExpiredGuards(now)
    let entry = this.recentMutations.get(threadId)
    if (entry && now > entry.expiresAt) {
      this.recentMutations.delete(threadId)
      entry = undefined
    }
    // Also honor any durable pending remote mutations in SQLite so optimistic local state survives
    // beyond the 90s in-memory TTL and across app restarts until remote execution succeeds.
    try {
      const pendingRows = this.stmt(
        `SELECT action, target_role, target_folder_name, created_at, updated_at,
                json_extract(snapshot_json, '$.partial') AS partial
         FROM remote_mutation_outbox
         WHERE thread_id = ? AND status IN ('pending', 'executing')
         ORDER BY created_at ASC, rowid ASC`
      ).all(threadId) as {
        action: RemoteMutationAction
        target_role: string | null
        target_folder_name: string | null
        created_at: number
        updated_at: number
        partial: number | null
      }[]
      if (pendingRows.length > 0) {
        let merged: RecentThreadMutation = entry
          ? { ...entry }
          : { recordedAt: 0, expiresAt: Number.MAX_SAFE_INTEGER }
        for (const r of pendingRows) {
          const ts = Math.max(Number(r.created_at) || 0, Number(r.updated_at) || 0)
          merged.recordedAt = Math.max(merged.recordedAt, ts)
          merged.expiresAt = Number.MAX_SAFE_INTEGER
          if (r.action === 'delete') {
            // A partial delete leaves the conversation; isRecentlyDeletedRemote covers its messages
            if (!r.partial) merged.deleted = true
          } else if (r.action === 'archive') {
            merged.folderRole = 'archive'
          } else if (r.action === 'trash') {
            merged.folderRole = 'trash'
          } else if (r.action === 'move' && r.target_role) {
            merged.folderRole = r.target_role as Folder['role']
            if (r.target_folder_name) merged.folderName = r.target_folder_name
          } else if (r.action === 'read') {
            merged.isRead = true
          } else if (r.action === 'unread') {
            merged.isRead = false
          } else if (r.action === 'star') {
            merged.isStarred = true
          } else if (r.action === 'unstar') {
            merged.isStarred = false
          }
        }
        return merged
      }
    } catch {
      // Read-only or pre-migration DB without remote_mutation_outbox
    }
    return entry
  }

  private isRecentlyDeletedRemote(accountId: string, remoteId: string): boolean {
    const now = Date.now()
    if (this.recentDeletedRemoteIds.size > 0) this.sweepExpiredGuards(now)
    const key = `${accountId}|${remoteId}`
    const exp = this.recentDeletedRemoteIds.get(key)
    if (exp) {
      if (now <= exp) return true
      this.recentDeletedRemoteIds.delete(key)
    }
    // Also guard against resurrecting messages with a durable pending remote delete in the outbox
    try {
      const pendingDeletes = this.stmt(
        `SELECT snapshot_json FROM remote_mutation_outbox
         WHERE account_id = ? AND status IN ('pending', 'executing') AND action = 'delete'`
      ).all(accountId) as { snapshot_json: string | null }[]
      for (const row of pendingDeletes) {
        if (!row.snapshot_json) continue
        try {
          const snap = JSON.parse(row.snapshot_json) as { messageRemoteIds?: string[] }
          if (Array.isArray(snap.messageRemoteIds) && snap.messageRemoteIds.includes(remoteId)) {
            return true
          }
        } catch {
          // ignore malformed snapshot
        }
      }
    } catch {
      // Read-only or pre-migration DB
    }
    return false
  }

  private recordThreadMutation(
    threadIds: string[],
    patch: Partial<Omit<RecentThreadMutation, 'recordedAt' | 'expiresAt'>>,
    ttlMs = 90_000
  ): void {
    const now = Date.now()
    for (const tid of threadIds) {
      const prev = this.getActiveMutation(tid)
      const expiresAt = Math.max(this.recentMutations.get(tid)?.expiresAt || 0, now + ttlMs)
      this.recentMutations.set(tid, {
        ...prev,
        ...patch,
        recordedAt: now,
        // Not from `prev`: while a change is queued that one never expires, and this entry outlives the queue
        expiresAt
      })
      if (expiresAt < this.earliestGuardExpiry) this.earliestGuardExpiry = expiresAt
    }
    this.sweepExpiredGuards(now)
  }

  private initSchema(): void {
    const isFreshDatabase = !this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kv_settings'")
      .get()
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL,
        signature_html TEXT DEFAULT '',
        is_enabled INTEGER DEFAULT 1,
        is_demo INTEGER DEFAULT 0,
        imap_host TEXT,
        imap_port INTEGER,
        imap_secure INTEGER DEFAULT 1,
        smtp_host TEXT,
        smtp_port INTEGER,
        smtp_secure INTEGER DEFAULT 1,
        smtp_separate_auth INTEGER DEFAULT 0,
        smtp_username TEXT,
        caldav_url TEXT,
        caldav_username TEXT,
        ics_feed_url TEXT,
        calendar_enabled INTEGER DEFAULT 1,
        last_sync_at INTEGER,
        sync_status TEXT DEFAULT 'idle',
        sync_error TEXT,
        sync_error_kind TEXT,
        calendar_sync_error TEXT,
        last_calendar_sync_at INTEGER,
        gmail_history_id TEXT
      );

      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        account_ids TEXT NOT NULL,
        color TEXT NOT NULL,
        shortcut_index INTEGER
      );

      CREATE TABLE IF NOT EXISTS folders (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        remote_id TEXT NOT NULL,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        role TEXT NOT NULL,
        unread_count INTEGER DEFAULT 0,
        total_count INTEGER DEFAULT 0,
        parent_path TEXT,
        delimiter TEXT DEFAULT '/',
        color TEXT,
        icon TEXT,
        is_pinned INTEGER DEFAULT 0,
        is_hidden INTEGER DEFAULT 0,
        mute_badge INTEGER DEFAULT 0,
        sort_order INTEGER DEFAULT 0,
        is_selectable INTEGER DEFAULT 1,
        sync_enabled INTEGER DEFAULT 1
      );

      CREATE INDEX IF NOT EXISTS idx_folders_account ON folders(account_id);

      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        remote_thread_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        snippet TEXT DEFAULT '',
        last_message_at INTEGER NOT NULL,
        message_count INTEGER DEFAULT 1,
        is_read INTEGER DEFAULT 0,
        is_starred INTEGER DEFAULT 0,
        has_attachments INTEGER DEFAULT 0,
        category TEXT DEFAULT 'people',
        folder_role TEXT DEFAULT 'inbox',
        folder_name TEXT DEFAULT 'Inbox',
        labels_json TEXT DEFAULT '[]',
        participants_json TEXT DEFAULT '[]',
        latest_from_json TEXT DEFAULT '{}',
        sign_in_code TEXT,
        snoozed_until INTEGER,
        waiting_since INTEGER,
        trackers_blocked INTEGER DEFAULT 0,
        scam_warning TEXT,
        unsubscribe_url TEXT,
        unsubscribe_mailto TEXT,
        received_at INTEGER,
        received_at_all INTEGER,
        sent_at INTEGER,
        draft_at INTEGER,
        latest_external_from_json TEXT,
        has_draft INTEGER NOT NULL DEFAULT 0,
        has_sent INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS thread_labels (
        label TEXT NOT NULL,
        received_at_all INTEGER NOT NULL,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        PRIMARY KEY (label, received_at_all, thread_id)
      ) WITHOUT ROWID;

      CREATE INDEX IF NOT EXISTS idx_thread_labels_thread ON thread_labels(thread_id);

      CREATE INDEX IF NOT EXISTS idx_threads_account_folder_date
        ON threads(account_id, folder_role, last_message_at DESC);
      CREATE INDEX IF NOT EXISTS idx_threads_date
        ON threads(last_message_at DESC);
      CREATE INDEX IF NOT EXISTS idx_threads_inbox_snoozed
        ON threads(account_id, snoozed_until)
        WHERE folder_role = 'inbox' AND snoozed_until IS NOT NULL;

      ${CREATE_MESSAGES_TABLE_SQL};

      ${CREATE_MESSAGE_BODIES_TABLE_SQL};

      CREATE INDEX IF NOT EXISTS idx_messages_thread_date ON messages(thread_id, date ASC);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        message_id UNINDEXED,
        thread_id UNINDEXED,
        account_id UNINDEXED,
        subject,
        sender,
        recipients,
        body_text
      );

      CREATE TABLE IF NOT EXISTS messages_fts_rowids (
        message_id TEXT PRIMARY KEY,
        fts_rowid INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS recipient_tokens (
        token TEXT PRIMARY KEY
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER DEFAULT 0,
        content_id TEXT,
        is_inline INTEGER DEFAULT 0,
        local_path TEXT,
        remote_attachment_id TEXT,
        file_ext TEXT
      );

      CREATE TABLE IF NOT EXISTS calendar_events (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        calendar_id TEXT NOT NULL,
        calendar_name TEXT NOT NULL,
        remote_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT DEFAULT '',
        description_html TEXT,
        location TEXT DEFAULT '',
        meeting_url TEXT,
        html_link TEXT,
        organizer_json TEXT,
        start_at INTEGER NOT NULL,
        end_at INTEGER NOT NULL,
        all_day INTEGER DEFAULT 0,
        attendees_json TEXT DEFAULT '[]',
        attachments_json TEXT DEFAULT '[]',
        status TEXT DEFAULT 'confirmed',
        source TEXT NOT NULL,
        read_only INTEGER DEFAULT 0,
        caldav_object_url TEXT,
        caldav_etag TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_cal_events_range ON calendar_events(start_at, end_at);
      CREATE INDEX IF NOT EXISTS idx_cal_events_account_remote ON calendar_events(account_id, remote_id COLLATE NOCASE, start_at);
      CREATE INDEX IF NOT EXISTS idx_cal_events_account_start ON calendar_events(account_id, start_at);

      CREATE TABLE IF NOT EXISTS scheduled_emails (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        to_json TEXT NOT NULL,
        cc_json TEXT DEFAULT '[]',
        bcc_json TEXT DEFAULT '[]',
        subject TEXT NOT NULL,
        body_html TEXT NOT NULL,
        body_text TEXT NOT NULL,
        reply_to_thread_id TEXT,
        reply_to_message_id TEXT,
        attachments_json TEXT DEFAULT '[]',
        send_at INTEGER NOT NULL,
        status TEXT DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER,
        error TEXT
      );

      CREATE TABLE IF NOT EXISTS remote_mutation_outbox (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL,
        action TEXT NOT NULL,
        target_role TEXT,
        target_folder_name TEXT,
        snapshot_json TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        error_kind TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_remote_mutation_outbox_account_status
        ON remote_mutation_outbox(account_id, status, next_retry_at ASC, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_remote_mutation_outbox_thread
        ON remote_mutation_outbox(thread_id, status);

      CREATE TABLE IF NOT EXISTS composer_autosaves (
        draft_key TEXT NOT NULL,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        to_json TEXT NOT NULL DEFAULT '[]',
        cc_json TEXT NOT NULL DEFAULT '[]',
        bcc_json TEXT NOT NULL DEFAULT '[]',
        subject TEXT NOT NULL DEFAULT '',
        body_html TEXT NOT NULL DEFAULT '',
        body_text TEXT NOT NULL DEFAULT '',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        quoted_message_json TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (draft_key, account_id)
      );

      CREATE INDEX IF NOT EXISTS idx_composer_autosaves_account_updated
        ON composer_autosaves(account_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS composer_autosave_quotes (
        draft_key TEXT NOT NULL,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        quoted_message_json TEXT NOT NULL,
        quoted_hash TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (draft_key, account_id)
      );

      CREATE TABLE IF NOT EXISTS draft_authorized_attachments (
        draft_key TEXT NOT NULL,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        real_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (draft_key, account_id, real_path)
      );

      CREATE INDEX IF NOT EXISTS idx_draft_authorized_attachments_path
        ON draft_authorized_attachments(real_path);
      CREATE INDEX IF NOT EXISTS idx_draft_authorized_attachments_account
        ON draft_authorized_attachments(account_id);

      CREATE TABLE IF NOT EXISTS snippets (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        shortcut TEXT NOT NULL,
        body TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS offline_queue (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        action TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS reminders (
        id TEXT PRIMARY KEY,
        account_id TEXT,
        thread_id TEXT,
        thread_subject TEXT,
        thread_sender TEXT,
        title TEXT NOT NULL,
        note TEXT,
        due_at INTEGER NOT NULL,
        only_if_no_reply INTEGER DEFAULT 0,
        completed_at INTEGER,
        notified_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(completed_at, due_at ASC);

      CREATE TABLE IF NOT EXISTS scheduling_holds (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        thread_id TEXT,
        draft_key TEXT,
        sent_at INTEGER,
        subject TEXT NOT NULL DEFAULT '',
        recipients_json TEXT NOT NULL DEFAULT '[]',
        title TEXT NOT NULL,
        time_zone TEXT NOT NULL DEFAULT 'UTC',
        secondary_time_zone TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        confirmed_event_id TEXT,
        slots_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_scheduling_holds_thread ON scheduling_holds(thread_id, status);
      CREATE INDEX IF NOT EXISTS idx_scheduling_holds_status ON scheduling_holds(status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS thread_predrafts (
        thread_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        provider_label TEXT NOT NULL,
        used_cloud_failover INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        message_id TEXT,
        status TEXT NOT NULL DEFAULT 'ready',
        source TEXT NOT NULL DEFAULT 'auto'
      );

      CREATE TABLE IF NOT EXISTS thread_ai_meta (
        thread_id TEXT PRIMARY KEY,
        classified_msg_at INTEGER NOT NULL,
        bundle TEXT NOT NULL,
        urgency INTEGER NOT NULL DEFAULT 0,
        needs_reply INTEGER NOT NULL DEFAULT 0,
        reply_confidence REAL NOT NULL DEFAULT 0,
        auto_draft_worthy INTEGER NOT NULL DEFAULT 0,
        ai_reason TEXT NOT NULL DEFAULT '',
        has_implicit_event INTEGER NOT NULL DEFAULT 0,
        implicit_event_json TEXT,
        phishing_risk INTEGER NOT NULL DEFAULT 0,
        expects_reply INTEGER,
        matched_rule_ids_json TEXT,
        summary_json TEXT,
        model_label TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_thread_ai_meta_needs_reply
        ON thread_ai_meta(needs_reply, updated_at DESC);

      CREATE TABLE IF NOT EXISTS autopilot_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        enabled INTEGER DEFAULT 1,
        conditions_json TEXT NOT NULL,
        actions_json TEXT NOT NULL,
        run_count INTEGER DEFAULT 0,
        last_run_at INTEGER,
        created_at INTEGER NOT NULL,
        source TEXT NOT NULL DEFAULT 'manual'
      );

      CREATE TABLE IF NOT EXISTS autopilot_logs (
        id TEXT PRIMARY KEY,
        rule_id TEXT,
        rule_name TEXT NOT NULL,
        thread_id TEXT,
        thread_subject TEXT,
        action_summary TEXT NOT NULL,
        action_type TEXT,
        undo_action TEXT,
        undo_actions_json TEXT,
        undone_at INTEGER,
        message_keys_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS autopilot_rule_answers (
        rule_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        question TEXT NOT NULL,
        message_at INTEGER NOT NULL,
        matched INTEGER NOT NULL,
        PRIMARY KEY (rule_id, thread_id)
      );

      -- What is known of a conversation is removed by its id, for thousands at once
      CREATE INDEX IF NOT EXISTS idx_autopilot_rule_answers_thread ON autopilot_rule_answers(thread_id);
      CREATE INDEX IF NOT EXISTS idx_autopilot_logs_thread ON autopilot_logs(thread_id);

      CREATE TABLE IF NOT EXISTS user_habit_events (
        id TEXT PRIMARY KEY,
        sender_email TEXT NOT NULL,
        sender_domain TEXT NOT NULL,
        bundle TEXT,
        action TEXT NOT NULL,
        folder_name TEXT,
        had_opened INTEGER NOT NULL DEFAULT 0,
        thread_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_user_habit_events_sender_date
        ON user_habit_events(sender_email, created_at);
      CREATE INDEX IF NOT EXISTS idx_user_habit_events_bundle_date
        ON user_habit_events(bundle, created_at);

      CREATE TABLE IF NOT EXISTS sender_profiles (
        sender_email TEXT PRIMARY KEY,
        sender_domain TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        total_seen INTEGER NOT NULL DEFAULT 0,
        replied_count INTEGER NOT NULL DEFAULT 0,
        starred_count INTEGER NOT NULL DEFAULT 0,
        archived_unread_count INTEGER NOT NULL DEFAULT 0,
        trashed_unread_count INTEGER NOT NULL DEFAULT 0,
        draft_accepted_count INTEGER NOT NULL DEFAULT 0,
        draft_dismissed_count INTEGER NOT NULL DEFAULT 0,
        moved_folders_json TEXT NOT NULL DEFAULT '{}',
        preference TEXT NOT NULL DEFAULT 'normal',
        preference_locked INTEGER NOT NULL DEFAULT 0,
        last_replied_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS habit_suggestions (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        pattern_key TEXT NOT NULL UNIQUE,
        sender_email TEXT,
        sender_domain TEXT,
        bundle TEXT,
        target_folder TEXT,
        title TEXT NOT NULL,
        reason TEXT NOT NULL,
        rule_prompt TEXT NOT NULL,
        sample_count INTEGER NOT NULL DEFAULT 3,
        confidence REAL NOT NULL DEFAULT 0.9,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS voice_profiles (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        account_ids_json TEXT DEFAULT '[]',
        style_summary TEXT DEFAULT '',
        greeting_style TEXT,
        sign_off_style TEXT,
        sample_count INTEGER DEFAULT 0,
        is_default INTEGER DEFAULT 0,
        last_learned_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS contacts (
        email TEXT PRIMARY KEY,
        name TEXT DEFAULT '',
        sent_count INTEGER NOT NULL DEFAULT 0,
        received_count INTEGER NOT NULL DEFAULT 0,
        last_contacted_at INTEGER NOT NULL DEFAULT 0,
        source TEXT DEFAULT 'mail',
        dismissed INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_contacts_rank ON contacts (sent_count DESC, last_contacted_at DESC);
      -- Which accounts a contact was learned through, so deleting an account removes its contacts
      CREATE TABLE IF NOT EXISTS contact_accounts (
        email TEXT NOT NULL,
        account_id TEXT NOT NULL,
        PRIMARY KEY (email, account_id)
      );
      CREATE INDEX IF NOT EXISTS idx_contact_accounts_account ON contact_accounts (account_id);
    `)
    // Safe additive schema migrations for existing user databases
    try {
      this.db.exec(`ALTER TABLE contacts ADD COLUMN dismissed INTEGER NOT NULL DEFAULT 0`)
    } catch {
      // Column already exists
    }
    // Large message bodies and calendar invites live in the companion `message_bodies` table so
    // `messages` stays compact (metadata-only). An out-of-date inline layout (or a missing column)
    // is migrated atomically in one transaction. The app runs this off the main thread before
    // opening the database; this covers every other way in.
    try {
      relayoutMessagesTable(this.db)
    } catch (err) {
      console.warn('[EveryBox db] messages table rewrite failed:', err instanceof Error ? err.message : err)
    }
    try {
      this.db.exec(`ALTER TABLE voice_profiles ADD COLUMN last_learned_at INTEGER`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE calendar_events ADD COLUMN attachments_json TEXT DEFAULT '[]'`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE calendar_events ADD COLUMN description_html TEXT`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE calendar_events ADD COLUMN organizer_json TEXT`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE calendar_events ADD COLUMN html_link TEXT`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE calendar_events ADD COLUMN caldav_object_url TEXT`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE calendar_events ADD COLUMN caldav_etag TEXT`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE accounts ADD COLUMN calendar_sync_error TEXT`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE scheduling_holds ADD COLUMN secondary_time_zone TEXT`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE scheduling_holds ADD COLUMN draft_key TEXT`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE scheduling_holds ADD COLUMN sent_at INTEGER`)
    } catch {
      // Column already exists
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_scheduling_holds_draft ON scheduling_holds(draft_key, status)`)

    try {
      this.db.exec(`ALTER TABLE accounts ADD COLUMN last_calendar_sync_at INTEGER`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE accounts ADD COLUMN icon TEXT`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE accounts ADD COLUMN outlook_focused_mode TEXT`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE accounts ADD COLUMN sync_backoff_until INTEGER`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE accounts ADD COLUMN sync_consecutive_errors INTEGER DEFAULT 0`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE accounts ADD COLUMN sync_error_kind TEXT`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE accounts ADD COLUMN gmail_history_id TEXT`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE accounts ADD COLUMN google_calendar_ids_json TEXT`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE thread_predrafts ADD COLUMN message_id TEXT`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE thread_predrafts ADD COLUMN answers_json TEXT`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE thread_predrafts ADD COLUMN status TEXT NOT NULL DEFAULT 'ready'`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE thread_predrafts ADD COLUMN source TEXT NOT NULL DEFAULT 'auto'`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE thread_predrafts ADD COLUMN used_cloud_failover INTEGER NOT NULL DEFAULT 0`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE autopilot_rules ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE autopilot_logs ADD COLUMN action_type TEXT`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE autopilot_logs ADD COLUMN undone_at INTEGER`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE autopilot_logs ADD COLUMN message_keys_json TEXT`)
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(`ALTER TABLE autopilot_logs ADD COLUMN undo_actions_json TEXT`)
    } catch {
      // Column already exists
    }
    // Recover any outbox mutations that were mid-execution when the app exited or crashed
    try {
      this.db.exec(`UPDATE remote_mutation_outbox SET status = 'pending' WHERE status = 'executing'`)
    } catch {
      // Ignore on pre-migration or read-only DB
    }
    const scheduledMigrations = [
      `ALTER TABLE scheduled_emails ADD COLUMN reply_to_message_id TEXT`,
      `ALTER TABLE scheduled_emails ADD COLUMN attachments_json TEXT DEFAULT '[]'`,
      `ALTER TABLE scheduled_emails ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE scheduled_emails ADD COLUMN next_retry_at INTEGER`
    ]
    for (const sql of scheduledMigrations) {
      try {
        this.db.exec(sql)
      } catch {
        // Column already exists
      }
    }
    const folderMigrations = [
      `ALTER TABLE folders ADD COLUMN parent_path TEXT`,
      `ALTER TABLE folders ADD COLUMN delimiter TEXT DEFAULT '/'`,
      `ALTER TABLE folders ADD COLUMN color TEXT`,
      `ALTER TABLE folders ADD COLUMN icon TEXT`,
      `ALTER TABLE folders ADD COLUMN is_pinned INTEGER DEFAULT 0`,
      `ALTER TABLE folders ADD COLUMN is_hidden INTEGER DEFAULT 0`,
      `ALTER TABLE folders ADD COLUMN mute_badge INTEGER DEFAULT 0`,
      `ALTER TABLE folders ADD COLUMN sort_order INTEGER DEFAULT 0`,
      `ALTER TABLE folders ADD COLUMN is_selectable INTEGER DEFAULT 1`,
      `ALTER TABLE folders ADD COLUMN sync_enabled INTEGER DEFAULT 1`,
      `ALTER TABLE folders ADD COLUMN last_synced_at INTEGER`
    ]
    for (const sql of folderMigrations) {
      try {
        this.db.exec(sql)
      } catch {
        // Column already exists
      }
    }
    try {
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_folders_account ON folders(account_id)`)
    } catch {
      // Index already exists
    }
    try {
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS idx_messages_thread_draft_sent_date ON messages(thread_id, is_draft, is_sent, date DESC)`
      )
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS idx_messages_thread_draft_date_cover ON messages(thread_id, is_draft, date DESC, is_sent, folder_role)`
      )
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS idx_messages_thread_sent_date ON messages(thread_id, is_sent, date DESC)`
      )
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS idx_messages_draft_sent_thread ON messages(thread_id, is_draft, is_sent) WHERE is_draft = 1 OR is_sent = 1`
      )
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_account_remote ON messages(account_id, remote_id)`)
      // Every IMAP sync lists an account's message ids; without this it reads each message's row to get them
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_account_id ON messages(account_id, id)`)
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS idx_messages_account_message_id_header ON messages(account_id, message_id_header)`
      )
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_threads_account_remote ON threads(account_id, remote_thread_id)`)
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS idx_messages_account_folder_date ON messages(account_id, folder_role, date, remote_id)`
      )
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_sent_folder ON messages(is_sent, folder_role)`)
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_attachments_message_id ON attachments(message_id)`)
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS idx_threads_waiting_active ON threads(folder_role, id) WHERE waiting_since IS NOT NULL`
      )
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS idx_threads_subjectless ON threads(id, account_id) WHERE ${SUBJECTLESS_THREAD_SQL}`
      )
    } catch {
      // Indexes already exist
    }
    let addedFileExtCol = false
    try {
      this.db.exec(`ALTER TABLE attachments ADD COLUMN file_ext TEXT`)
      addedFileExtCol = true
    } catch {
      // Column already exists
    }
    const attExtFlag = this.db
      .prepare("SELECT value FROM kv_settings WHERE key = 'migration:attachments_file_ext_v1'")
      .get() as { value: string } | undefined
    if (addedFileExtCol || !attExtFlag) {
      this.db.function('eb_file_ext', { deterministic: true }, (name) => extractFileExt(String(name ?? '')))
      this.runInTransaction(() => {
        this.db.exec('UPDATE attachments SET file_ext = eb_file_ext(filename) WHERE file_ext IS NULL')
        this.db
          .prepare("INSERT OR REPLACE INTO kv_settings (key, value) VALUES ('migration:attachments_file_ext_v1', '1')")
          .run()
      })
    }
    try {
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_attachments_ext_date_thread ON attachments(file_ext, message_id)`)
    } catch {
      // Index already exists
    }
    this.hasAttachmentFileExtCol = true
    try {
      // The app builds these off the main thread before it opens the database; this covers every other way in
      createSyncIndexes(this.db)
    } catch (err) {
      console.warn('[EveryBox db] sync indexes could not be built:', err instanceof Error ? err.message : err)
    }

    // One-time backfill of messages_fts_rowids so FTS5 deletes/updates use O(1) rowid lookups instead of full-table scans
    const ftsMapFlag = this.db
      .prepare("SELECT value FROM kv_settings WHERE key = 'migration:fts_rowids_v1'")
      .get() as { value: string } | undefined
    if (!ftsMapFlag) {
      this.runInTransaction(() => {
        this.db.exec('DELETE FROM messages_fts_rowids')
        this.db.exec(
          'INSERT OR REPLACE INTO messages_fts_rowids (message_id, fts_rowid) SELECT message_id, rowid FROM messages_fts'
        )
        this.db
          .prepare("INSERT OR REPLACE INTO kv_settings (key, value) VALUES ('migration:fts_rowids_v1', '1')")
          .run()
      })
    }

    // One-time backfill of recipient_tokens so to: searches expand partial terms without scanning all of messages_fts_vocab
    const recipTokensFlag = this.db
      .prepare('SELECT value FROM kv_settings WHERE key = ?')
      .get(RECIPIENT_TOKENS_MIGRATION) as { value: string } | undefined
    if (!recipTokensFlag) {
      this.runInTransaction(() => {
        this.db.exec("DELETE FROM recipient_tokens; DELETE FROM kv_settings WHERE key = 'migration:recipient_tokens_v1'")
        if (this.db.prepare('SELECT 1 FROM messages_fts LIMIT 1').get()) {
          this.ensureRecipientVocabTable()
          this.db.exec(
            "INSERT OR IGNORE INTO recipient_tokens (token) SELECT term FROM temp.messages_fts_vocab WHERE col = 'recipients'"
          )
        }
        this.db
          .prepare("INSERT OR REPLACE INTO kv_settings (key, value) VALUES (?, '1')")
          .run(RECIPIENT_TOKENS_MIGRATION)
      })
    }
    this.hasRecipientTokensTable = true

    // Additive denormalized thread sort/flag columns + normalized WITHOUT ROWID thread_labels backfill
    const threadDenormAlterStmts = [
      'ALTER TABLE threads ADD COLUMN received_at INTEGER',
      'ALTER TABLE threads ADD COLUMN received_at_all INTEGER',
      'ALTER TABLE threads ADD COLUMN sent_at INTEGER',
      'ALTER TABLE threads ADD COLUMN draft_at INTEGER',
      'ALTER TABLE threads ADD COLUMN latest_external_from_json TEXT',
      'ALTER TABLE threads ADD COLUMN has_draft INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE threads ADD COLUMN has_sent INTEGER NOT NULL DEFAULT 0'
    ]
    let addedThreadDenormCol = false
    for (const sql of threadDenormAlterStmts) {
      try {
        this.db.exec(sql)
        addedThreadDenormCol = true
      } catch {
        // Column already exists
      }
    }
    const threadDenormFlagV2 = this.db
      .prepare('SELECT value FROM kv_settings WHERE key = ?')
      .get(THREAD_DENORM_MIGRATION) as { value: string } | undefined
    const threadDenormFlagV1 = this.db
      .prepare('SELECT value FROM kv_settings WHERE key = ?')
      .get(THREAD_DENORM_MIGRATION_V1) as { value: string } | undefined
    if (addedThreadDenormCol || threadDenormFlagV2?.value !== '1') {
      const needsColumnBackfill = addedThreadDenormCol || threadDenormFlagV1?.value !== '1'
      this.runInTransaction(() => {
        if (!isFreshDatabase) {
          if (needsColumnBackfill) {
            this.db.exec(`
              UPDATE threads
              SET
                received_at = COALESCE(
                  (
                    SELECT m.date
                    FROM messages m
                    WHERE m.thread_id = threads.id
                      AND m.is_draft = 0
                      AND (m.is_sent = 0 OR m.folder_role = 'inbox')
                      AND m.folder_role NOT IN ('trash', 'junk')
                    ORDER BY m.date DESC
                    LIMIT 1
                  ),
                  last_message_at
                ),
                received_at_all = COALESCE(
                  (
                    SELECT m.date
                    FROM messages m
                    WHERE m.thread_id = threads.id
                      AND m.is_draft = 0
                      AND (m.is_sent = 0 OR m.folder_role = 'inbox')
                    ORDER BY m.date DESC
                    LIMIT 1
                  ),
                  last_message_at
                ),
                has_draft = EXISTS (
                  SELECT 1
                  FROM messages m
                  WHERE m.thread_id = threads.id
                    AND m.is_draft = 1
                    AND m.folder_role NOT IN ('trash', 'junk')
                ),
                has_sent = EXISTS (
                  SELECT 1
                  FROM messages m
                  WHERE m.thread_id = threads.id
                    AND m.is_sent = 1
                    AND m.folder_role NOT IN ('trash', 'junk')
                ),
                sent_at = CASE
                  WHEN folder_role = 'sent' OR EXISTS (
                    SELECT 1
                    FROM messages m
                    WHERE m.thread_id = threads.id
                      AND m.is_sent = 1
                      AND m.folder_role NOT IN ('trash', 'junk')
                  ) THEN COALESCE(
                    (
                      SELECT m.date
                      FROM messages m
                      WHERE m.thread_id = threads.id
                        AND m.is_sent = 1
                      ORDER BY m.date DESC
                      LIMIT 1
                    ),
                    last_message_at
                  )
                  ELSE NULL
                END,
                draft_at = CASE
                  WHEN folder_role NOT IN ('trash', 'junk') AND (
                    folder_role = 'drafts' OR EXISTS (
                      SELECT 1
                      FROM messages m
                      WHERE m.thread_id = threads.id
                        AND m.is_draft = 1
                        AND m.folder_role NOT IN ('trash', 'junk')
                    )
                  ) THEN COALESCE(
                    (
                      SELECT m.date
                      FROM messages m
                      WHERE m.thread_id = threads.id
                        AND m.is_draft = 1
                        AND m.folder_role NOT IN ('trash', 'junk')
                      ORDER BY m.date DESC
                      LIMIT 1
                    ),
                    last_message_at
                  )
                  ELSE NULL
                END,
                latest_external_from_json = CASE
                  WHEN folder_role IN ('trash', 'junk') THEN (
                    SELECT m.from_json
                    FROM messages m
                    WHERE m.thread_id = threads.id
                      AND m.is_draft = 0
                      AND (m.is_sent = 0 OR m.folder_role = 'inbox')
                    ORDER BY m.date DESC
                    LIMIT 1
                  )
                  ELSE (
                    SELECT m.from_json
                    FROM messages m
                    WHERE m.thread_id = threads.id
                      AND m.is_draft = 0
                      AND (m.is_sent = 0 OR m.folder_role = 'inbox')
                      AND m.folder_role NOT IN ('trash', 'junk')
                    ORDER BY m.date DESC
                    LIMIT 1
                  )
                END;
            `)
          }
          // Backfill thread_labels using JS Unicode toLowerCase() (matching syncThreadLabels and
          // listThreads({ folderName })), because bundled SQLite LOWER() folds ASCII only.
          this.backfillThreadLabelsUnicode()
        }
        this.db.prepare('DELETE FROM kv_settings WHERE key = ?').run(THREAD_DENORM_MIGRATION_V1)
        this.db
          .prepare("INSERT OR REPLACE INTO kv_settings (key, value) VALUES (?, '1')")
          .run(THREAD_DENORM_MIGRATION)
      })
    }
    try {
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_threads_folder_received
          ON threads(folder_role, received_at DESC, account_id);
        CREATE INDEX IF NOT EXISTS idx_threads_account_folder_received
          ON threads(account_id, folder_role, received_at DESC);
        CREATE INDEX IF NOT EXISTS idx_threads_trash_junk_received
          ON threads(folder_role, received_at_all DESC, account_id)
          WHERE folder_role = 'trash' OR folder_role = 'junk';
        CREATE INDEX IF NOT EXISTS idx_threads_active_received
          ON threads(received_at DESC, account_id)
          WHERE folder_role NOT IN ('trash', 'junk');
        CREATE INDEX IF NOT EXISTS idx_threads_sent_at
          ON threads(sent_at DESC, account_id)
          WHERE sent_at IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_threads_draft_at
          ON threads(draft_at DESC, account_id)
          WHERE draft_at IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_threads_starred_received
          ON threads(received_at DESC, account_id)
          WHERE is_starred = 1 AND folder_role NOT IN ('trash', 'junk');
        CREATE INDEX IF NOT EXISTS idx_threads_subs_received
          ON threads(received_at DESC, account_id)
          WHERE (unsubscribe_url IS NOT NULL OR unsubscribe_mailto IS NOT NULL) AND folder_role NOT IN ('trash', 'junk');
        CREATE INDEX IF NOT EXISTS idx_threads_counts_cover
          ON threads(account_id, folder_role, is_read, category, is_starred, snoozed_until, waiting_since, has_draft, has_sent);
      `)
    } catch {
      // Indexes already exist
    }
    this.denormalizedThreads = true

    // One-time text cleanups (encoded HTML entities in snippets & UTF-8 mojibake in subjects).
    // All newly ingested mail is already cleaned in upsertMessageAndThread, so we don't rescan the
    // full messages table on every startup.
    const textCleanupFlag = this.db
      .prepare("SELECT value FROM kv_settings WHERE key = 'migration:text_cleanups_v1'")
      .get() as { value: string } | undefined
    if (!textCleanupFlag) {
      this.cleanupEncodedSnippets()
      this.cleanupMojibakeSubjects()
      this.db
        .prepare("INSERT OR REPLACE INTO kv_settings (key, value) VALUES ('migration:text_cleanups_v1', '1')")
        .run()
    }
    // Fix cached inbox messages from external senders that were tagged is_sent=1 (e.g. Gmail SENT+INBOX)
    this.cleanupMisclassifiedInboxSentMessages()
    // Ensure unsent drafts are never marked is_sent=1 or counted in "Waiting"
    this.cleanupDraftWaitingState()
    // One-time backfill of distinct message_count for threads with duplicate Message-ID copies.
    // All new/recomputed threads already compute distinct counts in recomputeThreadFromMessages.
    const dupCountFlag = this.db
      .prepare("SELECT value FROM kv_settings WHERE key = 'migration:reconcile_dup_counts_v1'")
      .get() as { value: string } | undefined
    if (!dupCountFlag) {
      this.reconcileDuplicateMessageCounts()
      this.db
        .prepare("INSERT OR REPLACE INTO kv_settings (key, value) VALUES ('migration:reconcile_dup_counts_v1', '1')")
        .run()
    }
    // Split any legacy IMAP mega-threads where unrelated "(No subject)" emails were merged together
    this.cleanupSubjectlessMergedThreads()

    // Preserve pre-existing remote-image preference on upgrades while defaulting fresh installs to blockRemoteImages=true
    const remoteImagesMigrationFlag = this.db
      .prepare("SELECT value FROM kv_settings WHERE key = 'migration:privacy_remote_images_default_v1'")
      .get() as { value: string } | undefined
    if (!remoteImagesMigrationFlag) {
      if (!isFreshDatabase) {
        this.preserveUpgradeRemoteImagesPreference()
      }
      this.db
        .prepare("INSERT OR REPLACE INTO kv_settings (key, value) VALUES ('migration:privacy_remote_images_default_v1', '1')")
        .run()
    }

    // One-time upgrade of legacy default accountSwitchBehavior ('home' -> 'first-email')
    // so existing installs adopt the new default of showing the top email in the detail pane.
    const defaultTopEmailFlag = this.db
      .prepare("SELECT value FROM kv_settings WHERE key = 'migration:default_top_email_v1'")
      .get() as { value: string } | undefined
    if (!defaultTopEmailFlag) {
      if (!isFreshDatabase) {
        const row = this.db.prepare('SELECT value FROM kv_settings WHERE key = ?').get('app_settings') as
          | { value: string }
          | undefined
        if (row) {
          try {
            const parsed = JSON.parse(row.value)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.accountSwitchBehavior === 'home') {
              parsed.accountSwitchBehavior = 'first-email'
              this.db
                .prepare('INSERT INTO kv_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
                .run('app_settings', JSON.stringify(parsed))
            }
          } catch {
            // Malformed settings JSON falls back to DEFAULT_SETTINGS
          }
        }
      }
      this.db
        .prepare("INSERT OR REPLACE INTO kv_settings (key, value) VALUES ('migration:default_top_email_v1', '1')")
        .run()
    }

    // New installs follow the system's region. An install from before that setting keeps the US
    // English calendar dates and Sunday week start it has always shown.
    const regionFlag = this.db
      .prepare("SELECT value FROM kv_settings WHERE key = 'migration:region_formats_v1'")
      .get() as { value: string } | undefined
    if (!regionFlag) {
      if (!isFreshDatabase) this.preserveUpgradeRegionFormats()
      this.db
        .prepare("INSERT OR REPLACE INTO kv_settings (key, value) VALUES ('migration:region_formats_v1', '1')")
        .run()
    }

    // Early versions gave every new account the signature "Best, <account name>". The signature editor
    // writes <br>, never <br/>, so this form is only ever ours and a signature a person saved stays.
    const signatureFlag = this.db
      .prepare("SELECT value FROM kv_settings WHERE key = 'migration:built_in_signature_v1'")
      .get() as { value: string } | undefined
    if (!signatureFlag) {
      this.db
        .prepare("UPDATE accounts SET signature_html = '' WHERE is_demo = 0 AND signature_html LIKE '<p>Best,<br/>%</p>'")
        .run()
      this.db
        .prepare("INSERT OR REPLACE INTO kv_settings (key, value) VALUES ('migration:built_in_signature_v1', '1')")
        .run()
    }
  }

  private preserveUpgradeRegionFormats(): void {
    const row = this.db.prepare('SELECT value FROM kv_settings WHERE key = ?').get('app_settings') as
      | { value: string }
      | undefined
    let parsed: Record<string, unknown> = {}
    try {
      const candidate = JSON.parse(row?.value || '{}')
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) parsed = candidate
    } catch {
      // Malformed settings JSON already reads as the defaults
    }
    this.db
      .prepare('INSERT INTO kv_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('app_settings', JSON.stringify({ dateFormat: 'us', firstDayOfWeek: 'sunday', ...parsed }))
  }

  private preserveUpgradeRemoteImagesPreference(): void {
    const row = this.db.prepare('SELECT value FROM kv_settings WHERE key = ?').get('app_settings') as
      | { value: string }
      | undefined
    let parsed: Record<string, unknown> = {}
    if (row) {
      try {
        const candidate = JSON.parse(row.value)
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
          parsed = candidate as Record<string, unknown>
        }
      } catch {
        // Malformed settings JSON falls back to preserving prior default below
      }
    }
    const existingPrivacy =
      parsed.privacy && typeof parsed.privacy === 'object' && !Array.isArray(parsed.privacy)
        ? (parsed.privacy as Record<string, unknown>)
        : {}
    if (typeof existingPrivacy.blockRemoteImages === 'boolean') {
      return
    }
    const nextSettings = {
      ...parsed,
      privacy: {
        ...DEFAULT_SETTINGS.privacy,
        ...existingPrivacy,
        blockRemoteImages: false
      }
    }
    this.db
      .prepare('INSERT INTO kv_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('app_settings', JSON.stringify(nextSettings))
  }

  private cleanupSubjectlessMergedThreads(): void {
    try {
      const mergedThreads = this.db
        .prepare(
          `SELECT id, account_id FROM threads
           WHERE ${SUBJECTLESS_THREAD_SQL}`
        )
        .all() as { id: string; account_id: string }[]
      if (mergedThreads.length === 0) return

      const getMsgs = this.db.prepare(
        `SELECT id, account_id, remote_id, message_id_header, subject, snippet, date,
                is_read, is_starred, has_attachments, category, folder_role, folder_name,
                labels_json, from_json, to_json, sign_in_code, trackers_blocked,
                scam_warning, unsubscribe_url, unsubscribe_mailto
         FROM messages
         WHERE thread_id = ?
         ORDER BY date ASC`
      )
      const insertThread = this.db.prepare(
        `INSERT OR IGNORE INTO threads (
           id, account_id, remote_thread_id, subject, snippet, last_message_at,
           message_count, is_read, is_starred, has_attachments, category, folder_role,
           folder_name, labels_json, participants_json, latest_from_json, sign_in_code,
           trackers_blocked, scam_warning, unsubscribe_url, unsubscribe_mailto
         ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      const moveMsg = this.db.prepare('UPDATE messages SET thread_id = ? WHERE id = ?')
      const delThread = this.db.prepare('DELETE FROM threads WHERE id = ?')
      const delAiMeta = this.db.prepare('DELETE FROM thread_ai_meta WHERE thread_id = ?')
      const delPredraft = this.db.prepare('DELETE FROM thread_predrafts WHERE thread_id = ?')
      const delRuleAnswers = this.db.prepare('DELETE FROM autopilot_rule_answers WHERE thread_id = ?')

      const touchedNewThreadIds = new Set<string>()
      this.db.exec('BEGIN')
      try {
        for (const oldThread of mergedThreads) {
          const msgs = getMsgs.all(oldThread.id) as {
            id: string
            account_id: string
            remote_id: string
            message_id_header: string | null
            subject: string
            snippet: string
            date: number
            is_read: number
            is_starred: number
            has_attachments: number
            category: string
            folder_role: string
            folder_name: string | null
            labels_json: string | null
            from_json: string
            to_json: string | null
            sign_in_code: string | null
            trackers_blocked: number
            scam_warning: string | null
            unsubscribe_url: string | null
            unsubscribe_mailto: string | null
          }[]

          for (const m of msgs) {
            const msgIdHdr = (m.message_id_header || '').trim()
            const newRemoteThreadId = msgIdHdr || `${m.folder_role}-${m.remote_id}`
            const newThreadId = `${m.account_id}|${Buffer.from(newRemoteThreadId).toString('base64url').slice(0, 32)}`
            if (newThreadId === oldThread.id) continue

            let participantsJson = '[]'
            try {
              const fromObj = JSON.parse(m.from_json || '{}')
              const toArr = JSON.parse(m.to_json || '[]')
              participantsJson = JSON.stringify([fromObj, ...(Array.isArray(toArr) ? toArr : [])].slice(0, 6))
            } catch {
              participantsJson = '[]'
            }

            insertThread.run(
              newThreadId,
              m.account_id,
              newRemoteThreadId,
              m.subject || '(No subject)',
              m.snippet || '',
              m.date,
              m.is_read ? 1 : 0,
              m.is_starred ? 1 : 0,
              m.has_attachments ? 1 : 0,
              m.category || 'people',
              m.folder_role || 'inbox',
              m.folder_name || 'Inbox',
              m.labels_json || '[]',
              participantsJson,
              m.from_json || '{}',
              m.sign_in_code ?? null,
              m.trackers_blocked || 0,
              m.scam_warning ?? null,
              m.unsubscribe_url ?? null,
              m.unsubscribe_mailto ?? null
            )
            moveMsg.run(newThreadId, m.id)
            this.updateMessageFtsThreadId(m.id, newThreadId)
            touchedNewThreadIds.add(newThreadId)
          }

          delThread.run(oldThread.id)
          delAiMeta.run(oldThread.id)
          delRuleAnswers.run(oldThread.id)
          delPredraft.run(oldThread.id)
        }

        for (const tid of touchedNewThreadIds) {
          this.recomputeThreadFromMessages(tid)
        }
        this.db.exec('COMMIT')
      } catch (err) {
        this.db.exec('ROLLBACK')
        throw err
      }
    } catch {
      // Non-fatal startup cleanup
    }
  }

  private cleanupDraftWaitingState(): void {
    try {
      // +is_sent disables idx_messages_sent_folder so SQLite scans the covering partial index
      // idx_messages_draft_sent_thread instead of fetching every sent message row from the table.
      const repairedDraftRows = this.db
        .prepare(
          `UPDATE messages
           SET is_sent = 0
           WHERE rowid IN (
             SELECT rowid FROM messages
             WHERE (is_draft = 1 OR is_sent = 1) AND is_draft = 1 AND +is_sent = 1
           )
           RETURNING thread_id`
        )
        .all() as { thread_id: string }[]
      if (repairedDraftRows.length > 0) {
        for (const tid of new Set(repairedDraftRows.map((r) => r.thread_id))) {
          this.recomputeThreadFromMessages(tid)
        }
      }
      // +folder_role disables idx_threads_folder_received so SQLite scans the tiny partial index
      // idx_threads_waiting_active (only waiting_since IS NOT NULL rows) instead of every Trash/Junk thread.
      this.db
        .prepare(
          "UPDATE threads SET waiting_since = NULL WHERE waiting_since IS NOT NULL AND +folder_role IN ('drafts', 'trash', 'junk')"
        )
        .run()

      const waitingRows = this.db
        .prepare('SELECT id FROM threads WHERE waiting_since IS NOT NULL')
        .all() as { id: string }[]
      if (waitingRows.length === 0) return

      const latestNonDraftStmt = this.db.prepare(
        'SELECT is_sent FROM messages WHERE thread_id = ? AND is_draft = 0 ORDER BY date DESC LIMIT 1'
      )
      const clearWaitingStmt = this.db.prepare('UPDATE threads SET waiting_since = NULL WHERE id = ?')
      for (const row of waitingRows) {
        const latest = latestNonDraftStmt.get(row.id) as { is_sent: number } | undefined
        if (!latest || latest.is_sent !== 1) {
          clearWaitingStmt.run(row.id)
        }
      }
    } catch {
      // Non-fatal startup cleanup
    }
  }

  private reconcileDuplicateMessageCounts(): void {
    try {
      this.db
        .prepare(`
          UPDATE threads
          SET message_count = (
            SELECT ${DISTINCT_THREAD_MESSAGE_COUNT_SQL}
            FROM messages
            WHERE messages.thread_id = threads.id
          )
          WHERE id IN (
            SELECT thread_id
            FROM messages
            WHERE TRIM(COALESCE(message_id_header, '')) <> ''
            GROUP BY thread_id, LOWER(TRIM(message_id_header))
            HAVING COUNT(*) > 1
          )
        `)
        .run()
    } catch {
      // Non-fatal startup cleanup
    }
  }

  private cleanupMojibakeSubjects(): void {
    try {
      const threadRows = this.db
        .prepare('SELECT id, subject FROM threads')
        .all() as { id: string; subject: string }[]
      const updateThread = this.db.prepare('UPDATE threads SET subject = ? WHERE id = ?')
      for (const row of threadRows) {
        const fixed = repairMojibake(row.subject)
        if (fixed !== row.subject) {
          updateThread.run(fixed, row.id)
        }
      }

      const msgRows = this.db
        .prepare('SELECT id, subject FROM messages')
        .all() as { id: string; subject: string }[]
      const updateMsg = this.db.prepare('UPDATE messages SET subject = ? WHERE id = ?')
      for (const row of msgRows) {
        const fixed = repairMojibake(row.subject)
        if (fixed !== row.subject) {
          updateMsg.run(fixed, row.id)
        }
      }
    } catch {
      // Non-fatal cleanup
    }
  }

  private cleanupMisclassifiedInboxSentMessages(): void {
    try {
      const rows = this.db
        .prepare(`
          SELECT m.id, m.thread_id
          FROM messages m
          JOIN accounts a ON a.id = m.account_id
          WHERE m.is_sent = 1
            AND m.folder_role IS NOT 'sent'
            AND (
              (m.folder_role = 'inbox'
                AND COALESCE(json_extract(m.from_json, '$.email'), '') != ''
                AND LOWER(json_extract(m.from_json, '$.email')) != LOWER(a.email))
              -- Older versions also marked mail as sent when its From line merely named the account's own
              -- address. Only the server's filing counts: the Sent folder, or Gmail's SENT label.
              OR (COALESCE(m.folder_role, '') != 'sent'
                AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(m.labels_json, '[]')) WHERE value = 'SENT'))
            )
        `)
        .all() as { id: string; thread_id: string }[]
      if (rows.length === 0) return
      const updateMsg = this.db.prepare('UPDATE messages SET is_sent = 0 WHERE id = ?')
      const threadIds = new Set<string>()
      for (const row of rows) {
        updateMsg.run(row.id)
        threadIds.add(row.thread_id)
      }
      for (const tid of threadIds) {
        this.recomputeThreadFromMessages(tid)
      }
    } catch {
      // Non-fatal cleanup
    }
  }

  private cleanupEncodedSnippets(): void {
    try {
      const threadRows = this.db
        .prepare(`SELECT id, snippet FROM threads WHERE snippet LIKE '%&%;%'`)
        .all() as { id: string; snippet: string }[]
      if (threadRows.length > 0) {
        const updateThread = this.db.prepare('UPDATE threads SET snippet = ? WHERE id = ?')
        for (const row of threadRows) {
          const decoded = cleanSnippet(row.snippet)
          if (decoded !== row.snippet) {
            updateThread.run(decoded, row.id)
          }
        }
      }

      const msgRows = this.db
        .prepare(`SELECT id, snippet FROM messages WHERE snippet LIKE '%&%;%'`)
        .all() as { id: string; snippet: string }[]
      if (msgRows.length > 0) {
        const updateMsg = this.db.prepare('UPDATE messages SET snippet = ? WHERE id = ?')
        for (const row of msgRows) {
          const decoded = cleanSnippet(row.snippet)
          if (decoded !== row.snippet) {
            updateMsg.run(decoded, row.id)
          }
        }
      }
    } catch {
      // Non-fatal cleanup
    }
  }

  // ---- Settings ----
  private cloneDefaultSettings(): AppSettings {
    return {
      ...DEFAULT_SETTINGS,
      accountOrder: [...(DEFAULT_SETTINGS.accountOrder || [])],
      shortcuts: { ...(DEFAULT_SETTINGS.shortcuts || {}) },
      workingHours: cleanWorkingHours(undefined),
      ai: {
        ...DEFAULT_SETTINGS.ai,
        decision: { ...DEFAULT_SETTINGS.ai.decision! }
      },
      privacy: {
        ...DEFAULT_SETTINGS.privacy,
        trustedImageSenders: [...DEFAULT_SETTINGS.privacy.trustedImageSenders]
      },
      mcp: {
        ...DEFAULT_SETTINGS.mcp,
        hiddenAccountIds: [...DEFAULT_SETTINGS.mcp.hiddenAccountIds],
        hiddenFolders: [...DEFAULT_SETTINGS.mcp.hiddenFolders],
        hiddenSenders: [...DEFAULT_SETTINGS.mcp.hiddenSenders]
      }
    }
  }

  getSettings(): AppSettings {
    const row = this.stmt('SELECT value FROM kv_settings WHERE key = ?').get('app_settings') as
      | { value: string }
      | undefined
    if (!row) return this.cloneDefaultSettings()
    try {
      const parsed = JSON.parse(row.value)
      const parsedTrusted = Array.isArray(parsed.privacy?.trustedImageSenders)
        ? parsed.privacy.trustedImageSenders.filter((s: unknown): s is string => typeof s === 'string')
        : DEFAULT_SETTINGS.privacy.trustedImageSenders
      return {
        ...DEFAULT_SETTINGS,
        ...parsed,
        updateChannel: parsed.updateChannel === 'main' ? 'main' : 'stable',
        dateFormat: cleanDateFormat(parsed.dateFormat),
        firstDayOfWeek: cleanFirstDay(parsed.firstDayOfWeek),
        workingHours: cleanWorkingHours(parsed.workingHours),
        ai: {
          ...DEFAULT_SETTINGS.ai,
          ...(parsed.ai || {}),
          anthropicModel: currentAnthropicModel(String(parsed.ai?.anthropicModel || ANTHROPIC_DEFAULT_MODEL)),
          decision: {
            ...DEFAULT_SETTINGS.ai.decision!,
            ...(parsed.ai?.decision || {})
          }
        },
        privacy: {
          ...DEFAULT_SETTINGS.privacy,
          ...(parsed.privacy || {}),
          trustedImageSenders: [...parsedTrusted]
        },
        mcp: {
          enabled: typeof parsed.mcp?.enabled === 'boolean' ? parsed.mcp.enabled : DEFAULT_SETTINGS.mcp.enabled,
          hiddenAccountIds: Array.isArray(parsed.mcp?.hiddenAccountIds)
            ? parsed.mcp.hiddenAccountIds.filter((s: unknown): s is string => typeof s === 'string')
            : [...DEFAULT_SETTINGS.mcp.hiddenAccountIds],
          hiddenFolders: Array.isArray(parsed.mcp?.hiddenFolders)
            ? parsed.mcp.hiddenFolders.filter((s: unknown): s is string => typeof s === 'string')
            : [...DEFAULT_SETTINGS.mcp.hiddenFolders],
          hiddenSenders: Array.isArray(parsed.mcp?.hiddenSenders)
            ? parsed.mcp.hiddenSenders.filter((s: unknown): s is string => typeof s === 'string')
            : [...DEFAULT_SETTINGS.mcp.hiddenSenders]
        }
      }
    } catch {
      return this.cloneDefaultSettings()
    }
  }

  saveSettings(settings: AppSettings): void {
    this.stmt('INSERT INTO kv_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
      'app_settings',
      JSON.stringify(settings)
    )
  }

  getRawKv(key: string): string | null {
    const row = this.stmt('SELECT value FROM kv_settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined
    return row ? row.value : null
  }

  setRawKv(key: string, value: string): void {
    this.stmt('INSERT INTO kv_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
      key,
      value
    )
  }

  // ---- Accounts ----
  listAccounts(): Account[] {
    const rows = this.stmt(`
        SELECT a.*,
          (SELECT COUNT(*) FROM threads t WHERE t.account_id = a.id AND t.folder_role = 'inbox' AND t.is_read = 0 AND t.snoozed_until IS NULL) AS unread_count,
          (SELECT COUNT(*) FROM threads t WHERE t.account_id = a.id AND t.folder_role = 'inbox' AND t.snoozed_until IS NULL) AS total_count
        FROM accounts a
        ORDER BY a.is_demo ASC, a.name ASC
      `).all() as Record<string, unknown>[]
    const accounts = rows.map((r) => this.mapAccount(r))
    const order = this.getSettings().accountOrder || []
    if (order.length === 0) return accounts
    const rank = new Map(order.map((id, idx) => [id, idx]))
    return [...accounts].sort((a, b) => {
      const ra = rank.has(a.id) ? rank.get(a.id)! : Number.MAX_SAFE_INTEGER
      const rb = rank.has(b.id) ? rank.get(b.id)! : Number.MAX_SAFE_INTEGER
      if (ra !== rb) return ra - rb
      return a.name.localeCompare(b.name)
    })
  }

  reorderAccounts(accountIds: string[]): void {
    const settings = this.getSettings()
    this.saveSettings({ ...settings, accountOrder: accountIds })
  }

  getAccount(id: string): Account | null {
    const r = this.stmt('SELECT * FROM accounts WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return r ? this.mapAccount(r) : null
  }

  upsertAccount(a: Account): void {
    this.db
      .prepare(`
        INSERT INTO accounts (
          id, provider, name, email, color, icon, signature_html, is_enabled, is_demo,
          imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
          smtp_separate_auth, smtp_username, caldav_url, caldav_username, ics_feed_url,
          google_calendar_ids_json,
          outlook_focused_mode, calendar_enabled, last_sync_at, sync_status, sync_error, sync_error_kind
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          color = excluded.color,
          icon = excluded.icon,
          signature_html = excluded.signature_html,
          is_enabled = excluded.is_enabled,
          imap_host = excluded.imap_host,
          imap_port = excluded.imap_port,
          imap_secure = excluded.imap_secure,
          smtp_host = excluded.smtp_host,
          smtp_port = excluded.smtp_port,
          smtp_secure = excluded.smtp_secure,
          smtp_separate_auth = excluded.smtp_separate_auth,
          smtp_username = excluded.smtp_username,
          caldav_url = excluded.caldav_url,
          caldav_username = excluded.caldav_username,
          ics_feed_url = excluded.ics_feed_url,
          google_calendar_ids_json = excluded.google_calendar_ids_json,
          outlook_focused_mode = excluded.outlook_focused_mode,
          calendar_enabled = excluded.calendar_enabled,
          last_sync_at = excluded.last_sync_at,
          sync_status = excluded.sync_status,
          sync_error = excluded.sync_error,
          sync_error_kind = excluded.sync_error_kind
      `)
      .run(
        a.id,
        a.provider,
        a.name,
        a.email,
        a.color,
        a.icon ?? null,
        a.signatureHtml ?? '',
        a.isEnabled ? 1 : 0,
        a.isDemo ? 1 : 0,
        a.imapHost ?? null,
        a.imapPort ?? null,
        a.imapSecure === false ? 0 : 1,
        a.smtpHost ?? null,
        a.smtpPort ?? null,
        a.smtpSecure === false ? 0 : 1,
        a.smtpSeparateAuth ? 1 : 0,
        a.smtpUsername ?? null,
        a.caldavUrl ?? null,
        a.caldavUsername ?? null,
        a.icsFeedUrl ?? null,
        a.googleCalendarIds && a.googleCalendarIds.length > 0 ? JSON.stringify(a.googleCalendarIds) : null,
        a.outlookFocusedMode ?? 'all',
        a.calendarEnabled === false ? 0 : 1,
        a.lastSyncAt ?? null,
        a.syncStatus ?? 'idle',
        a.syncError ?? null,
        a.syncErrorKind ?? null
      )
  }

  updateAccountSyncState(
    id: string,
    status: Account['syncStatus'],
    error?: string,
    backoffUntil?: number | null,
    consecutiveErrors?: number,
    errorKind?: SyncErrorKind | null
  ): void {
    if (status === 'idle') {
      this.db
        .prepare(
          'UPDATE accounts SET sync_status = ?, sync_error = NULL, sync_error_kind = NULL, sync_backoff_until = NULL, sync_consecutive_errors = 0, last_sync_at = ? WHERE id = ?'
        )
        .run(status, Date.now(), id)
    } else if (status === 'error') {
      const resolvedKind = errorKind !== undefined ? errorKind : error ? 'other' : null
      this.db
        .prepare(
          'UPDATE accounts SET sync_status = ?, sync_error = ?, sync_error_kind = ?, sync_backoff_until = ?, sync_consecutive_errors = ? WHERE id = ?'
        )
        .run(status, error ?? null, resolvedKind, backoffUntil ?? null, consecutiveErrors ?? 1, id)
    } else {
      this.db
        .prepare('UPDATE accounts SET sync_status = ?, sync_error = ?, sync_error_kind = ? WHERE id = ?')
        .run(status, error ?? null, error ? (errorKind ?? 'other') : null, id)
    }
  }

  updateAccountCalendarSyncState(id: string, error: string | null, syncedAt?: number): void {
    if (error === null) {
      this.db
        .prepare('UPDATE accounts SET calendar_sync_error = NULL, last_calendar_sync_at = ? WHERE id = ?')
        .run(syncedAt ?? Date.now(), id)
    } else {
      this.db.prepare('UPDATE accounts SET calendar_sync_error = ? WHERE id = ?').run(error, id)
    }
  }

  getGmailHistoryId(accountId: string): string | null {
    const row = this.db
      .prepare('SELECT gmail_history_id FROM accounts WHERE id = ?')
      .get(accountId) as { gmail_history_id: string | null } | undefined
    return row?.gmail_history_id ? String(row.gmail_history_id) : null
  }

  setGmailHistoryId(accountId: string, historyId: string): void {
    this.db.prepare('UPDATE accounts SET gmail_history_id = ? WHERE id = ?').run(historyId, accountId)
  }

  clearGmailHistoryId(accountId: string): void {
    this.db.prepare('UPDATE accounts SET gmail_history_id = NULL WHERE id = ?').run(accountId)
  }

  getMinMessageDateForRemoteIds(accountId: string, remoteIds: string[]): number | undefined {
    if (remoteIds.length === 0) return undefined
    const ph = remoteIds.map(() => '?').join(',')
    const row = this.db
      .prepare(`SELECT MIN(date) AS min_date FROM messages WHERE account_id = ? AND remote_id IN (${ph})`)
      .get(accountId, ...remoteIds) as { min_date: number | null } | undefined
    return row && row.min_date !== null && row.min_date !== undefined ? Number(row.min_date) : undefined
  }

  listPendingAccountDeletions(): PendingAccountDeletionRecord[] {
    const raw = this.getRawKv(PENDING_ACCOUNT_DELETION_KEY)
    if (!raw) return []
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed)) return []
      return parsed.filter(
        (item): item is PendingAccountDeletionRecord =>
          Boolean(item && typeof item === 'object' && typeof (item as PendingAccountDeletionRecord).accountId === 'string')
      )
    } catch {
      return []
    }
  }

  markPendingAccountDeletion(record: PendingAccountDeletionRecord): void {
    const list = this.listPendingAccountDeletions().filter((r) => r.accountId !== record.accountId)
    list.push(record)
    this.setRawKv(PENDING_ACCOUNT_DELETION_KEY, JSON.stringify(list))
  }

  clearPendingAccountDeletion(accountId: string): void {
    const remaining = this.listPendingAccountDeletions().filter((r) => r.accountId !== accountId)
    if (remaining.length === 0) {
      this.db.prepare('DELETE FROM kv_settings WHERE key = ?').run(PENDING_ACCOUNT_DELETION_KEY)
    } else {
      this.setRawKv(PENDING_ACCOUNT_DELETION_KEY, JSON.stringify(remaining))
    }
  }

  private finalizeAccountDeletionRecords(
    id: string,
    learnedRemovals: { senderProfiles: string[]; habitSuggestionIds: string[] }
  ): void {
    for (const email of learnedRemovals.senderProfiles) {
      this.db.prepare('DELETE FROM sender_profiles WHERE sender_email = ?').run(email)
    }
    for (const sid of learnedRemovals.habitSuggestionIds) {
      this.db.prepare('DELETE FROM habit_suggestions WHERE id = ?').run(sid)
    }
    for (const v of this.listVoiceProfiles()) {
      if (!v.accountIds.includes(id)) continue
      const accountIds = v.accountIds.filter((a) => a !== id)
      if (accountIds.length === 0) this.deleteVoiceProfile(v.id)
      else this.db.prepare('UPDATE voice_profiles SET account_ids_json = ? WHERE id = ?').run(JSON.stringify(accountIds), v.id)
    }
    // Contacts learned only through this account leave with it
    this.db
      .prepare(
        `DELETE FROM contacts
         WHERE email IN (SELECT email FROM contact_accounts WHERE account_id = ?)
           AND email NOT IN (SELECT email FROM contact_accounts WHERE account_id != ?)`
      )
      .run(id, id)
    this.db.prepare('DELETE FROM contact_accounts WHERE account_id = ?').run(id)
    // Tables without a foreign key to the account: AI drafts and notes, reminders, queued actions, logs
    for (const table of ['thread_ai_meta', 'autopilot_logs', 'autopilot_rule_answers', 'user_habit_events']) {
      // Thread ids begin with their account, so rows of conversations deleted earlier go too
      this.db
        .prepare(
          `DELETE FROM ${table} WHERE thread_id IN (SELECT id FROM threads WHERE account_id = ?1)
           OR substr(thread_id, 1, length(?1) + 1) = ?1 || '|'`
        )
        .run(id)
    }
    for (const table of [
      'thread_predrafts',
      'reminders',
      'scheduling_holds',
      'offline_queue',
      'remote_mutation_outbox',
      'composer_autosaves',
      'composer_autosave_quotes',
      'draft_authorized_attachments'
    ]) {
      this.db.prepare(`DELETE FROM ${table} WHERE account_id = ?`).run(id)
    }
    for (const kind of ACCOUNT_KV_KINDS) {
      this.db
        .prepare("DELETE FROM kv_settings WHERE key = ?1 OR substr(key, 1, length(?1) + 1) = ?1 || ':'")
        .run(`${kind}:${id}`)
    }
    this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id)
    this.clearPendingAccountDeletion(id)
  }

  /**
   * Removes an account in ~20 ms chunks with off-main-thread WAL PASSIVE checkpoints so huge
   * accounts never stall the main thread. Records a durable `pending_account_deletion` marker
   * (including senders collected before deleting mail) so a crash mid-delete resumes automatically
   * on next startup with exact sender-privacy parity.
   */
  async deleteAccountChunked(
    id: string,
    opts?: {
      batchSize?: number
      targetChunkMs?: number
      walCheckpointThresholdBytes?: number
      senderScanBatchSize?: number
      onChunkCommitted?: (stats: { deletedThreads: number; chunks: number }) => void
      /** Test hook invoked after each committed thread chunk; returning true aborts early to simulate a crash. */
      shouldStopAfterChunk?: (chunkIndex: number) => boolean
    }
  ): Promise<{ deletedThreads: number; chunks: number; walCheckpoints: number; completed: boolean }> {
    const targetMs = opts?.targetChunkMs ?? DEFAULT_CHUNK_TARGET_MS
    const senderScanLimit = Math.max(50, opts?.senderScanBatchSize ?? 1000)
    const domainOf = (email: string): string => email.slice(email.lastIndexOf('@') + 1)

    return this.withChunkedWalCheckpoint(
      { walCheckpointThresholdBytes: opts?.walCheckpointThresholdBytes },
      async (ctx) => {
        const existingPending = this.listPendingAccountDeletions().find((r) => r.accountId === id)
        const isLast = !this.db.prepare('SELECT 1 FROM accounts WHERE id != ?').get(id)

        // 1. Collect this account's learned senders BEFORE deleting any mail, and persist durably
        // in `pending_account_deletion` so crash-resume retains full sender-privacy parity.
        const theirs = new Set<string>(existingPending?.accountSenders || [])
        if (!isLast && !existingPending?.sendersCollected) {
          for (const r of this.db
            .prepare('SELECT email FROM contact_accounts WHERE account_id = ?')
            .all(id) as { email: string | null }[]) {
            if (r.email) theirs.add(r.email)
          }
          for (const r of this.db
            .prepare("SELECT sender_email FROM user_habit_events WHERE substr(thread_id, 1, length(?1) + 1) = ?1 || '|'")
            .all(id) as { sender_email: string | null }[]) {
            if (r.sender_email) theirs.add(r.sender_email)
          }

          let afterRowid = 0
          const scanOwnMsgs = this.db.prepare(
            'SELECT rowid, from_json FROM messages WHERE account_id = ? AND rowid > ? ORDER BY rowid ASC LIMIT ?'
          )
          while (!ctx.isClosed()) {
            const rows = scanOwnMsgs.all(id, afterRowid, senderScanLimit) as {
              rowid: number | bigint
              from_json: string | null
            }[]
            if (rows.length === 0) break
            for (const row of rows) {
              const email = extractNormalizedFromEmail(row.from_json)
              if (email) theirs.add(email)
            }
            afterRowid = Number(rows[rows.length - 1].rowid)
            if (rows.length < senderScanLimit) break
            await ctx.yieldToLoop()
          }
        }

        // Persist durable pending marker (idempotent on resume) BEFORE deleting any mail
        this.markPendingAccountDeletion({
          accountId: id,
          startedAt: existingPending?.startedAt ?? Date.now(),
          accountSenders: Array.from(theirs),
          sendersCollected: true
        })

        // 2. Chunk-scan other accounts' senders ONLY for candidates present in sender_profiles / habit_suggestions
        const allProfiles = this.db.prepare('SELECT sender_email FROM sender_profiles').all() as {
          sender_email: string
        }[]
        const allSuggestions = this.db
          .prepare('SELECT id, sender_email, sender_domain FROM habit_suggestions')
          .all() as { id: string; sender_email: string | null; sender_domain: string | null }[]

        let senderProfilesToDelete: string[] = []
        let habitSuggestionIdsToDelete: string[] = []

        if (isLast) {
          senderProfilesToDelete = allProfiles.map((p) => p.sender_email)
          habitSuggestionIdsToDelete = allSuggestions.map((s) => s.id)
        } else {
          const theirDomains = new Set<string>()
          for (const email of theirs) theirDomains.add(domainOf(email))

          const others = new Set<string>()
          for (const r of this.db
            .prepare('SELECT email FROM contact_accounts WHERE account_id != ?')
            .all(id) as { email: string | null }[]) {
            if (r.email) others.add(r.email)
          }
          for (const r of this.db
            .prepare("SELECT sender_email FROM user_habit_events WHERE substr(thread_id, 1, length(?1) + 1) != ?1 || '|'")
            .all(id) as { sender_email: string | null }[]) {
            if (r.sender_email) others.add(r.sender_email)
          }
          const otherDomains = new Set<string>()
          for (const email of others) otherDomains.add(domainOf(email))

          const candidateEmails = new Set<string>()
          const candidateDomains = new Set<string>()
          for (const p of allProfiles) {
            if (theirs.has(p.sender_email) && !others.has(p.sender_email)) {
              candidateEmails.add(p.sender_email)
            }
          }
          for (const s of allSuggestions) {
            if (s.sender_email) {
              if (theirs.has(s.sender_email) && !others.has(s.sender_email)) {
                candidateEmails.add(s.sender_email)
              }
            } else if (s.sender_domain && theirDomains.has(s.sender_domain) && !otherDomains.has(s.sender_domain)) {
              candidateDomains.add(s.sender_domain)
            }
          }

          if (candidateEmails.size > 0 || candidateDomains.size > 0) {
            let afterRowid = 0
            const scanOtherMsgs = this.db.prepare(
              'SELECT rowid, from_json FROM messages WHERE account_id != ? AND rowid > ? ORDER BY rowid ASC LIMIT ?'
            )
            while (!ctx.isClosed() && (candidateEmails.size > 0 || candidateDomains.size > 0)) {
              const rows = scanOtherMsgs.all(id, afterRowid, senderScanLimit) as {
                rowid: number | bigint
                from_json: string | null
              }[]
              if (rows.length === 0) break
              for (const row of rows) {
                const email = extractNormalizedFromEmail(row.from_json)
                if (!email) continue
                if (candidateEmails.has(email)) {
                  others.add(email)
                  candidateEmails.delete(email)
                }
                const dom = domainOf(email)
                if (candidateDomains.has(dom)) {
                  otherDomains.add(dom)
                  candidateDomains.delete(dom)
                }
              }
              afterRowid = Number(rows[rows.length - 1].rowid)
              if (rows.length < senderScanLimit) break
              await ctx.yieldToLoop()
            }
          }

          const goes = (email: string | null, domain?: string | null): boolean =>
            email
              ? theirs.has(email) && !others.has(email)
              : Boolean(domain && theirDomains.has(domain) && !otherDomains.has(domain))

          senderProfilesToDelete = allProfiles.filter((p) => goes(p.sender_email)).map((p) => p.sender_email)
          habitSuggestionIdsToDelete = allSuggestions
            .filter((s) => goes(s.sender_email, s.sender_domain))
            .map((s) => s.id)
        }

        // 3. Delete the account's threads (cascading messages & attachments) and FTS entries in ~20 ms chunks
        let batchSize = Math.max(10, opts?.batchSize ?? 120)
        let deletedThreads = 0
        let chunks = 0

        while (!ctx.isClosed()) {
          const rows = this.db
            .prepare('SELECT id FROM threads WHERE account_id = ? ORDER BY remote_thread_id ASC LIMIT ?')
            .all(id, batchSize) as { id: string }[]
          if (rows.length === 0) break

          const batchIds = rows.map((r) => r.id)
          const t0 = performance.now()
          this.runInTransaction(() => {
            this.deleteMessageFtsByThreadIds(batchIds)
            this.forgetThreadText(batchIds)
            const ph = batchIds.map(() => '?').join(',')
            this.db.prepare(`DELETE FROM threads WHERE id IN (${ph})`).run(...batchIds)
          })
          const elapsed = performance.now() - t0
          deletedThreads += batchIds.length
          chunks += 1
          opts?.onChunkCommitted?.({ deletedThreads, chunks })

          if (opts?.shouldStopAfterChunk?.(chunks)) {
            return {
              deletedThreads,
              chunks,
              walCheckpoints: ctx.walSession.checkpointCount,
              completed: false
            }
          }

          if (!opts?.batchSize) {
            batchSize = adjustChunkBatchSize(batchSize, elapsed, targetMs, 20, 400)
          }
          await ctx.yieldToLoop()
          await ctx.maybeCheckpoint()
        }

        // 4. Defensive chunked sweep for any remaining messages or large calendar_events sets
        while (!ctx.isClosed()) {
          const msgRows = this.db
            .prepare('SELECT id FROM messages WHERE account_id = ? LIMIT ?')
            .all(id, batchSize) as { id: string }[]
          if (msgRows.length === 0) break
          const msgIds = msgRows.map((r) => r.id)
          this.runInTransaction(() => {
            this.deleteMessageFtsByMessageIds(msgIds)
            const ph = msgIds.map(() => '?').join(',')
            this.db.prepare(`DELETE FROM messages WHERE id IN (${ph})`).run(...msgIds)
          })
          await ctx.yieldToLoop()
          await ctx.maybeCheckpoint()
        }

        while (!ctx.isClosed()) {
          const calRows = this.db
            .prepare('SELECT id FROM calendar_events WHERE account_id = ? LIMIT 500')
            .all(id) as { id: string }[]
          if (calRows.length === 0) break
          const calIds = calRows.map((r) => r.id)
          this.runInTransaction(() => {
            const ph = calIds.map(() => '?').join(',')
            this.db.prepare(`DELETE FROM calendar_events WHERE id IN (${ph})`).run(...calIds)
          })
          await ctx.yieldToLoop()
          await ctx.maybeCheckpoint()
        }

        // 5. Final cleanup transaction: learned senders, contacts, auxiliary tables, account row, clear pending marker
        if (!ctx.isClosed()) {
          this.runInTransaction(() => {
            this.finalizeAccountDeletionRecords(id, {
              senderProfiles: senderProfilesToDelete,
              habitSuggestionIds: habitSuggestionIdsToDelete
            })
          })
          await ctx.maybeCheckpoint()
        }

        return {
          deletedThreads,
          chunks,
          walCheckpoints: ctx.walSession.checkpointCount,
          completed: !ctx.isClosed()
        }
      }
    )
  }

  deleteAccount(id: string): void {
    this.runInTransaction(() => {
      this.deleteMessageFtsByAccountId(id)
      this.forgetLearnedFrom(id)
      // Contacts learned only through this account leave with it
      this.db
        .prepare(
          `DELETE FROM contacts
           WHERE email IN (SELECT email FROM contact_accounts WHERE account_id = ?)
             AND email NOT IN (SELECT email FROM contact_accounts WHERE account_id != ?)`
        )
        .run(id, id)
      this.db.prepare('DELETE FROM contact_accounts WHERE account_id = ?').run(id)
      // Tables without a foreign key to the account: AI drafts and notes, reminders, queued actions, logs
      for (const table of ['thread_ai_meta', 'autopilot_logs', 'autopilot_rule_answers', 'user_habit_events']) {
        // Thread ids begin with their account, so rows of conversations deleted earlier go too
        this.db
          .prepare(
            `DELETE FROM ${table} WHERE thread_id IN (SELECT id FROM threads WHERE account_id = ?1)
             OR substr(thread_id, 1, length(?1) + 1) = ?1 || '|'`
          )
          .run(id)
      }
      for (const table of [
        'thread_predrafts',
        'reminders',
        'scheduling_holds',
        'offline_queue',
        'remote_mutation_outbox',
        'composer_autosaves',
        'composer_autosave_quotes',
        'draft_authorized_attachments'
      ]) {
        this.db.prepare(`DELETE FROM ${table} WHERE account_id = ?`).run(id)
      }
      for (const kind of ACCOUNT_KV_KINDS) {
        this.db
          .prepare("DELETE FROM kv_settings WHERE key = ?1 OR substr(key, 1, length(?1) + 1) = ?1 || ':'")
          .run(`${kind}:${id}`)
      }
      this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id)
      this.clearPendingAccountDeletion(id)
    })
  }

  /**
   * Removes what was learned about senders and writing style from an account's mail. Senders the other
   * accounts know too are kept; with no other account left, nothing learned is.
   */
  private forgetLearnedFrom(accountId: string): void {
    const isLast = !this.db.prepare('SELECT 1 FROM accounts WHERE id != ?').get(accountId)
    const senders = (same: '=' | '!='): Set<string> =>
      new Set(
        (
          this.db
            .prepare(
              `SELECT email FROM contact_accounts WHERE account_id ${same} ?1
               UNION SELECT LOWER(TRIM(json_extract(from_json, '$.email'))) FROM messages WHERE account_id ${same} ?1 AND json_valid(from_json)
               UNION SELECT sender_email FROM user_habit_events WHERE substr(thread_id, 1, length(?1) + 1) ${same} ?1 || '|'`
            )
            .all(accountId) as { email: string | null }[]
        ).flatMap((r) => (r.email ? [r.email] : []))
      )
    const [theirs, others] = [senders('='), senders('!=')]
    const domainOf = (email: string): string => email.slice(email.lastIndexOf('@') + 1)
    const [theirDomains, otherDomains] = [theirs, others].map((s) => new Set([...s].map(domainOf)))
    const goes = (email: string | null, domain?: string | null): boolean =>
      isLast ||
      (email ? theirs.has(email) && !others.has(email) : Boolean(domain && theirDomains.has(domain) && !otherDomains.has(domain)))

    for (const p of this.db.prepare('SELECT sender_email FROM sender_profiles').all() as { sender_email: string }[]) {
      if (goes(p.sender_email)) this.db.prepare('DELETE FROM sender_profiles WHERE sender_email = ?').run(p.sender_email)
    }
    for (const s of this.db.prepare('SELECT id, sender_email, sender_domain FROM habit_suggestions').all() as {
      id: string
      sender_email: string | null
      sender_domain: string | null
    }[]) {
      if (goes(s.sender_email, s.sender_domain)) this.db.prepare('DELETE FROM habit_suggestions WHERE id = ?').run(s.id)
    }
    for (const v of this.listVoiceProfiles()) {
      if (!v.accountIds.includes(accountId)) continue
      const accountIds = v.accountIds.filter((a) => a !== accountId)
      if (accountIds.length === 0) this.deleteVoiceProfile(v.id)
      else this.db.prepare('UPDATE voice_profiles SET account_ids_json = ? WHERE id = ?').run(JSON.stringify(accountIds), v.id)
    }
  }

  // What was written about a conversation from its mail. The log keeps that a rule ran, not on what.
  private forgetThreadText(threadIds: string[]): void {
    for (const id of threadIds) {
      for (const table of ['thread_ai_meta', 'thread_predrafts', 'autopilot_rule_answers']) {
        this.db.prepare(`DELETE FROM ${table} WHERE thread_id = ?`).run(id)
      }
      this.db.prepare('UPDATE autopilot_logs SET thread_subject = NULL WHERE thread_id = ?').run(id)
    }
  }

  /** The same for conversations a sync removed a week ago or more; a moved one is back long before that. */
  forgetMissingThreads(): void {
    const before = Date.now() - 7 * 86_400_000
    const gone = this.db
      .prepare(
        `SELECT thread_id FROM (
           SELECT thread_id, updated_at AS at FROM thread_ai_meta
           UNION SELECT thread_id, created_at FROM thread_predrafts
           UNION SELECT thread_id, message_at FROM autopilot_rule_answers
           UNION SELECT thread_id, created_at FROM autopilot_logs WHERE thread_subject IS NOT NULL
         ) WHERE thread_id IS NOT NULL AND thread_id NOT IN (SELECT id FROM threads)
         GROUP BY thread_id HAVING MAX(at) < ?`
      )
      .all(before) as { thread_id: string }[]
    this.runInTransaction(() => this.forgetThreadText(gone.map((r) => r.thread_id)))
    // A message that went out at its set time is in Sent
    this.db.prepare("DELETE FROM scheduled_emails WHERE status = 'sent'").run()
  }

  clearDemoAccounts(): void {
    const demos = this.db.prepare('SELECT id FROM accounts WHERE is_demo = 1').all() as { id: string }[]
    for (const d of demos) {
      this.deleteAccount(d.id)
    }
  }

  private mapAccount(r: Record<string, unknown>): Account {
    return {
      id: String(r.id),
      provider: r.provider as Account['provider'],
      name: String(r.name),
      email: String(r.email),
      color: String(r.color),
      icon: (r.icon ? String(r.icon) : undefined) as Account['icon'],
      signatureHtml: String(r.signature_html || ''),
      isEnabled: Boolean(r.is_enabled),
      isDemo: Boolean(r.is_demo),
      imapHost: r.imap_host ? String(r.imap_host) : undefined,
      imapPort: r.imap_port ? Number(r.imap_port) : undefined,
      imapSecure: r.imap_secure !== 0,
      smtpHost: r.smtp_host ? String(r.smtp_host) : undefined,
      smtpPort: r.smtp_port ? Number(r.smtp_port) : undefined,
      // Port 587 always starts plain and must switch to encryption (STARTTLS, required when sending). The
      // welcome screen once saved such accounts as encrypted from the first byte, and they could not send
      smtpSecure: r.smtp_secure !== 0 && r.smtp_port !== 587,
      smtpSeparateAuth: Boolean(r.smtp_separate_auth),
      smtpUsername: r.smtp_username ? String(r.smtp_username) : undefined,
      caldavUrl: r.caldav_url ? String(r.caldav_url) : undefined,
      caldavUsername: r.caldav_username ? String(r.caldav_username) : undefined,
      icsFeedUrl: r.ics_feed_url ? String(r.ics_feed_url) : undefined,
      googleCalendarIds: (() => {
        if (!r.google_calendar_ids_json) return undefined
        try {
          const parsed = JSON.parse(String(r.google_calendar_ids_json))
          return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : undefined
        } catch {
          return undefined
        }
      })(),
      outlookFocusedMode: (r.outlook_focused_mode
        ? String(r.outlook_focused_mode)
        : 'all') as Account['outlookFocusedMode'],
      calendarEnabled: r.calendar_enabled !== 0,
      lastSyncAt: r.last_sync_at ? Number(r.last_sync_at) : undefined,
      syncStatus: (r.sync_status as Account['syncStatus']) || 'idle',
      syncError: r.sync_error ? String(r.sync_error) : undefined,
      syncErrorKind:
        r.sync_error_kind === 'auth' ||
        r.sync_error_kind === 'network' ||
        r.sync_error_kind === 'rate_limit' ||
        r.sync_error_kind === 'other'
          ? r.sync_error_kind
          : undefined,
      calendarSyncError: r.calendar_sync_error ? String(r.calendar_sync_error) : undefined,
      lastCalendarSyncAt: r.last_calendar_sync_at ? Number(r.last_calendar_sync_at) : undefined,
      syncBackoffUntil: r.sync_backoff_until ? Number(r.sync_backoff_until) : undefined,
      syncConsecutiveErrors: r.sync_consecutive_errors ? Number(r.sync_consecutive_errors) : 0,
      gmailHistoryId: r.gmail_history_id ? String(r.gmail_history_id) : undefined,
      unreadCount: r.unread_count !== undefined ? Number(r.unread_count) : 0,
      totalCount: r.total_count !== undefined ? Number(r.total_count) : 0
    }
  }

  // ---- Workspaces ----
  listWorkspaces(): Workspace[] {
    const validAccountIds = new Set(
      (this.db.prepare('SELECT id FROM accounts').all() as { id: string }[]).map((r) => r.id)
    )
    const rows = this.db.prepare('SELECT * FROM workspaces ORDER BY shortcut_index ASC, name ASC').all() as Record<string, unknown>[]
    const result: Workspace[] = []
    for (const r of rows) {
      const id = String(r.id)
      const rawIds: string[] = JSON.parse(String(r.account_ids || '[]'))
      if (id !== 'ws-all') {
        const filtered = rawIds.filter((aid) => validAccountIds.has(aid))
        // Prune dead/stale workspaces (e.g. demo workspaces whose accounts were cleared)
        if (filtered.length === 0) {
          this.deleteWorkspace(id)
          continue
        }
        if (filtered.length !== rawIds.length) {
          this.db.prepare('UPDATE workspaces SET account_ids = ? WHERE id = ?').run(JSON.stringify(filtered), id)
        }
        result.push({
          id,
          name: String(r.name),
          accountIds: filtered,
          color: String(r.color),
          shortcutIndex: r.shortcut_index ? Number(r.shortcut_index) : undefined
        })
      } else {
        result.push({
          id,
          name: String(r.name),
          accountIds: [],
          color: String(r.color),
          shortcutIndex: r.shortcut_index ? Number(r.shortcut_index) : undefined
        })
      }
    }
    return result
  }

  upsertWorkspace(w: Workspace): void {
    this.db
      .prepare(`
        INSERT INTO workspaces (id, name, account_ids, color, shortcut_index)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          account_ids = excluded.account_ids,
          color = excluded.color,
          shortcut_index = excluded.shortcut_index
      `)
      .run(w.id, w.name, JSON.stringify(w.accountIds), w.color, w.shortcutIndex ?? null)
  }

  deleteWorkspace(id: string): void {
    this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(id)
  }

  // ---- Folders ----
  listFolders(accountIds?: string[]): Folder[] {
    if (accountIds && accountIds.length > 0) {
      const ph = accountIds.map(() => '?').join(',')
      const rows = this.db
        .prepare(`SELECT * FROM folders WHERE account_id IN (${ph}) ORDER BY is_pinned DESC, sort_order ASC, name ASC`)
        .all(...accountIds) as Record<string, unknown>[]
      return rows.map((r) => this.mapFolder(r))
    }
    const rows = this.db
      .prepare('SELECT * FROM folders ORDER BY is_pinned DESC, sort_order ASC, name ASC')
      .all() as Record<string, unknown>[]
    return rows.map((r) => this.mapFolder(r))
  }

  getFolderById(folderId: string): Folder | null {
    const row = this.db
      .prepare('SELECT * FROM folders WHERE id = ? LIMIT 1')
      .get(folderId) as Record<string, unknown> | undefined
    return row ? this.mapFolder(row) : null
  }

  getFolderByName(accountId: string, folderName: string): Folder | null {
    const row = this.db
      .prepare('SELECT * FROM folders WHERE account_id = ? AND (LOWER(name) = LOWER(?) OR LOWER(path) = LOWER(?)) LIMIT 1')
      .get(accountId, folderName, folderName) as Record<string, unknown> | undefined
    return row ? this.mapFolder(row) : null
  }

  markFolderSynced(folderId: string, syncedAt = Date.now()): void {
    this.db.prepare('UPDATE folders SET last_synced_at = ? WHERE id = ?').run(syncedAt, folderId)
  }

  listFoldersDueForBackfill(accountId: string, staleBeforeMs: number, limit: number): Folder[] {
    const rows = this.db
      .prepare(`
        SELECT * FROM folders
        WHERE account_id = ?
          AND role = 'custom'
          AND COALESCE(is_selectable, 1) = 1
          AND COALESCE(is_hidden, 0) = 0
          AND COALESCE(sync_enabled, 1) = 1
          AND (last_synced_at IS NULL OR last_synced_at < ?)
        ORDER BY (last_synced_at IS NOT NULL) ASC, last_synced_at ASC, total_count DESC, name ASC
        LIMIT ?
      `)
      .all(accountId, staleBeforeMs, limit) as Record<string, unknown>[]
    return rows.map((r) => this.mapFolder(r))
  }

  upsertFolder(f: Folder): void {
    // Guard against in-flight background sync resurrecting a just-deleted folder or reverting a rename
    const guard = this.getFolderGuard(f.accountId, f.remoteId)
    if (guard === 'delete' || guard === 'rename-old') {
      return
    }
    const prev = this.db
      .prepare('SELECT name, role, parent_path FROM folders WHERE id = ?')
      .get(f.id) as { name: string; role: string; parent_path: string | null } | undefined
    // Sync-safe upsert: on conflict, update ONLY remote-owned columns and preserve local UI prefs
    this.db
      .prepare(`
        INSERT INTO folders (
          id, account_id, remote_id, name, path, role, unread_count, total_count,
          parent_path, delimiter, color, icon, is_pinned, is_hidden, mute_badge,
          sort_order, is_selectable, sync_enabled
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          remote_id = excluded.remote_id,
          name = excluded.name,
          path = excluded.path,
          parent_path = excluded.parent_path,
          delimiter = excluded.delimiter,
          role = excluded.role,
          unread_count = excluded.unread_count,
          total_count = excluded.total_count,
          is_selectable = excluded.is_selectable
      `)
      .run(
        f.id,
        f.accountId,
        f.remoteId,
        f.name,
        f.path,
        f.role,
        f.unreadCount,
        f.totalCount,
        f.parentPath ?? null,
        f.delimiter ?? '/',
        f.color ?? null,
        f.icon ?? null,
        f.isPinned ? 1 : 0,
        f.isHidden ? 1 : 0,
        f.muteBadge ? 1 : 0,
        f.sortOrder ?? 0,
        f.isSelectable === false ? 0 : 1,
        f.syncEnabled === false ? 0 : 1
      )
    if (
      !prev ||
      prev.name !== f.name ||
      prev.role !== f.role ||
      (prev.parent_path ?? null) !== (f.parentPath ?? null)
    ) {
      this.markAccountMailChanged(f.accountId)
    }
  }

  updateFolderPrefs(folderId: string, prefs: Omit<FolderPrefsInput, 'folderId'>): Folder | null {
    const existing = this.getFolderById(folderId)
    if (!existing) return null
    const sets: string[] = []
    const params: (string | number | null)[] = []
    if (prefs.color !== undefined) {
      sets.push('color = ?')
      params.push(prefs.color)
    }
    if (prefs.icon !== undefined) {
      sets.push('icon = ?')
      params.push(prefs.icon)
    }
    if (prefs.isPinned !== undefined) {
      sets.push('is_pinned = ?')
      params.push(prefs.isPinned ? 1 : 0)
    }
    if (prefs.isHidden !== undefined) {
      sets.push('is_hidden = ?')
      params.push(prefs.isHidden ? 1 : 0)
    }
    if (prefs.muteBadge !== undefined) {
      sets.push('mute_badge = ?')
      params.push(prefs.muteBadge ? 1 : 0)
    }
    if (prefs.sortOrder !== undefined) {
      sets.push('sort_order = ?')
      params.push(prefs.sortOrder)
    }
    if (prefs.syncEnabled !== undefined) {
      sets.push('sync_enabled = ?')
      params.push(prefs.syncEnabled ? 1 : 0)
    }
    if (sets.length > 0) {
      params.push(folderId)
      this.db.prepare(`UPDATE folders SET ${sets.join(', ')} WHERE id = ?`).run(...params)
      if (prefs.isHidden !== undefined || prefs.sortOrder !== undefined) {
        this.markAccountMailChanged(existing.accountId)
      }
    }
    return this.getFolderById(folderId)
  }

  reorderFolders(accountId: string, orderedFolderIds: string[]): void {
    const stmt = this.db.prepare('UPDATE folders SET sort_order = ? WHERE id = ? AND account_id = ?')
    for (let i = 0; i < orderedFolderIds.length; i++) {
      stmt.run(i + 1, orderedFolderIds[i], accountId)
    }
    if (orderedFolderIds.length > 0) {
      this.markAccountMailChanged(accountId)
    }
  }

  pruneMissingFolders(
    accountId: string,
    liveRemoteIds: string[],
    skipRemoteIds?: Set<string> | string[]
  ): number {
    const liveSet = new Set(liveRemoteIds.map((id) => id.toLowerCase()))
    const skipSet = new Set(
      (skipRemoteIds ? Array.from(skipRemoteIds) : []).map((id) => id.toLowerCase())
    )
    const rows = this.db
      .prepare("SELECT id, remote_id FROM folders WHERE account_id = ? AND role = 'custom'")
      .all(accountId) as { id: string; remote_id: string }[]
    let removed = 0
    const del = this.db.prepare('DELETE FROM folders WHERE id = ?')
    for (const row of rows) {
      const ridLow = row.remote_id.toLowerCase()
      if (liveSet.has(ridLow) || skipSet.has(ridLow)) continue
      if (this.getFolderGuard(accountId, row.remote_id) === 'create') continue
      del.run(row.id)
      removed++
    }
    if (removed > 0) {
      this.markAccountMailChanged(accountId)
    }
    return removed
  }

  findDescendantFolders(folder: Folder): Folder[] {
    const all = this.listFolders([folder.accountId])
    const delim = folder.delimiter || '/'
    const pathPrefix = `${folder.path.toLowerCase()}${delim.toLowerCase()}`
    const backslashPrefix = `${folder.path.toLowerCase()}\\`
    const namePrefix = folder.name ? `${folder.name.toLowerCase()}/` : ''
    const folderPathLow = folder.path.toLowerCase()

    return all.filter((c) => {
      if (c.id === folder.id) return false
      const cPathLow = c.path.toLowerCase()
      const cParentLow = (c.parentPath || '').toLowerCase()
      const cNameLow = c.name.toLowerCase()
      if (cParentLow && cParentLow === folderPathLow) return true
      if (cPathLow.startsWith(pathPrefix) || cPathLow.startsWith(backslashPrefix)) return true
      if (namePrefix && cNameLow.startsWith(namePrefix)) return true
      return false
    })
  }

  getFolderDeletePreview(folderId: string): FolderDeletePreview | null {
    const folder = this.getFolderById(folderId)
    if (!folder) return null
    const account = this.getAccount(folder.accountId)
    if (!account) return null

    const descendants = this.findDescendantFolders(folder)
    const allFolders = [folder, ...descendants]
    const matchNames = new Set<string>()
    for (const f of allFolders) {
      if (f.name) matchNames.add(f.name.toLowerCase())
      if (f.path) matchNames.add(f.path.toLowerCase())
    }

    // Count local threads matching any of these folders
    const threadRows = this.db
      .prepare('SELECT id, folder_name, labels_json FROM threads WHERE account_id = ?')
      .all(folder.accountId) as { id: string; folder_name: string | null; labels_json: string | null }[]
    let localThreadCount = 0
    for (const tr of threadRows) {
      const fn = (tr.folder_name || '').toLowerCase()
      let matched = Boolean(fn && matchNames.has(fn))
      if (!matched && tr.labels_json) {
        try {
          const labels = JSON.parse(tr.labels_json) as string[]
          matched = labels.some((l) => matchNames.has(l.toLowerCase()))
        } catch {
          // ignore
        }
      }
      if (matched) localThreadCount++
    }

    const remoteSum = allFolders.reduce((acc, f) => acc + Math.max(0, f.totalCount || 0), 0)
    const messageCount = Math.max(localThreadCount, remoteSum)

    const affectedRuleNames: string[] = []
    for (const rule of this.listAutopilotRules()) {
      const hits = rule.actions.some(
        (act) => act.type === 'moveToFolder' && act.folderName && matchNames.has(act.folderName.toLowerCase())
      )
      if (hits) affectedRuleNames.push(rule.name)
    }

    const defaultStrategy: FolderDeleteStrategy =
      account.provider === 'gmail' ? 'remove-label' : 'move-messages'

    return {
      folderId: folder.id,
      folderName: folder.name,
      provider: account.provider,
      messageCount,
      childCount: descendants.length,
      affectedRuleNames,
      defaultStrategy
    }
  }

  renameFolderCascade(
    folderId: string,
    newName: string,
    newPath: string,
    newRemoteId?: string,
    childRenames?: {
      folderId: string
      newName: string
      newPath: string
      newRemoteId?: string
      newParentPath?: string | null
    }[]
  ): Folder | null {
    const existing = this.getFolderById(folderId)
    if (!existing) return null

    const delim = existing.delimiter || '/'
    const primaryNewRemoteId = newRemoteId ?? existing.remoteId
    const primaryNewId =
      newRemoteId && newRemoteId !== existing.remoteId ? `${existing.accountId}|${newRemoteId}` : existing.id

    const computeParentPath = (path: string, d: string): string | null => {
      if (d === '\\' && path.startsWith('\\\\')) {
        // Outlook path: \\store\Parent\Child -> parent is \\store\Parent (null if top-level \\store\Folder)
        const parts = path.slice(2).split('\\')
        if (parts.length <= 2) return null
        return '\\\\' + parts.slice(0, -1).join('\\')
      }
      const idx = path.lastIndexOf(d)
      return idx > 0 ? path.slice(0, idx) : null
    }

    const renameEntries: {
      oldId: string
      newId: string
      oldRemoteId: string
      newRemoteId: string
      oldName: string
      newName: string
      oldPath: string
      newPath: string
      newParentPath: string | null
    }[] = [
      {
        oldId: existing.id,
        newId: primaryNewId,
        oldRemoteId: existing.remoteId,
        newRemoteId: primaryNewRemoteId,
        oldName: existing.name,
        newName,
        oldPath: existing.path,
        newPath,
        newParentPath: existing.parentPath !== undefined ? existing.parentPath : computeParentPath(newPath, delim)
      }
    ]

    if (childRenames && childRenames.length > 0) {
      for (const cr of childRenames) {
        const child = this.getFolderById(cr.folderId)
        if (!child) continue
        const cDelim = child.delimiter || delim
        const cNewRemote = cr.newRemoteId ?? child.remoteId
        const cNewId =
          cr.newRemoteId && cr.newRemoteId !== child.remoteId ? `${child.accountId}|${cr.newRemoteId}` : child.id
        renameEntries.push({
          oldId: child.id,
          newId: cNewId,
          oldRemoteId: child.remoteId,
          newRemoteId: cNewRemote,
          oldName: child.name,
          newName: cr.newName,
          oldPath: child.path,
          newPath: cr.newPath,
          newParentPath: cr.newParentPath !== undefined ? cr.newParentPath : computeParentPath(cr.newPath, cDelim)
        })
      }
    } else {
      // Auto-cascade to any descendants if caller did not supply explicit childRenames
      const descendants = this.findDescendantFolders(existing)
      for (const child of descendants) {
        const cDelim = child.delimiter || delim
        let cNewPath = child.path
        if (child.path.toLowerCase().startsWith(`${existing.path.toLowerCase()}${cDelim.toLowerCase()}`)) {
          cNewPath = `${newPath}${child.path.slice(existing.path.length)}`
        }
        let cNewName = child.name
        if (child.name.toLowerCase().startsWith(`${existing.name.toLowerCase()}/`)) {
          cNewName = `${newName}${child.name.slice(existing.name.length)}`
        }
        const remoteMatchesPath = child.remoteId === child.path
        const cNewRemote = remoteMatchesPath ? cNewPath : child.remoteId
        const cNewId = remoteMatchesPath ? `${child.accountId}|${cNewRemote}` : child.id
        renameEntries.push({
          oldId: child.id,
          newId: cNewId,
          oldRemoteId: child.remoteId,
          newRemoteId: cNewRemote,
          oldName: child.name,
          newName: cNewName,
          oldPath: child.path,
          newPath: cNewPath,
          newParentPath: computeParentPath(cNewPath, cDelim)
        })
      }
    }

    const replaceLabelArray = (rawJson: string | null, oldN: string, oldP: string, newN: string): string | null => {
      if (!rawJson) return null
      try {
        const arr = JSON.parse(rawJson) as string[]
        if (!Array.isArray(arr)) return null
        let changed = false
        const oldNLow = oldN.toLowerCase()
        const oldPLow = oldP.toLowerCase()
        const next = arr.map((item) => {
          const low = String(item).toLowerCase()
          if (low === oldNLow || low === oldPLow) {
            changed = true
            return newN
          }
          return item
        })
        return changed ? JSON.stringify(Array.from(new Set(next))) : null
      } catch {
        return null
      }
    }

    this.db.exec('BEGIN')
    try {
      for (const entry of renameEntries) {
        // 1. Update folders row (preserving local UI prefs)
        this.db
          .prepare(
            'UPDATE folders SET id = ?, remote_id = ?, name = ?, path = ?, parent_path = ? WHERE id = ?'
          )
          .run(entry.newId, entry.newRemoteId, entry.newName, entry.newPath, entry.newParentPath, entry.oldId)

        // 2. Update threads.folder_name, threads.labels_json, and thread_labels
        const touchedThreadIds = new Set<string>()
        const folderNameThreadRows = this.db
          .prepare(
            'SELECT id FROM threads WHERE account_id = ? AND (LOWER(folder_name) = LOWER(?) OR LOWER(folder_name) = LOWER(?))'
          )
          .all(existing.accountId, entry.oldName, entry.oldPath) as { id: string }[]
        for (const r of folderNameThreadRows) touchedThreadIds.add(r.id)
        this.db
          .prepare(
            'UPDATE threads SET folder_name = ? WHERE account_id = ? AND (LOWER(folder_name) = LOWER(?) OR LOWER(folder_name) = LOWER(?))'
          )
          .run(entry.newName, existing.accountId, entry.oldName, entry.oldPath)

        const threadLabelRows = this.db
          .prepare('SELECT id, labels_json FROM threads WHERE account_id = ? AND (labels_json LIKE ? OR labels_json LIKE ?)')
          .all(existing.accountId, `%${entry.oldName}%`, `%${entry.oldPath}%`) as {
          id: string
          labels_json: string | null
        }[]
        const updThreadLabels = this.db.prepare('UPDATE threads SET labels_json = ? WHERE id = ?')
        for (const r of threadLabelRows) {
          const next = replaceLabelArray(r.labels_json, entry.oldName, entry.oldPath, entry.newName)
          if (next) {
            updThreadLabels.run(next, r.id)
            touchedThreadIds.add(r.id)
          }
        }
        for (const tid of touchedThreadIds) {
          this.syncThreadLabelsForThread(tid)
        }

        // 3. Update messages.folder_name and messages.labels_json
        this.db
          .prepare(
            'UPDATE messages SET folder_name = ? WHERE account_id = ? AND (LOWER(folder_name) = LOWER(?) OR LOWER(folder_name) = LOWER(?))'
          )
          .run(entry.newName, existing.accountId, entry.oldName, entry.oldPath)

        const msgLabelRows = this.db
          .prepare('SELECT id, labels_json FROM messages WHERE account_id = ? AND (labels_json LIKE ? OR labels_json LIKE ?)')
          .all(existing.accountId, `%${entry.oldName}%`, `%${entry.oldPath}%`) as {
          id: string
          labels_json: string | null
        }[]
        const updMsgLabels = this.db.prepare('UPDATE messages SET labels_json = ? WHERE id = ?')
        for (const r of msgLabelRows) {
          const next = replaceLabelArray(r.labels_json, entry.oldName, entry.oldPath, entry.newName)
          if (next) updMsgLabels.run(next, r.id)
        }

        // 4. Update autopilot_rules.actions_json
        const ruleRows = this.db
          .prepare('SELECT id, actions_json FROM autopilot_rules')
          .all() as { id: string; actions_json: string }[]
        const updRule = this.db.prepare('UPDATE autopilot_rules SET actions_json = ? WHERE id = ?')
        const oldNLow = entry.oldName.toLowerCase()
        const oldPLow = entry.oldPath.toLowerCase()
        for (const rr of ruleRows) {
          try {
            const actions = JSON.parse(rr.actions_json || '[]') as AutopilotAction[]
            let changed = false
            for (const act of actions) {
              if (
                act.type === 'moveToFolder' &&
                act.folderName &&
                (act.folderName.toLowerCase() === oldNLow || act.folderName.toLowerCase() === oldPLow)
              ) {
                act.folderName = entry.newName
                changed = true
              }
            }
            if (changed) {
              updRule.run(JSON.stringify(actions), rr.id)
            }
          } catch {
            // ignore malformed rule json
          }
        }

        // 5. Update habit_suggestions.target_folder
        this.db
          .prepare(
            'UPDATE habit_suggestions SET target_folder = ? WHERE LOWER(target_folder) = LOWER(?) OR LOWER(target_folder) = LOWER(?)'
          )
          .run(entry.newName, entry.oldName, entry.oldPath)

        // 6. Update sender_profiles.moved_folders_json
        const profileRows = this.db
          .prepare("SELECT sender_email, moved_folders_json FROM sender_profiles WHERE moved_folders_json != '{}'")
          .all() as { sender_email: string; moved_folders_json: string }[]
        const updProfile = this.db.prepare('UPDATE sender_profiles SET moved_folders_json = ? WHERE sender_email = ?')
        for (const pr of profileRows) {
          try {
            const map = JSON.parse(pr.moved_folders_json || '{}') as Record<string, number>
            let changed = false
            for (const key of Object.keys(map)) {
              const kLow = key.toLowerCase()
              if (kLow === oldNLow || kLow === oldPLow) {
                const val = Number(map[key] || 0)
                delete map[key]
                map[entry.newName] = (map[entry.newName] || 0) + val
                changed = true
              }
            }
            if (changed) {
              updProfile.run(JSON.stringify(map), pr.sender_email)
            }
          } catch {
            // ignore
          }
        }

        // Mail kept from agents stays kept from them under its new name
        const settings = this.getSettings()
        const hidden = settings.mcp.hiddenFolders || []
        const keptFromAgents = hidden.some((f) => [oldNLow, oldPLow].includes(f.trim().toLowerCase()))
        if (keptFromAgents && !hidden.some((f) => f.trim().toLowerCase() === entry.newName.toLowerCase())) {
          this.saveSettings({ ...settings, mcp: { ...settings.mcp, hiddenFolders: [...hidden, entry.newName] } })
        }

        // 7. Update user_habit_events.folder_name
        this.db
          .prepare(
            'UPDATE user_habit_events SET folder_name = ? WHERE LOWER(folder_name) = LOWER(?) OR LOWER(folder_name) = LOWER(?)'
          )
          .run(entry.newName, entry.oldName, entry.oldPath)
      }

      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }

    return this.getFolderById(primaryNewId)
  }

  deleteFolderCascade(
    folderId: string,
    opts?: {
      strategy?: FolderDeleteStrategy
      moveMessagesToRole?: 'archive' | 'inbox' | 'trash'
      deleteChildren?: boolean
    }
  ): { deletedFolderIds: string[]; disabledRuleNames: string[] } {
    const existing = this.getFolderById(folderId)
    if (!existing) return { deletedFolderIds: [], disabledRuleNames: [] }

    const includeChildren = opts?.deleteChildren !== false
    const targets = includeChildren ? [existing, ...this.findDescendantFolders(existing)] : [existing]
    const deletedFolderIds = targets.map((f) => f.id)
    const matchSet = new Set<string>()
    for (const f of targets) {
      if (f.name) matchSet.add(f.name.toLowerCase())
      if (f.path) matchSet.add(f.path.toLowerCase())
    }

    const strategy: FolderDeleteStrategy = opts?.strategy || 'move-messages'
    const disabledRuleNames: string[] = []
    const now = Date.now()

    const stripDeletedLabels = (rawJson: string | null): string | null => {
      if (!rawJson) return null
      try {
        const arr = JSON.parse(rawJson) as string[]
        if (!Array.isArray(arr)) return null
        const filtered = arr.filter((l) => !matchSet.has(String(l).toLowerCase()))
        return filtered.length !== arr.length ? JSON.stringify(filtered) : null
      } catch {
        return null
      }
    }

    this.db.exec('BEGIN')
    try {
      // 1. Delete folder + child rows
      const ph = deletedFolderIds.map(() => '?').join(',')
      this.db.prepare(`DELETE FROM folders WHERE id IN (${ph})`).run(...deletedFolderIds)

      // 2. Disable affected autopilot rules
      const rules = this.listAutopilotRules()
      const disableRule = this.db.prepare('UPDATE autopilot_rules SET enabled = 0 WHERE id = ?')
      for (const rule of rules) {
        const affects = rule.actions.some(
          (act) => act.type === 'moveToFolder' && act.folderName && matchSet.has(act.folderName.toLowerCase())
        )
        if (affects) {
          if (rule.enabled) {
            disableRule.run(rule.id)
          }
          disabledRuleNames.push(rule.name)
        }
      }

      // 3. Dismiss matching pending habit suggestions
      const pendingSuggestions = this.db
        .prepare("SELECT id, target_folder FROM habit_suggestions WHERE status = 'pending' AND target_folder IS NOT NULL")
        .all() as { id: string; target_folder: string }[]
      const dismissSug = this.db.prepare("UPDATE habit_suggestions SET status = 'dismissed', resolved_at = ? WHERE id = ?")
      for (const sug of pendingSuggestions) {
        if (matchSet.has(sug.target_folder.toLowerCase())) {
          dismissSug.run(now, sug.id)
        }
      }

      // 4. Update/move/delete local threads & messages per strategy
      const accThreads = this.db
        .prepare('SELECT id, folder_role, folder_name, labels_json FROM threads WHERE account_id = ?')
        .all(existing.accountId) as {
        id: string
        folder_role: string
        folder_name: string | null
        labels_json: string | null
      }[]

      const matchingThreadIds: string[] = []
      const labelStrippedThreadIds: string[] = []
      const updThreadLabels = this.db.prepare('UPDATE threads SET labels_json = ? WHERE id = ?')
      const updMsgLabels = this.db.prepare('UPDATE messages SET labels_json = ? WHERE id = ?')

      for (const tr of accThreads) {
        const fnLow = (tr.folder_name || '').toLowerCase()
        const isInDeletedFolder = tr.folder_role === 'custom' && Boolean(fnLow && matchSet.has(fnLow))
        if (isInDeletedFolder) {
          matchingThreadIds.push(tr.id)
        }
        if (strategy !== 'delete-messages') {
          const stripped = stripDeletedLabels(tr.labels_json)
          if (stripped !== null) {
            updThreadLabels.run(stripped, tr.id)
            if (!isInDeletedFolder) labelStrippedThreadIds.push(tr.id)
          }
        }
      }

      if (strategy !== 'delete-messages') {
        const accMsgs = this.db
          .prepare('SELECT id, labels_json FROM messages WHERE account_id = ?')
          .all(existing.accountId) as { id: string; labels_json: string | null }[]
        for (const m of accMsgs) {
          const stripped = stripDeletedLabels(m.labels_json)
          if (stripped !== null) {
            updMsgLabels.run(stripped, m.id)
          }
        }
      }

      if (matchingThreadIds.length > 0) {
        const tPh = matchingThreadIds.map(() => '?').join(',')
        if (strategy === 'delete-messages') {
          const msgs = this.db
            .prepare(`SELECT account_id, remote_id FROM messages WHERE thread_id IN (${tPh})`)
            .all(...matchingThreadIds) as { account_id: string; remote_id: string }[]
          this.recordDeletedRemoteIds(msgs, 90_000)
          this.recordThreadMutation(matchingThreadIds, { deleted: true }, 90_000)
          this.deleteMessageFtsByThreadIds(matchingThreadIds)
          this.db.prepare(`DELETE FROM threads WHERE id IN (${tPh})`).run(...matchingThreadIds)
        } else {
          const destRole: Folder['role'] =
            strategy === 'remove-label' ? 'archive' : opts?.moveMessagesToRole || 'archive'
          const destName = destRole === 'inbox' ? 'Inbox' : destRole === 'trash' ? 'Trash' : 'Archive'
          this.db
            .prepare(`UPDATE threads SET folder_role = ?, folder_name = ? WHERE id IN (${tPh})`)
            .run(destRole, destName, ...matchingThreadIds)
          this.db
            .prepare(`UPDATE messages SET folder_role = ?, folder_name = ? WHERE thread_id IN (${tPh}) AND folder_role = 'custom'`)
            .run(destRole, destName, ...matchingThreadIds)
          for (const tid of matchingThreadIds) {
            this.syncThreadDerivedColumns(tid, { folderRole: destRole, folderName: destName })
          }
          this.recordThreadMutation(matchingThreadIds, { deleted: false, folderRole: destRole, folderName: destName }, 90_000)
        }
      }

      if (strategy !== 'delete-messages') {
        for (const tid of labelStrippedThreadIds) {
          this.syncThreadLabelsForThread(tid)
        }
      }

      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }

    return { deletedFolderIds, disabledRuleNames }
  }

  private mapFolder(r: Record<string, unknown>): Folder {
    const role = r.role as Folder['role']
    return {
      id: String(r.id),
      accountId: String(r.account_id),
      remoteId: String(r.remote_id),
      name: String(r.name),
      path: String(r.path),
      role,
      unreadCount: role === 'sent' ? 0 : Number(r.unread_count || 0),
      totalCount: Number(r.total_count || 0),
      parentPath: r.parent_path !== undefined && r.parent_path !== null ? String(r.parent_path) : null,
      delimiter: r.delimiter ? String(r.delimiter) : '/',
      color: r.color !== undefined && r.color !== null ? String(r.color) : null,
      icon: r.icon !== undefined && r.icon !== null ? String(r.icon) : null,
      isPinned: Boolean(r.is_pinned),
      isHidden: Boolean(r.is_hidden),
      muteBadge: Boolean(r.mute_badge),
      sortOrder: Number(r.sort_order || 0),
      isSelectable: r.is_selectable === undefined || r.is_selectable === null ? true : Boolean(r.is_selectable),
      syncEnabled: r.sync_enabled === undefined || r.sync_enabled === null ? true : Boolean(r.sync_enabled)
    }
  }

  // ---- Threads & Messages ----
  // What IMAP threading needs to know: the stored messages with these Message-IDs, and the threads that started
  // with this subject together with the sender of each of their messages (To and Cc are written by the sender)
  findImapThreadCandidates(accountId: string, messageIds: string[], subjectKey: string): ThreadLookup {
    const byId =
      messageIds.length > 0
        ? (this.db
            .prepare(
              `SELECT message_id_header, thread_id, from_json, folder_role FROM messages
               WHERE account_id = ? AND message_id_header IN (${messageIds.map(() => '?').join(', ')})`
            )
            .all(accountId, ...messageIds) as {
            message_id_header: string
            thread_id: string
            from_json: string
            folder_role: string
          }[])
        : []
    const threads = subjectKey
      ? (this.db
          .prepare(
            `SELECT id, last_message_at FROM threads WHERE account_id = ? AND remote_thread_id = ?
             ORDER BY last_message_at DESC LIMIT 5`
          )
          .all(accountId, subjectKey) as { id: string; last_message_at: number }[])
      : []
    const sendersOf = this.db.prepare('SELECT from_json FROM messages WHERE thread_id = ?')
    const emailOf = (fromJson: string) => (JSON.parse(fromJson || 'null') as { email?: string } | null)?.email || ''
    return {
      stored: byId.map((r) => ({
        messageId: r.message_id_header,
        threadId: r.thread_id,
        from: emailOf(r.from_json),
        inJunk: r.folder_role === 'junk'
      })),
      subjectThreads: threads.map((t) => ({
        id: t.id,
        lastMessageAt: Number(t.last_message_at),
        participants: (sendersOf.all(t.id) as { from_json: string }[]).map((m) => emailOf(m.from_json))
      }))
    }
  }

  upsertMessageAndThread(msg: Message, remoteThreadId: string): void {
    // Prevent an in-flight background sync with a stale snapshot from resurrecting a freshly deleted or moved email
    if (this.isRecentlyDeletedRemote(msg.accountId, msg.remoteId)) {
      return
    }
    const guard = this.getActiveMutation(msg.threadId)
    if (guard && msg.date <= guard.recordedAt) {
      if (guard.deleted) return
      if (guard.folderRole && msg.folderRole !== guard.folderRole) {
        return
      }
      if (guard.isRead !== undefined) {
        msg = { ...msg, isRead: guard.isRead }
      }
      if (guard.isStarred !== undefined) {
        msg = { ...msg, isStarred: guard.isStarred }
      }
    }

    // Every provider stores mail through here, so participants are cleaned once for every view,
    // the phone, AI prompts and the MCP server: no name or address keeps a character that can
    // reorder or hide the text beside it, and an internationalised domain is kept in its xn-- form
    msg = {
      ...msg,
      from: cleanEmailAddress(msg.from),
      to: (msg.to || []).map(cleanEmailAddress),
      cc: (msg.cc || []).map(cleanEmailAddress),
      bcc: (msg.bcc || []).map(cleanEmailAddress)
    }
    const cleanedSnippet = cleanSnippet(msg.snippet || '')
    const cleanedSubject = repairMojibake(msg.subject || '') || '(No subject)'
    this.runInTransaction(() => {
    const threadInsertInfo = this.stmt(`
        INSERT INTO threads (
          id, account_id, remote_thread_id, subject, snippet, last_message_at,
          message_count, is_read, is_starred, has_attachments, category, folder_role,
          folder_name, labels_json, participants_json, latest_from_json, sign_in_code,
          trackers_blocked, scam_warning, unsubscribe_url, unsubscribe_mailto,
          received_at, received_at_all
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          subject = CASE WHEN excluded.last_message_at >= threads.last_message_at THEN excluded.subject ELSE threads.subject END,
          snippet = CASE WHEN excluded.last_message_at >= threads.last_message_at THEN excluded.snippet ELSE threads.snippet END,
          last_message_at = MAX(threads.last_message_at, excluded.last_message_at),
          is_read = CASE WHEN excluded.is_read = 0 THEN 0 ELSE threads.is_read END,
          is_starred = MAX(threads.is_starred, excluded.is_starred),
          has_attachments = MAX(threads.has_attachments, excluded.has_attachments),
          sign_in_code = CASE WHEN excluded.last_message_at >= threads.last_message_at THEN excluded.sign_in_code ELSE threads.sign_in_code END,
          trackers_blocked = MAX(threads.trackers_blocked, excluded.trackers_blocked),
          scam_warning = COALESCE(excluded.scam_warning, threads.scam_warning)
        WHERE (excluded.last_message_at >= threads.last_message_at AND (
            threads.subject IS NOT excluded.subject
            OR threads.snippet IS NOT excluded.snippet
            OR threads.sign_in_code IS NOT excluded.sign_in_code
          ))
          OR excluded.last_message_at > threads.last_message_at
          OR (excluded.is_read = 0 AND threads.is_read IS NOT 0)
          OR excluded.is_starred > threads.is_starred
          OR excluded.has_attachments > threads.has_attachments
          OR excluded.trackers_blocked > threads.trackers_blocked
          OR (excluded.scam_warning IS NOT NULL AND threads.scam_warning IS NOT excluded.scam_warning)
      `).run(
        msg.threadId,
        msg.accountId,
        remoteThreadId,
        cleanedSubject,
        cleanedSnippet,
        msg.date,
        msg.isRead ? 1 : 0,
        msg.isStarred ? 1 : 0,
        msg.hasAttachments ? 1 : 0,
        msg.category,
        msg.folderRole,
        msg.folderName || 'Inbox',
        JSON.stringify(msg.labels || []),
        JSON.stringify([msg.from, ...msg.to].slice(0, 6)),
        JSON.stringify(msg.from),
        msg.signInCode ?? null,
        msg.trackersBlocked || 0,
        msg.scamWarning ?? null,
        msg.unsubscribeUrl ?? null,
        msg.unsubscribeMailto ?? null,
        msg.date,
        msg.date
      )

    if (this.usesSplitBodies()) {
      this.stmt(`
          INSERT INTO messages (
            id, account_id, thread_id, remote_id, message_id_header,
            from_json, to_json, cc_json, bcc_json, subject, snippet,
            date, is_read, is_starred, is_draft, is_sent,
            folder_role, folder_name, labels_json, category, has_attachments,
            sign_in_code, trackers_blocked, scam_warning, unsubscribe_url,
            unsubscribe_mailto, sender_verified
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            date = excluded.date,
            snippet = excluded.snippet,
            is_read = excluded.is_read,
            is_starred = excluded.is_starred,
            is_sent = excluded.is_sent,
            has_attachments = excluded.has_attachments,
            folder_role = excluded.folder_role,
            folder_name = excluded.folder_name,
            labels_json = excluded.labels_json
          WHERE messages.date IS NOT excluded.date
            OR messages.snippet IS NOT excluded.snippet
            OR messages.is_read IS NOT excluded.is_read
            OR messages.is_starred IS NOT excluded.is_starred
            OR messages.is_sent IS NOT excluded.is_sent
            OR messages.has_attachments IS NOT excluded.has_attachments
            OR messages.folder_role IS NOT excluded.folder_role
            OR messages.folder_name IS NOT excluded.folder_name
            OR messages.labels_json IS NOT excluded.labels_json
        `).run(
        msg.id,
        msg.accountId,
        msg.threadId,
        msg.remoteId,
        msg.messageIdHeader ?? null,
        JSON.stringify(msg.from),
        JSON.stringify(msg.to || []),
        JSON.stringify(msg.cc || []),
        JSON.stringify(msg.bcc || []),
        cleanedSubject,
        cleanedSnippet,
        msg.date,
        msg.isRead ? 1 : 0,
        msg.isStarred ? 1 : 0,
        msg.isDraft ? 1 : 0,
        msg.isSent ? 1 : 0,
        msg.folderRole,
        msg.folderName || 'Inbox',
        JSON.stringify(msg.labels || []),
        msg.category,
        msg.hasAttachments ? 1 : 0,
        msg.signInCode ?? null,
        msg.trackersBlocked || 0,
        msg.scamWarning ?? null,
        msg.unsubscribeUrl ?? null,
        msg.unsubscribeMailto ?? null,
        storedVerdict(msg.senderVerified)
      )

      this.stmt(`
          INSERT INTO message_bodies (message_id, calendar_invite_json, body_text, body_html)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(message_id) DO NOTHING
        `).run(
        msg.id,
        msg.calendarInvite ? JSON.stringify(msg.calendarInvite) : null,
        msg.bodyText || '',
        msg.bodyHtml || ''
      )
    } else {
      this.stmt(`
          INSERT INTO messages (
            id, account_id, thread_id, remote_id, message_id_header,
            from_json, to_json, cc_json, bcc_json, subject, snippet,
            body_text, body_html, date, is_read, is_starred, is_draft, is_sent,
            folder_role, folder_name, labels_json, category, has_attachments,
            sign_in_code, trackers_blocked, scam_warning, unsubscribe_url,
            unsubscribe_mailto, calendar_invite_json, sender_verified
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            date = excluded.date,
            snippet = excluded.snippet,
            is_read = excluded.is_read,
            is_starred = excluded.is_starred,
            is_sent = excluded.is_sent,
            has_attachments = excluded.has_attachments,
            folder_role = excluded.folder_role,
            folder_name = excluded.folder_name,
            labels_json = excluded.labels_json
          WHERE messages.date IS NOT excluded.date
            OR messages.snippet IS NOT excluded.snippet
            OR messages.is_read IS NOT excluded.is_read
            OR messages.is_starred IS NOT excluded.is_starred
            OR messages.is_sent IS NOT excluded.is_sent
            OR messages.has_attachments IS NOT excluded.has_attachments
            OR messages.folder_role IS NOT excluded.folder_role
            OR messages.folder_name IS NOT excluded.folder_name
            OR messages.labels_json IS NOT excluded.labels_json
        `).run(
        msg.id,
        msg.accountId,
        msg.threadId,
        msg.remoteId,
        msg.messageIdHeader ?? null,
        JSON.stringify(msg.from),
        JSON.stringify(msg.to || []),
        JSON.stringify(msg.cc || []),
        JSON.stringify(msg.bcc || []),
        cleanedSubject,
        cleanedSnippet,
        msg.bodyText || '',
        msg.bodyHtml || '',
        msg.date,
        msg.isRead ? 1 : 0,
        msg.isStarred ? 1 : 0,
        msg.isDraft ? 1 : 0,
        msg.isSent ? 1 : 0,
        msg.folderRole,
        msg.folderName || 'Inbox',
        JSON.stringify(msg.labels || []),
        msg.category,
        msg.hasAttachments ? 1 : 0,
        msg.signInCode ?? null,
        msg.trackersBlocked || 0,
        msg.scamWarning ?? null,
        msg.unsubscribeUrl ?? null,
        msg.unsubscribeMailto ?? null,
        msg.calendarInvite ? JSON.stringify(msg.calendarInvite) : null,
        storedVerdict(msg.senderVerified)
      )
    }

    if (msg.attachments && msg.attachments.length > 0) {
      const insertAtt = this.stmt(`
          INSERT INTO attachments (id, message_id, filename, mime_type, size, content_id, is_inline, local_path, remote_attachment_id, file_ext)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO NOTHING
        `)
      for (const att of msg.attachments) {
        insertAtt.run(
          att.id,
          msg.id,
          att.filename,
          att.mimeType,
          att.size,
          att.contentId ?? null,
          att.isInline ? 1 : 0,
          att.localPath ?? null,
          att.remoteAttachmentId ?? null,
          extractFileExt(att.filename)
        )
      }
    }

    // Update FTS index (O(1) via messages_fts_rowids). Skip redundant delete+reinsert on conflict re-syncs
    // when messages_fts_rowids already has the message and its indexed text columns are unchanged.
    const nextSubject = msg.subject || ''
    const senderStr = `${msg.from.name} ${msg.from.email}`
    const recipStr = [...msg.to, ...msg.cc].map((r) => `${r.name} ${r.email}`).join(' ')
    const nextBodyText = msg.bodyText || ''
    let needsFtsUpsert = true
    if (!msg.isDraft) {
      const ftsRow = this.stmt('SELECT fts_rowid FROM messages_fts_rowids WHERE message_id = ?').get(msg.id) as
        | { fts_rowid: number | bigint }
        | undefined
      if (ftsRow) {
        const existingFts = this.stmt(
          'SELECT thread_id, subject, sender, recipients, body_text FROM messages_fts WHERE rowid = ?'
        ).get(ftsRow.fts_rowid) as
          | { thread_id: string; subject: string; sender: string; recipients: string; body_text: string }
          | undefined
        if (
          existingFts &&
          existingFts.thread_id === msg.threadId &&
          existingFts.subject === nextSubject &&
          existingFts.sender === senderStr &&
          existingFts.recipients === recipStr &&
          existingFts.body_text === nextBodyText
        ) {
          needsFtsUpsert = false
        }
      }
    }
    if (needsFtsUpsert) {
      this.upsertMessageFts(msg.id, msg.threadId, msg.accountId, nextSubject, senderStr, recipStr, nextBodyText)
    }

    // Continuously enrich local contact autocomplete index from newly synced messages
    try {
      const ownAccount = this.getAccount(msg.accountId)
      const ownEmail = (ownAccount?.email || '').trim().toLowerCase()
      // Only mail the server filed in Sent counts as written by the user, and each recipient counts once per message
      if (msg.isSent && msg.folderRole === 'sent') {
        const seen = new Set([ownEmail])
        for (const r of [...(msg.to || []), ...(msg.cc || []), ...(msg.bcc || [])]) {
          const email = (r.email || '').trim().toLowerCase()
          if (email && !seen.has(email)) {
            seen.add(email)
            this.upsertContact(r.email, r.name, 'sent', msg.date, 'mail', msg.accountId)
          }
        }
      } else if (
        !msg.isSent &&
        msg.folderRole !== 'junk' &&
        msg.folderRole !== 'trash' &&
        msg.from?.email &&
        msg.from.email.trim().toLowerCase() !== ownEmail
      ) {
        this.upsertContact(msg.from.email, msg.from.name, 'received', msg.date, 'mail', msg.accountId)
      }
    } catch {
      // Non-fatal contact enrichment
    }

    // Single-pass thread rollup (message count, waiting_since, latest_from, effective folder, labels,
    // unsubscribe, and denormalized sort/flag columns).
    const rollup = this.computeThreadRollup(msg.threadId, msg.folderRole, msg.folderName || 'Inbox')
    if (rollup) {
      const nextFrom = rollup.lastFrom || JSON.stringify(msg.from)
      const nextLabelsJson = JSON.stringify(rollup.mergedLabels)
      const hasDraftInt = rollup.hasDraft ? 1 : 0
      const hasSentInt = rollup.hasSent ? 1 : 0
      const rollupUpdateInfo = this.stmt(`
          UPDATE threads
          SET message_count = ?, last_message_at = COALESCE(?, last_message_at),
              waiting_since = ?, latest_from_json = ?, folder_role = ?,
              folder_name = ?, labels_json = ?, unsubscribe_url = ?, unsubscribe_mailto = ?,
              received_at = ?, received_at_all = ?, sent_at = ?, draft_at = ?,
              latest_external_from_json = ?, has_draft = ?, has_sent = ?
          WHERE id = ?
            AND (
              message_count IS NOT ?
              OR last_message_at IS NOT COALESCE(?, last_message_at)
              OR waiting_since IS NOT ?
              OR latest_from_json IS NOT ?
              OR folder_role IS NOT ?
              OR folder_name IS NOT ?
              OR labels_json IS NOT ?
              OR unsubscribe_url IS NOT ?
              OR unsubscribe_mailto IS NOT ?
              OR received_at IS NOT ?
              OR received_at_all IS NOT ?
              OR sent_at IS NOT ?
              OR draft_at IS NOT ?
              OR latest_external_from_json IS NOT ?
              OR has_draft IS NOT ?
              OR has_sent IS NOT ?
            )
        `).run(
        rollup.cnt,
        rollup.lastDate,
        rollup.waitingSince,
        nextFrom,
        rollup.effectiveRole,
        rollup.effectiveName,
        nextLabelsJson,
        rollup.unsubscribeUrl,
        rollup.unsubscribeMailto,
        rollup.receivedAt,
        rollup.receivedAtAll,
        rollup.sentAt,
        rollup.draftAt,
        rollup.latestExternalFrom,
        hasDraftInt,
        hasSentInt,
        msg.threadId,
        rollup.cnt,
        rollup.lastDate,
        rollup.waitingSince,
        nextFrom,
        rollup.effectiveRole,
        rollup.effectiveName,
        nextLabelsJson,
        rollup.unsubscribeUrl,
        rollup.unsubscribeMailto,
        rollup.receivedAt,
        rollup.receivedAtAll,
        rollup.sentAt,
        rollup.draftAt,
        rollup.latestExternalFrom,
        hasDraftInt,
        hasSentInt
      )
      if (Number(threadInsertInfo.changes) > 0 || Number(rollupUpdateInfo.changes) > 0) {
        this.syncThreadLabels(msg.threadId, rollup.receivedAtAll, rollup.effectiveName, rollup.mergedLabels)
      }
    }

    const capture = this.syncThreadCaptures.get(msg.accountId)
    if (capture) {
      capture.add(msg.threadId)
    }
    const progress = this.syncMessageProgress.get(msg.accountId)
    if (progress) {
      progress.count += 1
      progress.onProgress(progress.count)
    }
    this.markAccountMailChanged(msg.accountId)
    })
  }

  private findStaleFolderMessages(
    accountId: string,
    folderRole: Folder['role'],
    liveRemoteIds: string[],
    minDateMs?: number
  ): { id: string; thread_id: string; remote_id: string }[] {
    const liveSet = new Set(liveRemoteIds)
    const rows = (
      minDateMs !== undefined
        ? this.db
            .prepare(
              'SELECT id, thread_id, remote_id FROM messages WHERE account_id = ? AND folder_role = ? AND date >= ?'
            )
            .all(accountId, folderRole, minDateMs)
        : this.db
            .prepare('SELECT id, thread_id, remote_id FROM messages WHERE account_id = ? AND folder_role = ?')
            .all(accountId, folderRole)
    ) as { id: string; thread_id: string; remote_id: string }[]

    return rows.filter((r) => {
      if (liveSet.has(r.remote_id)) return false
      // Never wipe unsynced local-only drafts or mail retained from a previous incoming server
      if (r.remote_id.startsWith('local-draft-') || r.remote_id.startsWith('prior-')) return false
      // Don't strip out a message that was just moved into this folder locally before remote sync completes
      const guard = this.getActiveMutation(r.thread_id)
      if (guard && guard.folderRole === folderRole) return false
      return true
    })
  }

  private deleteReconcileStaleBatch(
    accountId: string,
    batch: { id: string; thread_id: string }[]
  ): void {
    const affectedThreads = new Set<string>()
    this.runInTransaction(() => {
      const delMsg = this.stmt('DELETE FROM messages WHERE id = ?')
      this.deleteMessageFtsByMessageIds(batch.map((s) => s.id))
      for (const s of batch) {
        delMsg.run(s.id)
        affectedThreads.add(s.thread_id)
      }
      this.markAccountMailChanged(accountId)
      for (const threadId of affectedThreads) {
        this.recomputeThreadFromMessages(threadId)
      }
    })
  }

  /**
   * Reconcile local messages in (accountId, folderRole) against the server's live remote IDs.
   * Removes local copies that were deleted or moved out of this folder in another client (e.g. Outlook/Gmail)
   * and recomputes or removes affected threads.
   */
  reconcileFolderMessages(
    accountId: string,
    folderRole: Folder['role'],
    liveRemoteIds: string[],
    minDateMs?: number
  ): number {
    const stale = this.findStaleFolderMessages(accountId, folderRole, liveRemoteIds, minDateMs)
    if (stale.length === 0) return 0
    this.deleteReconcileStaleBatch(accountId, stale)
    return stale.length
  }

  /**
   * Async chunked counterpart to `reconcileFolderMessages`: deletes small sets (<=200 messages) in
   * one transaction and chunks larger deletions into ~20 ms batches with off-main-thread WAL
   * PASSIVE checkpoints. Every committed chunk recomputes its affected threads atomically so
   * stopping halfway leaves all threads consistent for the next sync.
   */
  async reconcileFolderMessagesChunked(
    accountId: string,
    folderRole: Folder['role'],
    liveRemoteIds: string[],
    minDateMs?: number,
    opts?: {
      chunkThreshold?: number
      batchSize?: number
      targetChunkMs?: number
      walCheckpointThresholdBytes?: number
      shouldStopAfterChunk?: (chunkIndex: number) => boolean
    }
  ): Promise<number> {
    const stale = this.findStaleFolderMessages(accountId, folderRole, liveRemoteIds, minDateMs)
    if (stale.length === 0) return 0

    const threshold = opts?.chunkThreshold ?? RECONCILE_CHUNK_THRESHOLD
    if (stale.length <= threshold) {
      this.deleteReconcileStaleBatch(accountId, stale)
      return stale.length
    }

    const targetMs = opts?.targetChunkMs ?? DEFAULT_CHUNK_TARGET_MS
    let batchSize = Math.max(20, opts?.batchSize ?? 150)
    let removed = 0
    let chunks = 0

    await this.withChunkedWalCheckpoint(
      { walCheckpointThresholdBytes: opts?.walCheckpointThresholdBytes },
      async (ctx) => {
        for (let offset = 0; offset < stale.length && !ctx.isClosed(); ) {
          const slice = stale.slice(offset, offset + batchSize)
          const t0 = performance.now()
          this.deleteReconcileStaleBatch(accountId, slice)
          const elapsed = performance.now() - t0
          offset += slice.length
          removed += slice.length
          chunks += 1

          if (opts?.shouldStopAfterChunk?.(chunks)) {
            break
          }

          if (!opts?.batchSize) {
            batchSize = adjustChunkBatchSize(batchSize, elapsed, targetMs, 40, 300)
          }
          if (offset < stale.length) {
            await ctx.yieldToLoop()
            await ctx.maybeCheckpoint()
          }
        }
      }
    )

    return removed
  }

  private hasAttachmentFileExtCol?: boolean

  private hasAttachmentFileExtColumn(): boolean {
    if (this.hasAttachmentFileExtCol !== undefined) return this.hasAttachmentFileExtCol
    try {
      const cols = this.db.prepare('PRAGMA table_info(attachments)').all() as { name: string }[]
      this.hasAttachmentFileExtCol = cols.some((c) => c.name === 'file_ext')
    } catch {
      this.hasAttachmentFileExtCol = false
    }
    return this.hasAttachmentFileExtCol
  }

  /**
   * Resolves an optional account-ID filter for queries against `threads`:
   * - Single account: keeps indexed `t.account_id = ?` for fast solo views, or unary `+t.account_id = ?`
   *   when the caller has a better way in than the account index (`offAccountIndex`).
   * - Multi-account covering every stored account: omits the clause completely.
   * - Multi-account subset: emits unary `+t.account_id IN (...)` so SQLite avoids choosing
   *   `idx_threads_account_folder_date(account_id, ...)` followed by a full TEMP B-TREE sort.
   */
  private appendThreadAccountFilter(
    where: string[],
    params: (string | number)[],
    accountIds?: string[],
    offAccountIndex = false
  ): string[] | null {
    if (!accountIds || accountIds.length === 0) return null
    const uniqueIds = Array.from(new Set(accountIds))
    if (uniqueIds.length === 1) {
      where.push(`${offAccountIndex ? '+' : ''}t.account_id = ?`)
      params.push(uniqueIds[0])
      return uniqueIds
    }
    const allAccountRows = this.stmt('SELECT id FROM accounts').all() as { id: string }[]
    const selected = new Set(uniqueIds)
    if (allAccountRows.length > 0 && allAccountRows.every((a) => selected.has(a.id))) {
      return null
    }
    where.push(`+t.account_id IN (${uniqueIds.map(() => '?').join(',')})`)
    params.push(...uniqueIds)
    return uniqueIds
  }

  listThreads(opts: {
    accountIds?: string[]
    mailbox: MailboxId
    category?: 'all' | 'people' | 'updates'
    folderName?: string
    limit?: number
    offset?: number
  }): ThreadSummary[] {
    if (!this.usesDenormalizedThreads()) {
      return this.listThreadsLegacy(opts)
    }

    const limit = opts.limit ?? 200
    const offset = opts.offset ?? 0

    // Custom / label folder view: driven from WITHOUT ROWID thread_labels(label, received_at_all, thread_id)
    if (opts.folderName) {
      const lowerFolder = opts.folderName.toLowerCase()
      const isTrashOrJunkFolder =
        lowerFolder === 'trash' ||
        lowerFolder === 'deleted items' ||
        lowerFolder === 'junk' ||
        lowerFolder === 'junk email' ||
        lowerFolder === 'spam'
      const where: string[] = ['tl.label = ?']
      const params: (string | number)[] = [lowerFolder]
      this.appendThreadAccountFilter(where, params, opts.accountIds, true)
      if (!isTrashOrJunkFolder) {
        where.push("t.folder_role NOT IN ('trash', 'junk')")
      }
      const sql = `
        SELECT
          t.*,
          a.color AS account_color,
          a.icon AS account_icon,
          a.email AS account_email,
          tl.received_at_all AS received_date
        FROM thread_labels tl
        CROSS JOIN threads t ON t.id = tl.thread_id
        JOIN accounts a ON a.id = t.account_id
        WHERE ${where.join(' AND ')}
        ORDER BY tl.received_at_all DESC
        LIMIT ? OFFSET ?
      `
      params.push(limit, offset)
      const rows = this.stmt(sql).all(...params) as Record<string, unknown>[]
      return rows.map((r) => {
        const base = this.mapThreadSummary(r)
        return {
          ...base,
          lastMessageAt: Number(r.received_date ?? base.lastMessageAt)
        }
      })
    }

    // Sent view: driven from partial index idx_threads_sent_at(sent_at DESC, account_id) WHERE sent_at IS NOT NULL
    if (opts.mailbox === 'sent') {
      const where: string[] = ['t.sent_at IS NOT NULL']
      const params: (string | number)[] = []
      this.appendThreadAccountFilter(where, params, opts.accountIds, true)
      const sql = `
        WITH ranked AS (
          SELECT
            t.id AS thread_id,
            t.sent_at AS sent_date
          FROM threads t
          WHERE ${where.join(' AND ')}
          ORDER BY t.sent_at DESC
          LIMIT ? OFFSET ?
        )
        SELECT
          t.*,
          a.color AS account_color,
          a.icon AS account_icon,
          a.email AS account_email,
          COALESCE(sm.snippet, t.snippet) AS sent_snippet,
          r.sent_date,
          sm.to_json AS sent_to_json,
          sm.from_json AS sent_from_json
        FROM ranked r
        JOIN threads t ON t.id = r.thread_id
        JOIN accounts a ON a.id = t.account_id
        LEFT JOIN messages sm ON sm.id = (
          SELECT m2.id
          FROM messages m2
          WHERE m2.thread_id = t.id AND m2.is_sent = 1
          ORDER BY m2.date DESC
          LIMIT 1
        )
        ORDER BY r.sent_date DESC
      `
      params.push(limit, offset)
      const rows = this.stmt(sql).all(...params) as Record<string, unknown>[]
      return rows.map((r) => {
        const base = this.mapThreadSummary(r)
        const sentTo = r.sent_to_json ? (JSON.parse(String(r.sent_to_json)) as EmailAddress[]) : []
        const sentFrom = r.sent_from_json ? (JSON.parse(String(r.sent_from_json)) as EmailAddress) : base.latestFrom
        return {
          ...base,
          isRead: true,
          hasDraft: false,
          latestExternalFrom: undefined,
          lastMessageAt: Number(r.sent_date ?? base.lastMessageAt),
          snippet: cleanSnippet(String(r.sent_snippet ?? base.snippet)),
          participants: sentTo.length > 0 ? sentTo : base.participants,
          latestFrom: sentFrom
        }
      })
    }

    // Drafts view: driven from partial index idx_threads_draft_at(draft_at DESC, account_id) WHERE draft_at IS NOT NULL
    if (opts.mailbox === 'drafts') {
      const where: string[] = ['t.draft_at IS NOT NULL']
      const params: (string | number)[] = []
      this.appendThreadAccountFilter(where, params, opts.accountIds, true)
      const sql = `
        WITH ranked AS (
          SELECT
            t.id AS thread_id,
            t.draft_at AS draft_date
          FROM threads t
          WHERE ${where.join(' AND ')}
          ORDER BY t.draft_at DESC
          LIMIT ? OFFSET ?
        )
        SELECT
          t.*,
          a.color AS account_color,
          a.icon AS account_icon,
          a.email AS account_email,
          COALESCE(dm.snippet, t.snippet) AS draft_snippet,
          r.draft_date,
          dm.to_json AS draft_to_json,
          dm.from_json AS draft_from_json
        FROM ranked r
        JOIN threads t ON t.id = r.thread_id
        JOIN accounts a ON a.id = t.account_id
        LEFT JOIN messages dm ON dm.id = (
          SELECT m2.id
          FROM messages m2
          WHERE m2.thread_id = t.id AND m2.is_draft = 1 AND m2.folder_role NOT IN ('trash', 'junk')
          ORDER BY m2.date DESC
          LIMIT 1
        )
        ORDER BY r.draft_date DESC
      `
      params.push(limit, offset)
      const rows = this.stmt(sql).all(...params) as Record<string, unknown>[]
      return rows.map((r) => {
        const base = this.mapThreadSummary(r)
        const draftTo = r.draft_to_json ? (JSON.parse(String(r.draft_to_json)) as EmailAddress[]) : []
        const draftFrom = r.draft_from_json ? (JSON.parse(String(r.draft_from_json)) as EmailAddress) : base.latestFrom
        return {
          ...base,
          isRead: true,
          hasDraft: true,
          latestExternalFrom: undefined,
          lastMessageAt: Number(r.draft_date ?? base.lastMessageAt),
          snippet: cleanSnippet(String(r.draft_snippet ?? base.snippet)),
          participants: draftTo.length > 0 ? draftTo : base.participants,
          latestFrom: draftFrom
        }
      })
    }

    // Waiting view: ordered by last_message_at DESC via idx_threads_date; latest_external_from_json & has_draft live on threads
    if (opts.mailbox === 'waiting') {
      const where: string[] = []
      const params: (string | number)[] = []
      this.appendThreadAccountFilter(where, params, opts.accountIds)
      where.push("t.waiting_since IS NOT NULL AND t.folder_role NOT IN ('drafts', 'trash', 'junk')")
      const sql = `
        SELECT
          t.*,
          a.color AS account_color,
          a.icon AS account_icon,
          a.email AS account_email
        FROM threads t
        JOIN accounts a ON a.id = t.account_id
        WHERE ${where.join(' AND ')}
        ORDER BY t.last_message_at DESC
        LIMIT ? OFFSET ?
      `
      params.push(limit, offset)
      const rows = this.stmt(sql).all(...params) as Record<string, unknown>[]
      return rows.map((r) => this.mapThreadSummary(r))
    }

    // Received-date views: Inbox, Archive, Trash, Junk, Starred, Snoozed, Subscriptions, All
    const where: string[] = []
    const params: (string | number)[] = []
    // Solo Inbox and Archive use idx_threads_account_folder_received(account_id, folder_role, received_at DESC);
    // all other views walk their dedicated partial/date-ordered index with account_id filtered inside the index.
    const useAccountIndexForSolo = opts.mailbox === 'inbox' || opts.mailbox === 'archive'
    this.appendThreadAccountFilter(where, params, opts.accountIds, !useAccountIndexForSolo)

    let orderCol: 'received_at' | 'received_at_all' = 'received_at'
    switch (opts.mailbox) {
      case 'inbox':
        where.push("t.folder_role = 'inbox' AND (t.snoozed_until IS NULL OR t.snoozed_until <= ?)")
        params.push(Date.now())
        if (opts.category && opts.category !== 'all') {
          where.push('t.category = ?')
          params.push(opts.category)
        }
        break
      case 'starred':
        where.push("t.is_starred = 1 AND t.folder_role NOT IN ('trash', 'junk')")
        break
      case 'snoozed':
        where.push("t.snoozed_until IS NOT NULL AND t.snoozed_until > ? AND t.folder_role NOT IN ('trash', 'junk')")
        params.push(Date.now())
        break
      case 'archive':
        where.push("t.folder_role = 'archive'")
        break
      case 'junk':
        where.push("t.folder_role = 'junk'")
        orderCol = 'received_at_all'
        break
      case 'trash':
        where.push("t.folder_role = 'trash'")
        orderCol = 'received_at_all'
        break
      case 'subscriptions':
        where.push("(t.unsubscribe_url IS NOT NULL OR t.unsubscribe_mailto IS NOT NULL) AND t.folder_role NOT IN ('trash', 'junk')")
        break
      default:
        where.push("t.folder_role NOT IN ('trash', 'junk')")
        break
    }

    const sql = `
      SELECT
        t.*,
        a.color AS account_color,
        a.icon AS account_icon,
        a.email AS account_email
      FROM threads t
      JOIN accounts a ON a.id = t.account_id
      WHERE ${where.join(' AND ')}
      ORDER BY t.${orderCol} DESC
      LIMIT ? OFFSET ?
    `
    params.push(limit, offset)
    const rows = this.stmt(sql).all(...params) as Record<string, unknown>[]
    return rows.map((r) => {
      const base = this.mapThreadSummary(r)
      return {
        ...base,
        lastMessageAt: Number(r[orderCol] ?? base.lastMessageAt)
      }
    })
  }

  /** Fallback for read-only connections opened against an unmigrated database without denormalized thread columns. */
  private listThreadsLegacy(opts: {
    accountIds?: string[]
    mailbox: MailboxId
    category?: 'all' | 'people' | 'updates'
    folderName?: string
    limit?: number
    offset?: number
  }): ThreadSummary[] {
    const where: string[] = []
    const params: (string | number)[] = []

    this.appendThreadAccountFilter(where, params, opts.accountIds)

    if (opts.folderName) {
      const lowerFolder = opts.folderName.toLowerCase()
      const isTrashOrJunkFolder =
        lowerFolder === 'trash' ||
        lowerFolder === 'deleted items' ||
        lowerFolder === 'junk' ||
        lowerFolder === 'junk email' ||
        lowerFolder === 'spam'
      where.push(
        isTrashOrJunkFolder
          ? '(t.folder_name = ? OR t.labels_json LIKE ?)'
          : "((t.folder_name = ? OR t.labels_json LIKE ?) AND t.folder_role NOT IN ('trash', 'junk'))"
      )
      params.push(opts.folderName, `%"${opts.folderName}"%`)
    } else {
      switch (opts.mailbox) {
        case 'inbox':
          where.push("t.folder_role = 'inbox' AND (t.snoozed_until IS NULL OR t.snoozed_until <= ?)")
          params.push(Date.now())
          if (opts.category && opts.category !== 'all') {
            where.push('t.category = ?')
            params.push(opts.category)
          }
          break
        case 'starred':
          where.push("t.is_starred = 1 AND t.folder_role NOT IN ('trash', 'junk')")
          break
        case 'snoozed':
          where.push("t.snoozed_until IS NOT NULL AND t.snoozed_until > ? AND t.folder_role NOT IN ('trash', 'junk')")
          params.push(Date.now())
          break
        case 'waiting':
          where.push("t.waiting_since IS NOT NULL AND t.folder_role NOT IN ('drafts', 'trash', 'junk')")
          break
        case 'drafts':
          where.push(
            "((t.folder_role = 'drafts' OR EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND m.is_draft = 1 AND m.folder_role NOT IN ('trash', 'junk'))) AND t.folder_role NOT IN ('trash', 'junk'))"
          )
          break
        case 'sent':
          where.push(
            "(t.folder_role = 'sent' OR EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND m.is_sent = 1 AND m.folder_role NOT IN ('trash', 'junk')))"
          )
          break
        case 'archive':
          where.push("t.folder_role = 'archive'")
          break
        case 'junk':
          where.push("t.folder_role = 'junk'")
          break
        case 'trash':
          where.push("t.folder_role = 'trash'")
          break
        case 'subscriptions':
          where.push("(t.unsubscribe_url IS NOT NULL OR t.unsubscribe_mailto IS NOT NULL) AND t.folder_role NOT IN ('trash', 'junk')")
          break
        default:
          where.push("t.folder_role NOT IN ('trash', 'junk')")
          break
      }
    }

    const isSentView = !opts.folderName && opts.mailbox === 'sent'

    if (isSentView) {
      const sql = `
        WITH ranked AS (
          SELECT
            t.id AS thread_id,
            COALESCE(
              (
                SELECT m2.date
                FROM messages m2
                WHERE m2.thread_id = t.id AND m2.is_sent = 1
                ORDER BY m2.date DESC
                LIMIT 1
              ),
              t.last_message_at
            ) AS sent_date
          FROM threads t
          ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
          ORDER BY sent_date DESC
          LIMIT ? OFFSET ?
        )
        SELECT
          t.*,
          a.color AS account_color,
          a.icon AS account_icon,
          a.email AS account_email,
          COALESCE(sm.snippet, t.snippet) AS sent_snippet,
          r.sent_date,
          sm.to_json AS sent_to_json,
          sm.from_json AS sent_from_json
        FROM ranked r
        JOIN threads t ON t.id = r.thread_id
        JOIN accounts a ON a.id = t.account_id
        LEFT JOIN messages sm ON sm.id = (
          SELECT m2.id
          FROM messages m2
          WHERE m2.thread_id = t.id AND m2.is_sent = 1
          ORDER BY m2.date DESC
          LIMIT 1
        )
        ORDER BY r.sent_date DESC
      `
      params.push(opts.limit ?? 200, opts.offset ?? 0)
      const rows = this.stmt(sql).all(...params) as Record<string, unknown>[]
      return rows.map((r) => {
        const base = this.mapThreadSummary(r)
        const sentTo = r.sent_to_json ? (JSON.parse(String(r.sent_to_json)) as EmailAddress[]) : []
        const sentFrom = r.sent_from_json ? (JSON.parse(String(r.sent_from_json)) as EmailAddress) : base.latestFrom
        return {
          ...base,
          isRead: true,
          hasDraft: false,
          latestExternalFrom: undefined,
          lastMessageAt: Number(r.sent_date ?? base.lastMessageAt),
          snippet: cleanSnippet(String(r.sent_snippet ?? base.snippet)),
          participants: sentTo.length > 0 ? sentTo : base.participants,
          latestFrom: sentFrom
        }
      })
    }

    const isDraftsView = !opts.folderName && opts.mailbox === 'drafts'

    if (isDraftsView) {
      const sql = `
        WITH ranked AS (
          SELECT
            t.id AS thread_id,
            COALESCE(
              (
                SELECT m2.date
                FROM messages m2
                WHERE m2.thread_id = t.id AND m2.is_draft = 1 AND m2.folder_role NOT IN ('trash', 'junk')
                ORDER BY m2.date DESC
                LIMIT 1
              ),
              t.last_message_at
            ) AS draft_date
          FROM threads t
          ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
          ORDER BY draft_date DESC
          LIMIT ? OFFSET ?
        )
        SELECT
          t.*,
          a.color AS account_color,
          a.icon AS account_icon,
          a.email AS account_email,
          COALESCE(dm.snippet, t.snippet) AS draft_snippet,
          r.draft_date,
          dm.to_json AS draft_to_json,
          dm.from_json AS draft_from_json
        FROM ranked r
        JOIN threads t ON t.id = r.thread_id
        JOIN accounts a ON a.id = t.account_id
        LEFT JOIN messages dm ON dm.id = (
          SELECT m2.id
          FROM messages m2
          WHERE m2.thread_id = t.id AND m2.is_draft = 1 AND m2.folder_role NOT IN ('trash', 'junk')
          ORDER BY m2.date DESC
          LIMIT 1
        )
        ORDER BY r.draft_date DESC
      `
      params.push(opts.limit ?? 200, opts.offset ?? 0)
      const rows = this.stmt(sql).all(...params) as Record<string, unknown>[]
      return rows.map((r) => {
        const base = this.mapThreadSummary(r)
        const draftTo = r.draft_to_json ? (JSON.parse(String(r.draft_to_json)) as EmailAddress[]) : []
        const draftFrom = r.draft_from_json ? (JSON.parse(String(r.draft_from_json)) as EmailAddress) : base.latestFrom
        return {
          ...base,
          isRead: true,
          hasDraft: true,
          latestExternalFrom: undefined,
          lastMessageAt: Number(r.draft_date ?? base.lastMessageAt),
          snippet: cleanSnippet(String(r.draft_snippet ?? base.snippet)),
          participants: draftTo.length > 0 ? draftTo : base.participants,
          latestFrom: draftFrom
        }
      })
    }

    const useReceivedDate =
      Boolean(opts.folderName) || !['sent', 'drafts', 'waiting'].includes(opts.mailbox)

    if (useReceivedDate) {
      const skipBinned =
        !opts.folderName && !['trash', 'junk'].includes(opts.mailbox)
          ? "AND m2.folder_role NOT IN ('trash', 'junk')"
          : ''
      // Stage 1 ranks candidate threads using the covering index on messages(thread_id, is_draft, date DESC, is_sent, folder_role)
      // without touching message body pages or joining accounts/drafts until after LIMIT.
      const sql = `
        WITH ranked AS (
          SELECT
            t.id AS thread_id,
            COALESCE(
              (
                SELECT m2.date
                FROM messages m2
                WHERE m2.thread_id = t.id
                  AND m2.is_draft = 0
                  AND (
                    m2.is_sent = 0
                    OR m2.folder_role = 'inbox'
                  )
                  ${skipBinned}
                ORDER BY m2.date DESC
                LIMIT 1
              ),
              t.last_message_at
            ) AS received_date
          FROM threads t
          ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
          ORDER BY received_date DESC
          LIMIT ? OFFSET ?
        )
        SELECT
          t.*,
          a.color AS account_color,
          a.icon AS account_icon,
          a.email AS account_email,
          (
            SELECT m2.from_json
            FROM messages m2
            WHERE m2.thread_id = t.id
              AND m2.is_draft = 0
              AND (
                m2.is_sent = 0
                OR m2.folder_role = 'inbox'
              )
              ${skipBinned}
            ORDER BY m2.date DESC
            LIMIT 1
          ) AS latest_external_from_json,
          r.received_date,
          EXISTS (SELECT 1 FROM messages md WHERE md.thread_id = t.id AND md.is_draft = 1 AND md.folder_role NOT IN ('trash', 'junk')) AS has_draft
        FROM ranked r
        JOIN threads t ON t.id = r.thread_id
        JOIN accounts a ON a.id = t.account_id
        ORDER BY r.received_date DESC
      `
      params.push(opts.limit ?? 200, opts.offset ?? 0)
      const rows = this.stmt(sql).all(...params) as Record<string, unknown>[]
      return rows.map((r) => {
        const base = this.mapThreadSummary(r)
        return {
          ...base,
          lastMessageAt: Number(r.received_date ?? base.lastMessageAt)
        }
      })
    }

    const sql = `
      WITH ranked AS (
        SELECT t.id AS thread_id, t.last_message_at
        FROM threads t
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY t.last_message_at DESC
        LIMIT ? OFFSET ?
      )
      SELECT
        t.*,
        a.color AS account_color,
        a.icon AS account_icon,
        a.email AS account_email,
        (
          SELECT m2.from_json
          FROM messages m2
          WHERE m2.thread_id = t.id AND m2.is_sent = 0
          ORDER BY m2.date DESC
          LIMIT 1
        ) AS latest_external_from_json,
        EXISTS (SELECT 1 FROM messages md WHERE md.thread_id = t.id AND md.is_draft = 1 AND md.folder_role NOT IN ('trash', 'junk')) AS has_draft
      FROM ranked r
      JOIN threads t ON t.id = r.thread_id
      JOIN accounts a ON a.id = t.account_id
      ORDER BY r.last_message_at DESC
    `
    params.push(opts.limit ?? 200, opts.offset ?? 0)
    const rows = this.stmt(sql).all(...params) as Record<string, unknown>[]
    return rows.map((r) => this.mapThreadSummary(r))
  }

  private buildThreadDetail(
    threadId: string,
    opts: { includeDuplicates?: boolean; includeBodies: boolean; includeAttachments: boolean }
  ): ThreadDetail | null {
    const row = this.stmt(`
        SELECT t.*, a.color AS account_color, a.icon AS account_icon, a.email AS account_email
        FROM threads t
        JOIN accounts a ON a.id = t.account_id
        WHERE t.id = ?
      `).get(threadId) as Record<string, unknown> | undefined
    if (!row) return null

    const splitBodies = this.usesSplitBodies()
    const msgSql = opts.includeBodies
      ? splitBodies
        ? `SELECT m.*, mb.calendar_invite_json, mb.body_text, mb.body_html
           FROM messages m
           LEFT JOIN message_bodies mb ON mb.message_id = m.id
           WHERE m.thread_id = ?
           ORDER BY m.date ASC`
        : 'SELECT * FROM messages WHERE thread_id = ? ORDER BY date ASC'
      : `SELECT ${MESSAGE_METADATA_COLUMNS} FROM messages WHERE thread_id = ? ORDER BY date ASC`
    const msgRows = this.stmt(msgSql).all(threadId) as Record<string, unknown>[]

    const attachmentsByMessageId = new Map<string, Attachment[]>()
    if (opts.includeAttachments && msgRows.length > 0) {
      const CHUNK = 500
      const msgIds = msgRows.map((m) => String(m.id))
      for (let i = 0; i < msgIds.length; i += CHUNK) {
        const slice = msgIds.slice(i, i + CHUNK)
        const ph = slice.map(() => '?').join(',')
        const attRows = this.db
          .prepare(`SELECT * FROM attachments WHERE message_id IN (${ph})`)
          .all(...slice) as Record<string, unknown>[]
        for (const a of attRows) {
          const messageId = String(a.message_id)
          let list = attachmentsByMessageId.get(messageId)
          if (!list) {
            list = []
            attachmentsByMessageId.set(messageId, list)
          }
          list.push({
            id: String(a.id),
            messageId,
            filename: String(a.filename),
            mimeType: String(a.mime_type),
            size: Number(a.size || 0),
            contentId: a.content_id ? String(a.content_id) : undefined,
            isInline: Boolean(a.is_inline),
            localPath: a.local_path ? String(a.local_path) : undefined,
            remoteAttachmentId: a.remote_attachment_id ? String(a.remote_attachment_id) : undefined
          })
        }
      }
    }

    const messages: Message[] = msgRows.map((m) => {
      const attachments = attachmentsByMessageId.get(String(m.id)) ?? []

      return {
        id: String(m.id),
        accountId: String(m.account_id),
        threadId: String(m.thread_id),
        remoteId: String(m.remote_id),
        messageIdHeader: m.message_id_header ? String(m.message_id_header) : undefined,
        from: JSON.parse(String(m.from_json || '{}')),
        to: JSON.parse(String(m.to_json || '[]')),
        cc: JSON.parse(String(m.cc_json || '[]')),
        bcc: JSON.parse(String(m.bcc_json || '[]')),
        subject: String(m.subject || ''),
        snippet: cleanSnippet(String(m.snippet || '')),
        bodyText: opts.includeBodies ? String(m.body_text || '') : '',
        bodyHtml: opts.includeBodies ? String(m.body_html || '') : '',
        date: Number(m.date),
        isRead: Boolean(m.is_read),
        isStarred: Boolean(m.is_starred),
        isDraft: Boolean(m.is_draft),
        isSent: Boolean(m.is_sent),
        folderRole: m.folder_role as Folder['role'],
        folderName: m.folder_name ? String(m.folder_name) : undefined,
        labels: JSON.parse(String(m.labels_json || '[]')),
        category: (m.category as 'people' | 'updates') || 'people',
        hasAttachments: Boolean(m.has_attachments),
        attachments,
        signInCode: m.sign_in_code ? String(m.sign_in_code) : undefined,
        trackersBlocked: Number(m.trackers_blocked || 0),
        scamWarning: m.scam_warning ? String(m.scam_warning) : undefined,
        unsubscribeUrl: m.unsubscribe_url ? String(m.unsubscribe_url) : undefined,
        unsubscribeMailto: m.unsubscribe_mailto ? String(m.unsubscribe_mailto) : undefined,
        senderVerified: senderVerdict(m.sender_verified),
        calendarInvite:
          opts.includeBodies && m.calendar_invite_json
            ? this.enrichCalendarInvite(
                String(m.account_id),
                JSON.parse(String(m.calendar_invite_json)),
                JSON.parse(String(m.from_json || '{}')).email,
                senderVerdict(m.sender_verified),
                String(m.folder_role || '')
              )
            : undefined
      }
    })

    // Copies of one message are told apart by their content, so the few that share a Message-ID are compared in full
    if (!opts.includeDuplicates && !opts.includeBodies) {
      const headers = messages.map((m) => (m.messageIdHeader || '').trim().toLowerCase())
      const bodyOf = this.stmt(
        splitBodies
          ? 'SELECT body_text, body_html FROM message_bodies WHERE message_id = ?'
          : 'SELECT body_text, body_html FROM messages WHERE id = ?'
      )
      for (const [i, m] of messages.entries()) {
        if (!headers[i] || headers.indexOf(headers[i]) === headers.lastIndexOf(headers[i])) continue
        const body = bodyOf.get(m.id) as { body_text: string | null; body_html: string | null } | undefined
        Object.assign(m, { bodyText: body?.body_text || '', bodyHtml: body?.body_html || '' })
      }
    }
    const finalMessages = opts.includeDuplicates
      ? messages
      : dedupeThreadMessages(messages).map((m) => (opts.includeBodies ? m : { ...m, bodyText: '', bodyHtml: '' }))
    const summary = this.mapThreadSummary(row)
    return {
      ...summary,
      messageCount: opts.includeDuplicates ? summary.messageCount : finalMessages.length,
      messages: finalMessages
    }
  }

  getThreadDetail(threadId: string, opts?: { includeDuplicates?: boolean }): ThreadDetail | null {
    return this.buildThreadDetail(threadId, {
      includeDuplicates: opts?.includeDuplicates,
      includeBodies: true,
      includeAttachments: true
    })
  }

  /**
   * Lightweight thread-row header lookup (single PK seek on `threads`, zero `messages` reads).
   */
  getThreadHeader(threadId: string): {
    id: string
    accountId: string
    folderRole: Folder['role']
    lastMessageAt: number
    waitingSince?: number
  } | null {
    const r = this.stmt(
      'SELECT id, account_id, folder_role, last_message_at, waiting_since FROM threads WHERE id = ?'
    ).get(threadId) as
      | { id: string; account_id: string; folder_role: string; last_message_at: number; waiting_since: number | null }
      | undefined
    if (!r) return null
    return {
      id: String(r.id),
      accountId: String(r.account_id),
      folderRole: r.folder_role as Folder['role'],
      lastMessageAt: Number(r.last_message_at || 0),
      waitingSince: r.waiting_since != null ? Number(r.waiting_since) : undefined
    }
  }

  /**
   * Lightweight thread + message lookup that omits `body_text`, `body_html`, and `calendar_invite_json`
   * so SQLite never walks overflow pages for message bodies. Use for move/delete snapshots, habit
   * recording, and metadata-first sync hydration.
   */
  getThreadMetadata(
    threadId: string,
    opts?: { includeDuplicates?: boolean; includeAttachments?: boolean }
  ): ThreadDetail | null {
    return this.buildThreadDetail(threadId, {
      includeDuplicates: opts?.includeDuplicates,
      includeBodies: false,
      includeAttachments: Boolean(opts?.includeAttachments)
    })
  }

  /**
   * Lightweight primary-key lookup of thread/message authorization metadata and target attachment
   * fields for `/attachment/fetch`. Never touches `body_text`, `body_html`, or `calendar_invite_json`.
   */
  getAttachmentAuthMetadata(
    threadId: string,
    messageId: string,
    attachmentId: string
  ): {
    thread: {
      accountId: string
      folderRole: Folder['role']
      folderName?: string
      labels: string[]
    }
    message: {
      id: string
      accountId: string
      remoteId: string
      folderRole: Folder['role']
      folderName?: string
    }
    attachment: {
      id: string
      filename: string
      mimeType: string
      size: number
      remoteAttachmentId?: string
    }
  } | null {
    if (!threadId || !messageId || !attachmentId) return null
    const row = this.db
      .prepare(
        `SELECT
           t.account_id AS thread_account_id,
           t.folder_role AS thread_folder_role,
           t.folder_name AS thread_folder_name,
           t.labels_json AS thread_labels_json,
           m.id AS message_id,
           m.account_id AS message_account_id,
           m.remote_id AS message_remote_id,
           m.folder_role AS message_folder_role,
           m.folder_name AS message_folder_name,
           a.id AS attachment_id,
           a.filename AS attachment_filename,
           a.mime_type AS attachment_mime_type,
           a.size AS attachment_size,
           a.remote_attachment_id AS attachment_remote_attachment_id
         FROM attachments a
         JOIN messages m ON m.id = a.message_id
         JOIN threads t ON t.id = m.thread_id
         WHERE a.id = ? AND m.id = ? AND t.id = ?
         LIMIT 1`
      )
      .get(attachmentId, messageId, threadId) as Record<string, unknown> | undefined
    if (!row) return null
    let labels: string[] = []
    try {
      const parsed = JSON.parse(String(row.thread_labels_json || '[]'))
      if (Array.isArray(parsed)) labels = parsed.filter((v): v is string => typeof v === 'string')
    } catch {
      labels = []
    }
    return {
      thread: {
        accountId: String(row.thread_account_id),
        folderRole: row.thread_folder_role as Folder['role'],
        folderName: row.thread_folder_name ? String(row.thread_folder_name) : undefined,
        labels
      },
      message: {
        id: String(row.message_id),
        accountId: String(row.message_account_id),
        remoteId: String(row.message_remote_id),
        folderRole: row.message_folder_role as Folder['role'],
        folderName: row.message_folder_name ? String(row.message_folder_name) : undefined
      },
      attachment: {
        id: String(row.attachment_id),
        filename: String(row.attachment_filename),
        mimeType: String(row.attachment_mime_type || 'application/octet-stream'),
        size: Number(row.attachment_size || 0),
        remoteAttachmentId: row.attachment_remote_attachment_id
          ? String(row.attachment_remote_attachment_id)
          : undefined
      }
    }
  }

  /**
   * The calendar invites carried by the given messages, matched against the calendar like the
   * reader's. Reads the invite column only (it sits before the bodies), for callers that looked
   * the messages up with `getThreadMetadata`.
   */
  getMessageCalendarInvites(messageIds: string[]): Map<string, import('../../shared/types').CalendarInvite> {
    const result = new Map<string, import('../../shared/types').CalendarInvite>()
    const splitBodies = this.usesSplitBodies()
    const CHUNK = 500
    for (let i = 0; i < messageIds.length; i += CHUNK) {
      const slice = messageIds.slice(i, i + CHUNK)
      const ph = slice.map(() => '?').join(',')
      const rows = this.db
        .prepare(
          splitBodies
            ? `SELECT m.id, m.account_id, m.from_json, m.sender_verified, m.folder_role, mb.calendar_invite_json
               FROM message_bodies mb
               JOIN messages m ON m.id = mb.message_id
               WHERE mb.message_id IN (${ph}) AND mb.calendar_invite_json IS NOT NULL AND mb.calendar_invite_json <> ''`
            : `SELECT id, account_id, from_json, sender_verified, folder_role, calendar_invite_json FROM messages
               WHERE id IN (${ph}) AND calendar_invite_json IS NOT NULL AND calendar_invite_json <> ''`
        )
        .all(...slice) as Array<{
        id: string
        account_id: string
        from_json?: string | null
        sender_verified?: number | null
        folder_role?: string | null
        calendar_invite_json: string
      }>
      for (const r of rows) {
        try {
          result.set(
            String(r.id),
            this.enrichCalendarInvite(
              String(r.account_id),
              JSON.parse(String(r.calendar_invite_json)),
              JSON.parse(String(r.from_json || '{}')).email,
              senderVerdict(r.sender_verified),
              r.folder_role || ''
            )
          )
        } catch {
          // A stored invite that no longer parses is left out
        }
      }
    }
    return result
  }

  /**
   * Batched metadata-only message lookup for multiple threads (reads only leading small columns,
   * never walking overflow pages for bodies or invites, and keeps all copies including duplicates).
   */
  getMessagesMetadataByThreadIds(threadIds: string[]): Map<string, Message[]> {
    const result = new Map<string, Message[]>()
    if (threadIds.length === 0) return result
    const uniqueIds = Array.from(new Set(threadIds))
    const CHUNK = 400
    for (let i = 0; i < uniqueIds.length; i += CHUNK) {
      const slice = uniqueIds.slice(i, i + CHUNK)
      const ph = slice.map(() => '?').join(',')
      const rows = this.db
        .prepare(`SELECT ${MESSAGE_METADATA_COLUMNS} FROM messages WHERE thread_id IN (${ph}) ORDER BY thread_id, date ASC`)
        .all(...slice) as Record<string, unknown>[]
      for (const m of rows) {
        const tid = String(m.thread_id)
        let list = result.get(tid)
        if (!list) {
          list = []
          result.set(tid, list)
        }
        list.push({
          id: String(m.id),
          accountId: String(m.account_id),
          threadId: tid,
          remoteId: String(m.remote_id),
          messageIdHeader: m.message_id_header ? String(m.message_id_header) : undefined,
          from: JSON.parse(String(m.from_json || '{}')),
          to: JSON.parse(String(m.to_json || '[]')),
          cc: JSON.parse(String(m.cc_json || '[]')),
          bcc: JSON.parse(String(m.bcc_json || '[]')),
          subject: String(m.subject || ''),
          snippet: cleanSnippet(String(m.snippet || '')),
          bodyText: '',
          bodyHtml: '',
          date: Number(m.date),
          isRead: Boolean(m.is_read),
          isStarred: Boolean(m.is_starred),
          isDraft: Boolean(m.is_draft),
          isSent: Boolean(m.is_sent),
          folderRole: m.folder_role as Folder['role'],
          folderName: m.folder_name ? String(m.folder_name) : undefined,
          labels: JSON.parse(String(m.labels_json || '[]')),
          category: (m.category as 'people' | 'updates') || 'people',
          hasAttachments: Boolean(m.has_attachments),
          attachments: [],
          signInCode: m.sign_in_code ? String(m.sign_in_code) : undefined,
          trackersBlocked: Number(m.trackers_blocked || 0),
          scamWarning: m.scam_warning ? String(m.scam_warning) : undefined,
          unsubscribeUrl: m.unsubscribe_url ? String(m.unsubscribe_url) : undefined,
          unsubscribeMailto: m.unsubscribe_mailto ? String(m.unsubscribe_mailto) : undefined,
          senderVerified: senderVerdict(m.sender_verified)
        })
      }
    }
    return result
  }

  /** Fetches `body_text` and `body_html` only for the specified message IDs, each up to `maxChars` when given. */
  getMessageBodies(messageIds: string[], maxChars?: number): Map<string, { bodyText: string; bodyHtml: string }> {
    const result = new Map<string, { bodyText: string; bodyHtml: string }>()
    if (messageIds.length === 0) return result
    const splitBodies = this.usesSplitBodies()
    const CHUNK = 500
    for (let i = 0; i < messageIds.length; i += CHUNK) {
      const slice = messageIds.slice(i, i + CHUNK)
      const ph = slice.map(() => '?').join(',')
      const rows = this.db
        .prepare(
          splitBodies
            ? `SELECT message_id AS id, substr(body_text, 1, ?) AS body_text, substr(body_html, 1, ?) AS body_html
               FROM message_bodies WHERE message_id IN (${ph})`
            : `SELECT id, substr(body_text, 1, ?) AS body_text, substr(body_html, 1, ?) AS body_html
               FROM messages WHERE id IN (${ph})`
        )
        .all(maxChars ?? WHOLE_BODY, maxChars ?? WHOLE_BODY, ...slice) as Array<{ id: string; body_text?: string | null; body_html?: string | null }>
      for (const r of rows) {
        result.set(String(r.id), {
          bodyText: String(r.body_text || ''),
          bodyHtml: String(r.body_html || '')
        })
      }
    }
    return result
  }

  // What to look for when a search names a person: the typed word itself plus the addresses of contacts whose
  // name or address contains it. When no contact contains it, contacts whose name is one or two letters off
  // count instead, so a misspelt or misheard name ("Katherine" for "Kathryn") still finds the person.
  personPatterns(term: string, people?: () => { email: string; name: string | null }[]): string[] {
    const q = term.trim().toLowerCase()
    if (!q) return []
    if (q.includes('@') || q.length < 3) return [q]
    const contacts =
      people?.() ?? (this.db.prepare('SELECT email, name FROM contacts').all() as { email: string; name: string | null }[])
    const direct = contacts.filter((c) => c.email.toLowerCase().includes(q) || (c.name || '').toLowerCase().includes(q))
    let emails = direct.map((c) => c.email.toLowerCase())
    if (emails.length === 0 && q.length >= 4) {
      const allowed = q.length >= 8 ? 2 : 1
      let best = allowed + 1
      const near: string[] = []
      for (const c of contacts) {
        const words = `${c.name || ''} ${c.email.split('@')[0]}`.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3)
        const d = Math.min(...words.map((w) => editDistance(q, w, allowed)), allowed + 1)
        if (d > allowed || d > best) continue
        if (d < best) {
          best = d
          near.length = 0
        }
        near.push(c.email.toLowerCase())
      }
      emails = near
    }
    return [...new Set([q, ...emails.slice(0, 12)])]
  }

  // Per account: how many sent messages are stored on this device and how far back they go
  getStoredSentRange(accountIds?: string[]): { email: string; sentCount: number; oldestSentAt: number }[] {
    const hasFilter = Boolean(accountIds && accountIds.length > 0)
    const filter = hasFilter ? ` AND account_id IN (${accountIds!.map(() => '?').join(',')})` : ''
    const rows = this.stmt(
      `SELECT a.email AS email, SUM(s.n) AS n, MIN(s.oldest) AS oldest
       FROM (
         SELECT account_id, COUNT(*) AS n, MIN(date) AS oldest
         FROM messages
         WHERE is_sent = 1 AND is_draft = 0${filter}
         GROUP BY account_id
       ) s
       JOIN accounts a ON a.id = s.account_id
       GROUP BY a.email`
    ).all(...(hasFilter ? accountIds! : [])) as { email: string; n: number; oldest: number }[]
    return rows.map((r) => ({ email: String(r.email), sentCount: Number(r.n), oldestSentAt: Number(r.oldest) }))
  }

  private peopleOnMessages(
    visibleMessage: string,
    accountIds: string[],
    term?: string,
    isSenderHidden?: (email?: string) => boolean
  ): { email: string; name: string | null }[] {
    if (accountIds.length === 0) return []
    const accPh = accountIds.map(() => '?').join(',')

    const addFromRows = (
      rows: { from_json: string; to_json: string; cc_json: string }[],
      out: Map<string, { email: string; name: string | null }>,
      filterEmailLower?: string
    ): void => {
      for (const r of rows) {
        for (const json of [`[${r.from_json || '{}'}]`, r.to_json || '[]', r.cc_json || '[]']) {
          let parsed: { name?: string; email?: string }[]
          try {
            parsed = JSON.parse(json) as { name?: string; email?: string }[]
          } catch {
            continue
          }
          if (!Array.isArray(parsed)) continue
          for (const p of parsed) {
            if (!p?.email) continue
            const lower = p.email.toLowerCase()
            if (filterEmailLower && lower !== filterEmailLower) continue
            if (isSenderHidden?.(p.email)) continue
            out.set(`${lower}\n${p.name || ''}`, { email: p.email, name: p.name || null })
          }
        }
      }
    }

    const q = (term || '').trim().toLowerCase()
    const hasFts = Boolean(this.db.prepare('SELECT 1 FROM messages_fts LIMIT 1').get())
    if (!q || !hasFts) {
      const rows = this.db
        .prepare(
          `SELECT DISTINCT m.from_json, m.to_json, m.cc_json FROM messages m
           WHERE m.account_id IN (${accPh}) AND ${visibleMessage}`
        )
        .all(...accountIds) as { from_json: string; to_json: string; cc_json: string }[]
      const people = new Map<string, { email: string; name: string | null }>()
      addFromRows(rows, people)
      return [...people.values()]
    }

    // Candidate-first lookup: find candidate contacts scoped to visible accounts, then verify each
    // candidate against visible messages via messages_fts (LIMIT 1/5) and return ONLY {email, name}
    // pairs observed on visible messages — never exposing hidden-folder-only people or nicknames
    // overwritten by a hidden account.
    const people = new Map<string, { email: string; name: string | null }>()
    const ftsPhrase = (raw: string): string | null => {
      const cleaned = raw.replace(/["*]+/g, ' ').replace(/\s+/g, ' ').trim()
      if (!cleaned || !/[\p{L}\p{N}]/u.test(cleaned)) return null
      return `"${cleaned}"`
    }

    const ftsVisibleStmt = this.db.prepare(
      `SELECT m.from_json, m.to_json, m.cc_json
       FROM messages_fts
       JOIN messages m ON m.id = messages_fts.message_id
       WHERE messages_fts MATCH ?
         AND messages_fts.account_id IN (${accPh})
         AND ${visibleMessage}
       LIMIT ?`
    )

    const verifyContactOnVisibleMail = (
      email: string,
      name: string | null,
      matchedNameWords: string[]
    ): void => {
      const emailLower = email.toLowerCase()
      const emailTok = ftsPhrase(emailLower)
      if (!emailTok) return
      if (matchedNameWords.length === 0) {
        const rows = ftsVisibleStmt.all(`{sender recipients} : ${emailTok}`, ...accountIds, 1) as {
          from_json: string
          to_json: string
          cc_json: string
        }[]
        addFromRows(rows, people, emailLower)
        return
      }
      for (const word of matchedNameWords.slice(0, 3)) {
        const wordTok = ftsPhrase(word)
        if (!wordTok) continue
        const rows = ftsVisibleStmt.all(`{sender recipients} : (${emailTok} AND ${wordTok})`, ...accountIds, 5) as {
          from_json: string
          to_json: string
          cc_json: string
        }[]
        addFromRows(rows, people, emailLower)
      }
    }

    const contacts = (
      this.db
        .prepare(
          `SELECT DISTINCT c.email, c.name
           FROM contacts c
           JOIN contact_accounts ca ON ca.email = c.email
           WHERE ca.account_id IN (${accPh})`
        )
        .all(...accountIds) as { email: string; name: string | null }[]
    ).filter((c) => !isSenderHidden?.(c.email))

    // 1. Direct matches from contacts (verified on visible messages) + direct FTS match on visible messages
    const directContacts = contacts.filter(
      (c) => c.email.toLowerCase().includes(q) || (c.name || '').toLowerCase().includes(q)
    )
    for (const c of directContacts.slice(0, 24)) {
      const emailHit = c.email.toLowerCase().includes(q)
      const nameWords = emailHit
        ? []
        : (c.name || '')
            .toLowerCase()
            .split(/[^\p{L}\p{N}]+/u)
            .filter((w) => w.includes(q))
      verifyContactOnVisibleMail(c.email, c.name, nameWords)
    }

    const qTok = ftsPhrase(q)
    if (qTok) {
      const directRows = ftsVisibleStmt.all(`{sender recipients} : ${qTok}`, ...accountIds, 25) as {
        from_json: string
        to_json: string
        cc_json: string
      }[]
      addFromRows(directRows, people)
    }

    // 2. Typo / edit-distance candidates only when no direct match was verified and q.length >= 4
    const hasVerifiedDirect = [...people.values()].some(
      (p) => p.email.toLowerCase().includes(q) || (p.name || '').toLowerCase().includes(q)
    )
    if (!hasVerifiedDirect && q.length >= 4) {
      const allowed = q.length >= 8 ? 2 : 1
      let best = allowed + 1
      const nearContacts: { contact: { email: string; name: string | null }; emailHit: boolean; nameWords: string[] }[] = []
      for (const c of contacts) {
        const emailWords = c.email.split('@')[0].toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3)
        const nameWordsAll = (c.name || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3)
        const emailD = Math.min(...emailWords.map((w) => editDistance(q, w, allowed)), allowed + 1)
        const nameD = Math.min(...nameWordsAll.map((w) => editDistance(q, w, allowed)), allowed + 1)
        const d = Math.min(emailD, nameD)
        if (d > allowed || d > best) continue
        if (d < best) {
          best = d
          nearContacts.length = 0
        }
        nearContacts.push({
          contact: c,
          emailHit: emailD <= d,
          nameWords: emailD <= d ? [] : nameWordsAll.filter((w) => editDistance(q, w, d) === d)
        })
      }
      for (const entry of nearContacts.slice(0, 24)) {
        verifyContactOnVisibleMail(entry.contact.email, entry.contact.name, entry.nameWords)
      }

      // Also probe visible messages by 3-char FTS prefix so a contact whose shared contacts.name
      // was overwritten by a hidden account (e.g. visible "Katherine" vs hidden "Kitty Deal") still resolves.
      const prefix3 = q.slice(0, 3)
      if (/^[a-z0-9]{3}$/.test(prefix3)) {
        const prefixRows = ftsVisibleStmt.all(`{sender recipients} : "${prefix3}"*`, ...accountIds, 100) as {
          from_json: string
          to_json: string
          cc_json: string
        }[]
        addFromRows(prefixRows, people)
      }
    }

    return [...people.values()]
  }

  /** Agents pass the folders and senders they may not see: only messages outside them then count for any term. */
  searchThreads(
    parsed: ParsedSearchQuery,
    accountIds?: string[],
    includeTrashAndJunk = false,
    hiddenFolders?: string[],
    isSenderHidden?: (email?: string) => boolean
  ): ThreadSummary[] {
    const where: string[] = []
    const params: (string | number)[] = []
    const visibleMessage = hiddenFolders?.length
      ? 'agent_hidden(m.folder_role, m.folder_name, m.labels_json, m.is_draft) = 0'
      : '1'
    if (hiddenFolders?.length) {
      const hidden = new Set(hiddenFolders.map((f) => f.toLowerCase()))
      this.db.function('agent_hidden', { deterministic: true }, (role, name, labels, isDraft) =>
        isHiddenFromAgents(hidden, {
          folderRole: String(role ?? ''),
          folderName: String(name ?? ''),
          labels: parseLabels(labels),
          isDraft: Boolean(isDraft)
        })
          ? 1
          : 0
      )
    }
    // Contacts come from every account, so an agent's search knows only the people on mail it may see
    const visiblePeopleFor = (term: string) =>
      hiddenFolders
        ? () => this.peopleOnMessages(visibleMessage, accountIds || [], term, isSenderHidden)
        : undefined

    const ftsSafe = (parsed.textQuery || '').trim()
      ? parsed.textQuery
          .trim()
          .replace(/["'*]/g, ' ')
          .split(/\s+/)
          .filter(Boolean)
          .map((w) => `"${w}"*`)
          .join(' AND ')
      : ''

    // With search text, +t.account_id keeps SQLite on the FTS lookup (few hits) or idx_threads_date (many hits) instead of sorting every thread of the account
    const effectiveAccountIds = this.appendThreadAccountFilter(where, params, accountIds, Boolean(ftsSafe))
    // A person is matched by what was typed and by the addresses of contacts with that name (see personPatterns)
    const anyLike = (columns: string[], patterns: string[]): string =>
      `(${patterns.flatMap(() => columns.map((c) => `LOWER(${c}) LIKE ?`)).join(' OR ')})`
    const likeParams = (columns: string[], patterns: string[]): string[] =>
      patterns.flatMap((p) => columns.map(() => `%${p}%`))
    if (parsed.from) {
      const pats = this.personPatterns(parsed.from, visiblePeopleFor(parsed.from))
      if (hiddenFolders) {
        const cols = ['m.from_json']
        where.push(`EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND ${anyLike(cols, pats)} AND ${visibleMessage})`)
        params.push(...likeParams(cols, pats))
      } else {
        // The thread's own columns rule most threads out quickly, but they name recipients too
        const cols = ['t.latest_from_json', 't.participants_json']
        where.push(anyLike(cols, pats))
        params.push(...likeParams(cols, pats))
        where.push(`EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND ${anyLike(['m.from_json'], pats)})`)
        params.push(...likeParams(['m.from_json'], pats))
      }
    }
    if (parsed.to) {
      const pats = this.personPatterns(parsed.to, visiblePeopleFor(parsed.to))
      const cols = ['m.to_json', 'm.cc_json']
      let ftsRecipQuery: string | null = null
      try {
        ftsRecipQuery = buildRecipientFtsQuery(pats, this.getRecipientTokens(), (tok) =>
          this.getRecipientTokenDocCount(tok)
        )
      } catch {
        ftsRecipQuery = null
      }
      if (ftsRecipQuery) {
        if (effectiveAccountIds && effectiveAccountIds.length === 1) {
          where.push('t.id IN (SELECT thread_id FROM messages_fts WHERE messages_fts MATCH ? AND account_id = ?)')
          params.push(ftsRecipQuery, effectiveAccountIds[0])
        } else if (effectiveAccountIds && effectiveAccountIds.length > 1) {
          where.push(
            `t.id IN (SELECT thread_id FROM messages_fts WHERE messages_fts MATCH ? AND account_id IN (${effectiveAccountIds.map(() => '?').join(',')}))`
          )
          params.push(ftsRecipQuery, ...effectiveAccountIds)
        } else {
          where.push('t.id IN (SELECT thread_id FROM messages_fts WHERE messages_fts MATCH ?)')
          params.push(ftsRecipQuery)
        }
      }
      where.push(
        `EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND ${anyLike(cols, pats)}${parsed.sentByMe ? ' AND m.is_sent = 1' : ''} AND ${visibleMessage})`
      )
      params.push(...likeParams(cols, pats))
    }
    // The conversation's own columns count every message in it
    const visibleOne = (test: string): string =>
      `EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND ${test} AND ${visibleMessage})`
    if (parsed.hasAttachment) {
      where.push(hiddenFolders ? visibleOne('m.has_attachments = 1') : 't.has_attachments = 1')
    }
    if (parsed.attachmentType) {
      const ext = parsed.attachmentType.toLowerCase()
      const canUseExtIndex =
        Boolean(ext) &&
        !ext.includes('.') &&
        !ext.includes('%') &&
        !ext.includes('_') &&
        this.hasAttachmentFileExtColumn()
      if (canUseExtIndex) {
        const probe = this.db
          .prepare(
            `SELECT COUNT(*) AS n FROM (SELECT 1 FROM attachments WHERE file_ext = ? LIMIT ${ATTACHMENT_EXT_SELECTIVE_LIMIT + 1})`
          )
          .get(ext) as { n: number }
        if (Number(probe?.n ?? 0) <= ATTACHMENT_EXT_SELECTIVE_LIMIT) {
          where.push(
            `t.id IN (SELECT m.thread_id FROM attachments att JOIN messages m ON m.id = att.message_id WHERE att.file_ext = ? AND ${visibleMessage})`
          )
          params.push(ext)
        } else {
          // Common extension (e.g. pdf): walk threads in date order and verify via message_id index;
          // unary `+` keeps SQLite from pivoting into idx_attachments_ext_date_thread inside EXISTS.
          where.push(
            `EXISTS (SELECT 1 FROM messages m JOIN attachments att ON att.message_id = m.id WHERE m.thread_id = t.id AND +att.file_ext = ? AND ${visibleMessage})`
          )
          params.push(ext)
        }
      } else {
        where.push(
          `EXISTS (SELECT 1 FROM messages m JOIN attachments att ON att.message_id = m.id WHERE m.thread_id = t.id AND LOWER(att.filename) LIKE ? AND ${visibleMessage})`
        )
        params.push(`%.${ext}`)
      }
    }
    if (parsed.afterDate) {
      where.push(hiddenFolders ? visibleOne('m.date >= ?') : 't.last_message_at >= ?')
      params.push(parsed.afterDate)
    }
    if (parsed.beforeDate) {
      where.push(
        hiddenFolders
          ? `(SELECT MAX(m.date) FROM messages m WHERE m.thread_id = t.id AND ${visibleMessage}) <= ?`
          : 't.last_message_at <= ?'
      )
      params.push(parsed.beforeDate)
    }
    if (parsed.folder) {
      where.push('(LOWER(t.folder_name) LIKE ? OR LOWER(t.folder_role) = ?)')
      params.push(`%${parsed.folder.toLowerCase()}%`, parsed.folder.toLowerCase())
    } else if (!includeTrashAndJunk) {
      // A reply still in Sent is found although the rest of its conversation is in Trash
      where.push(
        "(t.folder_role NOT IN ('trash', 'junk') OR EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND m.is_sent = 1 AND m.folder_role NOT IN ('trash', 'junk')))"
      )
    }
    if (parsed.isUnread) {
      where.push(hiddenFolders ? visibleOne('m.is_read = 0') : 't.is_read = 0')
    }
    if (ftsSafe) {
      const hasNarrowFilter = Boolean(
        parsed.from ||
          parsed.to ||
          parsed.hasAttachment ||
          parsed.attachmentType ||
          parsed.afterDate ||
          parsed.beforeDate ||
          parsed.folder ||
          parsed.isUnread
      )
      let walkNewestFirst = false
      if (!hasNarrowFilter) {
        const threadCount = (this.db.prepare('SELECT COUNT(*) AS n FROM threads').get() as { n: number }).n
        const walkThreshold = Math.max(SEARCH_WALK_FROM, Math.floor(threadCount * SEARCH_WALK_THREAD_RATIO))
        const ftsHits = (
          this.db
            .prepare('SELECT COUNT(*) AS n FROM (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? LIMIT ?)')
            .get(ftsSafe, walkThreshold) as { n: number }
        ).n
        walkNewestFirst = ftsHits >= walkThreshold
      }
      if (walkNewestFirst) {
        where.push(
          `+t.id IN (SELECT k.thread_id FROM messages k CROSS JOIN messages_fts_rowids r ON r.message_id = k.id${
            hiddenFolders?.length ? ' CROSS JOIN messages m ON m.id = k.id' : ''
          } WHERE k.thread_id = t.id AND r.fts_rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)${
            hiddenFolders?.length ? ` AND ${visibleMessage}` : ''
          })`
        )
      } else {
        where.push(
          `t.id IN (SELECT m.thread_id FROM messages_fts JOIN messages m ON m.id = messages_fts.message_id WHERE messages_fts MATCH ? AND ${visibleMessage})`
        )
      }
      params.push(ftsSafe)
    }

    const sql = `
      SELECT
        t.*,
        a.color AS account_color,
        a.icon AS account_icon,
        a.email AS account_email,
        (
          SELECT m2.from_json
          FROM messages m2
          WHERE m2.thread_id = t.id AND m2.is_sent = 0
          ORDER BY m2.date DESC
          LIMIT 1
        ) AS latest_external_from_json,
        EXISTS (SELECT 1 FROM messages md WHERE md.thread_id = t.id AND md.is_draft = 1 AND md.folder_role NOT IN ('trash', 'junk')) AS has_draft
      FROM threads t
      CROSS JOIN accounts a ON a.id = t.account_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY t.last_message_at DESC
      LIMIT 150
    `
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[]
    return rows.map((r) => this.mapThreadSummary(r))
  }

  // ---- AI Assistant Exact SQL Analytics ----
  getMailDateWindowData(
    startMs: number,
    endMs: number,
    accountIds?: string[]
  ): {
    totalReceived: number
    inboxReceived: number
    totalSent: number
    unreadReceived: number
    byAccount: { email: string; received: number; inboxReceived: number; sent: number; unread: number }[]
    threads: ThreadSummary[]
  } {
    const accFilter =
      accountIds && accountIds.length > 0
        ? ` AND +m.account_id IN (${accountIds.map(() => '?').join(',')})`
        : ''
    const accParams = accountIds && accountIds.length > 0 ? accountIds : []

    const msgRows = this.db
      .prepare(
        `SELECT m.is_sent, m.is_read, m.folder_role, a.email AS account_email
         FROM messages m
         CROSS JOIN accounts a ON a.id = m.account_id
         WHERE m.date >= ? AND m.date <= ?
           AND m.folder_role NOT IN ('trash', 'junk')
           ${accFilter}`
      )
      .all(startMs, endMs, ...accParams) as {
      is_sent: number
      is_read: number
      folder_role: string
      account_email: string
    }[]

    let totalReceived = 0
    let inboxReceived = 0
    let totalSent = 0
    let unreadReceived = 0
    const byAccMap = new Map<string, { email: string; received: number; inboxReceived: number; sent: number; unread: number }>()

    for (const r of msgRows) {
      const email = String(r.account_email)
      let entry = byAccMap.get(email)
      if (!entry) {
        entry = { email, received: 0, inboxReceived: 0, sent: 0, unread: 0 }
        byAccMap.set(email, entry)
      }
      if (r.is_sent === 1) {
        totalSent += 1
        entry.sent += 1
      } else {
        totalReceived += 1
        entry.received += 1
        if (r.folder_role === 'inbox') {
          inboxReceived += 1
          entry.inboxReceived += 1
        }
        if (r.is_read === 0) {
          unreadReceived += 1
          entry.unread += 1
        }
      }
    }

    const threadRows = this.db
      .prepare(
        `SELECT t.*, a.color AS account_color, a.icon AS account_icon, a.email AS account_email
         FROM threads t
         CROSS JOIN accounts a ON a.id = t.account_id
         WHERE t.id IN (
           SELECT m.thread_id
           FROM messages m
           WHERE m.date >= ? AND m.date <= ?
             AND m.folder_role NOT IN ('trash', 'junk')
             ${accFilter}
         )
         ORDER BY t.last_message_at DESC
         LIMIT 40`
      )
      .all(startMs, endMs, ...accParams) as Record<string, unknown>[]

    return {
      totalReceived,
      inboxReceived,
      totalSent,
      unreadReceived,
      byAccount: Array.from(byAccMap.values()).sort((a, b) => b.received - a.received),
      threads: threadRows.map((r) => this.mapThreadSummary(r))
    }
  }

  getDailyMailVolume(
    days = 14,
    accountIds?: string[]
  ): {
    dateKey: string
    label: string
    received: number
    inboxReceived: number
    sent: number
    unread: number
    byAccount: Record<string, number>
  }[] {
    const now = new Date()
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1), 0, 0, 0, 0)
    const startMs = start.getTime()

    const accFilter =
      accountIds && accountIds.length > 0
        ? ` AND +m.account_id IN (${accountIds.map(() => '?').join(',')})`
        : ''
    const accParams = accountIds && accountIds.length > 0 ? accountIds : []

    const rows = this.db
      .prepare(
        `SELECT m.date, m.is_sent, m.is_read, m.folder_role, a.email AS account_email
         FROM messages m
         CROSS JOIN accounts a ON a.id = m.account_id
         WHERE m.date >= ?
           AND m.folder_role NOT IN ('trash', 'junk')
           ${accFilter}`
      )
      .all(startMs, ...accParams) as {
      date: number
      is_sent: number
      is_read: number
      folder_role: string
      account_email: string
    }[]

    const bucketMap = new Map<
      string,
      {
        dateKey: string
        label: string
        received: number
        inboxReceived: number
        sent: number
        unread: number
        byAccount: Record<string, number>
      }
    >()

    for (let i = 0; i < days; i++) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      const label = d.toLocaleDateString(calendarLocale(), { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
      bucketMap.set(key, { dateKey: key, label, received: 0, inboxReceived: 0, sent: 0, unread: 0, byAccount: {} })
    }

    for (const r of rows) {
      const d = new Date(Number(r.date))
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      const b = bucketMap.get(key)
      if (!b) continue
      if (r.is_sent === 1) {
        b.sent += 1
      } else {
        b.received += 1
        if (r.folder_role === 'inbox') b.inboxReceived += 1
        if (r.is_read === 0) b.unread += 1
        const email = String(r.account_email)
        b.byAccount[email] = (b.byAccount[email] || 0) + 1
      }
    }

    return Array.from(bucketMap.values()).reverse()
  }

  // ---- Thread mutations ----
  /** Where every stored message of an account is and how it is marked, for comparing with the server. */
  listStoredMail(accountId: string): StoredMail[] {
    const rows = this.db
      .prepare('SELECT remote_id, folder_role, folder_name, is_read, is_starred, is_draft, date FROM messages WHERE account_id = ?')
      .all(accountId) as {
      remote_id: string
      folder_role: Folder['role']
      folder_name: string
      is_read: number
      is_starred: number
      is_draft: number
      date: number
    }[]
    return rows.map((r) => ({
      remoteId: r.remote_id,
      folderRole: r.folder_role,
      folderName: r.folder_name,
      isRead: r.is_read === 1,
      isStarred: r.is_starred === 1,
      isDraft: r.is_draft === 1,
      date: r.date
    }))
  }

  /** Targeted lookup of stored mail metadata for specific remote IDs, chunked over `idx_messages_account_remote`. */
  getStoredMailByRemoteIds(accountId: string, remoteIds: string[]): StoredMail[] {
    if (remoteIds.length === 0) return []
    const uniqueIds = Array.from(new Set(remoteIds))
    const CHUNK = 400
    const result: StoredMail[] = []
    for (let i = 0; i < uniqueIds.length; i += CHUNK) {
      const slice = uniqueIds.slice(i, i + CHUNK)
      const ph = slice.map(() => '?').join(',')
      const rows = this.db
        .prepare(
          `SELECT remote_id, folder_role, folder_name, is_read, is_starred, is_draft, date
           FROM messages
           WHERE account_id = ? AND remote_id IN (${ph})`
        )
        .all(accountId, ...slice) as {
        remote_id: string
        folder_role: Folder['role']
        folder_name: string
        is_read: number
        is_starred: number
        is_draft: number
        date: number
      }[]
      for (const r of rows) {
        result.push({
          remoteId: r.remote_id,
          folderRole: r.folder_role,
          folderName: r.folder_name,
          isRead: r.is_read === 1,
          isStarred: r.is_starred === 1,
          isDraft: r.is_draft === 1,
          date: r.date
        })
      }
    }
    return result
  }

  /**
   * Lists stored `remote_id`s in a folder at or after `floorIso` (ISO timestamp or epoch ms; empty string -> 0),
   * seeking `idx_messages_account_folder_date` (covering for standard folders; filtering `folder_name` for custom folders).
   */
  listFolderRemoteIdsSince(
    accountId: string,
    folderRole: Folder['role'],
    folderName: string | undefined,
    floorIso: string | number
  ): string[] {
    const parsed = typeof floorIso === 'number' ? floorIso : floorIso ? Date.parse(floorIso) : 0
    const floorMs = Number.isFinite(parsed) ? parsed : 0
    const rows =
      folderRole === 'custom' && folderName !== undefined
        ? (this.stmt(
            'SELECT remote_id FROM messages WHERE account_id = ? AND folder_role = ? AND date >= ? AND folder_name = ?'
          ).all(accountId, folderRole, floorMs, folderName) as { remote_id: string }[])
        : (this.stmt(
            'SELECT remote_id FROM messages WHERE account_id = ? AND folder_role = ? AND date >= ?'
          ).all(accountId, folderRole, floorMs) as { remote_id: string }[])
    return rows.map((r) => r.remote_id)
  }

  getKnownRemoteIds(accountId: string): Set<string> {
    const rows = this.stmt('SELECT remote_id FROM messages WHERE account_id = ?').all(accountId) as {
      remote_id: string
    }[]
    return new Set(rows.map((r) => r.remote_id))
  }

  getRemoteIdsMissingAttachments(accountId: string): Set<string> {
    const rows = this.stmt(`
        SELECT m.remote_id
        FROM messages m
        WHERE m.account_id = ?
          AND m.has_attachments = 1
          AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id)
      `).all(accountId) as { remote_id: string }[]
    return new Set(rows.map((r) => r.remote_id))
  }

  /**
   * Received mail, newest first, that has no answer yet to whether the mail server vouched for its sender: of one
   * folder, or of all.
   *
   * When `cursor` is provided, resumes strictly after `(cursor.date, cursor.id)` in `(date DESC, id DESC)` order
   * using a B-tree range bound on `date <= cursor.date` so multi-sync scans never re-read earlier pages.
   */
  listMailWithoutSenderVerdict(
    accountId: string,
    limit: number,
    folder?: { role: string; name: string },
    cursor?: { date: number; id: string }
  ): { id: string; remoteId: string; from: string; date: number }[] {
    const useKeysetOrder = Boolean(folder || cursor)
    const params: (string | number)[] = [accountId]
    let folderSql = ''
    if (folder) {
      folderSql = folder.role === 'custom' ? 'AND folder_role = ? AND folder_name = ?' : 'AND folder_role = ?'
      params.push(folder.role)
      if (folder.role === 'custom') params.push(folder.name)
    }
    let cursorSql = ''
    if (cursor) {
      // `date <= ?` gives SQLite an index range bound on `date` before filtering ties on `id < ?`
      cursorSql = 'AND date <= ? AND (date < ? OR (date = ? AND id < ?))'
      params.push(cursor.date, cursor.date, cursor.date, cursor.id)
    }
    params.push(limit)
    const orderSql = useKeysetOrder ? 'ORDER BY date DESC, id DESC' : 'ORDER BY date DESC'
    const rows = this.db
      .prepare(
        `SELECT id, remote_id, from_json, date FROM messages
         WHERE account_id = ? AND ${UNJUDGED_SENDER_SQL}
         ${folderSql}
         ${cursorSql}
         ${orderSql} LIMIT ?`
      )
      .all(...params) as {
      id: string
      remote_id: string
      from_json: string
      date: number
    }[]
    return rows.map((r) => ({
      id: r.id,
      remoteId: r.remote_id,
      from: (JSON.parse(r.from_json) as { email?: string }).email || '',
      date: r.date
    }))
  }

  /** Stores what the mail server says about the sender of a message that is already here. */
  setSenderVerdict(messageId: string, verdict: { verified: boolean | undefined; refused: boolean }): void {
    if (verdict.verified === undefined) return
    if (this.usesSplitBodies()) {
      const row = this.stmt('SELECT thread_id FROM messages WHERE id = ?').get(messageId) as
        | { thread_id: string }
        | undefined
      if (!row) return
      this.stmt('UPDATE messages SET sender_verified = ? WHERE id = ?').run(storedVerdict(verdict.verified), messageId)
      if (verdict.refused) {
        this.stmt(
          "UPDATE message_bodies SET calendar_invite_json = json_set(calendar_invite_json, '$.senderRefused', json('true')) WHERE message_id = ? AND calendar_invite_json IS NOT NULL AND calendar_invite_json <> ''"
        ).run(messageId)
      }
      this.refreshThreadUnsubscribe(row.thread_id)
      return
    }
    const row = this.db
      .prepare('SELECT thread_id, calendar_invite_json FROM messages WHERE id = ?')
      .get(messageId) as { thread_id: string; calendar_invite_json: string | null } | undefined
    if (!row) return
    this.db.prepare('UPDATE messages SET sender_verified = ? WHERE id = ?').run(storedVerdict(verdict.verified), messageId)
    if (verdict.refused && row.calendar_invite_json) {
      this.db
        .prepare("UPDATE messages SET calendar_invite_json = json_set(calendar_invite_json, '$.senderRefused', json('true')) WHERE id = ?")
        .run(messageId)
    }
    this.refreshThreadUnsubscribe(row.thread_id)
  }

  getCachedMessageIds(accountId: string): Set<string> {
    const rows = this.stmt('SELECT id FROM messages WHERE account_id = ?').all(accountId) as { id: string }[]
    return new Set(rows.map((r) => r.id))
  }

  updateLocalMessageFlagsById(messageId: string, isRead: boolean, isStarred: boolean): void {
    const row = this.stmt(
      'SELECT id, account_id, thread_id, is_read, is_starred, date FROM messages WHERE id = ?'
    ).get(messageId) as
      | { id: string; account_id: string; thread_id: string; is_read: number; is_starred: number; date: number }
      | undefined
    if (!row) return

    const guard = this.getActiveMutation(row.thread_id)
    const nextRead = guard && row.date <= guard.recordedAt && guard.isRead !== undefined ? guard.isRead : isRead
    const nextStarred =
      guard && row.date <= guard.recordedAt && guard.isStarred !== undefined ? guard.isStarred : isStarred
    const rVal = nextRead ? 1 : 0
    const sVal = nextStarred ? 1 : 0

    if (row.is_read === rVal && row.is_starred === sVal) return

    this.stmt('UPDATE messages SET is_read = ?, is_starred = ? WHERE id = ?').run(rVal, sVal, row.id)
    const agg = this.stmt(
      'SELECT MIN(is_read) AS all_read, MAX(is_starred) AS any_starred FROM messages WHERE thread_id = ?'
    ).get(row.thread_id) as { all_read: number | null; any_starred: number | null } | undefined
    if (agg) {
      this.stmt('UPDATE threads SET is_read = ?, is_starred = ? WHERE id = ?').run(
        agg.all_read ?? rVal,
        agg.any_starred ?? sVal,
        row.thread_id
      )
    }
    this.markAccountMailChanged(row.account_id)
  }

  updateLocalMessageFlagsByRemoteId(
    accountId: string,
    remoteId: string,
    isRead: boolean,
    isStarred: boolean
  ): void {
    const row = this.stmt(
      'SELECT id, thread_id, is_read, is_starred, date FROM messages WHERE account_id = ? AND remote_id = ?'
    ).get(accountId, remoteId) as
      | { id: string; thread_id: string; is_read: number; is_starred: number; date: number }
      | undefined
    if (!row) return

    const guard = this.getActiveMutation(row.thread_id)
    const nextRead = guard && row.date <= guard.recordedAt && guard.isRead !== undefined ? guard.isRead : isRead
    const nextStarred =
      guard && row.date <= guard.recordedAt && guard.isStarred !== undefined ? guard.isStarred : isStarred
    const rVal = nextRead ? 1 : 0
    const sVal = nextStarred ? 1 : 0

    if (row.is_read === rVal && row.is_starred === sVal) return

    this.stmt('UPDATE messages SET is_read = ?, is_starred = ? WHERE id = ?').run(rVal, sVal, row.id)
    const agg = this.stmt(
      'SELECT MIN(is_read) AS all_read, MAX(is_starred) AS any_starred FROM messages WHERE thread_id = ?'
    ).get(row.thread_id) as { all_read: number | null; any_starred: number | null } | undefined
    if (agg) {
      this.stmt('UPDATE threads SET is_read = ?, is_starred = ? WHERE id = ?').run(
        agg.all_read ?? rVal,
        agg.any_starred ?? sVal,
        row.thread_id
      )
    }
    this.markAccountMailChanged(accountId)
  }

  updateLocalMessageLabelsByRemoteId(
    accountId: string,
    remoteId: string,
    patch: {
      isRead: boolean
      isStarred: boolean
      isDraft: boolean
      folderRole: Folder['role']
      folderName: string
      labels: string[]
    }
  ): boolean {
    const row = this.db
      .prepare('SELECT id, thread_id, date FROM messages WHERE account_id = ? AND remote_id = ?')
      .get(accountId, remoteId) as { id: string; thread_id: string; date: number } | undefined
    if (!row) return false

    const guard = this.getActiveMutation(row.thread_id)
    if (guard && row.date <= guard.recordedAt) {
      if (guard.deleted) return true
      if (guard.folderRole && patch.folderRole !== guard.folderRole) {
        return true
      }
    }

    const nextRead =
      guard && row.date <= guard.recordedAt && guard.isRead !== undefined ? guard.isRead : patch.isRead
    const nextStarred =
      guard && row.date <= guard.recordedAt && guard.isStarred !== undefined ? guard.isStarred : patch.isStarred

    this.db
      .prepare(
        `UPDATE messages
         SET is_read = ?, is_starred = ?, is_draft = ?, folder_role = ?, folder_name = ?, labels_json = ?
         WHERE id = ?`
      )
      .run(
        nextRead ? 1 : 0,
        nextStarred ? 1 : 0,
        patch.isDraft ? 1 : 0,
        patch.folderRole,
        patch.folderName,
        JSON.stringify(patch.labels),
        row.id
      )

    this.recomputeThreadFromMessages(row.thread_id)
    this.markAccountMailChanged(accountId)
    return true
  }

  /**
   * Pure single-pass derivation of the 7 denormalized `threads` sort/flag columns from a thread's
   * messages (expected ordered by `date DESC`). Shared by `computeThreadRollup`, `moveThreads`,
   * and `deleteFolderCascade` so every mutation path produces identical values.
   */
  private deriveThreadFieldsFromMessages(
    rows: Array<{
      date: unknown
      is_draft: unknown
      is_sent: unknown
      from_json: unknown
      folder_role: unknown
    }>,
    effectiveRole: string,
    lastDate: number
  ): {
    receivedAt: number
    receivedAtAll: number
    sentAt: number | null
    draftAt: number | null
    latestExternalFrom: string | null
    hasDraft: boolean
    hasSent: boolean
  } {
    let hasDraft = false
    let hasSent = false
    let maxAnySentDate: number | null = null
    let maxNonBinnedDraftDate: number | null = null
    let receivedAtNonBinned: number | null = null
    let receivedAtAllFound: number | null = null
    let externalFromNonBinned: string | null = null
    let externalFromAll: string | null = null

    for (const r of rows) {
      const role = r.folder_role ? String(r.folder_role) : ''
      const isBinned = role === 'trash' || role === 'junk'
      const isDraft = Boolean(r.is_draft)
      const isSent = Boolean(r.is_sent)
      const d = Number(r.date)

      if (isDraft && !isBinned) {
        hasDraft = true
        if (maxNonBinnedDraftDate === null) maxNonBinnedDraftDate = d
      }
      if (isSent) {
        if (maxAnySentDate === null) maxAnySentDate = d
        if (!isBinned) hasSent = true
      }
      if (!isDraft && (!isSent || role === 'inbox')) {
        const fromJson = r.from_json !== null && r.from_json !== undefined ? String(r.from_json) : null
        if (receivedAtAllFound === null) {
          receivedAtAllFound = d
          externalFromAll = fromJson
        }
        if (!isBinned && receivedAtNonBinned === null) {
          receivedAtNonBinned = d
          externalFromNonBinned = fromJson
        }
      }
    }

    const threadIsBinned = effectiveRole === 'trash' || effectiveRole === 'junk'
    const receivedAt = receivedAtNonBinned ?? lastDate
    const receivedAtAll = receivedAtAllFound ?? lastDate
    const sentAt = effectiveRole === 'sent' || hasSent ? (maxAnySentDate ?? lastDate) : null
    const draftAt =
      !threadIsBinned && (effectiveRole === 'drafts' || hasDraft) ? (maxNonBinnedDraftDate ?? lastDate) : null
    const latestExternalFrom = threadIsBinned ? externalFromAll : externalFromNonBinned

    return {
      receivedAt,
      receivedAtAll,
      sentAt,
      draftAt,
      latestExternalFrom,
      hasDraft,
      hasSent
    }
  }

  /**
   * Normalizes a thread's `folder_name` and `labels` to a deduplicated set of Unicode-lowercased
   * label keys (shared between live maintenance and the one-time backfill migration).
   */
  private normalizeThreadLabelSet(folderName: string | null | undefined, labels: string[]): Set<string> {
    const normalized = new Set<string>()
    if (folderName) {
      const low = folderName.toLowerCase()
      if (low) normalized.add(low)
    }
    for (const l of labels) {
      if (typeof l === 'string' && l.length > 0) {
        normalized.add(l.toLowerCase())
      }
    }
    return normalized
  }

  /** Rebuilds `thread_labels` across all threads using JS Unicode `.toLowerCase()` via `eb_lower`. */
  private backfillThreadLabelsUnicode(): void {
    this.db.function('eb_lower', { deterministic: true }, (v) => String(v ?? '').toLowerCase())
    this.db.exec('DROP INDEX IF EXISTS idx_thread_labels_thread')
    this.db.exec('DELETE FROM thread_labels')
    this.db.exec(`
      INSERT OR IGNORE INTO thread_labels (label, received_at_all, thread_id)
      SELECT eb_lower(folder_name), COALESCE(received_at_all, last_message_at), id
      FROM threads
      WHERE folder_name IS NOT NULL AND folder_name != '';

      INSERT OR IGNORE INTO thread_labels (label, received_at_all, thread_id)
      SELECT eb_lower(CAST(je.value AS TEXT)), COALESCE(t.received_at_all, t.last_message_at), t.id
      FROM threads t, json_each(t.labels_json) je
      WHERE t.labels_json IS NOT NULL AND t.labels_json != '' AND t.labels_json != '[]'
        AND json_valid(t.labels_json)
        AND je.value IS NOT NULL AND CAST(je.value AS TEXT) != '';
    `)
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_thread_labels_thread ON thread_labels(thread_id)')
  }

  /**
   * Synchronizes the normalized `WITHOUT ROWID` `thread_labels` table for one thread using its
   * current `received_at_all`, `folder_name`, and `labels` (Unicode case-insensitive, deduplicated).
   */
  private syncThreadLabels(
    threadId: string,
    receivedAtAll: number,
    folderName: string | null | undefined,
    labels: string[]
  ): void {
    const normalized = this.normalizeThreadLabelSet(folderName, labels)
    this.stmt('DELETE FROM thread_labels WHERE thread_id = ?').run(threadId)
    if (normalized.size === 0) return
    const ins = this.stmt('INSERT OR IGNORE INTO thread_labels (label, received_at_all, thread_id) VALUES (?, ?, ?)')
    for (const label of normalized) {
      ins.run(label, receivedAtAll, threadId)
    }
  }

  private syncThreadLabelsForThread(threadId: string): void {
    const row = this.stmt(
      'SELECT received_at_all, last_message_at, folder_name, labels_json FROM threads WHERE id = ?'
    ).get(threadId) as
      | {
          received_at_all: number | null
          last_message_at: number
          folder_name: string | null
          labels_json: string | null
        }
      | undefined
    if (!row) return
    let labels: string[] = []
    try {
      const parsed = JSON.parse(row.labels_json || '[]')
      if (Array.isArray(parsed)) labels = parsed.filter((v): v is string => typeof v === 'string')
    } catch {
      labels = []
    }
    this.syncThreadLabels(threadId, Number(row.received_at_all ?? row.last_message_at), row.folder_name, labels)
  }

  private syncThreadDerivedColumns(
    threadId: string,
    overrides: { folderRole: string; folderName: string; labels?: string[] }
  ): void {
    const thread = this.stmt('SELECT last_message_at, labels_json FROM threads WHERE id = ?').get(threadId) as
      | { last_message_at: number; labels_json: string | null }
      | undefined
    if (!thread) return
    const msgRows = this.stmt(
      `SELECT date, is_draft, is_sent, from_json, folder_role
       FROM messages
       WHERE thread_id = ?
       ORDER BY date DESC`
    ).all(threadId) as Record<string, unknown>[]
    const derived = this.deriveThreadFieldsFromMessages(
      msgRows as Array<{ date: unknown; is_draft: unknown; is_sent: unknown; from_json: unknown; folder_role: unknown }>,
      overrides.folderRole,
      Number(thread.last_message_at)
    )
    this.stmt(`
        UPDATE threads
        SET received_at = ?, received_at_all = ?, sent_at = ?, draft_at = ?,
            latest_external_from_json = ?, has_draft = ?, has_sent = ?
        WHERE id = ?
      `).run(
      derived.receivedAt,
      derived.receivedAtAll,
      derived.sentAt,
      derived.draftAt,
      derived.latestExternalFrom,
      derived.hasDraft ? 1 : 0,
      derived.hasSent ? 1 : 0,
      threadId
    )
    let labels = overrides.labels
    if (!labels) {
      try {
        const parsed = JSON.parse(thread.labels_json || '[]')
        labels = Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
      } catch {
        labels = []
      }
    }
    this.syncThreadLabels(threadId, derived.receivedAtAll, overrides.folderName, labels)
  }

  /**
   * Computes all thread rollup fields (distinct message count, latest date/subject/snippet/from,
   * read/starred/attachments flags, effective folder role/name, waiting_since, merged labels,
   * unsubscribe link/mailto, and the 7 denormalized sort/flag columns) in a single date-DESC
   * ordered pass over the thread's small message columns.
   */
  private computeThreadRollup(
    threadId: string,
    fallbackRole = 'archive',
    fallbackName = 'Archive'
  ): {
    cnt: number
    lastDate: number
    allRead: boolean
    anyStarred: boolean
    anyAtt: boolean
    lastSubject: string | null
    lastSnippet: string | null
    lastFrom: string | null
    effectiveRole: string
    effectiveName: string
    waitingSince: number | null
    mergedLabels: string[]
    unsubscribeUrl: string | null
    unsubscribeMailto: string | null
    receivedAt: number
    receivedAtAll: number
    sentAt: number | null
    draftAt: number | null
    latestExternalFrom: string | null
    hasDraft: boolean
    hasSent: boolean
  } | null {
    const rows = this.stmt(
      `SELECT id, message_id_header, date, is_read, is_starred, is_draft, is_sent,
              has_attachments, subject, snippet, from_json, folder_role, folder_name,
              labels_json, sender_verified, unsubscribe_url, unsubscribe_mailto
       FROM messages
       WHERE thread_id = ?
       ORDER BY date DESC`
    ).all(threadId) as Record<string, unknown>[]

    if (rows.length === 0) return null

    const distinctKeys = new Set<string>()
    const mergedLabels = new Set<string>()
    let allRead = true
    let anyStarred = false
    let anyAtt = false
    let anyUnsub = false
    let lastNonDraftIsSent: number | null = null
    let lastNonDraftDate: number | null = null
    let inboxFolderName: string | null = null
    let firstNonSentRole: string | null = null
    let firstNonSentName: string | null = null

    // A discarded draft says nothing about where the conversation is or how it ends, unless nothing else is left
    const isDiscarded = (r: Record<string, unknown>): boolean =>
      isDiscardedDraft({ isDraft: Boolean(r.is_draft), folderRole: String(r.folder_role ?? '') })
    const newest = rows.find((r) => !isDiscarded(r)) ?? rows[0]
    const lastDate = Number(newest.date)
    const lastSubject = newest.subject !== null && newest.subject !== undefined ? String(newest.subject) : null
    const lastSnippet = newest.snippet !== null && newest.snippet !== undefined ? String(newest.snippet) : null
    const lastFrom = newest.from_json !== null && newest.from_json !== undefined ? String(newest.from_json) : null
    const firstAnyRole = newest.folder_role ? String(newest.folder_role) : null
    const firstAnyName = newest.folder_name ? String(newest.folder_name) : null

    for (const r of rows) {
      const hdr = String(r.message_id_header ?? '').trim()
      distinctKeys.add(hdr !== '' ? hdr.toLowerCase() : String(r.id))
      if (!r.is_read) allRead = false
      if (r.is_starred) anyStarred = true
      if (r.has_attachments) anyAtt = true
      if (r.unsubscribe_url || r.unsubscribe_mailto) anyUnsub = true

      if (lastNonDraftIsSent === null && !r.is_draft) {
        lastNonDraftIsSent = Number(r.is_sent)
        lastNonDraftDate = Number(r.date)
      }

      const role = r.folder_role ? String(r.folder_role) : null
      const fname = r.folder_name ? String(r.folder_name) : null
      if (inboxFolderName === null && role === 'inbox' && fname) {
        inboxFolderName = fname
      }
      if (firstNonSentRole === null && role !== 'sent' && !isDiscarded(r)) {
        firstNonSentRole = role
        firstNonSentName = fname
      }

      const labelsJson = r.labels_json
      if (typeof labelsJson === 'string' && labelsJson !== '' && labelsJson !== '[]') {
        try {
          const parsed = JSON.parse(labelsJson) as string[]
          if (Array.isArray(parsed)) {
            for (const l of parsed) mergedLabels.add(l)
          }
        } catch {
          // ignore malformed labels_json
        }
      }
    }

    const lastFolderRole = firstNonSentRole ?? firstAnyRole
    const lastFolderName = firstNonSentRole !== null ? firstNonSentName : firstAnyName
    const effectiveRole = inboxFolderName ? 'inbox' : lastFolderRole || fallbackRole
    const effectiveName = inboxFolderName || lastFolderName || fallbackName
    const waitingSince =
      !['drafts', 'trash', 'junk'].includes(effectiveRole) && lastNonDraftIsSent === 1
        ? lastNonDraftDate
        : null

    let unsubscribeUrl: string | null = null
    let unsubscribeMailto: string | null = null
    if (anyUnsub) {
      const unsub = threadUnsubscribeMessage(rows.map((r) => this.mapUnsubscribeSource(r)))
      unsubscribeUrl = unsub?.unsubscribeUrl ?? null
      unsubscribeMailto = unsub?.unsubscribeMailto ?? null
    }

    const derived = this.deriveThreadFieldsFromMessages(
      rows as Array<{ date: unknown; is_draft: unknown; is_sent: unknown; from_json: unknown; folder_role: unknown }>,
      effectiveRole,
      lastDate
    )

    return {
      cnt: distinctKeys.size,
      lastDate,
      allRead,
      anyStarred,
      anyAtt,
      lastSubject,
      lastSnippet,
      lastFrom,
      effectiveRole,
      effectiveName,
      waitingSince,
      mergedLabels: Array.from(mergedLabels),
      unsubscribeUrl,
      unsubscribeMailto,
      ...derived
    }
  }

  recomputeThreadFromMessages(threadId: string): void {
    const rollup = this.computeThreadRollup(threadId, 'archive', 'Archive')
    if (!rollup || rollup.cnt === 0) {
      this.stmt('DELETE FROM threads WHERE id = ?').run(threadId)
      return
    }

    this.stmt(`
        UPDATE threads
        SET message_count = ?, last_message_at = COALESCE(?, last_message_at),
            is_read = ?, is_starred = ?, has_attachments = ?,
            subject = COALESCE(?, subject), snippet = COALESCE(?, snippet),
            waiting_since = ?, latest_from_json = COALESCE(?, latest_from_json),
            folder_role = ?, folder_name = ?, labels_json = ?,
            unsubscribe_url = ?, unsubscribe_mailto = ?,
            received_at = ?, received_at_all = ?, sent_at = ?, draft_at = ?,
            latest_external_from_json = ?, has_draft = ?, has_sent = ?
        WHERE id = ?
      `).run(
      rollup.cnt,
      rollup.lastDate,
      rollup.allRead ? 1 : 0,
      rollup.anyStarred ? 1 : 0,
      rollup.anyAtt ? 1 : 0,
      rollup.lastSubject,
      rollup.lastSnippet,
      rollup.waitingSince,
      rollup.lastFrom,
      rollup.effectiveRole,
      rollup.effectiveName,
      JSON.stringify(rollup.mergedLabels),
      rollup.unsubscribeUrl,
      rollup.unsubscribeMailto,
      rollup.receivedAt,
      rollup.receivedAtAll,
      rollup.sentAt,
      rollup.draftAt,
      rollup.latestExternalFrom,
      rollup.hasDraft ? 1 : 0,
      rollup.hasSent ? 1 : 0,
      threadId
    )
    this.syncThreadLabels(threadId, rollup.receivedAtAll, rollup.effectiveName, rollup.mergedLabels)
  }

  private refreshThreadUnsubscribe(threadId: string): void {
    const rows = this.stmt(
      `SELECT from_json, date, is_sent, is_draft, folder_role, sender_verified, unsubscribe_url, unsubscribe_mailto
       FROM messages WHERE thread_id = ?`
    ).all(threadId) as Record<string, unknown>[]
    const m = threadUnsubscribeMessage(rows.map((r) => this.mapUnsubscribeSource(r)))
    this.stmt('UPDATE threads SET unsubscribe_url = ?, unsubscribe_mailto = ? WHERE id = ?').run(
      m?.unsubscribeUrl ?? null,
      m?.unsubscribeMailto ?? null,
      threadId
    )
  }

  private mapUnsubscribeSource(r: Record<string, unknown>): UnsubscribeRow {
    return {
      from: JSON.parse(String(r.from_json || '{}')),
      date: Number(r.date),
      isSent: Boolean(r.is_sent),
      isDraft: Boolean(r.is_draft),
      folderRole: String(r.folder_role || ''),
      senderVerified: senderVerdict(r.sender_verified),
      unsubscribeUrl: r.unsubscribe_url ? String(r.unsubscribe_url) : undefined,
      unsubscribeMailto: r.unsubscribe_mailto ? String(r.unsubscribe_mailto) : undefined
    }
  }

  setThreadRead(threadIds: string[], isRead: boolean): void {
    if (threadIds.length === 0) return
    const ph = threadIds.map(() => '?').join(',')
    this.db.prepare(`UPDATE threads SET is_read = ? WHERE id IN (${ph})`).run(isRead ? 1 : 0, ...threadIds)
    this.db.prepare(`UPDATE messages SET is_read = ? WHERE thread_id IN (${ph})`).run(isRead ? 1 : 0, ...threadIds)
    this.recordThreadMutation(threadIds, { isRead }, 30_000)
  }

  setThreadStarred(threadIds: string[], isStarred: boolean): void {
    if (threadIds.length === 0) return
    const ph = threadIds.map(() => '?').join(',')
    this.db.prepare(`UPDATE threads SET is_starred = ? WHERE id IN (${ph})`).run(isStarred ? 1 : 0, ...threadIds)
    this.recordThreadMutation(threadIds, { isStarred }, 30_000)
  }

  // Splits each conversation's messages into rows that move with the conversation (see messagesActedOn)
  // and rows that stay in place (e.g. Sent copies on non-Gmail accounts or previously-trashed rows on Undo).
  // Gmail moves whole conversations, so there every row follows unless held by `stay`.
  private planThreadMessageMoves(
    threadIds: string[],
    targetRole: Folder['role'],
    stay: Set<string>
  ): Map<
    string,
    {
      thread: {
        folder_role: Folder['role']
        folder_name: string | null
        last_message_at: number
        labels_json: string | null
        provider: string
      }
      movingIds: string[]
      stayedIds: string[]
      postMoveRows: Array<{
        date: number
        is_draft: number
        is_sent: number
        from_json: string | null
        folder_role: string
      }>
    }
  > {
    const result = new Map<
      string,
      {
        thread: {
          folder_role: Folder['role']
          folder_name: string | null
          last_message_at: number
          labels_json: string | null
          provider: string
        }
        movingIds: string[]
        stayedIds: string[]
        postMoveRows: Array<{
          date: number
          is_draft: number
          is_sent: number
          from_json: string | null
          folder_role: string
        }>
      }
    >()
    const threadOf = this.stmt(
      'SELECT t.folder_role, t.folder_name, t.last_message_at, t.labels_json, a.provider FROM threads t LEFT JOIN accounts a ON a.id = t.account_id WHERE t.id = ?'
    )
    const messagesOf = this.stmt(
      'SELECT id, date, is_draft, is_sent, from_json, folder_role, folder_name FROM messages WHERE thread_id = ? ORDER BY date DESC'
    )
    for (const tid of threadIds) {
      const thread = threadOf.get(tid) as
        | {
            folder_role: Folder['role']
            folder_name: string | null
            last_message_at: number
            labels_json: string | null
            provider: string
          }
        | undefined
      if (!thread) continue
      const rawMessages = messagesOf.all(tid) as {
        id: string
        date: number
        is_draft: number
        is_sent: number
        from_json: string | null
        folder_role: Folder['role']
        folder_name: string | null
      }[]
      const messages = rawMessages.map((m) => ({
        id: m.id,
        folderRole: m.folder_role,
        folderName: m.folder_name ?? undefined
      }))
      const from = { folderRole: thread.folder_role, folderName: thread.folder_name ?? undefined }
      const acted =
        thread.provider === 'gmail'
          ? messages
          : messagesActedOn(messages, from, 'move', targetRole, sentCopiesStay(thread.provider))
      const actedSet = new Set(acted.map((m) => m.id))
      const movingIds: string[] = []
      const stayedIds: string[] = []
      const postMoveRows: Array<{
        date: number
        is_draft: number
        is_sent: number
        from_json: string | null
        folder_role: string
      }> = []
      for (const m of rawMessages) {
        const moves = actedSet.has(m.id) && !stay.has(m.id)
        if (moves) movingIds.push(m.id)
        else stayedIds.push(m.id)
        postMoveRows.push({
          date: Number(m.date),
          is_draft: Number(m.is_draft),
          is_sent: Number(m.is_sent),
          from_json: m.from_json,
          folder_role: moves ? targetRole : m.folder_role
        })
      }
      result.set(tid, { thread, movingIds, stayedIds, postMoveRows })
    }
    return result
  }

  /** What Undo of a move to Trash leaves there: the messages that were in Trash before that move. */
  messagesTrashedBefore(threadId: string): Set<string> {
    const thread = this.db.prepare('SELECT folder_role FROM threads WHERE id = ?').get(threadId) as { folder_role: string } | undefined
    return (thread?.folder_role === 'trash' && this.trashedBefore.get(threadId)) || new Set()
  }

  private rememberTrashed(threadIds: string[]): void {
    const inTrash = this.db.prepare("SELECT id FROM messages WHERE thread_id = ? AND folder_role = 'trash'")
    const elsewhere = this.db.prepare("SELECT 1 FROM messages WHERE thread_id = ? AND folder_role <> 'trash' LIMIT 1")
    for (const tid of threadIds) {
      const ids = (inTrash.all(tid) as { id: string }[]).map((m) => m.id)
      this.trashedBefore.delete(tid)
      if (ids.length > 0 && elsewhere.get(tid)) this.trashedBefore.set(tid, new Set(ids))
    }
    // Undo is offered for the latest moves only
    for (const tid of [...this.trashedBefore.keys()].slice(0, -1000)) this.trashedBefore.delete(tid)
  }

  /** `stay` are messages of these conversations that are left where they are. */
  moveThreads(threadIds: string[], folderRole: Folder['role'], folderName?: string, opts?: { undo?: boolean; stay?: readonly string[] }): void {
    if (threadIds.length === 0) return
    const uniqueThreadIds = Array.from(new Set(threadIds))
    const name = folderName || folderRole.charAt(0).toUpperCase() + folderRole.slice(1)

    this.runInTransaction(() => {
      const stay = new Set([...(opts?.stay ?? []), ...(opts?.undo ? uniqueThreadIds.flatMap((tid) => [...this.messagesTrashedBefore(tid)]) : [])])
      const planByThread = this.planThreadMessageMoves(uniqueThreadIds, folderRole, stay)
      if (folderRole === 'trash') this.rememberTrashed(uniqueThreadIds)

      if (folderRole === 'custom' && folderName) {
        // Combine folder_role, folder_name, labels_json, and denormalized columns into a single UPDATE per thread/message.
        const updateThread = this.stmt(`
            UPDATE threads
            SET folder_role = ?, folder_name = ?, snoozed_until = NULL, labels_json = ?,
                received_at = ?, received_at_all = ?, sent_at = ?, draft_at = ?,
                latest_external_from_json = ?, has_draft = ?, has_sent = ?
            WHERE id = ?
          `)
        const moveAllInThread = this.stmt(
          'UPDATE messages SET folder_role = ?, folder_name = ?, labels_json = ? WHERE thread_id = ?'
        )
        const moveMessageWithLabels = this.stmt(
          'UPDATE messages SET folder_role = ?, folder_name = ?, labels_json = ? WHERE id = ?'
        )
        const updateMessageLabelsOnly = this.stmt('UPDATE messages SET labels_json = ? WHERE id = ?')

        for (const tid of uniqueThreadIds) {
          const plan = planByThread.get(tid)
          if (!plan) continue
          const prev = plan.thread
          let labels: string[] = []
          try {
            labels = JSON.parse(prev.labels_json || '[]') as string[]
          } catch {
            labels = []
          }
          const prevCustomNameLow =
            prev.folder_role === 'custom' && prev.folder_name && prev.folder_name.toLowerCase() !== folderName.toLowerCase()
              ? prev.folder_name.toLowerCase()
              : null
          const nextLabels = Array.from(
            new Set([
              ...labels.filter((l) => l !== 'INBOX' && (!prevCustomNameLow || l.toLowerCase() !== prevCustomNameLow)),
              folderName
            ])
          )
          const serialized = JSON.stringify(nextLabels)
          const derived = this.deriveThreadFieldsFromMessages(plan.postMoveRows, folderRole, Number(prev.last_message_at))
          updateThread.run(
            folderRole,
            name,
            serialized,
            derived.receivedAt,
            derived.receivedAtAll,
            derived.sentAt,
            derived.draftAt,
            derived.latestExternalFrom,
            derived.hasDraft ? 1 : 0,
            derived.hasSent ? 1 : 0,
            tid
          )
          this.syncThreadLabels(tid, derived.receivedAtAll, name, nextLabels)

          if (plan.stayedIds.length === 0) {
            if (plan.movingIds.length > 0) moveAllInThread.run(folderRole, name, serialized, tid)
          } else {
            for (const id of plan.movingIds) moveMessageWithLabels.run(folderRole, name, serialized, id)
            for (const id of plan.stayedIds) updateMessageLabelsOnly.run(serialized, id)
          }
        }
      } else {
        const updateThread = this.stmt(`
            UPDATE threads
            SET folder_role = ?, folder_name = ?, snoozed_until = NULL,
                received_at = ?, received_at_all = ?, sent_at = ?, draft_at = ?,
                latest_external_from_json = ?, has_draft = ?, has_sent = ?
            WHERE id = ?
          `)
        const moveAllInThread = this.stmt('UPDATE messages SET folder_role = ?, folder_name = ? WHERE thread_id = ?')
        const moveMessage = this.stmt('UPDATE messages SET folder_role = ?, folder_name = ? WHERE id = ?')
        for (const tid of uniqueThreadIds) {
          const plan = planByThread.get(tid)
          if (!plan) continue
          const prev = plan.thread
          // A conversation with a message left in the Inbox goes on showing there
          const inInbox = folderRole === 'junk' && plan.postMoveRows.some((m) => m.folder_role === 'inbox')
          const derived = this.deriveThreadFieldsFromMessages(
            plan.postMoveRows,
            inInbox ? 'inbox' : folderRole,
            Number(prev.last_message_at)
          )
          updateThread.run(
            inInbox ? 'inbox' : folderRole,
            inInbox ? 'Inbox' : name,
            derived.receivedAt,
            derived.receivedAtAll,
            derived.sentAt,
            derived.draftAt,
            derived.latestExternalFrom,
            derived.hasDraft ? 1 : 0,
            derived.hasSent ? 1 : 0,
            tid
          )
          let existingLabels: string[] = []
          try {
            const parsed = JSON.parse(prev.labels_json || '[]')
            if (Array.isArray(parsed)) existingLabels = parsed.filter((v): v is string => typeof v === 'string')
          } catch {
            existingLabels = []
          }
          this.syncThreadLabels(tid, derived.receivedAtAll, inInbox ? 'Inbox' : name, existingLabels)

          if (plan.stayedIds.length === 0) {
            if (plan.movingIds.length > 0) moveAllInThread.run(folderRole, name, tid)
          } else {
            for (const id of plan.movingIds) moveMessage.run(folderRole, name, id)
          }
        }
      }

      this.recordThreadMutation(uniqueThreadIds, { deleted: false, folderRole, folderName: name }, 90_000)
    })
  }

  snoozeThreads(threadIds: string[], untilMs: number | null): void {
    const ph = threadIds.map(() => '?').join(',')
    this.db.prepare(`UPDATE threads SET snoozed_until = ? WHERE id IN (${ph})`).run(untilMs, ...threadIds)
  }

  /** Earliest future `snoozed_until` among Inbox threads for an account, or `null` when none are snoozed. */
  getNextInboxSnoozeExpiry(accountId: string, now = Date.now()): number | null {
    const row = this.db
      .prepare(
        `SELECT MIN(snoozed_until) AS next_expiry
         FROM threads
         WHERE account_id = ? AND folder_role = 'inbox' AND snoozed_until IS NOT NULL AND snoozed_until > ?`
      )
      .get(accountId, now) as { next_expiry: number | null } | undefined
    return row && typeof row.next_expiry === 'number' && Number.isFinite(row.next_expiry)
      ? row.next_expiry
      : null
  }

  setThreadWaitingSince(threadId: string, waitingSince: number | null): void {
    this.db.prepare('UPDATE threads SET waiting_since = ? WHERE id = ?').run(waitingSince, threadId)
  }

  // IMAP UIDs are numbered per folder, so a new UID is recorded on the one message row it belongs to
  updateMessageRemoteId(messageId: string, newRemoteId: string): void {
    this.db.prepare(`UPDATE messages SET remote_id = ? WHERE id = ?`).run(newRemoteId, messageId)
  }

  updateMessageBodyHtml(messageId: string, bodyHtml: string): void {
    if (!messageId) return
    if (this.usesSplitBodies()) {
      const info = this.stmt('UPDATE message_bodies SET body_html = ? WHERE message_id = ?').run(bodyHtml, messageId)
      if (Number(info.changes) === 0) {
        const exists = this.stmt('SELECT 1 FROM messages WHERE id = ?').get(messageId)
        if (exists) {
          this.stmt(
            "INSERT INTO message_bodies (message_id, calendar_invite_json, body_text, body_html) VALUES (?, NULL, '', ?) ON CONFLICT(message_id) DO UPDATE SET body_html = excluded.body_html"
          ).run(messageId, bodyHtml)
        }
      }
      return
    }
    this.stmt('UPDATE messages SET body_html = ? WHERE id = ?').run(bodyHtml, messageId)
  }

  deleteThreadsPermanently(threadIds: string[]): void {
    if (threadIds.length === 0) return
    const ph = threadIds.map(() => '?').join(',')
    const msgs = this.db
      .prepare(`SELECT account_id, remote_id FROM messages WHERE thread_id IN (${ph})`)
      .all(...threadIds) as { account_id: string; remote_id: string }[]
    this.recordDeletedRemoteIds(msgs, 90_000)
    this.recordThreadMutation(threadIds, { deleted: true }, 90_000)
    this.runInTransaction(() => {
      this.deleteMessageFtsByThreadIds(threadIds)
      this.forgetThreadText(threadIds)
      this.db.prepare(`DELETE FROM threads WHERE id IN (${ph})`).run(...threadIds)
    })
  }

  /**
   * Fast indexed per-account thread count in `trash` or `junk` (avoids paging through tens of
   * thousands of full ThreadSummary rows just to populate the Empty Trash/Junk confirmation dialog).
   */
  countThreadsInFolderByAccount(role: 'trash' | 'junk', accountIds?: string[]): Map<string, number> {
    const counts = new Map<string, number>()
    const where = ['folder_role = ?']
    const params: string[] = [role]
    if (accountIds && accountIds.length > 0) {
      const unique = Array.from(new Set(accountIds))
      where.push(`account_id IN (${unique.map(() => '?').join(',')})`)
      params.push(...unique)
    }
    const rows = this.db
      .prepare(`SELECT account_id, COUNT(*) AS cnt FROM threads WHERE ${where.join(' AND ')} GROUP BY account_id`)
      .all(...params) as { account_id: string; cnt: number }[]
    for (const r of rows) {
      counts.set(String(r.account_id), Number(r.cnt))
    }
    return counts
  }

  /**
   * Deletes for good the messages of these conversations that are themselves in Trash or Junk, and
   * returns what was deleted so exactly that can be deleted on the server too. A conversation shown
   * in Trash or Junk can also hold mail filed elsewhere; that mail stays, in its own folder.
   */
  deleteMessagesInFolder(threadIds: string[], role: 'trash' | 'junk'): ThreadMutationSnapshot[] {
    if (threadIds.length === 0) return []
    return this.runInTransaction(() => {
      const snapshots: ThreadMutationSnapshot[] = []
      const emptied: string[] = []
      const byThread = new Map<
        string,
        {
          id: string
          accountId: string
          remoteId: string
          messageIdHeader?: string
          sender: string
          folderRole: Folder['role']
          folderName: string
        }[]
      >()
      const QUERY_CHUNK = 400
      for (let i = 0; i < threadIds.length; i += QUERY_CHUNK) {
        const slice = threadIds.slice(i, i + QUERY_CHUNK)
        const ph = slice.map(() => '?').join(',')
        const rows = this.db
          .prepare(
            `SELECT id, thread_id, account_id, remote_id, message_id_header, from_json, folder_role, folder_name
             FROM messages
             WHERE thread_id IN (${ph})
             ORDER BY date ASC`
          )
          .all(...slice) as {
          id: string
          thread_id: string
          account_id: string
          remote_id: string
          message_id_header: string | null
          from_json: string | null
          folder_role: Folder['role']
          folder_name: string | null
        }[]
        for (const r of rows) {
          let list = byThread.get(r.thread_id)
          if (!list) {
            list = []
            byThread.set(r.thread_id, list)
          }
          let senderEmail = ''
          if (r.from_json) {
            try {
              const parsed = JSON.parse(r.from_json) as { email?: string }
              senderEmail = parsed?.email || ''
            } catch {
              senderEmail = ''
            }
          }
          list.push({
            id: r.id,
            accountId: r.account_id,
            remoteId: r.remote_id,
            messageIdHeader: r.message_id_header || undefined,
            sender: senderEmail,
            folderRole: r.folder_role,
            folderName: r.folder_name || ''
          })
        }
      }

      for (const id of threadIds) {
        const allMsgs = byThread.get(id)
        if (!allMsgs || allMsgs.length === 0) continue
        const gone = allMsgs.filter((m) => m.folderRole === role)
        if (gone.length === 0) continue
        const partial = gone.length < allMsgs.length
        snapshots.push({
          threadId: id,
          accountId: gone[0].accountId,
          folderRole: role,
          folderName: gone[0].folderName,
          partial,
          messageRemoteIds: gone.map((m) => m.remoteId),
          messageFolders: gone.map((m) => ({
            id: m.id,
            remoteId: m.remoteId,
            messageIdHeader: m.messageIdHeader,
            sender: m.sender,
            folderRole: m.folderRole,
            folderName: m.folderName
          }))
        })
        if (partial) {
          this.removeLocalMessages(gone.map((m) => ({ id: m.id, thread_id: id })))
          this.forgetThreadText([id])
        } else {
          emptied.push(id)
        }
      }
      this.deleteThreadsPermanently(emptied)
      return snapshots
    })
  }

  /**
   * Empties `trash` or `junk` in adaptive ~20 ms chunks with off-main-thread WAL PASSIVE checkpoints.
   * Re-queries the folder on every chunk so any conversation rescued out of Trash/Junk mid-delete
   * is preserved, and invokes `onChunkSnapshotsInTx` inside each chunk's SQLite transaction so
   * local deletions and `remote_mutation_outbox` rows commit atomically.
   */
  async deleteMessagesInFolderChunked(opts: {
    role: 'trash' | 'junk'
    accountIds?: string[]
    excludeAccountIds?: string[]
    onChunkSnapshotsInTx?: (snapshots: ThreadMutationSnapshot[]) => void
    onChunkCommitted?: (stats: {
      deletedThreads: number
      deletedMessages: number
      chunks: number
      chunkSnapshots: ThreadMutationSnapshot[]
    }) => void
    batchSize?: number
    targetChunkMs?: number
    walCheckpointThresholdBytes?: number
  }): Promise<{
    deletedThreads: number
    deletedMessages: number
    chunks: number
    walCheckpoints: number
    snapshots: ThreadMutationSnapshot[]
  }> {
    const targetMs = opts.targetChunkMs ?? DEFAULT_CHUNK_TARGET_MS
    let batchSize = Math.max(10, opts.batchSize ?? 100)
    const includeAccounts = opts.accountIds?.length ? Array.from(new Set(opts.accountIds)) : null
    const excludeAccounts = opts.excludeAccountIds?.length ? Array.from(new Set(opts.excludeAccountIds)) : null
    const skippedThreadIds = new Set<string>()
    const allSnapshots: ThreadMutationSnapshot[] = []
    let deletedThreads = 0
    let deletedMessages = 0
    let chunks = 0

    const walCheckpoints = await this.withChunkedWalCheckpoint(
      { walCheckpointThresholdBytes: opts.walCheckpointThresholdBytes },
      async (ctx) => {
        while (!ctx.isClosed()) {
          const where = ['folder_role = ?']
          const params: (string | number)[] = [opts.role]
          if (includeAccounts) {
            where.push(`account_id IN (${includeAccounts.map(() => '?').join(',')})`)
            params.push(...includeAccounts)
          }
          if (excludeAccounts) {
            where.push(`account_id NOT IN (${excludeAccounts.map(() => '?').join(',')})`)
            params.push(...excludeAccounts)
          }
          const fetchLimit = batchSize + skippedThreadIds.size
          const rows = this.db
            .prepare(
              `SELECT id FROM threads WHERE ${where.join(' AND ')} ORDER BY last_message_at DESC LIMIT ?`
            )
            .all(...params, fetchLimit) as { id: string }[]
          const batchIds = rows.map((r) => r.id).filter((id) => !skippedThreadIds.has(id)).slice(0, batchSize)
          if (batchIds.length === 0) break

          const t0 = performance.now()
          let chunkSnapshots: ThreadMutationSnapshot[] = []
          this.runInTransaction(() => {
            chunkSnapshots = this.deleteMessagesInFolder(batchIds, opts.role)
            if (chunkSnapshots.length > 0) {
              opts.onChunkSnapshotsInTx?.(chunkSnapshots)
            }
          })
          const elapsed = performance.now() - t0

          const deletedSet = new Set(chunkSnapshots.map((s) => s.threadId))
          for (const id of batchIds) {
            if (!deletedSet.has(id)) skippedThreadIds.add(id)
          }
          if (chunkSnapshots.length === 0) {
            if (rows.length < fetchLimit) break
            continue
          }

          allSnapshots.push(...chunkSnapshots)
          deletedThreads += chunkSnapshots.length
          for (const snap of chunkSnapshots) deletedMessages += snap.messageRemoteIds.length
          chunks += 1
          opts.onChunkCommitted?.({ deletedThreads, deletedMessages, chunks, chunkSnapshots })

          if (!opts.batchSize) {
            batchSize = adjustChunkBatchSize(batchSize, elapsed, targetMs, 20, 400)
          }
          await ctx.yieldToLoop()
          await ctx.maybeCheckpoint()
        }
        return ctx.walSession.checkpointCount
      }
    )

    return { deletedThreads, deletedMessages, chunks, walCheckpoints, snapshots: allSnapshots }
  }

  /** Mailing-list senders with their conversations. `leaveOut` drops conversations the caller may not show. */
  listSubscriptions(
    accountIds?: string[],
    leaveOut?: (t: { accountId: string; folderRole: string; folderName?: string; labels: string[] }) => boolean
  ): SubscriptionGroup[] {
    const where = [
      'COALESCE(m.unsubscribe_url, m.unsubscribe_mailto) IS NOT NULL',
      "m.is_sent = 0 AND m.folder_role NOT IN ('trash', 'junk') AND t.folder_role NOT IN ('trash', 'junk')"
    ]
    const params: string[] = []
    if (accountIds && accountIds.length > 0) {
      const uniqueIds = Array.from(new Set(accountIds))
      if (uniqueIds.length === 1) {
        where.push('m.account_id = ?')
        params.push(uniqueIds[0])
      } else {
        const allAccountRows = this.stmt('SELECT id FROM accounts').all() as { id: string }[]
        const selected = new Set(uniqueIds)
        if (!(allAccountRows.length > 0 && allAccountRows.every((a) => selected.has(a.id)))) {
          where.push(`m.account_id IN (${uniqueIds.map(() => '?').join(',')})`)
          params.push(...uniqueIds)
        }
      }
    }
    const rows = this.stmt(`
        SELECT t.id, t.account_id, t.last_message_at, t.folder_role AS thread_role, t.folder_name AS thread_folder,
               t.labels_json AS thread_labels, m.from_json, m.date, m.is_sent, m.is_draft, m.folder_role,
               m.sender_verified, m.unsubscribe_url, m.unsubscribe_mailto
        FROM messages m JOIN threads t ON t.id = m.thread_id
        WHERE ${where.join(' AND ')}
        ORDER BY t.last_message_at DESC, m.date DESC
      `).all(...params) as Record<string, unknown>[]

    // A conversation counts for the sender of its latest mailing-list message
    const groups = new Map<string, { threads: Map<string, number>; messages: UnsubscribeRow[] }>()
    const seenThreads = new Set<string>()
    for (const r of rows) {
      const threadId = String(r.id)
      const m = this.mapUnsubscribeSource(r)
      const key = JSON.stringify([r.account_id, (m.from.email || 'unknown').toLowerCase()])
      const firstOfThread = !seenThreads.has(threadId)
      seenThreads.add(threadId)
      if (
        leaveOut?.({
          accountId: String(r.account_id),
          folderRole: String(r.thread_role),
          folderName: r.thread_folder ? String(r.thread_folder) : undefined,
          labels: JSON.parse(String(r.thread_labels || '[]')) as string[]
        })
      ) {
        continue
      }
      const group = groups.get(key) ?? { threads: new Map<string, number>(), messages: [] as UnsubscribeRow[] }
      group.messages.push(m)
      if (firstOfThread) group.threads.set(threadId, Number(r.last_message_at))
      groups.set(key, group)
    }
    return Array.from(groups)
      .filter(([, g]) => g.threads.size > 0)
      .map(([key, g]) => {
        const [accountId, senderEmail] = JSON.parse(key) as [string, string]
        const source = unsubscribeMessageOf(g.messages, senderEmail) ?? g.messages[0]
        return {
          senderEmail,
          senderName: source.from.name || senderEmail,
          accountId,
          count: g.threads.size,
          latestAt: Math.max(...g.threads.values()),
          unsubscribeUrl: source.unsubscribeUrl,
          unsubscribeMailto: source.unsubscribeMailto,
          threadIds: Array.from(g.threads.keys())
        }
      })
      .sort((a, b) => b.count - a.count)
  }

  getMailboxCounts(accountIds?: string[]): Record<string, number> {
    const hasAccounts = Boolean(accountIds && accountIds.length > 0)
    const placeholders = hasAccounts ? accountIds!.map(() => '?').join(',') : ''
    const accParams = hasAccounts ? accountIds! : []
    const schedAccFilter = hasAccounts ? `AND account_id IN (${placeholders})` : ''
    const threadWhere = hasAccounts ? `WHERE t.account_id IN (${placeholders})` : ''
    const now = Date.now()

    const sql = this.usesDenormalizedThreads()
      ? `
        SELECT
          COALESCE(SUM(CASE WHEN t.folder_role = 'inbox' AND t.is_read = 0 AND (t.snoozed_until IS NULL OR t.snoozed_until <= ?) THEN 1 ELSE 0 END), 0) AS inbox,
          COALESCE(SUM(CASE WHEN t.folder_role = 'inbox' AND (t.snoozed_until IS NULL OR t.snoozed_until <= ?) THEN 1 ELSE 0 END), 0) AS inbox_total,
          COALESCE(SUM(CASE WHEN t.folder_role = 'inbox' AND t.category = 'people' AND t.is_read = 0 AND (t.snoozed_until IS NULL OR t.snoozed_until <= ?) THEN 1 ELSE 0 END), 0) AS people,
          COALESCE(SUM(CASE WHEN t.folder_role = 'inbox' AND t.category = 'updates' AND t.is_read = 0 AND (t.snoozed_until IS NULL OR t.snoozed_until <= ?) THEN 1 ELSE 0 END), 0) AS updates,
          COALESCE(SUM(CASE WHEN t.is_starred = 1 AND t.folder_role NOT IN ('trash', 'junk') THEN 1 ELSE 0 END), 0) AS starred,
          COALESCE(SUM(CASE WHEN t.is_starred = 1 AND t.is_read = 0 AND t.folder_role NOT IN ('trash', 'junk') THEN 1 ELSE 0 END), 0) AS starred_unread,
          COALESCE(SUM(CASE WHEN t.snoozed_until IS NOT NULL AND t.snoozed_until > ? THEN 1 ELSE 0 END), 0) AS snoozed,
          COALESCE(SUM(CASE WHEN t.snoozed_until IS NOT NULL AND t.snoozed_until > ? AND t.is_read = 0 THEN 1 ELSE 0 END), 0) AS snoozed_unread,
          COALESCE(SUM(CASE WHEN t.waiting_since IS NOT NULL AND t.folder_role NOT IN ('drafts', 'trash', 'junk') THEN 1 ELSE 0 END), 0) AS waiting,
          COALESCE(SUM(CASE WHEN t.waiting_since IS NOT NULL AND t.folder_role NOT IN ('drafts', 'trash', 'junk') AND t.is_read = 0 THEN 1 ELSE 0 END), 0) AS waiting_unread,
          COALESCE(SUM(CASE WHEN t.folder_role NOT IN ('trash', 'junk') AND (t.folder_role = 'drafts' OR t.has_draft = 1) THEN 1 ELSE 0 END), 0) AS drafts,
          COALESCE(SUM(CASE WHEN t.folder_role = 'sent' OR t.has_sent = 1 THEN 1 ELSE 0 END), 0) AS sent,
          COALESCE(SUM(CASE WHEN t.folder_role = 'archive' THEN 1 ELSE 0 END), 0) AS archive,
          COALESCE(SUM(CASE WHEN t.folder_role = 'archive' AND t.is_read = 0 THEN 1 ELSE 0 END), 0) AS archive_unread,
          COALESCE(SUM(CASE WHEN t.folder_role = 'junk' THEN 1 ELSE 0 END), 0) AS junk,
          COALESCE(SUM(CASE WHEN t.folder_role = 'junk' AND t.is_read = 0 THEN 1 ELSE 0 END), 0) AS junk_unread,
          COALESCE(SUM(CASE WHEN t.folder_role = 'trash' THEN 1 ELSE 0 END), 0) AS trash,
          COALESCE(SUM(CASE WHEN t.folder_role = 'trash' AND t.is_read = 0 THEN 1 ELSE 0 END), 0) AS trash_unread,
          (SELECT COUNT(*) FROM scheduled_emails WHERE status = 'pending' ${schedAccFilter}) AS scheduled
        FROM threads t
        ${threadWhere}
      `
      : `
        WITH msg_flags AS (
          SELECT
            thread_id,
            MAX(is_draft = 1 AND folder_role NOT IN ('trash', 'junk')) AS has_draft,
            MAX(is_sent = 1 AND folder_role NOT IN ('trash', 'junk')) AS has_sent
          FROM messages
          WHERE is_draft = 1 OR is_sent = 1
          GROUP BY thread_id
        )
        SELECT
          COALESCE(SUM(CASE WHEN t.folder_role = 'inbox' AND t.is_read = 0 AND (t.snoozed_until IS NULL OR t.snoozed_until <= ?) THEN 1 ELSE 0 END), 0) AS inbox,
          COALESCE(SUM(CASE WHEN t.folder_role = 'inbox' AND (t.snoozed_until IS NULL OR t.snoozed_until <= ?) THEN 1 ELSE 0 END), 0) AS inbox_total,
          COALESCE(SUM(CASE WHEN t.folder_role = 'inbox' AND t.category = 'people' AND t.is_read = 0 AND (t.snoozed_until IS NULL OR t.snoozed_until <= ?) THEN 1 ELSE 0 END), 0) AS people,
          COALESCE(SUM(CASE WHEN t.folder_role = 'inbox' AND t.category = 'updates' AND t.is_read = 0 AND (t.snoozed_until IS NULL OR t.snoozed_until <= ?) THEN 1 ELSE 0 END), 0) AS updates,
          COALESCE(SUM(CASE WHEN t.is_starred = 1 AND t.folder_role NOT IN ('trash', 'junk') THEN 1 ELSE 0 END), 0) AS starred,
          COALESCE(SUM(CASE WHEN t.is_starred = 1 AND t.is_read = 0 AND t.folder_role NOT IN ('trash', 'junk') THEN 1 ELSE 0 END), 0) AS starred_unread,
          COALESCE(SUM(CASE WHEN t.snoozed_until IS NOT NULL AND t.snoozed_until > ? THEN 1 ELSE 0 END), 0) AS snoozed,
          COALESCE(SUM(CASE WHEN t.snoozed_until IS NOT NULL AND t.snoozed_until > ? AND t.is_read = 0 THEN 1 ELSE 0 END), 0) AS snoozed_unread,
          COALESCE(SUM(CASE WHEN t.waiting_since IS NOT NULL AND t.folder_role NOT IN ('drafts', 'trash', 'junk') THEN 1 ELSE 0 END), 0) AS waiting,
          COALESCE(SUM(CASE WHEN t.waiting_since IS NOT NULL AND t.folder_role NOT IN ('drafts', 'trash', 'junk') AND t.is_read = 0 THEN 1 ELSE 0 END), 0) AS waiting_unread,
          COALESCE(SUM(CASE WHEN t.folder_role NOT IN ('trash', 'junk') AND (t.folder_role = 'drafts' OR COALESCE(mf.has_draft, 0) = 1) THEN 1 ELSE 0 END), 0) AS drafts,
          COALESCE(SUM(CASE WHEN t.folder_role = 'sent' OR COALESCE(mf.has_sent, 0) = 1 THEN 1 ELSE 0 END), 0) AS sent,
          COALESCE(SUM(CASE WHEN t.folder_role = 'archive' THEN 1 ELSE 0 END), 0) AS archive,
          COALESCE(SUM(CASE WHEN t.folder_role = 'archive' AND t.is_read = 0 THEN 1 ELSE 0 END), 0) AS archive_unread,
          COALESCE(SUM(CASE WHEN t.folder_role = 'junk' THEN 1 ELSE 0 END), 0) AS junk,
          COALESCE(SUM(CASE WHEN t.folder_role = 'junk' AND t.is_read = 0 THEN 1 ELSE 0 END), 0) AS junk_unread,
          COALESCE(SUM(CASE WHEN t.folder_role = 'trash' THEN 1 ELSE 0 END), 0) AS trash,
          COALESCE(SUM(CASE WHEN t.folder_role = 'trash' AND t.is_read = 0 THEN 1 ELSE 0 END), 0) AS trash_unread,
          (SELECT COUNT(*) FROM scheduled_emails WHERE status = 'pending' ${schedAccFilter}) AS scheduled
        FROM threads t
        LEFT JOIN msg_flags mf ON mf.thread_id = t.id
        ${threadWhere}
      `

    const row = this.stmt(sql).get(now, now, now, now, now, now, ...accParams, ...accParams) as Record<string, unknown>

    return {
      inbox: Number(row.inbox || 0),
      inboxTotal: Number(row.inbox_total || 0),
      people: Number(row.people || 0),
      updates: Number(row.updates || 0),
      starred: Number(row.starred || 0),
      starredUnread: Number(row.starred_unread || 0),
      snoozed: Number(row.snoozed || 0),
      snoozedUnread: Number(row.snoozed_unread || 0),
      waiting: Number(row.waiting || 0),
      waitingUnread: Number(row.waiting_unread || 0),
      drafts: Number(row.drafts || 0),
      draftsUnread: 0,
      sent: Number(row.sent || 0),
      sentUnread: 0,
      archive: Number(row.archive || 0),
      archiveUnread: Number(row.archive_unread || 0),
      junk: Number(row.junk || 0),
      junkUnread: Number(row.junk_unread || 0),
      trash: Number(row.trash || 0),
      trashUnread: Number(row.trash_unread || 0),
      scheduled: Number(row.scheduled || 0)
    }
  }

  // ---- Calendar Events ----
  private mapCalendarEventRow(r: Record<string, unknown>): CalendarEvent {
    let organizer: CalendarEvent['organizer']
    if (r.organizer_json) {
      try {
        const parsed = JSON.parse(String(r.organizer_json))
        if (parsed && (parsed.email || parsed.name)) organizer = parsed
      } catch {
        // ignore malformed organizer json
      }
    }
    return {
      id: String(r.id),
      accountId: String(r.account_id),
      accountColor: String(r.account_color),
      accountIcon: r.account_icon ? (String(r.account_icon) as CalendarEvent['accountIcon']) : undefined,
      accountEmail: String(r.account_email),
      calendarId: String(r.calendar_id),
      calendarName: String(r.calendar_name),
      remoteId: String(r.remote_id),
      title: String(r.title),
      description: r.description ? String(r.description) : undefined,
      descriptionHtml: r.description_html ? String(r.description_html) : undefined,
      location: r.location ? String(r.location) : undefined,
      meetingUrl: r.meeting_url ? String(r.meeting_url) : undefined,
      htmlLink: r.html_link ? String(r.html_link) : undefined,
      organizer,
      startAt: Number(r.start_at),
      endAt: Number(r.end_at),
      allDay: Boolean(r.all_day),
      attendees: JSON.parse(String(r.attendees_json || '[]')),
      attachments: JSON.parse(String(r.attachments_json || '[]')),
      status: r.status as CalendarEvent['status'],
      source: r.source as CalendarEvent['source'],
      readOnly: Boolean(r.read_only),
      caldavObjectUrl: r.caldav_object_url ? String(r.caldav_object_url) : undefined,
      caldavEtag: r.caldav_etag ? String(r.caldav_etag) : undefined
    }
  }

  upsertCalendarEvent(ev: Omit<CalendarEvent, 'accountColor' | 'accountEmail'>): void {
    const attendeesJson = JSON.stringify(ev.attendees || [])
    const attachmentsJson = JSON.stringify(ev.attachments || [])
    const organizerJson = ev.organizer && (ev.organizer.email || ev.organizer.name) ? JSON.stringify(ev.organizer) : null

    this.db
      .prepare(`
        INSERT INTO calendar_events (
          id, account_id, calendar_id, calendar_name, remote_id, title, description, description_html,
          location, meeting_url, html_link, organizer_json, start_at, end_at, all_day,
          attendees_json, attachments_json, status, source, read_only, caldav_object_url, caldav_etag
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          calendar_name = CASE WHEN excluded.calendar_name != '' THEN excluded.calendar_name ELSE calendar_events.calendar_name END,
          title = CASE WHEN excluded.title != '' THEN excluded.title ELSE calendar_events.title END,
          description = CASE WHEN excluded.description != '' THEN excluded.description ELSE calendar_events.description END,
          description_html = COALESCE(NULLIF(excluded.description_html, ''), calendar_events.description_html),
          location = CASE WHEN excluded.location != '' THEN excluded.location ELSE calendar_events.location END,
          meeting_url = COALESCE(NULLIF(excluded.meeting_url, ''), calendar_events.meeting_url),
          html_link = COALESCE(NULLIF(excluded.html_link, ''), calendar_events.html_link),
          organizer_json = COALESCE(NULLIF(excluded.organizer_json, ''), calendar_events.organizer_json),
          start_at = excluded.start_at,
          end_at = excluded.end_at,
          all_day = excluded.all_day,
          attendees_json = CASE WHEN excluded.attendees_json != '[]' THEN excluded.attendees_json ELSE calendar_events.attendees_json END,
          attachments_json = CASE WHEN excluded.attachments_json != '[]' THEN excluded.attachments_json ELSE calendar_events.attachments_json END,
          status = excluded.status,
          read_only = excluded.read_only,
          caldav_object_url = COALESCE(NULLIF(excluded.caldav_object_url, ''), calendar_events.caldav_object_url),
          caldav_etag = COALESCE(NULLIF(excluded.caldav_etag, ''), calendar_events.caldav_etag)
      `)
      .run(
        ev.id,
        ev.accountId,
        ev.calendarId,
        ev.calendarName,
        ev.remoteId,
        ev.title,
        ev.description ?? '',
        ev.descriptionHtml ?? null,
        ev.location ?? '',
        ev.meetingUrl ?? null,
        ev.htmlLink ?? null,
        organizerJson,
        ev.startAt,
        ev.endAt,
        ev.allDay ? 1 : 0,
        attendeesJson,
        attachmentsJson,
        ev.status,
        ev.source,
        ev.readOnly ? 1 : 0,
        ev.caldavObjectUrl ?? null,
        ev.caldavEtag ?? null
      )
  }

  listCalendarEvents(startAt: number, endAt: number, accountIds?: string[]): CalendarEvent[] {
    const where = ['e.end_at >= ? AND e.start_at <= ?', "e.status != 'cancelled'"]
    const params: (string | number)[] = [startAt, endAt]
    if (accountIds && accountIds.length > 0) {
      where.push(`e.account_id IN (${accountIds.map(() => '?').join(',')})`)
      params.push(...accountIds)
    }
    const rows = this.db
      .prepare(`
        SELECT e.*, a.color AS account_color, a.icon AS account_icon, a.email AS account_email
        FROM calendar_events e
        JOIN accounts a ON a.id = e.account_id
        WHERE ${where.join(' AND ')}
        ORDER BY e.start_at ASC
      `)
      .all(...params) as Record<string, unknown>[]

    return rows.map((r) => this.mapCalendarEventRow(r))
  }

  getCalendarEventById(id: string): CalendarEvent | null {
    const row = this.stmt(`
        SELECT e.*, a.color AS account_color, a.icon AS account_icon, a.email AS account_email
        FROM calendar_events e
        JOIN accounts a ON a.id = e.account_id
        WHERE e.id = ?
      `).get(id) as Record<string, unknown> | undefined
    return row ? this.mapCalendarEventRow(row) : null
  }

  getMeetingPrep(
    eventId: string,
    opts?: {
      accountIds?: string[]
      maxThreads?: number
      maxAttachments?: number
      maxPastMeetings?: number
      includeAttachments?: boolean
      includePastMeetings?: boolean
      prefetchedPastEvents?: CalendarEvent[]
    }
  ): MeetingPrepDossier | null {
    const event = this.getCalendarEventById(eventId)
    if (!event) return null
    const allAccounts = this.listAccounts()
    const ownEmails = allAccounts.map((a) => a.email)
    const scopedAccountIds =
      opts?.accountIds && opts.accountIds.length > 0 ? opts.accountIds : undefined
    if (scopedAccountIds && !scopedAccountIds.includes(event.accountId)) {
      return null
    }

    const attendeeEmails = collectExternalAttendeeEmails(event, ownEmails)
    const keywords = attendeeEmails.length === 0 ? extractMeetingTitleKeywords(event.title) : []

    const accountClause = scopedAccountIds
      ? `AND t.account_id IN (${scopedAccountIds.map(() => '?').join(',')})`
      : ''
    const accountParams: string[] = scopedAccountIds ? [...scopedAccountIds] : []

    const ftsPhrase = (raw: string): string | null => {
      const cleaned = raw.replace(/["*]+/g, ' ').replace(/\s+/g, ' ').trim()
      if (!cleaned || !/[\p{L}\p{N}]/u.test(cleaned)) return null
      return `"${cleaned}"`
    }
    const hasFts = Boolean(this.stmt('SELECT 1 FROM messages_fts LIMIT 1').get())

    let candidateThreads: ThreadSummary[] = []
    if (attendeeEmails.length > 0) {
      const limitedEmails = attendeeEmails.slice(0, 16)
      let usedFts = false
      if (hasFts) {
        const ftsTerms = limitedEmails.map(ftsPhrase).filter((t): t is string => Boolean(t))
        if (ftsTerms.length > 0) {
          try {
            const ftsAccountClause = scopedAccountIds
              ? `AND account_id IN (${scopedAccountIds.map(() => '?').join(',')})`
              : ''
            const rows = this.db
              .prepare(`
                SELECT t.*, a.color AS account_color, a.icon AS account_icon, a.email AS account_email
                FROM threads t
                JOIN accounts a ON a.id = t.account_id
                WHERE t.id IN (
                  SELECT thread_id
                  FROM messages_fts
                  WHERE messages_fts MATCH ?
                    ${ftsAccountClause}
                )
                  AND t.folder_role NOT IN ('trash', 'junk', 'drafts')
                  ${accountClause}
                ORDER BY t.last_message_at DESC
                LIMIT 160
              `)
              .all(
                `{sender recipients} : (${ftsTerms.join(' OR ')})`,
                ...accountParams,
                ...accountParams
              ) as Record<string, unknown>[]
            candidateThreads = rows.map((r) => this.mapThreadSummary(r))
            usedFts = true
          } catch {
            usedFts = false
          }
        }
      }
      if (!usedFts) {
        const emailPreds = limitedEmails.map(
          () => '(LOWER(t.participants_json) LIKE ? OR LOWER(t.latest_from_json) LIKE ?)'
        )
        const emailParams: string[] = []
        for (const email of limitedEmails) {
          const like = `%${email}%`
          emailParams.push(like, like)
        }
        const rows = this.db
          .prepare(`
            SELECT t.*, a.color AS account_color, a.icon AS account_icon, a.email AS account_email
            FROM threads t
            JOIN accounts a ON a.id = t.account_id
            WHERE t.folder_role NOT IN ('trash', 'junk', 'drafts')
              ${accountClause}
              AND (${emailPreds.join(' OR ')})
            ORDER BY t.last_message_at DESC
            LIMIT 160
          `)
          .all(...accountParams, ...emailParams) as Record<string, unknown>[]
        candidateThreads = rows.map((r) => this.mapThreadSummary(r))
      }
    } else if (keywords.length > 0) {
      let usedFts = false
      if (hasFts) {
        const ftsTerms = keywords.map(ftsPhrase).filter((t): t is string => Boolean(t))
        if (ftsTerms.length > 0) {
          try {
            const ftsAccountClause = scopedAccountIds
              ? `AND account_id IN (${scopedAccountIds.map(() => '?').join(',')})`
              : ''
            const rows = this.db
              .prepare(`
                SELECT t.*, a.color AS account_color, a.icon AS account_icon, a.email AS account_email
                FROM threads t
                JOIN accounts a ON a.id = t.account_id
                WHERE t.id IN (
                  SELECT thread_id
                  FROM messages_fts
                  WHERE messages_fts MATCH ?
                    ${ftsAccountClause}
                )
                  AND t.folder_role NOT IN ('trash', 'junk', 'drafts')
                  ${accountClause}
                ORDER BY t.last_message_at DESC
                LIMIT 120
              `)
              .all(
                `{subject body_text} : (${ftsTerms.join(' OR ')})`,
                ...accountParams,
                ...accountParams
              ) as Record<string, unknown>[]
            candidateThreads = rows.map((r) => this.mapThreadSummary(r))
            usedFts = true
          } catch {
            usedFts = false
          }
        }
      }
      if (!usedFts) {
        const kwPreds = keywords.map(() => '(LOWER(t.subject) LIKE ? OR LOWER(t.snippet) LIKE ?)')
        const kwParams: string[] = []
        for (const kw of keywords) {
          const like = `%${kw}%`
          kwParams.push(like, like)
        }
        const rows = this.db
          .prepare(`
            SELECT t.*, a.color AS account_color, a.icon AS account_icon, a.email AS account_email
            FROM threads t
            JOIN accounts a ON a.id = t.account_id
            WHERE t.folder_role NOT IN ('trash', 'junk', 'drafts')
              ${accountClause}
              AND (${kwPreds.join(' OR ')})
            ORDER BY t.last_message_at DESC
            LIMIT 120
          `)
          .all(...accountParams, ...kwParams) as Record<string, unknown>[]
        candidateThreads = rows.map((r) => this.mapThreadSummary(r))
      }
    }

    let candidateAttachments: MeetingPrepAttachment[] = []
    if (opts?.includeAttachments !== false && candidateThreads.length > 0) {
      const threadIds = candidateThreads.slice(0, 60).map((t) => t.id)
      const ph = threadIds.map(() => '?').join(',')
      const attRows = this.db
        .prepare(`
          SELECT
            att.id, att.message_id, att.filename, att.mime_type, att.size,
            att.local_path, att.remote_attachment_id,
            m.thread_id, m.account_id, m.date, m.from_json, m.remote_id AS remote_message_id,
            m.folder_role, m.folder_name,
            t.subject AS thread_subject,
            a.color AS account_color
          FROM attachments att
          JOIN messages m ON m.id = att.message_id
          JOIN threads t ON t.id = m.thread_id
          JOIN accounts a ON a.id = m.account_id
          WHERE m.thread_id IN (${ph})
            AND COALESCE(att.is_inline, 0) = 0
            AND COALESCE(m.is_draft, 0) = 0
            AND m.folder_role NOT IN ('trash', 'junk', 'drafts')
          ORDER BY m.date DESC
          LIMIT 60
        `)
        .all(...threadIds) as Record<string, unknown>[]
      candidateAttachments = attRows.map((r) => {
        let senderName = ''
        let senderEmail = ''
        try {
          const parsed = JSON.parse(String(r.from_json || '{}')) as { name?: string; email?: string }
          senderName = String(parsed.name || '')
          senderEmail = String(parsed.email || '')
        } catch {
          // ignore malformed json
        }
        return {
          id: String(r.id),
          messageId: String(r.message_id),
          threadId: String(r.thread_id),
          accountId: String(r.account_id),
          accountColor: String(r.account_color || '#3B82F6'),
          filename: String(r.filename || 'Attachment'),
          mimeType: String(r.mime_type || 'application/octet-stream'),
          size: Number(r.size || 0),
          date: Number(r.date || 0),
          senderEmail,
          senderName,
          threadSubject: String(r.thread_subject || '(No subject)'),
          localPath: r.local_path ? String(r.local_path) : undefined,
          remoteMessageId: r.remote_message_id ? String(r.remote_message_id) : undefined,
          remoteAttachmentId: r.remote_attachment_id ? String(r.remote_attachment_id) : undefined,
          folderRole: (r.folder_role as Folder['role']) || undefined,
          folderName: r.folder_name ? String(r.folder_name) : undefined
        }
      })
    }

    const pastStart = event.startAt - 180 * 86_400_000
    let pastEvents: CalendarEvent[] = []
    if (opts?.includePastMeetings !== false) {
      const rawPast =
        opts?.prefetchedPastEvents !== undefined
          ? opts.prefetchedPastEvents
          : this.listCalendarEvents(pastStart, event.startAt - 1, scopedAccountIds)
      pastEvents = rawPast.filter(
        (e) => e.id !== event.id && e.startAt >= pastStart && e.startAt < event.startAt
      )
    }

    return buildMeetingPrepDossier({
      event,
      ownAccountEmails: ownEmails,
      candidateThreads,
      candidateAttachments,
      candidatePastEvents: pastEvents,
      maxThreads: opts?.maxThreads,
      maxAttachments: opts?.maxAttachments,
      maxPastMeetings: opts?.maxPastMeetings
    })
  }

  getMeetingPrepSummaries(
    eventIds: string[],
    accountIds?: string[]
  ): Record<string, MeetingPrepSummary> {
    const out: Record<string, MeetingPrepSummary> = {}
    const limitedIds = eventIds.slice(0, 12)
    const scopedAccountIds = accountIds && accountIds.length > 0 ? accountIds : undefined
    // Single batched calendar scan for the whole TodayBrief strip instead of repeating per event
    let minStart = Number.POSITIVE_INFINITY
    let maxStart = Number.NEGATIVE_INFINITY
    for (const id of limitedIds) {
      const ev = this.getCalendarEventById(id)
      if (!ev) continue
      if (ev.startAt < minStart) minStart = ev.startAt
      if (ev.startAt > maxStart) maxStart = ev.startAt
    }
    const sharedPastEvents =
      Number.isFinite(minStart) && Number.isFinite(maxStart)
        ? this.listCalendarEvents(minStart - 180 * 86_400_000, maxStart - 1, scopedAccountIds)
        : []
    for (const id of limitedIds) {
      const dossier = this.getMeetingPrep(id, {
        accountIds: scopedAccountIds,
        maxThreads: 4,
        maxAttachments: 0,
        maxPastMeetings: 2,
        includeAttachments: false,
        prefetchedPastEvents: sharedPastEvents
      })
      if (dossier) {
        out[id] = {
          eventId: dossier.eventId,
          threadCount: dossier.threadCount,
          unreadCount: dossier.unreadCount,
          waitingOnYouCount: dossier.waitingOnYouCount,
          attachmentCount: dossier.attachmentCount,
          pastMeetingCount: dossier.pastMeetingCount,
          summaryLine: dossier.summaryLine
        }
      }
    }
    return out
  }

  findCalendarEventForInvite(
    accountId: string,
    uid?: string,
    startAt?: number,
    title?: string,
    organizerEmails: (string | undefined)[] = []
  ): CalendarEvent | null {
    // Both matches stay inside the invite's own account.
    // 1. Match by UID / Google base event ID (e.g. "abc123@google.com" -> remote_id "abc123" or "abc123_2026...")
    const cleanUid = (uid || '').trim()
    if (cleanUid) {
      const baseUid = cleanUid.replace(/@google\.com$/i, '')
      // Only Google names the dates of a series with `<baseUid>_<timestamp>`, and its ids have at least five characters.
      const isGoogleId = baseUid !== cleanUid && baseUid.length >= 5
      const rows = isGoogleId
        ? (this.stmt(`
              SELECT e.*, a.color AS account_color, a.icon AS account_icon, a.email AS account_email
              FROM (
                SELECT * FROM calendar_events
                WHERE account_id = ? AND remote_id COLLATE NOCASE = ?
                UNION ALL
                SELECT * FROM calendar_events
                WHERE account_id = ? AND remote_id COLLATE NOCASE = ?
                UNION ALL
                SELECT * FROM calendar_events
                WHERE account_id = ? AND remote_id COLLATE NOCASE >= ? AND remote_id COLLATE NOCASE < ?
              ) e
              JOIN accounts a ON a.id = e.account_id
              -- Nothing moves the person's own copy of an emailed meeting, so an invite with a new time is not on the calendar yet
              WHERE (e.source <> 'local' OR e.calendar_id <> 'primary' OR ABS(e.start_at - COALESCE(?, e.start_at)) <= 300000)
              ORDER BY ABS(e.start_at - ?) ASC
              LIMIT 1
            `).all(
              accountId,
              cleanUid,
              accountId,
              baseUid,
              accountId,
              `${baseUid}_`,
              `${baseUid}\``,
              startAt ?? null,
              startAt ?? 0
            ) as Record<string, unknown>[])
        : (this.stmt(`
              SELECT e.*, a.color AS account_color, a.icon AS account_icon, a.email AS account_email
              FROM calendar_events e
              JOIN accounts a ON a.id = e.account_id
              WHERE e.account_id = ? AND e.remote_id COLLATE NOCASE = ?
                -- Nothing moves the person's own copy of an emailed meeting, so an invite with a new time is not on the calendar yet
                AND (e.source <> 'local' OR e.calendar_id <> 'primary' OR ABS(e.start_at - COALESCE(?, e.start_at)) <= 300000)
              ORDER BY ABS(e.start_at - ?) ASC
              LIMIT 1
            `).all(accountId, cleanUid, startAt ?? null, startAt ?? 0) as Record<string, unknown>[])
      if (rows.length > 0) return this.mapCalendarEventRow(rows[0])
    }

    // 2. Fallback: match by start time (±5 min) + normalized title. Anyone can send a matching title and
    // time, so this guess only counts when the event's organizer is one of the given addresses.
    const organizers = new Set(organizerEmails.map((e) => (e || '').trim().toLowerCase()).filter(Boolean))
    if (startAt && Number.isFinite(startAt) && title && title.trim() && organizers.size > 0) {
      const normTitle = title.trim().toLowerCase()
      const windowMs = 5 * 60_000
      const rows = this.stmt(`
          SELECT e.*, a.color AS account_color, a.icon AS account_icon, a.email AS account_email
          FROM calendar_events e
          JOIN accounts a ON a.id = e.account_id
          WHERE e.account_id = ? AND e.start_at BETWEEN ? AND ? AND LOWER(TRIM(e.title)) = ?
          LIMIT 20
        `).all(accountId, startAt - windowMs, startAt + windowMs, normTitle) as Record<string, unknown>[]
      const match = rows
        .map((row) => this.mapCalendarEventRow(row))
        .find((ev) => organizers.has((ev.organizer?.email || '').trim().toLowerCase()))
      if (match) return match
    }

    return null
  }

  /** The person's own copy of an emailed meeting, whatever its time. Another organizer's meeting never matches. */
  findOwnCopyOfInvite(accountId: string, uid: string, organizerEmail: string): string | null {
    const rows = this.db
      .prepare(
        `SELECT id, organizer_json FROM calendar_events
         WHERE account_id = ? AND source = 'local' AND calendar_id = 'primary' AND remote_id = ? ORDER BY start_at DESC`
      )
      .all(accountId, uid) as { id: string; organizer_json: string | null }[]
    const wanted = organizerEmail.trim().toLowerCase()
    const own = rows.find((r) => r.organizer_json && ((JSON.parse(r.organizer_json) as { email?: string }).email || '').trim().toLowerCase() === wanted)
    return (wanted && own?.id) || null
  }

  /** An invite as its email wrote it, without the details of a matching calendar event. */
  getStoredInvite(messageId: string): import('../../shared/types').CalendarInvite | null {
    const row = this.stmt(
      this.usesSplitBodies()
        ? 'SELECT calendar_invite_json FROM message_bodies WHERE message_id = ?'
        : 'SELECT calendar_invite_json FROM messages WHERE id = ?'
    ).get(messageId) as { calendar_invite_json?: string | null } | undefined
    return row?.calendar_invite_json ? JSON.parse(row.calendar_invite_json) : null
  }

  private enrichCalendarInvite(
    accountId: string,
    invite: import('../../shared/types').CalendarInvite,
    senderEmail?: string,
    senderVerified?: boolean,
    folderRole = ''
  ): import('../../shared/types').CalendarInvite {
    try {
      // Already taken off the calendar from this card: nothing left to match
      if (invite.removedFromCalendar) return invite
      const isCancellation =
        invite.method?.toUpperCase() === 'CANCEL' || invite.status === 'CANCELLED'
      const normalizedSender = (senderEmail || '').trim().toLowerCase()

      // Security: for incoming .ics cancellations, never trust untrusted .ics ORGANIZER headers
      // and never link to a stored calendar event unless the email's From address matches the stored
      // event's organizer, and no server that checks senders failed to vouch for it.
      if (isCancellation && (!mayActForSender(senderVerified) || !normalizedSender)) {
        return invite
      }

      const startMs = Date.parse(invite.startIso)
      const matched = this.findCalendarEventForInvite(
        accountId,
        invite.uid,
        Number.isFinite(startMs) ? startMs : undefined,
        invite.summary,
        isCancellation ? [senderEmail] : [senderEmail, invite.organizerEmail]
      )
      if (!matched) return invite

      if (isCancellation && !isFromOrganizer({ email: normalizedSender, folderRole }, matched)) return invite

      // The email's own link and organizer are never shown for a calendar event: they come from whoever sent
      // it. When they differ from the calendar's, the card says so instead of vouching for the email.
      const linkKey = (url?: string) => (url || '').trim().toLowerCase().replace(/[?#].*$/, '').replace(/\/+$/, '')
      // An address the mail server knows to be forged speaks for nobody
      const sender = { email: invite.senderRefused ? undefined : senderEmail, folderRole }
      const mismatch =
        Boolean(invite.meetingUrl && linkKey(invite.meetingUrl) !== linkKey(matched.meetingUrl)) ||
        inviteDiffersFromEvent(invite, matched, sender)

      // The calendar is the live record of this user's answer and of a meeting that was called off for them
      let status = invite.status
      let removedFromMeeting: boolean | undefined
      if (!isCancellation) {
        const account = this.getAccount(accountId)
        const selfEmail = account?.email || matched.accountEmail
        const answer = selfAnswerOnEvent(matched, selfEmail)
        if (answer) status = answer
        // The calendar event's organizer must have sent it
        const fromOrganizer = isFromOrganizer(sender, matched) && mayActForSender(senderVerified)
        if (fromOrganizer && matched.status === 'cancelled') {
          status = 'CANCELLED'
        } else if (fromOrganizer && isRemovedFromMeeting(invite, matched, selfEmail)) {
          status = 'CANCELLED'
          removedFromMeeting = true
        }
      }
      // What anyone but the organizer wrote is not shown as part of the meeting
      const own = isFromOrganizer(sender, matched)
        ? invite
        : { description: undefined, descriptionHtml: undefined, attendees: undefined, attachments: undefined, allDay: undefined }
      return {
        ...invite,
        status,
        ...(removedFromMeeting ? { removedFromMeeting } : {}),
        summary: matched.title || invite.summary,
        description:
          matched.description && matched.description.length > (own.description?.length || 0)
            ? matched.description
            : own.description || matched.description,
        descriptionHtml: own.descriptionHtml || matched.descriptionHtml,
        location: matched.location || undefined,
        meetingUrl: matched.meetingUrl,
        allDay: own.allDay ?? matched.allDay,
        organizerEmail: matched.organizer?.email || undefined,
        organizerName: matched.organizer?.name,
        attendees:
          matched.attendees && matched.attendees.length > (own.attendees?.length || 0)
            ? matched.attendees
            : own.attendees || matched.attendees,
        attachments:
          matched.attachments && matched.attachments.length > (own.attachments?.length || 0)
            ? matched.attachments
            : own.attachments || matched.attachments,
        calendarEventId: matched.id,
        calendarMismatch: mismatch || undefined
      }
    } catch {
      return invite
    }
  }

  updateMessageInviteStatus(
    messageId: string,
    status: import('../../shared/types').CalendarInvite['status'],
    calendarEventId?: string
  ): boolean {
    const splitBodies = this.usesSplitBodies()
    const row = this.stmt(
      splitBodies
        ? 'SELECT calendar_invite_json FROM message_bodies WHERE message_id = ?'
        : 'SELECT calendar_invite_json FROM messages WHERE id = ?'
    ).get(messageId) as { calendar_invite_json?: string | null } | undefined
    if (!row?.calendar_invite_json) return false
    try {
      const parsed = JSON.parse(row.calendar_invite_json) as import('../../shared/types').CalendarInvite
      const next: import('../../shared/types').CalendarInvite = {
        ...parsed,
        status,
        ...(calendarEventId ? { calendarEventId } : {})
      }
      this.stmt(
        splitBodies
          ? 'UPDATE message_bodies SET calendar_invite_json = ? WHERE message_id = ?'
          : 'UPDATE messages SET calendar_invite_json = ? WHERE id = ?'
      ).run(JSON.stringify(next), messageId)
      return true
    } catch {
      return false
    }
  }

  /** The invite card's meeting was taken off the calendar: it stays shown as cancelled and removed. */
  markMessageInviteRemoved(messageId: string): boolean {
    const splitBodies = this.usesSplitBodies()
    const row = this.stmt(
      splitBodies
        ? 'SELECT calendar_invite_json FROM message_bodies WHERE message_id = ?'
        : 'SELECT calendar_invite_json FROM messages WHERE id = ?'
    ).get(messageId) as { calendar_invite_json?: string | null } | undefined
    if (!row?.calendar_invite_json) return false
    try {
      const parsed = JSON.parse(row.calendar_invite_json) as import('../../shared/types').CalendarInvite
      const next: import('../../shared/types').CalendarInvite = {
        ...parsed,
        status: 'CANCELLED',
        removedFromCalendar: true
      }
      delete next.calendarEventId
      this.stmt(
        splitBodies
          ? 'UPDATE message_bodies SET calendar_invite_json = ? WHERE message_id = ?'
          : 'UPDATE messages SET calendar_invite_json = ? WHERE id = ?'
      ).run(JSON.stringify(next), messageId)
      return true
    } catch {
      return false
    }
  }

  deleteCalendarEvent(id: string): void {
    this.db.prepare('DELETE FROM calendar_events WHERE id = ?').run(id)
  }

  deleteCalendarEventsByIdPrefix(accountId: string, prefix: string): void {
    this.stmt(
      "DELETE FROM calendar_events WHERE account_id = ?1 AND (id = ?2 OR substr(id, 1, length(?2) + 1) = ?2 || '|')"
    ).run(accountId, prefix)
  }

  deleteCalendarEventsByRemoteId(accountId: string, source: CalendarEvent['source'], remoteId: string): void {
    this.stmt('DELETE FROM calendar_events WHERE account_id = ? AND source = ? AND remote_id = ?').run(
      accountId,
      source,
      remoteId
    )
  }

  countCalendarEventsByCalDavObjectUrl(accountId: string, caldavObjectUrl: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM calendar_events WHERE account_id = ? AND caldav_object_url = ?')
      .get(accountId, caldavObjectUrl) as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  deleteCalendarEventsByCalDavObjectUrl(accountId: string, caldavObjectUrl: string): void {
    this.db
      .prepare('DELETE FROM calendar_events WHERE account_id = ? AND caldav_object_url = ?')
      .run(accountId, caldavObjectUrl)
  }

  deleteCalendarEventsBySource(accountId: string, source: CalendarEvent['source']): void {
    this.db.prepare('DELETE FROM calendar_events WHERE account_id = ? AND source = ?').run(accountId, source)
  }

  listCalendarIdsBySource(accountId: string, source: CalendarEvent['source']): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT calendar_id FROM calendar_events WHERE account_id = ? AND source = ?')
      .all(accountId, source) as { calendar_id: string }[]
    return rows.map((r) => String(r.calendar_id))
  }

  deleteCalendarEventsByCalendarId(accountId: string, calendarId: string): void {
    this.db.prepare('DELETE FROM calendar_events WHERE account_id = ? AND calendar_id = ?').run(accountId, calendarId)
  }

  upsertCalendarEventsBatch(events: Array<Omit<CalendarEvent, 'accountColor' | 'accountEmail'>>): void {
    if (events.length === 0) return
    this.runInTransaction(() => {
      for (const ev of events) {
        this.upsertCalendarEvent(ev)
      }
    })
  }

  replaceCalendarEventsBySource(
    accountId: string,
    source: CalendarEvent['source'],
    events: Array<Omit<CalendarEvent, 'accountColor' | 'accountEmail'>>
  ): void {
    this.runInTransaction(() => {
      this.deleteCalendarEventsBySource(accountId, source)
      for (const ev of events) {
        this.upsertCalendarEvent(ev)
      }
    })
  }

  replaceCalendarEventsByCalendarId(
    accountId: string,
    calendarId: string,
    events: Array<Omit<CalendarEvent, 'accountColor' | 'accountEmail'>>
  ): void {
    this.runInTransaction(() => {
      this.deleteCalendarEventsByCalendarId(accountId, calendarId)
      for (const ev of events) {
        this.upsertCalendarEvent(ev)
      }
    })
  }

  // One transaction: drop the calendar's rows that start at or after sinceMs, then let `write`
  // store the fresh copy, so a re-sync replaces rows instead of piling up new ones. Rows of an event named
  // in `keep` (by its id or its address on the server) stay: it was there, but could not be read this time.
  replaceCalendarEvents(
    accountId: string,
    calendarId: string,
    sinceMs: number,
    write: () => void,
    keep: { remoteIds?: string[]; objectUrls?: string[] } = {}
  ): void {
    this.runInTransaction(() => {
      this.db
        .prepare(
          `DELETE FROM calendar_events WHERE account_id = ? AND calendar_id = ? AND start_at >= ?
             AND remote_id NOT IN (SELECT value FROM json_each(?))
             AND COALESCE(caldav_object_url, '') NOT IN (SELECT value FROM json_each(?))`
        )
        .run(accountId, calendarId, sinceMs, JSON.stringify(keep.remoteIds ?? []), JSON.stringify(keep.objectUrls ?? []))
      write()
      // Older rows are kept, and the ones that stayed, up to numbers no real calendar reaches
      this.db
        .prepare(
          `DELETE FROM calendar_events WHERE account_id = ?1 AND calendar_id = ?2 AND start_at < ?3 AND id NOT IN (
             SELECT id FROM calendar_events WHERE account_id = ?1 AND calendar_id = ?2 AND start_at < ?3
             ORDER BY start_at DESC LIMIT 20000)`
        )
        .run(accountId, calendarId, sinceMs)
      this.db
        .prepare(
          `DELETE FROM calendar_events WHERE id IN (
             SELECT id FROM calendar_events WHERE account_id = ? AND calendar_id = ? AND start_at >= ?
             ORDER BY start_at ASC LIMIT -1 OFFSET 40000)`
        )
        .run(accountId, calendarId, sinceMs)
    })
  }

  replaceCalendarEventsInRange(
    accountId: string,
    calendarId: string,
    startMs: number,
    endMs: number,
    write: () => void
  ): void {
    this.runInTransaction(() => {
      this.db
        .prepare(
          'DELETE FROM calendar_events WHERE account_id = ? AND calendar_id = ? AND start_at >= ? AND start_at <= ?'
        )
        .run(accountId, calendarId, startMs, endMs)
      write()
    })
  }

  // ---- Scheduled Emails ----
  private mapScheduledEmail(r: Record<string, unknown>): ScheduledEmail {
    let attachments: ComposerAttachment[] = []
    if (r.attachments_json) {
      try {
        const parsed = JSON.parse(String(r.attachments_json))
        if (Array.isArray(parsed)) attachments = parsed as ComposerAttachment[]
      } catch {
        attachments = []
      }
    }
    return {
      id: String(r.id),
      accountId: String(r.account_id),
      to: JSON.parse(String(r.to_json)),
      cc: JSON.parse(String(r.cc_json || '[]')),
      bcc: JSON.parse(String(r.bcc_json || '[]')),
      subject: String(r.subject),
      bodyHtml: String(r.body_html),
      bodyText: String(r.body_text),
      replyToThreadId: r.reply_to_thread_id ? String(r.reply_to_thread_id) : undefined,
      replyToMessageId: r.reply_to_message_id ? String(r.reply_to_message_id) : undefined,
      attachments,
      sendAt: Number(r.send_at),
      status: r.status as ScheduledEmail['status'],
      attempts: r.attempts !== undefined && r.attempts !== null ? Number(r.attempts) : 0,
      nextRetryAt: r.next_retry_at !== undefined && r.next_retry_at !== null ? Number(r.next_retry_at) : undefined,
      error: r.error ? String(r.error) : undefined
    }
  }

  listScheduledEmails(accountIds?: string[]): ScheduledEmail[] {
    let sql = "SELECT * FROM scheduled_emails WHERE status IN ('pending', 'failed')"
    const params: string[] = []
    if (accountIds && accountIds.length > 0) {
      sql += ` AND account_id IN (${accountIds.map(() => '?').join(',')})`
      params.push(...accountIds)
    }
    sql += ' ORDER BY send_at ASC'
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[]
    return rows.map((r) => this.mapScheduledEmail(r))
  }

  getScheduledEmail(id: string): ScheduledEmail | null {
    const row = this.db.prepare('SELECT * FROM scheduled_emails WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined
    return row ? this.mapScheduledEmail(row) : null
  }

  insertScheduledEmail(s: ScheduledEmail): void {
    this.db
      .prepare(`
        INSERT INTO scheduled_emails (
          id, account_id, to_json, cc_json, bcc_json, subject, body_html, body_text,
          reply_to_thread_id, reply_to_message_id, attachments_json, send_at, status, attempts, next_retry_at, error
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        s.id,
        s.accountId,
        JSON.stringify(s.to),
        JSON.stringify(s.cc),
        JSON.stringify(s.bcc),
        s.subject,
        s.bodyHtml,
        s.bodyText,
        s.replyToThreadId ?? null,
        s.replyToMessageId ?? null,
        JSON.stringify(s.attachments || []),
        s.sendAt,
        s.status,
        s.attempts ?? 0,
        s.nextRetryAt ?? null,
        s.error ?? null
      )
  }

  updateScheduledStatus(id: string, status: ScheduledEmail['status'], error?: string, attempts?: number): void {
    if (attempts !== undefined) {
      this.db
        .prepare('UPDATE scheduled_emails SET status = ?, error = ?, attempts = ?, next_retry_at = NULL WHERE id = ?')
        .run(status, error ?? null, attempts, id)
    } else {
      this.db
        .prepare('UPDATE scheduled_emails SET status = ?, error = ?, next_retry_at = NULL WHERE id = ?')
        .run(status, error ?? null, id)
    }
  }

  /** Cancels a message that still waits to be sent, and returns it; null when it was sent or cancelled before. */
  cancelScheduledEmail(id: string): ScheduledEmail | null {
    const { changes } = this.db
      .prepare("UPDATE scheduled_emails SET status = 'cancelled', error = NULL, next_retry_at = NULL WHERE id = ? AND status IN ('pending', 'failed')")
      .run(id)
    return Number(changes) > 0 ? this.getScheduledEmail(id) : null
  }

  updateScheduledRetry(id: string, attempts: number, nextRetryAt: number, error: string): void {
    this.db
      .prepare(
        "UPDATE scheduled_emails SET status = 'pending', attempts = ?, next_retry_at = ?, error = ? WHERE id = ?"
      )
      .run(attempts, nextRetryAt, error, id)
  }

  retryScheduledEmail(id: string): void {
    this.db
      .prepare(
        "UPDATE scheduled_emails SET status = 'pending', attempts = 0, next_retry_at = NULL, error = NULL WHERE id = ?"
      )
      .run(id)
  }

  // ---- Persistent Remote Mutation Outbox ----
  private mapRemoteMutation(r: Record<string, unknown>): RemoteMutationOutboxItem {
    return {
      id: String(r.id),
      accountId: String(r.account_id),
      threadId: String(r.thread_id),
      action: r.action as RemoteMutationAction,
      targetRole: r.target_role ? (String(r.target_role) as Folder['role']) : undefined,
      targetFolderName: r.target_folder_name ? String(r.target_folder_name) : undefined,
      snapshotJson: r.snapshot_json ? String(r.snapshot_json) : undefined,
      status: r.status as RemoteMutationStatus,
      attempts: Number(r.attempts || 0),
      nextRetryAt: Number(r.next_retry_at || 0),
      lastError: r.last_error ? String(r.last_error) : undefined,
      errorKind: r.error_kind ? (String(r.error_kind) as RemoteMutationErrorKind) : undefined,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at)
    }
  }

  enqueueRemoteMutation(input: {
    id?: string
    accountId: string
    threadId: string
    action: RemoteMutationAction
    targetRole?: Folder['role']
    targetFolderName?: string
    snapshotJson?: string
    nextRetryAt?: number
  }): RemoteMutationOutboxItem | null {
    const now = Date.now()
    const id = input.id || randomUUID()
    const nextRetryAt = input.nextRetryAt ?? 0
    let effectiveSnapshotJson = input.snapshotJson
    let cancelledAsNoOp = false

    this.runInTransaction(() => {
      // Collapse older pending mutations for the same thread that this newer user action supersedes.
      // For folder-changing actions and deletes, each message this action covers is looked for where
      // the oldest pending folder move's snapshot has it, because that snapshot holds the true
      // server-side source folder & UIDs (the server never executed the cancelled move). Messages only
      // the older move covered are not added. If a newer move returns to the original server folder
      // (Undo), drop both rows as a server no-op.
      // Moves that name their messages (Spam, new mail sorted by sender) can wait beside each other for one
      // conversation, so there only the messages both are about are taken from the older one.
      const waiting = ['archive', 'trash', 'move'].includes(input.action)
        ? (this.db
            .prepare(
              `SELECT id, snapshot_json FROM remote_mutation_outbox
               WHERE account_id = ? AND thread_id = ? AND status = 'pending' AND action IN ('archive', 'trash', 'move')`
            )
            .all(input.accountId, input.threadId) as { id: string; snapshot_json: string | null }[])
        : []
      const split = splitWaitingMoves(
        waiting.map((w) => ({ id: w.id, snapshot: parseMutationSnapshot(w.snapshot_json) })),
        parseMutationSnapshot(input.snapshotJson),
        input.action === 'move' ? input.targetRole : (input.action as Folder['role']),
        input.targetFolderName
      )
      if (split) {
        for (const older of split.older) {
          if (older.snapshot) {
            this.db.prepare('UPDATE remote_mutation_outbox SET snapshot_json = ? WHERE id = ?').run(JSON.stringify(older.snapshot), older.id)
          } else {
            this.db.prepare('DELETE FROM remote_mutation_outbox WHERE id = ?').run(older.id)
          }
        }
        if (split.newer) effectiveSnapshotJson = JSON.stringify(split.newer)
        else cancelledAsNoOp = true
      } else if (
        input.action === 'delete' ||
        input.action === 'archive' ||
        input.action === 'trash' ||
        input.action === 'move'
      ) {
        const oldestFolderMove = this.db
          .prepare(
            `SELECT snapshot_json
             FROM remote_mutation_outbox
             WHERE account_id = ? AND thread_id = ? AND status = 'pending' AND action IN ('archive', 'trash', 'move')
             ORDER BY created_at ASC, rowid ASC
             LIMIT 1`
          )
          .get(input.accountId, input.threadId) as { snapshot_json: string | null } | undefined

        if (oldestFolderMove?.snapshot_json) {
          effectiveSnapshotJson = rebaseMutationSnapshot(input.snapshotJson, oldestFolderMove.snapshot_json)
          if (input.action !== 'delete') {
            try {
              const origSnap = JSON.parse(oldestFolderMove.snapshot_json) as {
                folderRole?: string
                folderName?: string
              }
              const destRole =
                input.action === 'archive'
                  ? 'archive'
                  : input.action === 'trash'
                    ? 'trash'
                    : input.targetRole
              const destFolderName = input.action === 'move' ? input.targetFolderName : undefined
              const sameRole = Boolean(destRole && origSnap.folderRole === destRole)
              const sameCustomFolder =
                destRole !== 'custom' ||
                (origSnap.folderName || '').toLowerCase() === (destFolderName || '').toLowerCase()
              if (sameRole && sameCustomFolder) {
                cancelledAsNoOp = true
              }
            } catch {
              // Keep effectiveSnapshotJson and proceed if snapshot JSON cannot be parsed
            }
          }
        }

        if (input.action === 'delete' && !isPartialSnapshot(input.snapshotJson)) {
          this.db
            .prepare("DELETE FROM remote_mutation_outbox WHERE account_id = ? AND thread_id = ? AND status = 'pending'")
            .run(input.accountId, input.threadId)
        } else {
          this.db
            .prepare(
              "DELETE FROM remote_mutation_outbox WHERE account_id = ? AND thread_id = ? AND status = 'pending' AND action IN ('archive', 'trash', 'move')"
            )
            .run(input.accountId, input.threadId)
        }
      } else if (input.action === 'read' || input.action === 'unread') {
        this.db
          .prepare(
            "DELETE FROM remote_mutation_outbox WHERE account_id = ? AND thread_id = ? AND status = 'pending' AND action IN ('read', 'unread')"
          )
          .run(input.accountId, input.threadId)
      } else if (input.action === 'star' || input.action === 'unstar') {
        this.db
          .prepare(
            "DELETE FROM remote_mutation_outbox WHERE account_id = ? AND thread_id = ? AND status = 'pending' AND action IN ('star', 'unstar')"
          )
          .run(input.accountId, input.threadId)
      }

      if (cancelledAsNoOp) return

      this.db
        .prepare(`
          INSERT INTO remote_mutation_outbox (
            id, account_id, thread_id, action, target_role, target_folder_name,
            snapshot_json, status, attempts, next_retry_at, last_error, error_kind, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, ?, ?)
        `)
        .run(
          id,
          input.accountId,
          input.threadId,
          input.action,
          input.targetRole ?? null,
          input.targetFolderName ?? null,
          effectiveSnapshotJson ?? null,
          nextRetryAt,
          now,
          now
        )
    })

    if (cancelledAsNoOp) return null

    return {
      id,
      accountId: input.accountId,
      threadId: input.threadId,
      action: input.action,
      targetRole: input.targetRole,
      targetFolderName: input.targetFolderName,
      snapshotJson: effectiveSnapshotJson,
      status: 'pending',
      attempts: 0,
      nextRetryAt,
      createdAt: now,
      updatedAt: now
    }
  }

  listRemoteMutations(opts?: {
    accountIds?: string[]
    status?: RemoteMutationStatus | 'all'
  }): RemoteMutationOutboxItem[] {
    const where: string[] = []
    const params: (string | number | null)[] = []
    if (opts?.status && opts.status !== 'all') {
      where.push('status = ?')
      params.push(opts.status)
    }
    if (opts?.accountIds && opts.accountIds.length > 0) {
      where.push(`account_id IN (${opts.accountIds.map(() => '?').join(',')})`)
      params.push(...opts.accountIds)
    }
    const sql = `SELECT * FROM remote_mutation_outbox${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY created_at ASC, rowid ASC`
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[]
    return rows.map((r) => this.mapRemoteMutation(r))
  }

  getDueRemoteMutations(accountId: string, now = Date.now()): RemoteMutationOutboxItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM remote_mutation_outbox
         WHERE account_id = ? AND status = 'pending' AND next_retry_at <= ?
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(accountId, now) as Record<string, unknown>[]
    return rows.map((r) => this.mapRemoteMutation(r))
  }

  updateRemoteMutation(
    id: string,
    patch: {
      status?: RemoteMutationStatus
      attempts?: number
      nextRetryAt?: number
      lastError?: string | null
      errorKind?: RemoteMutationErrorKind | null
      updatedAt?: number
    }
  ): void {
    const sets: string[] = ['updated_at = ?']
    const params: (string | number | null)[] = [patch.updatedAt ?? Date.now()]
    if (patch.status !== undefined) {
      sets.push('status = ?')
      params.push(patch.status)
    }
    if (patch.attempts !== undefined) {
      sets.push('attempts = ?')
      params.push(patch.attempts)
    }
    if (patch.nextRetryAt !== undefined) {
      sets.push('next_retry_at = ?')
      params.push(patch.nextRetryAt)
    }
    if (patch.lastError !== undefined) {
      sets.push('last_error = ?')
      params.push(patch.lastError)
    }
    if (patch.errorKind !== undefined) {
      sets.push('error_kind = ?')
      params.push(patch.errorKind)
    }
    params.push(id)
    this.db.prepare(`UPDATE remote_mutation_outbox SET ${sets.join(', ')} WHERE id = ?`).run(...params)
  }

  claimRemoteMutationForExecution(id: string): boolean {
    const info = this.db
      .prepare("UPDATE remote_mutation_outbox SET status = 'executing', updated_at = ? WHERE id = ? AND status = 'pending'")
      .run(Date.now(), id)
    return Number(info.changes || 0) > 0
  }

  deleteRemoteMutation(id: string): void {
    this.db.prepare('DELETE FROM remote_mutation_outbox WHERE id = ?').run(id)
  }

  retryRemoteMutation(id: string): void {
    this.db
      .prepare(
        `UPDATE remote_mutation_outbox
         SET status = 'pending', attempts = 0, next_retry_at = 0, last_error = NULL, error_kind = NULL, updated_at = ?
         WHERE id = ?`
      )
      .run(Date.now(), id)
  }

  retryFailedRemoteMutations(accountId?: string): number {
    const now = Date.now()
    const info = accountId
      ? this.db
          .prepare(
            `UPDATE remote_mutation_outbox
             SET status = 'pending', attempts = 0, next_retry_at = 0, last_error = NULL, error_kind = NULL, updated_at = ?
             WHERE account_id = ? AND status = 'failed'`
          )
          .run(now, accountId)
      : this.db
          .prepare(
            `UPDATE remote_mutation_outbox
             SET status = 'pending', attempts = 0, next_retry_at = 0, last_error = NULL, error_kind = NULL, updated_at = ?
             WHERE status = 'failed'`
          )
          .run(now)
    return Number(info.changes || 0)
  }

  // ---- Composer Autosaves & Durable Draft Attachment Paths ----
  private mapComposerAutosave(r: Record<string, unknown>): ComposerAutosave {
    let attachments: ComposerAttachment[] = []
    if (r.attachments_json) {
      try {
        const parsed = JSON.parse(String(r.attachments_json))
        if (Array.isArray(parsed)) attachments = parsed as ComposerAttachment[]
      } catch {
        attachments = []
      }
    }
    return {
      draftKey: String(r.draft_key),
      accountId: String(r.account_id),
      to: JSON.parse(String(r.to_json || '[]')),
      cc: JSON.parse(String(r.cc_json || '[]')),
      bcc: JSON.parse(String(r.bcc_json || '[]')),
      subject: String(r.subject || ''),
      bodyHtml: String(r.body_html || ''),
      bodyText: String(r.body_text || ''),
      attachments,
      quotedMessageJson:
        r.resolved_quoted_message_json
          ? String(r.resolved_quoted_message_json)
          : r.quoted_message_json
            ? String(r.quoted_message_json)
            : undefined,
      updatedAt: Number(r.updated_at)
    }
  }

  upsertComposerAutosaveCompact(
    draft: Omit<ComposerAutosave, 'updatedAt'> & {
      updatedAt?: number
      quotedMessageUnchanged?: boolean
      quotedMessageHash?: string
    }
  ): { ok: true; id: string; updatedAt: number } | { ok: false; needsFullQuote: true } {
    const updatedAt = draft.updatedAt ?? Date.now()
    const id = `${draft.accountId}|${draft.draftKey}`

    if (draft.quotedMessageUnchanged) {
      const existingQuote = this.db
        .prepare('SELECT quoted_hash FROM composer_autosave_quotes WHERE draft_key = ? AND account_id = ?')
        .get(draft.draftKey, draft.accountId) as { quoted_hash: string } | undefined
      const hashMatches =
        existingQuote !== undefined &&
        (!draft.quotedMessageHash || existingQuote.quoted_hash === draft.quotedMessageHash)
      if (!hashMatches) {
        // Also check legacy rows that stored quoted_message_json directly on composer_autosaves
        const legacy = this.db
          .prepare('SELECT quoted_message_json FROM composer_autosaves WHERE draft_key = ? AND account_id = ?')
          .get(draft.draftKey, draft.accountId) as { quoted_message_json: string | null } | undefined
        if (!legacy?.quoted_message_json || draft.quotedMessageHash) {
          return { ok: false, needsFullQuote: true }
        }
      }
      this.db
        .prepare(`
          INSERT INTO composer_autosaves (
            draft_key, account_id, to_json, cc_json, bcc_json, subject,
            body_html, body_text, attachments_json, quoted_message_json, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
          ON CONFLICT(draft_key, account_id) DO UPDATE SET
            to_json = excluded.to_json,
            cc_json = excluded.cc_json,
            bcc_json = excluded.bcc_json,
            subject = excluded.subject,
            body_html = excluded.body_html,
            body_text = excluded.body_text,
            attachments_json = excluded.attachments_json,
            updated_at = excluded.updated_at
        `)
        .run(
          draft.draftKey,
          draft.accountId,
          JSON.stringify(draft.to || []),
          JSON.stringify(draft.cc || []),
          JSON.stringify(draft.bcc || []),
          draft.subject || '',
          draft.bodyHtml || '',
          draft.bodyText || '',
          JSON.stringify(draft.attachments || []),
          updatedAt
        )
      return { ok: true, id, updatedAt }
    }

    this.runInTransaction(() => {
      this.db
        .prepare(`
          INSERT INTO composer_autosaves (
            draft_key, account_id, to_json, cc_json, bcc_json, subject,
            body_html, body_text, attachments_json, quoted_message_json, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
          ON CONFLICT(draft_key, account_id) DO UPDATE SET
            to_json = excluded.to_json,
            cc_json = excluded.cc_json,
            bcc_json = excluded.bcc_json,
            subject = excluded.subject,
            body_html = excluded.body_html,
            body_text = excluded.body_text,
            attachments_json = excluded.attachments_json,
            quoted_message_json = NULL,
            updated_at = excluded.updated_at
        `)
        .run(
          draft.draftKey,
          draft.accountId,
          JSON.stringify(draft.to || []),
          JSON.stringify(draft.cc || []),
          JSON.stringify(draft.bcc || []),
          draft.subject || '',
          draft.bodyHtml || '',
          draft.bodyText || '',
          JSON.stringify(draft.attachments || []),
          updatedAt
        )

      if (draft.quotedMessageJson) {
        this.db
          .prepare(`
            INSERT INTO composer_autosave_quotes (
              draft_key, account_id, quoted_message_json, quoted_hash, updated_at
            ) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(draft_key, account_id) DO UPDATE SET
              quoted_message_json = excluded.quoted_message_json,
              quoted_hash = excluded.quoted_hash,
              updated_at = excluded.updated_at
          `)
          .run(
            draft.draftKey,
            draft.accountId,
            draft.quotedMessageJson,
            draft.quotedMessageHash || '',
            updatedAt
          )
      } else {
        this.db
          .prepare('DELETE FROM composer_autosave_quotes WHERE draft_key = ? AND account_id = ?')
          .run(draft.draftKey, draft.accountId)
      }
    })

    return { ok: true, id, updatedAt }
  }

  upsertComposerAutosave(draft: Omit<ComposerAutosave, 'updatedAt'> & { updatedAt?: number }): ComposerAutosave {
    const updatedAt = draft.updatedAt ?? Date.now()
    this.upsertComposerAutosaveCompact({ ...draft, updatedAt })
    return {
      draftKey: draft.draftKey,
      accountId: draft.accountId,
      to: draft.to || [],
      cc: draft.cc || [],
      bcc: draft.bcc || [],
      subject: draft.subject || '',
      bodyHtml: draft.bodyHtml || '',
      bodyText: draft.bodyText || '',
      attachments: draft.attachments || [],
      quotedMessageJson: draft.quotedMessageJson,
      updatedAt
    }
  }

  getComposerAutosave(draftKey: string, accountId?: string): ComposerAutosave | null {
    const row = (
      accountId
        ? this.db
            .prepare(`
              SELECT a.*, COALESCE(q.quoted_message_json, a.quoted_message_json) AS resolved_quoted_message_json
              FROM composer_autosaves a
              LEFT JOIN composer_autosave_quotes q
                ON q.draft_key = a.draft_key AND q.account_id = a.account_id
              WHERE a.draft_key = ? AND a.account_id = ?
            `)
            .get(draftKey, accountId)
        : this.db
            .prepare(`
              SELECT a.*, COALESCE(q.quoted_message_json, a.quoted_message_json) AS resolved_quoted_message_json
              FROM composer_autosaves a
              LEFT JOIN composer_autosave_quotes q
                ON q.draft_key = a.draft_key AND q.account_id = a.account_id
              WHERE a.draft_key = ?
              ORDER BY a.updated_at DESC LIMIT 1
            `)
            .get(draftKey)
    ) as Record<string, unknown> | undefined
    return row ? this.mapComposerAutosave(row) : null
  }

  listComposerAutosaves(accountIds?: string[]): ComposerAutosave[] {
    let sql = `
      SELECT a.*, COALESCE(q.quoted_message_json, a.quoted_message_json) AS resolved_quoted_message_json
      FROM composer_autosaves a
      LEFT JOIN composer_autosave_quotes q
        ON q.draft_key = a.draft_key AND q.account_id = a.account_id
    `
    const params: string[] = []
    if (accountIds && accountIds.length > 0) {
      sql += ` WHERE a.account_id IN (${accountIds.map(() => '?').join(',')})`
      params.push(...accountIds)
    }
    sql += ' ORDER BY a.updated_at DESC'
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[]
    return rows.map((r) => this.mapComposerAutosave(r))
  }

  deleteComposerAutosave(draftKey: string, accountId?: string): void {
    const autosaveAttachmentKey = `autosave:${draftKey}`
    this.runInTransaction(() => {
      if (accountId) {
        this.db
          .prepare('DELETE FROM composer_autosaves WHERE draft_key = ? AND account_id = ?')
          .run(draftKey, accountId)
        this.db
          .prepare('DELETE FROM composer_autosave_quotes WHERE draft_key = ? AND account_id = ?')
          .run(draftKey, accountId)
        this.db
          .prepare('DELETE FROM draft_authorized_attachments WHERE draft_key = ? AND account_id = ?')
          .run(autosaveAttachmentKey, accountId)
      } else {
        this.db.prepare('DELETE FROM composer_autosaves WHERE draft_key = ?').run(draftKey)
        this.db.prepare('DELETE FROM composer_autosave_quotes WHERE draft_key = ?').run(draftKey)
        this.db.prepare('DELETE FROM draft_authorized_attachments WHERE draft_key = ?').run(autosaveAttachmentKey)
      }
    })
  }

  authorizeDraftAttachmentPaths(draftKey: string, accountId: string, realPaths: string[]): void {
    const cleaned = Array.from(new Set(realPaths.filter((p) => typeof p === 'string' && p.length > 0)))
    if (cleaned.length === 0) return
    const now = Date.now()
    this.runInTransaction(() => {
      const stmt = this.db.prepare(`
        INSERT INTO draft_authorized_attachments (draft_key, account_id, real_path, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(draft_key, account_id, real_path) DO NOTHING
      `)
      for (const p of cleaned) {
        stmt.run(draftKey, accountId, p, now)
      }
    })
  }

  replaceDraftAttachmentPaths(draftKey: string, accountId: string, realPaths: string[]): void {
    const cleaned = Array.from(new Set(realPaths.filter((p) => typeof p === 'string' && p.length > 0)))
    const now = Date.now()
    this.runInTransaction(() => {
      this.db
        .prepare('DELETE FROM draft_authorized_attachments WHERE draft_key = ? AND account_id = ?')
        .run(draftKey, accountId)
      if (cleaned.length === 0) return
      const stmt = this.db.prepare(`
        INSERT INTO draft_authorized_attachments (draft_key, account_id, real_path, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(draft_key, account_id, real_path) DO NOTHING
      `)
      for (const p of cleaned) {
        stmt.run(draftKey, accountId, p, now)
      }
    })
  }

  listDraftAttachmentPaths(draftKey: string, accountId?: string): string[] {
    const rows = (
      accountId
        ? this.db
            .prepare(
              'SELECT real_path FROM draft_authorized_attachments WHERE draft_key = ? AND account_id = ? ORDER BY created_at ASC'
            )
            .all(draftKey, accountId)
        : this.db
            .prepare('SELECT DISTINCT real_path FROM draft_authorized_attachments WHERE draft_key = ? ORDER BY created_at ASC')
            .all(draftKey)
    ) as { real_path: string }[]
    return rows.map((r) => r.real_path)
  }

  isDraftAttachmentPathAuthorized(
    realPath: string,
    opts?: { draftKey?: string; accountId?: string }
  ): boolean {
    if (!realPath || typeof realPath !== 'string') return false
    const where: string[] = ['real_path = ?']
    const params: (string | number | null)[] = [realPath]
    if (opts?.draftKey) {
      where.push('draft_key = ?')
      params.push(opts.draftKey)
    }
    if (opts?.accountId) {
      where.push('account_id = ?')
      params.push(opts.accountId)
    }
    const row = this.db
      .prepare(`SELECT 1 AS ok FROM draft_authorized_attachments WHERE ${where.join(' AND ')} LIMIT 1`)
      .get(...params) as { ok: number } | undefined
    return Boolean(row?.ok)
  }

  clearDraftAttachmentPaths(draftKey: string, accountId?: string): void {
    if (accountId) {
      this.db
        .prepare('DELETE FROM draft_authorized_attachments WHERE draft_key = ? AND account_id = ?')
        .run(draftKey, accountId)
    } else {
      this.db.prepare('DELETE FROM draft_authorized_attachments WHERE draft_key = ?').run(draftKey)
    }
  }

  // ---- Snippets ----
  listSnippets(): Snippet[] {
    const rows = this.db.prepare('SELECT * FROM snippets ORDER BY title ASC').all() as Record<string, unknown>[]
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      shortcut: String(r.shortcut),
      body: String(r.body)
    }))
  }

  upsertSnippet(s: Snippet): void {
    this.db
      .prepare('INSERT INTO snippets (id, title, shortcut, body) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title, shortcut = excluded.shortcut, body = excluded.body')
      .run(s.id, s.title, s.shortcut, s.body)
  }

  deleteSnippet(id: string): void {
    this.db.prepare('DELETE FROM snippets WHERE id = ?').run(id)
  }

  // ---- Sent samples for AI Voice Profile ----
  getRecentSentBodies(accountId: string, limit = 12): string[] {
    const rows = this.stmt(
      this.usesSplitBodies()
        ? `SELECT mb.body_text
           FROM messages m
           JOIN message_bodies mb ON mb.message_id = m.id
           WHERE m.account_id = ? AND m.is_sent = 1 AND m.folder_role = 'sent' AND LENGTH(mb.body_text) > 15
           ORDER BY m.date DESC LIMIT ?`
        : "SELECT body_text FROM messages WHERE account_id = ? AND is_sent = 1 AND folder_role = 'sent' AND LENGTH(body_text) > 15 ORDER BY date DESC LIMIT ?"
    ).all(accountId, limit) as { body_text: string }[]
    return rows.map((r) => r.body_text.slice(0, 600))
  }

  private mapThreadSummary(r: Record<string, unknown>): ThreadSummary {
    return {
      id: String(r.id),
      accountId: String(r.account_id),
      accountColor: String(r.account_color || '#E87A48'),
      accountIcon: (r.account_icon ? String(r.account_icon) : undefined) as ThreadSummary['accountIcon'],
      accountEmail: String(r.account_email || ''),
      subject: String(r.subject || '(No subject)'),
      snippet: cleanSnippet(String(r.snippet || '')),
      participants: JSON.parse(String(r.participants_json || '[]')),
      lastMessageAt: Number(r.last_message_at),
      messageCount: Number(r.message_count || 1),
      isRead: Boolean(r.is_read),
      isStarred: Boolean(r.is_starred),
      hasAttachments: Boolean(r.has_attachments),
      category: (r.category as 'people' | 'updates') || 'people',
      folderRole: (r.folder_role as Folder['role']) || 'inbox',
      folderName: r.folder_name ? String(r.folder_name) : undefined,
      labels: JSON.parse(String(r.labels_json || '[]')),
      signInCode: r.sign_in_code ? String(r.sign_in_code) : undefined,
      snoozedUntil: r.snoozed_until ? Number(r.snoozed_until) : undefined,
      waitingSince: r.waiting_since ? Number(r.waiting_since) : undefined,
      trackersBlocked: Number(r.trackers_blocked || 0),
      scamWarning: r.scam_warning ? String(r.scam_warning) : undefined,
      unsubscribeUrl: r.unsubscribe_url ? String(r.unsubscribe_url) : undefined,
      latestFrom: JSON.parse(String(r.latest_from_json || '{"name":"","email":""}')),
      latestExternalFrom: r.latest_external_from_json
        ? (JSON.parse(String(r.latest_external_from_json)) as EmailAddress)
        : undefined,
      hasDraft: Boolean(r.has_draft)
    }
  }

  // ---- Reminders ----
  listReminders(accountIds?: string[]): Reminder[] {
    let rows: Record<string, unknown>[]
    if (accountIds && accountIds.length > 0) {
      const ph = accountIds.map(() => '?').join(',')
      rows = this.db
        .prepare(
          `SELECT * FROM reminders
           WHERE completed_at IS NULL AND (account_id IS NULL OR account_id = '' OR account_id IN (${ph}))
           ORDER BY due_at ASC`
        )
        .all(...accountIds) as Record<string, unknown>[]
    } else {
      rows = this.db
        .prepare('SELECT * FROM reminders WHERE completed_at IS NULL ORDER BY due_at ASC')
        .all() as Record<string, unknown>[]
    }
    return rows.map((r) => this.mapReminder(r))
  }

  createReminder(id: string, payload: CreateReminderPayload): Reminder {
    const now = Date.now()
    this.db
      .prepare(`
        INSERT INTO reminders (
          id, account_id, thread_id, thread_subject, thread_sender, title, note,
          due_at, only_if_no_reply, completed_at, notified_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)
      `)
      .run(
        id,
        payload.accountId || null,
        payload.threadId || null,
        payload.threadSubject || null,
        payload.threadSender || null,
        payload.title,
        payload.note || null,
        payload.dueAt,
        payload.onlyIfNoReply ? 1 : 0,
        now
      )
    return {
      id,
      accountId: payload.accountId,
      threadId: payload.threadId,
      threadSubject: payload.threadSubject,
      threadSender: payload.threadSender,
      title: payload.title,
      note: payload.note,
      dueAt: payload.dueAt,
      onlyIfNoReply: Boolean(payload.onlyIfNoReply),
      completedAt: null,
      notifiedAt: null,
      createdAt: now
    }
  }

  completeReminder(id: string): void {
    this.db.prepare('UPDATE reminders SET completed_at = ? WHERE id = ?').run(Date.now(), id)
  }

  snoozeReminder(id: string, dueAt: number): void {
    this.db.prepare('UPDATE reminders SET due_at = ?, notified_at = NULL WHERE id = ?').run(dueAt, id)
  }

  deleteReminder(id: string): void {
    this.db.prepare('DELETE FROM reminders WHERE id = ?').run(id)
  }

  getDueUnnotifiedReminders(now: number): Reminder[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM reminders WHERE completed_at IS NULL AND notified_at IS NULL AND due_at <= ? ORDER BY due_at ASC'
      )
      .all(now) as Record<string, unknown>[]
    return rows.map((r) => this.mapReminder(r))
  }

  markReminderNotified(id: string): void {
    this.db.prepare('UPDATE reminders SET notified_at = ? WHERE id = ?').run(Date.now(), id)
  }

  autoCancelNoReplyReminders(): number {
    const rows = (
      this.db
        .prepare(
          `SELECT r.id, r.thread_id, r.created_at FROM reminders r
           WHERE r.completed_at IS NULL AND r.only_if_no_reply = 1 AND r.thread_id IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM messages m
               WHERE m.thread_id = r.thread_id AND m.is_sent = 0 AND m.is_draft = 0
                 AND m.folder_role NOT IN ('junk', 'trash') AND m.date > r.created_at
             )`
        )
        .all() as { id: string; thread_id: string; created_at: number }[]
    ).filter((r) => this.hasReplySince(r.thread_id, r.created_at))
    const now = Date.now()
    for (const row of rows) {
      this.db.prepare('UPDATE reminders SET completed_at = ? WHERE id = ?').run(now, row.id)
    }
    return rows.length
  }

  /**
   * Whether somebody the user wrote to in a conversation (or, when they have not written, somebody who
   * wrote before) answered since. Anyone can add a message to a conversation, so no other one counts.
   */
  private hasReplySince(threadId: string, since: number): boolean {
    const messages = (this.getThreadMetadata(threadId, { includeDuplicates: true })?.messages || []).filter(
      (m) => !m.isDraft && m.folderRole !== 'junk' && m.folderRole !== 'trash'
    )
    const address = (p?: EmailAddress): string => (p?.email || '').trim().toLowerCase()
    const domain = (email: string): string => email.slice(email.lastIndexOf('@') + 1)
    const sent = messages.filter((m) => m.isSent)
    const awaited = new Set(
      sent.length > 0
        ? sent.flatMap((m) => [...m.to, ...m.cc, ...(m.bcc || [])].map(address))
        : messages.filter((m) => m.date <= since).map((m) => address(m.from))
    )
    const domains = new Set([...awaited].map(domain))
    return messages.some(
      (m) =>
        !m.isSent &&
        m.date > since &&
        (awaited.has(address(m.from)) || (Boolean(m.senderVerified) && domains.has(domain(address(m.from)))))
    )
  }

  private mapReminder(r: Record<string, unknown>): Reminder {
    return {
      id: String(r.id),
      accountId: r.account_id ? String(r.account_id) : undefined,
      threadId: r.thread_id ? String(r.thread_id) : undefined,
      threadSubject: r.thread_subject ? String(r.thread_subject) : undefined,
      threadSender: r.thread_sender ? String(r.thread_sender) : undefined,
      title: String(r.title),
      note: r.note ? String(r.note) : undefined,
      dueAt: Number(r.due_at),
      onlyIfNoReply: Boolean(r.only_if_no_reply),
      completedAt: r.completed_at ? Number(r.completed_at) : null,
      notifiedAt: r.notified_at ? Number(r.notified_at) : null,
      createdAt: Number(r.created_at)
    }
  }

  // ---- Scheduling Hold Batches ----
  private mapSchedulingHoldBatch(r: Record<string, unknown>): SchedulingHoldBatch {
    let recipients: string[] = []
    let slots: SchedulingHoldSlot[] = []
    try {
      const parsed = JSON.parse(String(r.recipients_json || '[]'))
      if (Array.isArray(parsed)) recipients = parsed.filter((v): v is string => typeof v === 'string')
    } catch {
      recipients = []
    }
    try {
      const parsed = JSON.parse(String(r.slots_json || '[]'))
      if (Array.isArray(parsed)) {
        slots = parsed
          .filter((s): s is SchedulingHoldSlot => Boolean(s && typeof s === 'object' && typeof s.eventId === 'string'))
          .map((s) => ({
            eventId: s.eventId,
            startAt: Number(s.startAt),
            endAt: Number(s.endAt),
            status: s.status === 'confirmed' || s.status === 'released' ? s.status : 'held'
          }))
      }
    } catch {
      slots = []
    }
    const rawStatus = String(r.status || 'active')
    const status: SchedulingHoldBatch['status'] =
      rawStatus === 'confirmed' || rawStatus === 'released' ? rawStatus : 'active'
    return {
      id: String(r.id),
      accountId: String(r.account_id),
      threadId: r.thread_id ? String(r.thread_id) : null,
      draftKey: r.draft_key ? String(r.draft_key) : null,
      sentAt: typeof r.sent_at === 'number' && Number.isFinite(r.sent_at) ? r.sent_at : null,
      subject: String(r.subject || ''),
      recipients,
      title: String(r.title || ''),
      timeZone: String(r.time_zone || 'UTC'),
      secondaryTimeZone: r.secondary_time_zone ? String(r.secondary_time_zone) : null,
      status,
      confirmedEventId: r.confirmed_event_id ? String(r.confirmed_event_id) : null,
      slots,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at)
    }
  }

  createSchedulingHoldBatch(batch: SchedulingHoldBatch): SchedulingHoldBatch {
    this.db
      .prepare(`
        INSERT INTO scheduling_holds (
          id, account_id, thread_id, draft_key, sent_at, subject, recipients_json, title,
          time_zone, secondary_time_zone, status, confirmed_event_id, slots_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        batch.id,
        batch.accountId,
        batch.threadId || null,
        batch.draftKey || null,
        typeof batch.sentAt === 'number' && Number.isFinite(batch.sentAt) ? batch.sentAt : null,
        batch.subject || '',
        JSON.stringify(batch.recipients || []),
        batch.title,
        batch.timeZone || 'UTC',
        batch.secondaryTimeZone || null,
        batch.status,
        batch.confirmedEventId || null,
        JSON.stringify(batch.slots || []),
        batch.createdAt,
        batch.updatedAt
      )
    return batch
  }

  getSchedulingHoldBatch(id: string): SchedulingHoldBatch | null {
    const row = this.db.prepare('SELECT * FROM scheduling_holds WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined
    return row ? this.mapSchedulingHoldBatch(row) : null
  }

  listActiveSchedulingHoldBatches(accountIds?: string[]): SchedulingHoldBatch[] {
    let rows: Record<string, unknown>[]
    if (accountIds && accountIds.length > 0) {
      const ph = accountIds.map(() => '?').join(',')
      rows = this.db
        .prepare(
          `SELECT * FROM scheduling_holds WHERE status = 'active' AND account_id IN (${ph}) ORDER BY created_at DESC LIMIT 100`
        )
        .all(...accountIds) as Record<string, unknown>[]
    } else {
      rows = this.db
        .prepare("SELECT * FROM scheduling_holds WHERE status = 'active' ORDER BY created_at DESC LIMIT 100")
        .all() as Record<string, unknown>[]
    }
    return rows.map((r) => this.mapSchedulingHoldBatch(r))
  }

  updateSchedulingHoldBatch(
    id: string,
    patch: {
      status?: SchedulingHoldBatch['status']
      confirmedEventId?: string | null
      slots?: SchedulingHoldSlot[]
      threadId?: string | null
      draftKey?: string | null
      sentAt?: number | null
      subject?: string
      recipients?: string[]
      title?: string
    }
  ): SchedulingHoldBatch | null {
    const existing = this.getSchedulingHoldBatch(id)
    if (!existing) return null
    const updated: SchedulingHoldBatch = {
      ...existing,
      status: patch.status ?? existing.status,
      confirmedEventId: patch.confirmedEventId !== undefined ? patch.confirmedEventId : existing.confirmedEventId,
      slots: patch.slots ?? existing.slots,
      threadId: patch.threadId !== undefined ? patch.threadId : existing.threadId,
      draftKey: patch.draftKey !== undefined ? patch.draftKey : existing.draftKey,
      sentAt: patch.sentAt !== undefined ? patch.sentAt : existing.sentAt,
      subject: patch.subject !== undefined ? patch.subject : existing.subject,
      recipients: patch.recipients !== undefined ? patch.recipients : existing.recipients,
      title: patch.title !== undefined ? patch.title : existing.title,
      updatedAt: Date.now()
    }
    this.db
      .prepare(`
        UPDATE scheduling_holds
        SET thread_id = ?, draft_key = ?, sent_at = ?, subject = ?, recipients_json = ?, title = ?,
            status = ?, confirmed_event_id = ?, slots_json = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        updated.threadId || null,
        updated.draftKey || null,
        typeof updated.sentAt === 'number' && Number.isFinite(updated.sentAt) ? updated.sentAt : null,
        updated.subject || '',
        JSON.stringify(updated.recipients || []),
        updated.title,
        updated.status,
        updated.confirmedEventId || null,
        JSON.stringify(updated.slots),
        updated.updatedAt,
        id
      )
    return updated
  }

  private reconcileSchedulingHoldBatch(
    batch: SchedulingHoldBatch,
    bindThreadId?: string | null
  ): SchedulingHoldBatch | null {
    let changed = false
    const nextSlots = batch.slots.map((slot) => {
      if (slot.status !== 'held') return slot
      const ev = this.getCalendarEventById(slot.eventId)
      if (!ev || ev.status === 'cancelled') {
        changed = true
        return { ...slot, status: 'released' as const }
      }
      if (ev.title !== batch.title && !isHoldTitle(ev.title)) {
        changed = true
        return { ...slot, status: 'confirmed' as const }
      }
      return slot
    })
    const hasLiveHeld = nextSlots.some((s) => s.status === 'held')
    const nextStatus: SchedulingHoldBatch['status'] = hasLiveHeld
      ? 'active'
      : nextSlots.some((s) => s.status === 'confirmed')
        ? 'confirmed'
        : 'released'
    const shouldBindThread = Boolean(bindThreadId && !batch.threadId)
    if (changed || shouldBindThread) {
      const updated = this.updateSchedulingHoldBatch(batch.id, {
        threadId: shouldBindThread ? bindThreadId! : batch.threadId,
        slots: nextSlots,
        status: nextStatus
      })
      return updated && hasLiveHeld ? updated : null
    }
    return hasLiveHeld ? batch : null
  }

  listActiveReconciledSchedulingHolds(accountIds?: string[]): SchedulingHoldBatch[] {
    const batches = this.listActiveSchedulingHoldBatches(accountIds)
    const live: SchedulingHoldBatch[] = []
    for (const batch of batches) {
      if (batch.draftKey && !batch.sentAt) continue
      const reconciled = this.reconcileSchedulingHoldBatch(batch)
      if (reconciled) live.push(reconciled)
    }
    return live
  }

  listSchedulingHoldsByDraftKey(draftKey: string, accountId?: string): SchedulingHoldBatch[] {
    const cleanKey = draftKey.trim()
    if (!cleanKey) return []
    const rows = accountId
      ? (this.db
          .prepare("SELECT * FROM scheduling_holds WHERE status = 'active' AND draft_key = ? AND account_id = ? AND sent_at IS NULL ORDER BY created_at ASC LIMIT 20")
          .all(cleanKey, accountId) as Record<string, unknown>[])
      : (this.db
          .prepare("SELECT * FROM scheduling_holds WHERE status = 'active' AND draft_key = ? AND sent_at IS NULL ORDER BY created_at ASC LIMIT 20")
          .all(cleanKey) as Record<string, unknown>[])
    const live: SchedulingHoldBatch[] = []
    for (const row of rows) {
      const reconciled = this.reconcileSchedulingHoldBatch(this.mapSchedulingHoldBatch(row))
      if (reconciled) live.push(reconciled)
    }
    return live
  }

  rebindDraftSchedulingHolds(
    batchIds: string[],
    accountId: string,
    nextDraftKey: string,
    subject?: string,
    recipients?: string[]
  ): number {
    const cleanKey = nextDraftKey.trim()
    if (!cleanKey || batchIds.length === 0) return 0
    const cleanRecipients = Array.isArray(recipients)
      ? Array.from(new Set(recipients.map((r) => r.trim().toLowerCase()).filter(Boolean)))
      : undefined
    let updatedCount = 0
    for (const id of batchIds.slice(0, 20)) {
      const existing = this.getSchedulingHoldBatch(id)
      if (!existing || existing.accountId !== accountId || existing.status !== 'active' || existing.sentAt) continue
      const res = this.updateSchedulingHoldBatch(id, {
        draftKey: cleanKey,
        ...(subject !== undefined ? { subject: subject.trim() } : {}),
        ...(cleanRecipients && cleanRecipients.length > 0 ? { recipients: cleanRecipients } : {})
      })
      if (res) updatedCount += 1
    }
    return updatedCount
  }

  finalizeSchedulingHoldsOnSend(payload: FinalizeSchedulingHoldsOnSendPayload): number {
    const ids = Array.isArray(payload.batchIds) ? payload.batchIds.slice(0, 20) : []
    if (ids.length === 0) return 0
    const cleanRecipients = Array.isArray(payload.recipients)
      ? Array.from(new Set(payload.recipients.map((r) => r.trim().toLowerCase()).filter(Boolean)))
      : undefined
    const sentAt = typeof payload.sentAt === 'number' && Number.isFinite(payload.sentAt) ? payload.sentAt : Date.now()
    const cleanSubject = typeof payload.subject === 'string' ? payload.subject.trim() : undefined
    let updatedCount = 0
    for (const id of ids) {
      const existing = this.getSchedulingHoldBatch(id)
      if (!existing || existing.status !== 'active' || existing.sentAt) continue
      if (payload.accountId && existing.accountId !== payload.accountId) continue
      const res = this.updateSchedulingHoldBatch(id, {
        threadId: payload.threadId || existing.threadId || null,
        draftKey: null,
        sentAt,
        ...(cleanSubject !== undefined ? { subject: cleanSubject } : {}),
        ...(cleanRecipients && cleanRecipients.length > 0 ? { recipients: cleanRecipients } : {})
      })
      if (res) updatedCount += 1
    }
    return updatedCount
  }

  listSchedulingHoldsForThread(threadId: string): SchedulingHoldBatch[] {
    const thread = this.getThreadMetadata(threadId)
    if (!thread) return []
    const ownEmails = new Set(
      this.listAccounts()
        .map((a) => a.email.trim().toLowerCase())
        .filter(Boolean)
    )
    const participantEmails = new Set<string>()
    for (const p of thread.participants || []) {
      if (p.email) participantEmails.add(p.email)
    }
    const outboundMessageDates: number[] = []
    let latestNonDraftDate = 0
    for (const m of thread.messages || []) {
      if (m.from?.email) participantEmails.add(m.from.email)
      for (const p of m.to || []) if (p.email) participantEmails.add(p.email)
      for (const p of m.cc || []) if (p.email) participantEmails.add(p.email)
      if (!m.isDraft) {
        if (m.date > latestNonDraftDate) latestNonDraftDate = m.date
        const fromLower = (m.from?.email || '').trim().toLowerCase()
        if (m.isSent || (fromLower && ownEmails.has(fromLower))) {
          outboundMessageDates.push(m.date)
        }
      }
    }
    const activeRows = this.db
      .prepare(
        "SELECT * FROM scheduling_holds WHERE status = 'active' AND (account_id = ? OR thread_id = ?) ORDER BY created_at DESC LIMIT 100"
      )
      .all(thread.accountId, thread.id) as Record<string, unknown>[]
    const active = activeRows.map((r) => this.mapSchedulingHoldBatch(r))
    const target = {
      threadId: thread.id,
      accountId: thread.accountId,
      subject: thread.subject || '',
      participantEmails: Array.from(participantEmails),
      lastMessageAt: latestNonDraftDate || thread.lastMessageAt,
      outboundMessageDates
    }
    const matched = matchHoldBatchesForThread(active, target)

    const liveBatches: SchedulingHoldBatch[] = []
    for (const batch of matched) {
      const bindThreadId = isHighConfidenceHoldThreadBind(batch, target) ? thread.id : null
      const reconciled = this.reconcileSchedulingHoldBatch(batch, bindThreadId)
      if (reconciled) liveBatches.push(reconciled)
    }
    return liveBatches
  }

  // ---- AI Thread Pre-Drafts ----
  private mapPreDraft(r: Record<string, unknown>): ThreadPreDraft {
    const rawStatus = r.status ? String(r.status) : 'ready'
    const status: ThreadPreDraft['status'] =
      rawStatus === 'dismissed' || rawStatus === 'promoted' ? rawStatus : 'ready'
    const rawSource = r.source ? String(r.source) : 'auto'
    const source: ThreadPreDraft['source'] = rawSource === 'manual' ? 'manual' : 'auto'
    return {
      threadId: String(r.thread_id),
      accountId: String(r.account_id),
      subject: String(r.subject),
      body: String(r.body),
      providerLabel: String(r.provider_label),
      ...(r.used_cloud_failover ? { usedCloudFailover: true } : {}),
      createdAt: Number(r.created_at),
      messageId: r.message_id ? String(r.message_id) : undefined,
      answers: r.answers_json ? JSON.parse(String(r.answers_json)) : undefined,
      status,
      source
    }
  }

  listPreDrafts(): ThreadPreDraft[] {
    const rows = this.db
      .prepare("SELECT * FROM thread_predrafts WHERE COALESCE(status, 'ready') != 'dismissed' ORDER BY created_at DESC LIMIT 100")
      .all() as Record<string, unknown>[]
    return rows.map((r) => this.mapPreDraft(r))
  }

  getPreDraft(threadId: string, opts?: { includeDismissed?: boolean }): ThreadPreDraft | null {
    const r = this.db
      .prepare('SELECT * FROM thread_predrafts WHERE thread_id = ?')
      .get(threadId) as Record<string, unknown> | undefined
    if (!r) return null
    const mapped = this.mapPreDraft(r)
    if (!opts?.includeDismissed && mapped.status === 'dismissed') return null
    return mapped
  }

  upsertPreDraft(pd: ThreadPreDraft): void {
    const row = this.db
      .prepare("SELECT message_id_header AS id, json_extract(from_json, '$.email') AS email FROM messages WHERE id = ? AND json_valid(from_json)")
      .get(pd.messageId ?? '') as { id: string | null; email: string | null } | undefined
    const answers = row?.id && row.email ? { messageIdHeader: row.id, fromEmail: row.email } : pd.answers
    this.db
      .prepare(`
        INSERT INTO thread_predrafts (thread_id, account_id, subject, body, provider_label, used_cloud_failover, created_at, message_id, answers_json, status, source)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET
          subject = excluded.subject,
          body = excluded.body,
          provider_label = excluded.provider_label,
          used_cloud_failover = excluded.used_cloud_failover,
          created_at = excluded.created_at,
          message_id = excluded.message_id,
          answers_json = excluded.answers_json,
          status = excluded.status,
          source = excluded.source
      `)
      .run(
        pd.threadId,
        pd.accountId,
        pd.subject,
        pd.body,
        pd.providerLabel,
        pd.usedCloudFailover ? 1 : 0,
        pd.createdAt,
        pd.messageId ?? null,
        answers ? JSON.stringify(answers) : null,
        pd.status ?? 'ready',
        pd.source ?? 'auto'
      )
  }

  updatePreDraftStatus(threadId: string, status: 'ready' | 'dismissed' | 'promoted'): void {
    this.db.prepare('UPDATE thread_predrafts SET status = ? WHERE thread_id = ?').run(status, threadId)
  }

  // ---- AI Thread Triage Metadata ----
  private mapThreadAiMeta(r: Record<string, unknown>): ThreadAIMeta {
    let implicitEvent: ImplicitCalendarEvent | null = null
    if (r.implicit_event_json) {
      try {
        implicitEvent = JSON.parse(String(r.implicit_event_json)) as ImplicitCalendarEvent
      } catch {
        implicitEvent = null
      }
    }
    let matchedRuleIds: string[] | undefined
    if (r.matched_rule_ids_json) {
      try {
        const parsed = JSON.parse(String(r.matched_rule_ids_json))
        if (Array.isArray(parsed)) matchedRuleIds = parsed.map(String)
      } catch {
        matchedRuleIds = undefined
      }
    }
    let summary: ThreadAISummary | null = null
    if (r.summary_json) {
      try {
        const stored = JSON.parse(String(r.summary_json)) as ThreadAISummary | null
        // Rows saved before the answer's shape was checked are read back as text only
        summary = stored && { ...stored, ...summaryText(stored) }
      } catch {
        summary = null
      }
    }
    return {
      threadId: String(r.thread_id),
      classifiedMsgAt: Number(r.classified_msg_at || 0),
      bundle: (String(r.bundle || 'fyi') as ThreadAIBundle),
      urgency: Math.max(0, Math.min(3, Number(r.urgency || 0))) as 0 | 1 | 2 | 3,
      needsReply: Boolean(r.needs_reply),
      replyConfidence: Number(r.reply_confidence || 0),
      autoDraftWorthy: Boolean(r.auto_draft_worthy),
      aiReason: String(r.ai_reason || ''),
      hasImplicitEvent: Boolean(r.has_implicit_event),
      implicitEvent,
      phishingRisk: Math.max(0, Math.min(2, Number(r.phishing_risk || 0))) as 0 | 1 | 2,
      expectsReply: r.expects_reply === null || r.expects_reply === undefined ? undefined : Boolean(r.expects_reply),
      matchedRuleIds,
      summary,
      modelLabel: String(r.model_label || ''),
      updatedAt: Number(r.updated_at || 0)
    }
  }

  getThreadAiMeta(threadId: string): ThreadAIMeta | null {
    const row = this.db
      .prepare('SELECT * FROM thread_ai_meta WHERE thread_id = ?')
      .get(threadId) as Record<string, unknown> | undefined
    return row ? this.mapThreadAiMeta(row) : null
  }

  getThreadAiMetaBatch(threadIds: string[]): Record<string, ThreadAIMeta> {
    const result: Record<string, ThreadAIMeta> = {}
    if (!threadIds || threadIds.length === 0) return result
    const unique = Array.from(new Set(threadIds.filter(Boolean)))
    const chunkSize = 400
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize)
      const ph = chunk.map(() => '?').join(',')
      const rows = this.db
        .prepare(`SELECT * FROM thread_ai_meta WHERE thread_id IN (${ph})`)
        .all(...chunk) as Record<string, unknown>[]
      for (const r of rows) {
        const meta = this.mapThreadAiMeta(r)
        result[meta.threadId] = meta
      }
    }
    return result
  }

  upsertThreadAiMeta(meta: ThreadAIMeta): void {
    let implicitEvent = meta.implicitEvent ?? null
    if (implicitEvent && !implicitEvent.addedEventId) {
      const existing = this.getThreadAiMeta(meta.threadId)
      const prevAdded = existing?.implicitEvent?.addedEventId
      if (prevAdded) {
        implicitEvent = { ...implicitEvent, addedEventId: prevAdded }
      }
    }
    const implicitEventJson = implicitEvent ? JSON.stringify(implicitEvent) : null
    const matchedRuleIdsJson = meta.matchedRuleIds ? JSON.stringify(meta.matchedRuleIds) : null
    const summaryJson = meta.summary ? JSON.stringify(meta.summary) : null
    this.db
      .prepare(`
        INSERT INTO thread_ai_meta (
          thread_id, classified_msg_at, bundle, urgency, needs_reply, reply_confidence,
          auto_draft_worthy, ai_reason, has_implicit_event, implicit_event_json,
          phishing_risk, expects_reply, matched_rule_ids_json, summary_json,
          model_label, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET
          classified_msg_at = excluded.classified_msg_at,
          bundle = excluded.bundle,
          urgency = excluded.urgency,
          needs_reply = excluded.needs_reply,
          reply_confidence = excluded.reply_confidence,
          auto_draft_worthy = excluded.auto_draft_worthy,
          ai_reason = excluded.ai_reason,
          has_implicit_event = excluded.has_implicit_event,
          implicit_event_json = excluded.implicit_event_json,
          phishing_risk = excluded.phishing_risk,
          expects_reply = excluded.expects_reply,
          matched_rule_ids_json = excluded.matched_rule_ids_json,
          summary_json = CASE
            WHEN excluded.summary_json IS NOT NULL THEN excluded.summary_json
            WHEN excluded.classified_msg_at = thread_ai_meta.classified_msg_at OR thread_ai_meta.classified_msg_at = 0 THEN thread_ai_meta.summary_json
            ELSE NULL
          END,
          model_label = excluded.model_label,
          updated_at = excluded.updated_at
      `)
      .run(
        meta.threadId,
        meta.classifiedMsgAt,
        meta.bundle,
        meta.urgency,
        meta.needsReply ? 1 : 0,
        meta.replyConfidence,
        meta.autoDraftWorthy ? 1 : 0,
        meta.aiReason || '',
        meta.hasImplicitEvent ? 1 : 0,
        implicitEventJson,
        meta.phishingRisk,
        meta.expectsReply === undefined ? null : meta.expectsReply ? 1 : 0,
        matchedRuleIdsJson,
        summaryJson,
        meta.modelLabel || '',
        meta.updatedAt || Date.now()
      )
  }

  markImplicitEventAdded(threadId: string, eventId: string): boolean {
    const cleanEventId = eventId.trim()
    if (!threadId || !cleanEventId) return false
    const existing = this.getThreadAiMeta(threadId)
    if (!existing?.implicitEvent) return false
    const updatedImplicit = {
      ...existing.implicitEvent,
      addedEventId: cleanEventId
    }
    this.db
      .prepare('UPDATE thread_ai_meta SET implicit_event_json = ?, updated_at = ? WHERE thread_id = ?')
      .run(JSON.stringify(updatedImplicit), Date.now(), threadId)
    return true
  }

  updateThreadAiSummary(threadId: string, summary: ThreadAISummary): void {
    const now = Date.now()
    const summaryJson = JSON.stringify(summary)
    const existing = this.db
      .prepare('SELECT thread_id FROM thread_ai_meta WHERE thread_id = ?')
      .get(threadId) as { thread_id: string } | undefined
    if (existing) {
      this.db
        .prepare('UPDATE thread_ai_meta SET summary_json = ?, updated_at = ? WHERE thread_id = ?')
        .run(summaryJson, now, threadId)
    } else {
      this.db
        .prepare(`
          INSERT INTO thread_ai_meta (
            thread_id, classified_msg_at, bundle, urgency, needs_reply, reply_confidence,
            auto_draft_worthy, ai_reason, has_implicit_event, phishing_risk,
            summary_json, model_label, updated_at
          ) VALUES (?, 0, 'fyi', 0, 0, 0, 0, '', 0, 0, ?, '', ?)
        `)
        .run(threadId, summaryJson, now)
    }
  }

  deletePreDraft(threadId: string): void {
    this.db.prepare('DELETE FROM thread_predrafts WHERE thread_id = ?').run(threadId)
  }

  deletePreDraftsBySender(senderEmail: string): number {
    const target = senderEmail.toLowerCase().trim()
    if (!target) return 0
    const rows = this.db
      .prepare(
        `SELECT p.thread_id, t.latest_from_json
         FROM thread_predrafts p
         JOIN threads t ON t.id = p.thread_id`
      )
      .all() as { thread_id: string; latest_from_json: string }[]
    let removed = 0
    const del = this.db.prepare('DELETE FROM thread_predrafts WHERE thread_id = ?')
    for (const r of rows) {
      try {
        const from = JSON.parse(r.latest_from_json || '{}') as EmailAddress
        if ((from.email || '').toLowerCase().trim() === target) {
          del.run(r.thread_id)
          removed++
        }
      } catch {
        // ignore
      }
    }
    return removed
  }

  clearAllPreDrafts(): void {
    this.db.prepare('DELETE FROM thread_predrafts').run()
  }

  // ---- Autopilot Rules & Activity Log ----
  listAutopilotRules(): AutopilotRule[] {
    const rows = this.db
      .prepare('SELECT * FROM autopilot_rules ORDER BY created_at DESC')
      .all() as Record<string, unknown>[]
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      prompt: String(r.prompt),
      enabled: Boolean(r.enabled),
      conditions: JSON.parse(String(r.conditions_json || '{}')),
      actions: JSON.parse(String(r.actions_json || '[]')),
      runCount: Number(r.run_count || 0),
      lastRunAt: r.last_run_at ? Number(r.last_run_at) : null,
      createdAt: Number(r.created_at),
      source: r.source === 'learned' ? 'learned' : 'manual'
    }))
  }

  upsertAutopilotRule(rule: AutopilotRule): void {
    this.db
      .prepare(`
        INSERT INTO autopilot_rules (id, name, prompt, enabled, conditions_json, actions_json, run_count, last_run_at, created_at, source)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          prompt = excluded.prompt,
          enabled = excluded.enabled,
          conditions_json = excluded.conditions_json,
          actions_json = excluded.actions_json,
          source = excluded.source
      `)
      .run(
        rule.id,
        rule.name,
        rule.prompt,
        rule.enabled ? 1 : 0,
        JSON.stringify(rule.conditions),
        JSON.stringify(rule.actions),
        rule.runCount || 0,
        rule.lastRunAt || null,
        rule.createdAt,
        rule.source === 'learned' ? 'learned' : 'manual'
      )
  }

  toggleAutopilotRule(id: string, enabled: boolean): void {
    this.db.prepare('UPDATE autopilot_rules SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id)
  }

  recordAutopilotRuleRun(id: string, delta: number): void {
    this.db
      .prepare('UPDATE autopilot_rules SET run_count = run_count + ?, last_run_at = ? WHERE id = ?')
      .run(delta, Date.now(), id)
  }

  deleteAutopilotRule(id: string): void {
    this.db.prepare('DELETE FROM autopilot_rules WHERE id = ?').run(id)
    this.db.prepare('DELETE FROM autopilot_rule_answers WHERE rule_id = ?').run(id)
  }

  private mapAutopilotLog(r: Record<string, unknown>): AutopilotLogEntry {
    const undoAction = (r.undo_action as AutopilotLogEntry['undoAction']) || null
    let undoActions: AutopilotLogEntry['undoActions'] = null
    if (typeof r.undo_actions_json === 'string' && r.undo_actions_json) {
      try {
        const parsed = JSON.parse(r.undo_actions_json)
        if (Array.isArray(parsed) && parsed.length > 0) {
          undoActions = parsed.filter(
            (a): a is 'restoreInbox' | 'markUnread' | 'unstar' =>
              a === 'restoreInbox' || a === 'markUnread' || a === 'unstar'
          )
        }
      } catch {
        // ignore malformed json
      }
    }
    if ((!undoActions || undoActions.length === 0) && undoAction) {
      undoActions = [undoAction]
    }
    return {
      id: String(r.id),
      ruleId: r.rule_id ? String(r.rule_id) : undefined,
      ruleName: String(r.rule_name),
      threadId: r.thread_id ? String(r.thread_id) : undefined,
      threadSubject: r.thread_subject ? String(r.thread_subject) : undefined,
      actionSummary: String(r.action_summary),
      actionType: r.action_type ? String(r.action_type) : undefined,
      undoAction: undoAction ?? (undoActions?.[0] || null),
      undoActions: undoActions && undoActions.length > 0 ? undoActions : null,
      undoneAt: r.undone_at !== null && r.undone_at !== undefined ? Number(r.undone_at) : null,
      createdAt: Number(r.created_at)
    }
  }

  listAutopilotLogs(limit = 50): AutopilotLogEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM autopilot_logs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[]
    return rows.map((r) => this.mapAutopilotLog(r))
  }

  getAutopilotLog(id: string): AutopilotLogEntry | null {
    const row = this.db
      .prepare('SELECT * FROM autopilot_logs WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined
    return row ? this.mapAutopilotLog(row) : null
  }

  // messageKeys: the received messages the thread held when a rule acted on it (see getThreadInboundMessageKeys)
  addAutopilotLog(entry: AutopilotLogEntry, messageKeys?: string[]): void {
    const undoActions =
      entry.undoActions && entry.undoActions.length > 0
        ? entry.undoActions
        : entry.undoAction
          ? [entry.undoAction]
          : null
    // The newest entry lists every message of the conversation, so earlier ones need not
    if (messageKeys && entry.ruleId && entry.threadId) {
      this.db
        .prepare("UPDATE autopilot_logs SET message_keys_json = '[]' WHERE rule_id = ? AND thread_id = ? AND message_keys_json IS NOT NULL")
        .run(entry.ruleId, entry.threadId)
    }
    this.db
      .prepare(`
        INSERT INTO autopilot_logs (id, rule_id, rule_name, thread_id, thread_subject, action_summary, action_type, undo_action, undo_actions_json, undone_at, created_at, message_keys_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.id,
        entry.ruleId || null,
        entry.ruleName,
        entry.threadId || null,
        entry.threadSubject || null,
        entry.actionSummary,
        entry.actionType || null,
        entry.undoAction || undoActions?.[0] || null,
        undoActions ? JSON.stringify(undoActions) : null,
        entry.undoneAt ?? null,
        entry.createdAt,
        messageKeys ? JSON.stringify(messageKeys) : null
      )
  }

  markAutopilotLogUndone(id: string, undoneAt = Date.now()): void {
    this.db.prepare('UPDATE autopilot_logs SET undone_at = ? WHERE id = ?').run(undoneAt, id)
  }

  deleteAutopilotLog(id: string): void {
    this.db.prepare('DELETE FROM autopilot_logs WHERE id = ?').run(id)
  }

  // One key per received message of a thread (not the user's own sent mail or drafts): its Message-ID, or the
  // row id when it has none. A copy of the same message synced from another folder keeps the same key.
  getThreadInboundMessageKeys(threadId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT id, message_id_header, from_json, subject, date FROM messages
         WHERE thread_id = ? AND is_sent = 0 AND is_draft = 0 ORDER BY date, id`
      )
      .all(threadId) as { id: string; message_id_header: string | null; from_json: string; subject: string; date: number }[]
    const hash = (s: string): string => createHash('sha256').update(s).digest('base64url').slice(0, 24)
    // Copies of one message share its Message-ID; so does any message whose writer reused it, which
    // counts as another one
    const firstWith = new Map<string, string>()
    const keys = rows.map((r) => {
      const header = (r.message_id_header || '').trim().toLowerCase()
      if (!header) return r.id
      const key = header.length > 200 ? hash(header) : header
      const message = hash(JSON.stringify([r.from_json, r.subject, r.date]))
      if (!firstWith.has(key)) firstWith.set(key, message)
      return firstWith.get(key) === message ? key : `${key}#${message}`
    })
    return [...new Set(keys)].sort()
  }

  // True when the rule has already acted on every received message the thread holds now. A thread that gained
  // mail since then is not processed, so the rule runs on it again. A log row from before message keys were
  // recorded covers the whole thread.
  hasAutopilotProcessed(ruleId: string, threadId: string, messageKeys: string[]): boolean {
    const rows = this.db
      .prepare('SELECT message_keys_json FROM autopilot_logs WHERE rule_id = ? AND thread_id = ?')
      .all(ruleId, threadId) as { message_keys_json: string | null }[]
    if (rows.length === 0) return false
    const handled = new Set<string>()
    for (const r of rows) {
      if (!r.message_keys_json) return true
      try {
        for (const k of JSON.parse(r.message_keys_json) as string[]) handled.add(k)
      } catch {
        return true
      }
    }
    return messageKeys.every((k) => handled.has(k))
  }

  // The model's yes/no for an AI rule on a thread, kept across restarts so the question is asked once per new
  // message. One row per rule and thread: a reworded rule or a newer message replaces it.
  getRuleAiAnswer(ruleId: string, threadId: string, question: string, messageAt: number): boolean | undefined {
    const row = this.db
      .prepare('SELECT matched FROM autopilot_rule_answers WHERE rule_id = ? AND thread_id = ? AND question = ? AND message_at = ?')
      .get(ruleId, threadId, question, messageAt) as { matched: number } | undefined
    return row && row.matched === 1
  }

  saveRuleAiAnswer(ruleId: string, threadId: string, question: string, messageAt: number, matched: boolean): void {
    this.db
      .prepare('INSERT OR REPLACE INTO autopilot_rule_answers (rule_id, thread_id, question, message_at, matched) VALUES (?, ?, ?, ?, ?)')
      .run(ruleId, threadId, question, messageAt, matched ? 1 : 0)
  }

  // ---- Habit Learning & Rule Suggestions ----
  private mapHabitEvent(r: Record<string, unknown>): HabitEvent {
    return {
      id: String(r.id),
      senderEmail: String(r.sender_email),
      senderDomain: String(r.sender_domain),
      bundle: r.bundle ? (String(r.bundle) as ThreadAIBundle) : null,
      action: String(r.action) as HabitActionType,
      folderName: r.folder_name ? String(r.folder_name) : null,
      hadOpened: Boolean(r.had_opened),
      threadId: r.thread_id ? String(r.thread_id) : null,
      createdAt: Number(r.created_at)
    }
  }

  insertHabitEvent(event: HabitEvent): void {
    this.db
      .prepare(`
        INSERT INTO user_habit_events (
          id, sender_email, sender_domain, bundle, action, folder_name, had_opened, thread_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        event.id,
        event.senderEmail.trim().toLowerCase(),
        event.senderDomain.trim().toLowerCase(),
        event.bundle ?? null,
        event.action,
        event.folderName ?? null,
        event.hadOpened ? 1 : 0,
        event.threadId ?? null,
        event.createdAt
      )
  }

  listRecentHabitEventsForSender(senderEmail: string, limit = 20): HabitEvent[] {
    const normalized = senderEmail.trim().toLowerCase()
    if (!normalized) return []
    const rows = this.db
      .prepare('SELECT * FROM user_habit_events WHERE sender_email = ? ORDER BY created_at DESC LIMIT ?')
      .all(normalized, limit) as Record<string, unknown>[]
    return rows.map((r) => this.mapHabitEvent(r))
  }

  listRecentHabitEventsForBundle(bundle: ThreadAIBundle, limit = 20): HabitEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM user_habit_events WHERE bundle = ? ORDER BY created_at DESC LIMIT ?')
      .all(bundle, limit) as Record<string, unknown>[]
    return rows.map((r) => this.mapHabitEvent(r))
  }

  private mapSenderProfile(r: Record<string, unknown>): SenderProfile {
    let movedFolders: Record<string, number> = {}
    try {
      const parsed = JSON.parse(String(r.moved_folders_json || '{}'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        movedFolders = parsed as Record<string, number>
      }
    } catch {
      movedFolders = {}
    }
    const rawPref = String(r.preference || 'normal')
    const preference: SenderPreference =
      rawPref === 'vip' || rawPref === 'no_autodraft' ? rawPref : 'normal'
    return {
      senderEmail: String(r.sender_email),
      senderDomain: String(r.sender_domain),
      displayName: String(r.display_name || ''),
      totalSeen: Number(r.total_seen || 0),
      repliedCount: Number(r.replied_count || 0),
      starredCount: Number(r.starred_count || 0),
      archivedUnreadCount: Number(r.archived_unread_count || 0),
      trashedUnreadCount: Number(r.trashed_unread_count || 0),
      draftAcceptedCount: Number(r.draft_accepted_count || 0),
      draftDismissedCount: Number(r.draft_dismissed_count || 0),
      movedFolders,
      preference,
      preferenceLocked: Boolean(r.preference_locked),
      lastRepliedAt:
        r.last_replied_at !== null && r.last_replied_at !== undefined ? Number(r.last_replied_at) : null,
      updatedAt: Number(r.updated_at || 0)
    }
  }

  getSenderProfile(senderEmail: string): SenderProfile | null {
    const normalized = senderEmail.trim().toLowerCase()
    if (!normalized) return null
    const row = this.db
      .prepare('SELECT * FROM sender_profiles WHERE sender_email = ?')
      .get(normalized) as Record<string, unknown> | undefined
    return row ? this.mapSenderProfile(row) : null
  }

  upsertSenderProfile(profile: SenderProfile): void {
    const normalized = profile.senderEmail.trim().toLowerCase()
    if (!normalized) return
    const domain =
      profile.senderDomain?.trim().toLowerCase() ||
      (normalized.includes('@') ? normalized.split('@')[1] : '')
    this.db
      .prepare(`
        INSERT INTO sender_profiles (
          sender_email, sender_domain, display_name, total_seen, replied_count, starred_count,
          archived_unread_count, trashed_unread_count, draft_accepted_count, draft_dismissed_count,
          moved_folders_json, preference, preference_locked, last_replied_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(sender_email) DO UPDATE SET
          sender_domain = excluded.sender_domain,
          display_name = excluded.display_name,
          total_seen = excluded.total_seen,
          replied_count = excluded.replied_count,
          starred_count = excluded.starred_count,
          archived_unread_count = excluded.archived_unread_count,
          trashed_unread_count = excluded.trashed_unread_count,
          draft_accepted_count = excluded.draft_accepted_count,
          draft_dismissed_count = excluded.draft_dismissed_count,
          moved_folders_json = excluded.moved_folders_json,
          preference = excluded.preference,
          preference_locked = excluded.preference_locked,
          last_replied_at = excluded.last_replied_at,
          updated_at = excluded.updated_at
      `)
      .run(
        normalized,
        domain,
        profile.displayName || '',
        profile.totalSeen || 0,
        profile.repliedCount || 0,
        profile.starredCount || 0,
        profile.archivedUnreadCount || 0,
        profile.trashedUnreadCount || 0,
        profile.draftAcceptedCount || 0,
        profile.draftDismissedCount || 0,
        JSON.stringify(profile.movedFolders || {}),
        profile.preference || 'normal',
        profile.preferenceLocked ? 1 : 0,
        profile.lastRepliedAt ?? null,
        profile.updatedAt || Date.now()
      )
  }

  listSenderProfiles(limit = 200): SenderProfile[] {
    const rows = this.db
      .prepare('SELECT * FROM sender_profiles ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[]
    return rows.map((r) => this.mapSenderProfile(r))
  }

  setSenderPreference(
    senderEmail: string,
    preference: SenderPreference,
    locked = true
  ): SenderProfile {
    const normalized = senderEmail.trim().toLowerCase()
    const now = Date.now()
    const existing = this.getSenderProfile(normalized)
    if (existing) {
      const updated: SenderProfile = {
        ...existing,
        preference,
        preferenceLocked: locked,
        updatedAt: now
      }
      this.upsertSenderProfile(updated)
      return updated
    }
    const domain = normalized.includes('@') ? normalized.split('@')[1] : ''
    const created: SenderProfile = {
      senderEmail: normalized,
      senderDomain: domain,
      displayName: '',
      totalSeen: 0,
      repliedCount: 0,
      starredCount: 0,
      archivedUnreadCount: 0,
      trashedUnreadCount: 0,
      draftAcceptedCount: 0,
      draftDismissedCount: 0,
      movedFolders: {},
      preference,
      preferenceLocked: locked,
      lastRepliedAt: null,
      updatedAt: now
    }
    this.upsertSenderProfile(created)
    return created
  }

  private mapHabitSuggestion(r: Record<string, unknown>): HabitSuggestion {
    const rawStatus = String(r.status || 'pending')
    const status: HabitSuggestion['status'] =
      rawStatus === 'accepted' || rawStatus === 'dismissed' ? rawStatus : 'pending'
    return {
      id: String(r.id),
      kind: String(r.kind) as HabitSuggestionKind,
      patternKey: String(r.pattern_key),
      senderEmail: r.sender_email ? String(r.sender_email) : undefined,
      senderDomain: r.sender_domain ? String(r.sender_domain) : undefined,
      bundle: r.bundle ? (String(r.bundle) as ThreadAIBundle) : undefined,
      targetFolder: r.target_folder ? String(r.target_folder) : undefined,
      title: String(r.title),
      reason: String(r.reason),
      rulePrompt: String(r.rule_prompt),
      sampleCount: Number(r.sample_count || 3),
      confidence: Number(r.confidence || 0.9),
      status,
      createdAt: Number(r.created_at),
      resolvedAt:
        r.resolved_at !== null && r.resolved_at !== undefined ? Number(r.resolved_at) : null
    }
  }

  upsertHabitSuggestion(suggestion: HabitSuggestion): void {
    this.db
      .prepare(`
        INSERT INTO habit_suggestions (
          id, kind, pattern_key, sender_email, sender_domain, bundle, target_folder,
          title, reason, rule_prompt, sample_count, confidence, status, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(pattern_key) DO UPDATE SET
          title = excluded.title,
          reason = excluded.reason,
          rule_prompt = excluded.rule_prompt,
          sample_count = excluded.sample_count,
          confidence = excluded.confidence,
          status = excluded.status,
          resolved_at = excluded.resolved_at
      `)
      .run(
        suggestion.id,
        suggestion.kind,
        suggestion.patternKey,
        suggestion.senderEmail ?? null,
        suggestion.senderDomain ?? null,
        suggestion.bundle ?? null,
        suggestion.targetFolder ?? null,
        suggestion.title,
        suggestion.reason,
        suggestion.rulePrompt,
        suggestion.sampleCount,
        suggestion.confidence,
        suggestion.status,
        suggestion.createdAt,
        suggestion.resolvedAt ?? null
      )
  }

  getHabitSuggestion(id: string): HabitSuggestion | null {
    const row = this.db
      .prepare('SELECT * FROM habit_suggestions WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined
    return row ? this.mapHabitSuggestion(row) : null
  }

  getHabitSuggestionByPatternKey(patternKey: string): HabitSuggestion | null {
    const row = this.db
      .prepare('SELECT * FROM habit_suggestions WHERE pattern_key = ?')
      .get(patternKey) as Record<string, unknown> | undefined
    return row ? this.mapHabitSuggestion(row) : null
  }

  listHabitSuggestions(status?: 'pending' | 'accepted' | 'dismissed' | 'all'): HabitSuggestion[] {
    if (!status || status === 'all') {
      const rows = this.db
        .prepare('SELECT * FROM habit_suggestions ORDER BY created_at DESC')
        .all() as Record<string, unknown>[]
      return rows.map((r) => this.mapHabitSuggestion(r))
    }
    const rows = this.db
      .prepare('SELECT * FROM habit_suggestions WHERE status = ? ORDER BY created_at DESC')
      .all(status) as Record<string, unknown>[]
    return rows.map((r) => this.mapHabitSuggestion(r))
  }

  updateHabitSuggestionStatus(
    id: string,
    status: 'pending' | 'accepted' | 'dismissed',
    resolvedAt: number | null = status === 'pending' ? null : Date.now()
  ): void {
    this.db
      .prepare('UPDATE habit_suggestions SET status = ?, resolved_at = ? WHERE id = ?')
      .run(status, resolvedAt, id)
  }

  getHabitSuggestionSamples(suggestionId: string, limit = 5): HabitSuggestionSample[] {
    const suggestion = this.getHabitSuggestion(suggestionId)
    if (!suggestion) return []

    const cap = Math.max(1, Math.min(10, Math.floor(limit) || 5))
    const seenThreadIds = new Set<string>()
    const matchedEvents: {
      threadId: string
      action: HabitActionType
      folderName: string | null
      createdAt: number
    }[] = []

    const pushEventRows = (rows: Record<string, unknown>[]) => {
      for (const r of rows) {
        const tid = r.thread_id ? String(r.thread_id) : ''
        if (!tid || seenThreadIds.has(tid)) continue
        seenThreadIds.add(tid)
        matchedEvents.push({
          threadId: tid,
          action: String(r.action) as HabitActionType,
          folderName: r.folder_name ? String(r.folder_name) : null,
          createdAt: Number(r.created_at || 0)
        })
        if (matchedEvents.length >= cap) break
      }
    }

    if (
      (suggestion.kind === 'sender_archive' ||
        suggestion.kind === 'sender_trash' ||
        suggestion.kind === 'sender_move') &&
      suggestion.senderEmail
    ) {
      const email = suggestion.senderEmail.trim().toLowerCase()
      if (suggestion.kind === 'sender_archive') {
        pushEventRows(
          this.db
            .prepare(
              `SELECT thread_id, action, folder_name, created_at
               FROM user_habit_events
               WHERE sender_email = ? AND action = 'archive' AND thread_id IS NOT NULL
               ORDER BY created_at DESC LIMIT 30`
            )
            .all(email) as Record<string, unknown>[]
        )
      } else if (suggestion.kind === 'sender_trash') {
        pushEventRows(
          this.db
            .prepare(
              `SELECT thread_id, action, folder_name, created_at
               FROM user_habit_events
               WHERE sender_email = ? AND action = 'trash' AND thread_id IS NOT NULL
               ORDER BY created_at DESC LIMIT 30`
            )
            .all(email) as Record<string, unknown>[]
        )
      } else if (suggestion.kind === 'sender_move' && suggestion.targetFolder) {
        pushEventRows(
          this.db
            .prepare(
              `SELECT thread_id, action, folder_name, created_at
               FROM user_habit_events
               WHERE sender_email = ? AND action = 'move_folder'
                 AND LOWER(COALESCE(folder_name, '')) = LOWER(?)
                 AND thread_id IS NOT NULL
               ORDER BY created_at DESC LIMIT 30`
            )
            .all(email, suggestion.targetFolder) as Record<string, unknown>[]
        )
      }
    } else if (
      (suggestion.kind === 'bundle_archive' || suggestion.kind === 'bundle_move') &&
      suggestion.bundle
    ) {
      pushEventRows(
        this.db
          .prepare(
            `SELECT thread_id, action, folder_name, created_at
             FROM user_habit_events
             WHERE bundle = ? AND action IN ('archive', 'trash', 'move_folder')
               AND thread_id IS NOT NULL
             ORDER BY created_at DESC LIMIT 30`
          )
          .all(suggestion.bundle) as Record<string, unknown>[]
      )
    }

    const extractExcerpt = (bodyText: string, bodyHtml: string, fallbackSnippet: string): string => {
      // The excerpt is a few hundred characters, so only the start of a stored body is ever read
      let raw = (bodyText || '').slice(0, 20_000).trim()
      if (!raw && bodyHtml) {
        walkHtml(bodyHtml.slice(0, 200_000), {
          text: (text) => {
            raw += text
          },
          tag: (name) => {
            raw += /^(?:br|\/p|\/div|\/li|\/tr|\/h[1-6])$/.test(name) ? '\n' : ' '
          }
        })
      }
      if (!raw) return fallbackSnippet
      const cleaned = cleanSnippet(
        raw
          .replace(/<https?:\/\/[^<>]+>/gi, '')
          .replace(/https?:\/\/\S{45,}/gi, '')
          .replace(/\r\n/g, '\n')
          .replace(/[ \t]+/g, ' ')
          .replace(/\n{3,}/g, '\n\n')
          .trim()
      )
      if (!cleaned) return fallbackSnippet
      return cleaned.length > 480 ? `${cleaned.slice(0, 477).trimEnd()}…` : cleaned
    }

    const buildSampleFromRow = (
      row: Record<string, unknown>,
      ev?: { action: HabitActionType; folderName: string | null; createdAt: number }
    ): HabitSuggestionSample => {
      const threadId = String(row.id)
      let fromName = ''
      let fromEmail = ''
      try {
        const parsed = JSON.parse(String(row.latest_from_json || '{}')) as EmailAddress
        fromName = (parsed.name || '').trim()
        fromEmail = (parsed.email || '').trim()
      } catch {
        // ignore malformed json
      }
      const snippet = cleanSnippet(String(row.snippet || ''))
      const latestMsg = this.stmt(
        this.usesSplitBodies()
          ? `SELECT mb.body_text, mb.body_html, m.snippet
             FROM messages m
             LEFT JOIN message_bodies mb ON mb.message_id = m.id
             WHERE m.thread_id = ?
             ORDER BY m.date DESC
             LIMIT 1`
          : `SELECT body_text, body_html, snippet
             FROM messages
             WHERE thread_id = ?
             ORDER BY date DESC
             LIMIT 1`
      ).get(threadId) as Record<string, unknown> | undefined
      const bodyExcerpt = extractExcerpt(
        String(latestMsg?.body_text || ''),
        String(latestMsg?.body_html || ''),
        snippet
      )

      return {
        threadId,
        accountId: String(row.account_id),
        accountEmail: row.account_email ? String(row.account_email) : undefined,
        accountColor: row.account_color ? String(row.account_color) : undefined,
        subject: repairMojibake(String(row.subject || '(No subject)')),
        snippet,
        bodyExcerpt,
        fromName: repairMojibake(fromName),
        fromEmail,
        date: Number(row.last_message_at || 0),
        messageCount: Number(row.message_count || 1),
        folderRole: (String(row.folder_role || 'inbox') as Folder['role']),
        folderName: String(row.folder_name || 'Inbox'),
        matchedAction: ev?.action ?? null,
        matchedFolderName: ev?.folderName ?? null,
        matchedAt: ev?.createdAt ?? null
      }
    }

    const samples: HabitSuggestionSample[] = []
    const resolvedThreadIds = new Set<string>()

    if (matchedEvents.length > 0) {
      const eventByThreadId = new Map(matchedEvents.map((e) => [e.threadId, e]))
      const ph = matchedEvents.map(() => '?').join(',')
      const rows = this.db
        .prepare(
          `SELECT t.id, t.account_id, t.subject, t.snippet, t.last_message_at,
                  t.message_count, t.folder_role, t.folder_name, t.latest_from_json,
                  a.email AS account_email, a.color AS account_color
           FROM threads t
           LEFT JOIN accounts a ON a.id = t.account_id
           WHERE t.id IN (${ph})`
        )
        .all(...matchedEvents.map((e) => e.threadId)) as Record<string, unknown>[]
      const rowById = new Map(rows.map((r) => [String(r.id), r]))
      for (const ev of matchedEvents) {
        const row = rowById.get(ev.threadId)
        if (!row) continue
        resolvedThreadIds.add(ev.threadId)
        samples.push(buildSampleFromRow(row, eventByThreadId.get(ev.threadId)))
        if (samples.length >= cap) break
      }
    }

    // Fallback: top up with recent matching threads if recorded habit events lacked thread_ids or threads were purged
    if (samples.length < cap) {
      const remaining = cap - samples.length
      if (suggestion.senderEmail) {
        const emailLower = suggestion.senderEmail.trim().toLowerCase()
        const pattern = `%${emailLower}%`
        const fallbackRows = this.db
          .prepare(
            `SELECT t.id, t.account_id, t.subject, t.snippet, t.last_message_at,
                    t.message_count, t.folder_role, t.folder_name, t.latest_from_json,
                    a.email AS account_email, a.color AS account_color
             FROM threads t
             LEFT JOIN accounts a ON a.id = t.account_id
             WHERE LOWER(t.latest_from_json) LIKE ?
             ORDER BY t.last_message_at DESC
             LIMIT ?`
          )
          .all(pattern, remaining + resolvedThreadIds.size + 4) as Record<string, unknown>[]
        for (const row of fallbackRows) {
          const tid = String(row.id)
          if (resolvedThreadIds.has(tid)) continue
          resolvedThreadIds.add(tid)
          samples.push(buildSampleFromRow(row))
          if (samples.length >= cap) break
        }
      } else if (suggestion.bundle) {
        const fallbackRows = this.db
          .prepare(
            `SELECT t.id, t.account_id, t.subject, t.snippet, t.last_message_at,
                    t.message_count, t.folder_role, t.folder_name, t.latest_from_json,
                    a.email AS account_email, a.color AS account_color
             FROM threads t
             INNER JOIN thread_ai_meta m ON m.thread_id = t.id
             LEFT JOIN accounts a ON a.id = t.account_id
             WHERE m.bundle = ?
             ORDER BY t.last_message_at DESC
             LIMIT ?`
          )
          .all(suggestion.bundle, remaining + resolvedThreadIds.size + 4) as Record<string, unknown>[]
        for (const row of fallbackRows) {
          const tid = String(row.id)
          if (resolvedThreadIds.has(tid)) continue
          resolvedThreadIds.add(tid)
          samples.push(buildSampleFromRow(row))
          if (samples.length >= cap) break
        }
      }
    }

    return samples
  }

  // ---- Voice Profiles ----
  listVoiceProfiles(): VoiceProfile[] {
    const rows = this.db
      .prepare('SELECT * FROM voice_profiles ORDER BY is_default DESC, updated_at DESC')
      .all() as Record<string, unknown>[]
    return rows.map((r) => ({
      id: String(r.id),
      kind: (r.kind as VoiceProfileKind) || 'custom',
      name: String(r.name),
      description: String(r.description || ''),
      accountIds: JSON.parse(String(r.account_ids_json || '[]')),
      styleSummary: String(r.style_summary || ''),
      greetingStyle: r.greeting_style ? String(r.greeting_style) : undefined,
      signOffStyle: r.sign_off_style ? String(r.sign_off_style) : undefined,
      sampleCount: Number(r.sample_count || 0),
      isDefault: Boolean(r.is_default),
      lastLearnedAt: r.last_learned_at ? Number(r.last_learned_at) : Number(r.updated_at),
      updatedAt: Number(r.updated_at)
    }))
  }

  upsertVoiceProfile(vp: VoiceProfile): void {
    if (vp.isDefault) {
      this.db.prepare('UPDATE voice_profiles SET is_default = 0').run()
    }
    this.db
      .prepare(`
        INSERT INTO voice_profiles (
          id, kind, name, description, account_ids_json, style_summary,
          greeting_style, sign_off_style, sample_count, is_default, last_learned_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          kind = excluded.kind,
          name = excluded.name,
          description = excluded.description,
          account_ids_json = excluded.account_ids_json,
          style_summary = excluded.style_summary,
          greeting_style = excluded.greeting_style,
          sign_off_style = excluded.sign_off_style,
          sample_count = excluded.sample_count,
          is_default = excluded.is_default,
          last_learned_at = excluded.last_learned_at,
          updated_at = excluded.updated_at
      `)
      .run(
        vp.id,
        vp.kind,
        vp.name,
        vp.description || '',
        JSON.stringify(vp.accountIds || []),
        vp.styleSummary || '',
        vp.greetingStyle || null,
        vp.signOffStyle || null,
        vp.sampleCount || 0,
        vp.isDefault ? 1 : 0,
        vp.lastLearnedAt ?? vp.updatedAt,
        vp.updatedAt
      )
  }

  deleteVoiceProfile(id: string): void {
    this.db.prepare('DELETE FROM voice_profiles WHERE id = ?').run(id)
  }

  getSentSamplesForAccounts(
    accountIds: string[],
    limit = 200
  ): { accountEmail: string; subject: string; to: string; toEmails: string[]; body: string }[] {
    const splitBodies = this.usesSplitBodies()
    let rows: Record<string, unknown>[]
    if (accountIds && accountIds.length > 0) {
      const ph = accountIds.map(() => '?').join(',')
      rows = this.db
        .prepare(
          splitBodies
            ? `SELECT m.subject, m.to_json, mb.body_text, a.email AS account_email
               FROM messages m
               JOIN message_bodies mb ON mb.message_id = m.id
               JOIN accounts a ON a.id = m.account_id
               WHERE m.is_sent = 1 AND m.folder_role = 'sent' AND m.account_id IN (${ph}) AND LENGTH(TRIM(mb.body_text)) > 20
               ORDER BY m.date DESC LIMIT ?`
            : `SELECT m.subject, m.to_json, m.body_text, a.email AS account_email
               FROM messages m
               JOIN accounts a ON a.id = m.account_id
               WHERE m.is_sent = 1 AND m.folder_role = 'sent' AND m.account_id IN (${ph}) AND LENGTH(TRIM(m.body_text)) > 20
               ORDER BY m.date DESC LIMIT ?`
        )
        .all(...accountIds, limit) as Record<string, unknown>[]
    } else {
      rows = this.stmt(
        splitBodies
          ? `SELECT m.subject, m.to_json, mb.body_text, a.email AS account_email
             FROM messages m
             JOIN message_bodies mb ON mb.message_id = m.id
             JOIN accounts a ON a.id = m.account_id
             WHERE m.is_sent = 1 AND m.folder_role = 'sent' AND LENGTH(TRIM(mb.body_text)) > 20
             ORDER BY m.date DESC LIMIT ?`
          : `SELECT m.subject, m.to_json, m.body_text, a.email AS account_email
             FROM messages m
             JOIN accounts a ON a.id = m.account_id
             WHERE m.is_sent = 1 AND m.folder_role = 'sent' AND LENGTH(TRIM(m.body_text)) > 20
             ORDER BY m.date DESC LIMIT ?`
      ).all(limit) as Record<string, unknown>[]
    }
    return rows.map((r) => {
      const toList = JSON.parse(String(r.to_json || '[]')) as EmailAddress[]
      return {
        accountEmail: String(r.account_email || ''),
        subject: String(r.subject || ''),
        to: toList.map((p) => p.name || p.email).join(', '),
        toEmails: toList.map((p) => (p.email || '').toLowerCase()).filter(Boolean),
        body: String(r.body_text || '').trim().slice(0, 600)
      }
    })
  }

  getKnownCorrespondentEmails(): Set<string> {
    const rows = this.db
      // Sent folder only: a forged From line naming the account's own address also sets is_sent
      .prepare("SELECT to_json, cc_json FROM messages WHERE is_sent = 1 AND folder_role = 'sent' ORDER BY date DESC LIMIT 500")
      .all() as { to_json: string; cc_json: string }[]
    const set = new Set<string>()
    for (const r of rows) {
      for (const raw of [r.to_json, r.cc_json]) {
        try {
          const list = JSON.parse(raw || '[]') as EmailAddress[]
          for (const p of list) {
            if (p.email) set.add(p.email.toLowerCase().trim())
          }
        } catch {
          // ignore
        }
      }
    }
    return set
  }

  getThreadIdsWithUserSent(threadIds: string[]): Set<string> {
    if (threadIds.length === 0) return new Set()
    const ph = threadIds.map(() => '?').join(',')
    const rows = this.db
      .prepare(`SELECT DISTINCT thread_id FROM messages WHERE is_sent = 1 AND thread_id IN (${ph})`)
      .all(...threadIds) as { thread_id: string }[]
    return new Set(rows.map((r) => String(r.thread_id)))
  }

  /**
   * Upsert a contact interaction into the local autocomplete index.
   */
  upsertContact(
    email: string,
    name: string | undefined,
    kind: 'sent' | 'received',
    dateMs: number,
    source = 'mail',
    accountId?: string
  ): void {
    const cleanEmail = (email || '').trim().toLowerCase()
    if (!isContactAddress(cleanEmail)) return
    // Ignore automated no-reply addresses unless the user actually sent mail to them
    if (
      kind === 'received' &&
      /^(no-?reply|donotreply|mailer-daemon|postmaster|notifications?|bounce|auto-?reply)/i.test(cleanEmail)
    ) {
      return
    }
    const displayName = contactName(name, cleanEmail, kind)
    const sentInc = kind === 'sent' ? 1 : 0
    const recvInc = kind === 'received' ? 1 : 0
    this.stmt(
      `INSERT INTO contacts (email, name, sent_count, received_count, last_contacted_at, source, dismissed)
       VALUES (?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(email) DO UPDATE SET
         name = CASE
           WHEN excluded.name = '' THEN contacts.name
           WHEN contacts.name = '' THEN excluded.name
           -- A name seen only in received mail never replaces one from the user's sent mail or address book
           WHEN excluded.sent_count = 0 THEN contacts.name
           WHEN contacts.sent_count = 0 OR length(excluded.name) >= length(contacts.name) THEN excluded.name
           ELSE contacts.name
         END,
         sent_count = contacts.sent_count + excluded.sent_count,
         received_count = contacts.received_count + excluded.received_count,
         last_contacted_at = MAX(contacts.last_contacted_at, excluded.last_contacted_at),
         dismissed = CASE WHEN excluded.source = 'sent' THEN 0 ELSE contacts.dismissed END`
    ).run(cleanEmail, displayName, sentInc, recvInc, dateMs || Date.now(), source)
    if (accountId) {
      this.stmt('INSERT OR IGNORE INTO contact_accounts (email, account_id) VALUES (?, ?)').run(cleanEmail, accountId)
    }
  }

  /** Once: records which accounts the contacts stored before that was noted came from. */
  private linkContactsToAccounts(): void {
    if (this.getRawKv('migration:contact_accounts_v1')) return
    const people = ['to_json', 'cc_json', 'bcc_json'].map(
      (column) =>
        `SELECT LOWER(TRIM(json_extract(p.value, '$.email'))) AS email, m.account_id FROM messages m, json_each(m.${column}) p
         WHERE m.is_sent = 1 AND m.folder_role = 'sent' AND json_valid(m.${column})`
    )
    this.db.exec(
      `INSERT OR IGNORE INTO contact_accounts (email, account_id)
       SELECT s.email, s.account_id FROM (
         SELECT LOWER(TRIM(json_extract(from_json, '$.email'))) AS email, account_id FROM messages
         WHERE folder_role NOT IN ('junk', 'trash') AND json_valid(from_json)
         UNION ${people.join(' UNION ')}
       ) s JOIN contacts c ON c.email = s.email`
    )
    this.db.exec("UPDATE contacts SET name = '' WHERE sent_count = 0 AND name LIKE '%@%'")
    this.setRawKv('migration:contact_accounts_v1', '1')
  }

  /**
   * Backfill the contacts table from all synced messages (Sent, Inbox, Archive) across all accounts.
   */
  backfillContactsFromMessages(force = false): number {
    this.linkContactsToAccounts()
    const existing = this.db.prepare('SELECT COUNT(*) AS c FROM contacts').get() as { c: number }
    if (!force && existing && existing.c > 0) return existing.c

    const ownEmails = new Set(
      (this.db.prepare('SELECT email FROM accounts').all() as { email: string }[]).map((a) =>
        (a.email || '').trim().toLowerCase()
      )
    )
    const rows = this.db
      .prepare(
        `SELECT account_id, is_sent, folder_role, from_json, to_json, cc_json, bcc_json, date FROM messages
         WHERE COALESCE(folder_role, '') NOT IN ('junk', 'trash')`
      )
      .all() as {
      account_id: string
      is_sent: number
      folder_role: string | null
      from_json: string
      to_json: string
      cc_json: string
      bcc_json: string
      date: number
    }[]

    const map = new Map<
      string,
      {
        name: string
        nameFromSent: boolean
        sentCount: number
        receivedCount: number
        lastContactedAt: number
        accountIds: Set<string>
      }
    >()

    const add = (
      email: string,
      name: string | undefined,
      kind: 'sent' | 'received',
      dateMs: number,
      accountId: string
    ) => {
      const clean = (email || '').trim().toLowerCase()
      if (ownEmails.has(clean) || !isContactAddress(clean)) return
      if (
        kind === 'received' &&
        /^(no-?reply|donotreply|mailer-daemon|postmaster|notifications?|bounce|auto-?reply)/i.test(clean)
      ) {
        return
      }
      const displayName = contactName(name, clean, kind)
      const cur = map.get(clean) || {
        name: '',
        nameFromSent: false,
        sentCount: 0,
        receivedCount: 0,
        lastContactedAt: 0,
        accountIds: new Set<string>()
      }
      // A received name only fills a gap; a sent name replaces a received one or a shorter sent one
      if (
        displayName &&
        (!cur.name || (kind === 'sent' && (!cur.nameFromSent || displayName.length >= cur.name.length)))
      ) {
        cur.name = displayName
        cur.nameFromSent = kind === 'sent'
      }
      cur.accountIds.add(accountId)
      if (kind === 'sent') cur.sentCount += 1
      else cur.receivedCount += 1
      if (dateMs > cur.lastContactedAt) cur.lastContactedAt = dateMs
      map.set(clean, cur)
    }

    for (const r of rows) {
      const d = Number(r.date) || 0
      // Only mail the server filed in Sent counts as written by the user, and each recipient counts once per message
      if (r.is_sent && r.folder_role === 'sent') {
        const seen = new Set<string>()
        for (const raw of [r.to_json, r.cc_json, r.bcc_json]) {
          if (!raw) continue
          try {
            const list = JSON.parse(raw) as EmailAddress[]
            for (const p of list) {
              const key = (p.email || '').trim().toLowerCase()
              if (seen.has(key)) continue
              seen.add(key)
              add(p.email, p.name, 'sent', d, r.account_id)
            }
          } catch {
            // ignore malformed JSON
          }
        }
      } else {
        if (r.from_json) {
          try {
            const f = JSON.parse(r.from_json) as EmailAddress
            add(f.email, f.name, 'received', d, r.account_id)
          } catch {
            // ignore
          }
        }
        for (const raw of [r.to_json, r.cc_json]) {
          if (!raw) continue
          try {
            const list = JSON.parse(raw) as EmailAddress[]
            for (const p of list) add(p.email, p.name, 'received', d, r.account_id)
          } catch {
            // ignore
          }
        }
      }
    }

    const stmt = this.db.prepare(
      `INSERT INTO contacts (email, name, sent_count, received_count, last_contacted_at, source)
       VALUES (?, ?, ?, ?, ?, 'mail')
       ON CONFLICT(email) DO UPDATE SET
         name = CASE WHEN excluded.name != '' AND contacts.name = '' THEN excluded.name ELSE contacts.name END,
         sent_count = MAX(contacts.sent_count, excluded.sent_count),
         received_count = MAX(contacts.received_count, excluded.received_count),
         last_contacted_at = MAX(contacts.last_contacted_at, excluded.last_contacted_at)`
    )
    const linkAccount = this.db.prepare('INSERT OR IGNORE INTO contact_accounts (email, account_id) VALUES (?, ?)')
    this.db.exec('BEGIN')
    try {
      for (const [email, info] of map.entries()) {
        stmt.run(email, info.name, info.sentCount, info.receivedCount, info.lastContactedAt)
        for (const accountId of info.accountIds) linkAccount.run(email, accountId)
      }
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return map.size
  }

  getContactCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM contacts WHERE dismissed = 0').get() as
      | { c: number }
      | undefined
    return Number(row?.c || 0)
  }

  dismissContact(email: string): void {
    const cleanEmail = (email || '').trim().toLowerCase()
    if (!cleanEmail) return
    this.db
      .prepare(
        `INSERT INTO contacts (email, name, sent_count, received_count, last_contacted_at, source, dismissed)
         VALUES (?, '', 0, 0, 0, 'dismissed', 1)
         ON CONFLICT(email) DO UPDATE SET dismissed = 1`
      )
      .run(cleanEmail)
  }

  recordSentRecipients(accountId: string, to?: string[], cc?: string[], bcc?: string[]): void {
    const now = Date.now()
    for (const raw of [...(to || []), ...(cc || []), ...(bcc || [])]) {
      const m = raw.match(/^(?:"?([^"<]+)"?\s*)?<([^>]+)>$/)
      if (m) {
        this.upsertContact(m[2], m[1], 'sent', now, 'sent', accountId)
      } else {
        this.upsertContact(raw, '', 'sent', now, 'sent', accountId)
      }
    }
  }

  /** With `accountIds`, only people known through those accounts. */
  searchContacts(
    query: string,
    limit = 10,
    accountIds?: string[]
  ): { email: string; name: string; sentCount: number; receivedCount: number; lastContactedAt: number }[] {
    const cap = Math.min(25, Math.max(1, Number(limit) || 10))
    const q = (query || '').trim().toLowerCase()
    const inAccounts = accountIds
      ? ` AND email IN (SELECT email FROM contact_accounts WHERE account_id IN (${accountIds.map(() => '?').join(',')}))`
      : ''
    const accountParams = accountIds ?? []
    if (!q) {
      const rows = this.db
        .prepare(
          `SELECT email, name, sent_count, received_count, last_contacted_at
           FROM contacts
           WHERE dismissed = 0 AND sent_count > 0${inAccounts}
           ORDER BY last_contacted_at DESC, sent_count DESC
           LIMIT ?`
        )
        .all(...accountParams, cap) as Record<string, unknown>[]
      return rows.map((r) => ({
        email: String(r.email),
        name: String(r.name || ''),
        sentCount: Number(r.sent_count || 0),
        receivedCount: Number(r.received_count || 0),
        lastContactedAt: Number(r.last_contacted_at || 0)
      }))
    }
    const contains = `%${q}%`
    const prefix = `${q}%`
    const wordPrefix = `% ${q}%`
    const rows = this.db
      .prepare(
        `SELECT email, name, sent_count, received_count, last_contacted_at
         FROM contacts
         WHERE dismissed = 0 AND (LOWER(email) LIKE ? OR LOWER(name) LIKE ?)${inAccounts}
         ORDER BY
           CASE WHEN sent_count > 0 THEN 0 ELSE 1 END,
           CASE
             WHEN LOWER(email) LIKE ? OR LOWER(name) LIKE ? THEN 0
             WHEN LOWER(name) LIKE ? THEN 1
             ELSE 2
           END,
           sent_count DESC,
           last_contacted_at DESC,
           received_count DESC
         LIMIT ?`
      )
      .all(contains, contains, ...accountParams, prefix, prefix, wordPrefix, cap) as Record<string, unknown>[]
    return rows.map((r) => ({
      email: String(r.email),
      name: String(r.name || ''),
      sentCount: Number(r.sent_count || 0),
      receivedCount: Number(r.received_count || 0),
      lastContactedAt: Number(r.last_contacted_at || 0)
    }))
  }

  /**
   * Removes drafts the mail server never got once the same message has gone out some other way: a later message
   * in Sent, to the same people, that begins with all of the draft's words. A draft with files stays.
   */
  removeSentLocalDrafts(accountId: string): number {
    const splitBodies = this.usesSplitBodies()
    const drafts = this.stmt(
      splitBodies
        ? `SELECT m.id, m.thread_id, m.subject, m.to_json, m.date, mb.body_text
           FROM messages m
           LEFT JOIN message_bodies mb ON mb.message_id = m.id
           WHERE m.account_id = ? AND m.folder_role = 'drafts' AND m.remote_id LIKE 'local-draft-%' AND m.has_attachments = 0`
        : `SELECT id, thread_id, subject, to_json, date, body_text FROM messages
           WHERE account_id = ? AND folder_role = 'drafts' AND remote_id LIKE 'local-draft-%' AND has_attachments = 0`
    ).all(accountId) as { id: string; thread_id: string; subject: string; to_json: string | null; date: number; body_text: string | null }[]
    // Quote marks, spaces and line breaks differ between a draft and its sent copy
    const words = (text: string | null | undefined): string => (text || '').replace(/[^\p{L}\p{N}]/gu, '')
    const sentBodyStmt = this.stmt(
      splitBodies ? 'SELECT body_text FROM message_bodies WHERE message_id = ?' : 'SELECT body_text FROM messages WHERE id = ?'
    )
    const sent = drafts.filter((draft) => {
      const to = (JSON.parse(draft.to_json || '[]') as EmailAddress[]).map((a) => a.email || '')
      const text = words(draft.body_text)
      if (!text || to.length === 0) return false
      return this.listSentCopyIds(accountId, draft.subject, to, draft.date).some((id) => {
        const copy = sentBodyStmt.get(id) as { body_text: string | null } | undefined
        return words(copy?.body_text).startsWith(text)
      })
    })
    if (sent.length === 0) return 0
    this.removeLocalMessages(sent)
    for (const draft of sent) this.clearDraftAttachmentPaths(`draft:${draft.thread_id}`, accountId)
    this.markAccountMailChanged(accountId)
    return sent.length
  }

  /**
   * IMAP mail stored before ids carried UIDVALIDITY was stored again under its new id. Removes the old row where
   * the new one is the same message: same folder, UID and Message-ID. Old ids alone can be shared by two folders.
   */
  removeOldImapCopies(accountId: string): number {
    const rows = this.db
      .prepare('SELECT id, thread_id, remote_id, folder_role, folder_name, message_id_header FROM messages WHERE account_id = ?')
      .all(accountId) as Record<'id' | 'thread_id' | 'remote_id' | 'folder_role' | 'folder_name' | 'message_id_header', string>[]
    const isNew = (id: string): boolean => id.startsWith(`${accountId}|imap-v`)
    const key = (r: (typeof rows)[number]): string =>
      JSON.stringify([r.remote_id, r.folder_role, r.folder_name, r.message_id_header])
    const current = new Set(rows.filter((r) => isNew(r.id)).map(key))
    const old = rows.filter(
      (r) => r.message_id_header && r.id.startsWith(`${accountId}|imap-`) && !isNew(r.id) && current.has(key(r))
    )
    for (let i = 0; i < old.length; i += 400) this.removeLocalMessages(old.slice(i, i + 400))
    if (old.length > 0) this.markAccountMailChanged(accountId)
    return old.length
  }

  /** Sent messages of this account with this subject to all these addresses, dated from `since` on. */
  listSentCopyIds(accountId: string, subject: string, to: string[], since: number): string[] {
    const rows = this.db
      .prepare(
        'SELECT id, to_json FROM messages WHERE account_id = ? AND is_sent = 1 AND is_draft = 0 AND date >= ? AND subject = ?'
      )
      .all(accountId, since, subject) as { id: string; to_json: string | null }[]
    const bare = (address: string): string => (/<([^>]+)>/.exec(address)?.[1] ?? address).trim().toLowerCase()
    const wanted = to.map(bare)
    return rows
      .filter((row) => {
        const sentTo = (JSON.parse(row.to_json || '[]') as EmailAddress[]).map((a) => bare(a.email || ''))
        return wanted.every((address) => sentTo.includes(address))
      })
      .map((row) => row.id)
  }

  /** True for a draft still waiting to be sent, not for one in Trash or Junk. */
  hasDraftMessage(accountId: string, remoteId: string): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM messages WHERE account_id = ? AND remote_id = ? AND is_draft = 1 AND folder_role NOT IN ('trash', 'junk')")
        .get(accountId, remoteId)
    )
  }

  /** Distinct thread IDs holding a live draft with this remoteId (not in Trash or Junk). */
  getDraftThreadIds(accountId: string, remoteId: string): string[] {
    const rows = this.db
      .prepare(
        "SELECT DISTINCT thread_id FROM messages WHERE account_id = ? AND remote_id = ? AND is_draft = 1 AND folder_role NOT IN ('trash', 'junk')"
      )
      .all(accountId, remoteId) as { thread_id: string }[]
    return rows.map((r) => r.thread_id)
  }

  /** True if any live (non-trashed, non-junk) draft remains on this thread. */
  hasAnyOpenDraftInThread(accountId: string, threadId: string): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM messages WHERE account_id = ? AND thread_id = ? AND is_draft = 1 AND folder_role NOT IN ('trash', 'junk') LIMIT 1"
        )
        .get(accountId, threadId)
    )
  }

  /** Returns the thread_id owning an open draft message, or null when not present. */
  getDraftThreadIdByRemoteId(accountId: string, remoteId: string): string | null {
    const row = this.db
      .prepare("SELECT thread_id FROM messages WHERE account_id = ? AND remote_id = ? AND is_draft = 1 AND folder_role NOT IN ('trash', 'junk') LIMIT 1")
      .get(accountId, remoteId) as { thread_id?: string } | undefined
    return row?.thread_id ? String(row.thread_id) : null
  }

  /**
   * The Message-ID stored for a draft the account's owner wrote, '' for none: received mail can have been moved
   * into Drafts. For a draft written here it can be that of the message it answers.
   */
  getOwnDraftMessageId(accountId: string, remoteId: string): string {
    const row = this.db
      .prepare(
        `SELECT m.message_id_header FROM messages m JOIN accounts a ON a.id = m.account_id
         WHERE m.account_id = ? AND m.remote_id = ? AND m.is_draft = 1
           AND LOWER(json_extract(m.from_json, '$.email')) = LOWER(a.email)`
      )
      .get(accountId, remoteId) as { message_id_header: string | null } | undefined
    return row?.message_id_header || ''
  }

  /**
   * Removes specific messages locally from SQLite only (never deletes from the remote server).
   * Used when filtering Outlook "Other" items out of EveryBox's Inbox.
   */
  removeLocalMessagesByRemoteIds(accountId: string, remoteIds: string[], folderRole?: Folder['role']): void {
    if (remoteIds.length === 0) return
    const ph = remoteIds.map(() => '?').join(',')
    const rows = (
      folderRole
        ? this.db
            .prepare(`SELECT id, thread_id FROM messages WHERE account_id = ? AND folder_role = ? AND remote_id IN (${ph})`)
            .all(accountId, folderRole, ...remoteIds)
        : this.db
            .prepare(`SELECT id, thread_id FROM messages WHERE account_id = ? AND remote_id IN (${ph})`)
            .all(accountId, ...remoteIds)
    ) as { id: string; thread_id: string }[]
    this.removeLocalMessages(rows)
    if (rows.length > 0) {
      this.markAccountMailChanged(accountId)
    }
    // An earlier copy of a draft says nothing new about the conversation
    if (folderRole !== 'drafts') this.forgetThreadText([...new Set(rows.map((r) => r.thread_id))])
  }

  /**
   * Removes the stored copies of a folder's mail that carry the role of another one, so the folder can be read
   * again as itself. The server keeps the mail; drafts it does not have yet stay.
   */
  removeMessagesFiledAs(accountId: string, folderRole: Folder['role'], folderName: string): void {
    const rows = this.db
      .prepare(
        `SELECT id, thread_id FROM messages
         WHERE account_id = ? AND folder_role = ? AND LOWER(folder_name) = LOWER(?) AND remote_id NOT LIKE 'local-draft-%'`
      )
      .all(accountId, folderRole, folderName) as { id: string; thread_id: string }[]
    for (let i = 0; i < rows.length; i += 400) this.removeLocalMessages(rows.slice(i, i + 400))
    if (rows.length > 0) {
      this.markAccountMailChanged(accountId)
    }
  }

  removeLocalMessages(rows: { id: string; thread_id: string }[]): void {
    if (rows.length === 0) return
    const msgIds = rows.map((r) => r.id)
    const threadIds = Array.from(new Set(rows.map((r) => r.thread_id)))
    const msgPh = msgIds.map(() => '?').join(',')
    this.runInTransaction(() => {
      this.deleteMessageFtsByMessageIds(msgIds)
      this.db.prepare(`DELETE FROM messages WHERE id IN (${msgPh})`).run(...msgIds)
      for (const tid of threadIds) {
        this.recomputeThreadFromMessages(tid)
      }
    })
  }
}
