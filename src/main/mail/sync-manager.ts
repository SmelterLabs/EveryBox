import { randomUUID } from 'crypto'
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { GlassmailDB } from '../db/database'
import type { SecretStore } from '../security/secrets'
import type {
  Account,
  AccountSyncProgress,
  DataUpdateTopic,
  Folder,
  FolderCreateInput,
  FolderDeleteInput,
  FolderDeletePreview,
  FolderMoveInput,
  FolderMutationResult,
  FolderPrefsInput,
  FolderRenameInput,
  RemoteMutationAction,
  RemoteMutationErrorKind,
  RemoteMutationOutboxItem,
  ScheduledEmail,
  SendEmailPayload,
  SyncAllAccountResult,
  SyncAllResult,
  SyncErrorKind,
  ThreadDetail
} from '../../shared/types'
import { getAuthorizedGoogleClient } from './gmail-oauth'
import {
  computeGenericErrorBackoffMs,
  formatRetryTime,
  isGmailNotFoundError,
  parseGmailRateLimit
} from './gmail-rate-limit'
import {
  createGmailLabel,
  deleteGmailDraftByMessageId,
  deleteGmailLabel,
  executeGmailThreadBatch,
  fetchGmailRawMessage,
  GMAIL_BATCH_MAX_REQUESTS,
  type GmailBatchThreadRequest,
  insertGmailRawMessage,
  modifyGmailMessages,
  modifyGmailThread,
  renameGmailLabel,
  sendGmailMessage,
  syncGmailAccount,
  syncGmailLabel,
  trashGmailMessages,
  trashGmailThread,
  updateGmailLabelColor
} from './gmail-sync'
import {
  appendImapRawMessage,
  createImapFolder,
  deleteImapFolder,
  fetchImapRawMessage,
  mutateImapMessages,
  renameImapFolder,
  sendImapSmtpMessage,
  syncImapAccount,
  watchImapInbox
} from './imap-sync'
import {
  createOutlookFolder,
  deleteOutlookFolder,
  moveOutlookFolder,
  mutateOutlookComMessages,
  renameOutlookFolder,
  saveOutlookComAttachment,
  sendOrSaveOutlookComMessage,
  syncOutlookComAccount
} from './outlook-com-sync'
import { createGraphClient, GraphError } from './microsoft-graph'
import {
  createMicrosoftFolder,
  deleteMicrosoftDraft,
  deleteMicrosoftFolder,
  fetchMicrosoftRawMessage,
  moveMicrosoftFolder,
  mutateMicrosoftMessages,
  renameMicrosoftFolder,
  sendMicrosoftMessage,
  syncMicrosoftAccount
} from './microsoft-sync'
import { buildRfc822FromMessage, MaybeSentError, withoutAuthResults, type Rfc822AttachmentInput } from './rfc822-builder'
import { sortArrivals } from './spam'
import { dedupeThreadMessages, messagesActedOn, sentCopiesStay } from './threading'
import { trackOperation } from '../diagnostics/stall-logger'

export interface ThreadMutationSnapshot {
  threadId: string
  accountId: string
  folderRole: Folder['role']
  folderName?: string
  // Only the messages listed here are meant; the rest of the conversation stays as it is
  partial?: boolean
  // On Gmail too the labels of these messages are changed, not those of the conversation (Spam, Not spam)
  byMessage?: boolean
  // Gmail messages that go back to Trash after the conversation was taken out of it as a whole (Undo)
  keepInTrash?: string[]
  // The person called this spam, or not spam, which a mail service with a way to say so is told
  report?: 'junk' | 'notJunk'
  messageRemoteIds: string[]
  messageFolders?: {
    // Local message row id; when given, the row's current UID is used
    id?: string
    remoteId: string
    messageIdHeader?: string
    // From address
    sender?: string
    folderRole: Folder['role']
    folderName?: string
  }[]
}

/** What a move of a stored conversation tells the server; `stay` are messages that it leaves in Trash. */
export function moveSnapshot(d: ThreadDetail, stay: Set<string> = new Set()): ThreadMutationSnapshot {
  const messages = d.messages.filter((m) => !stay.has(m.id))
  return {
    threadId: d.id,
    accountId: d.accountId,
    folderRole: d.folderRole,
    folderName: d.folderName,
    keepInTrash: stay.size > 0 ? d.messages.filter((m) => stay.has(m.id)).map((m) => m.remoteId) : undefined,
    messageRemoteIds: messages.map((m) => m.remoteId),
    messageFolders: messages.map((m) => ({
      id: m.id,
      remoteId: m.remoteId,
      messageIdHeader: m.messageIdHeader,
      folderRole: m.folderRole,
      folderName: m.folderName
    }))
  }
}

export const BACKGROUND_SYNC_INTERVAL_MS = 45_000
// Leave headroom below the 45s loop interval so a sync that takes several seconds (e.g. Outlook COM)
// still meets the next tick instead of skipping every second poll, while still deduplicating back-to-back syncs.
export const BACKGROUND_SYNC_MIN_GAP_MS = 30_000

const AUTH_ERROR_PATTERNS: RegExp[] = [
  /\binvalid_grant\b/i,
  /\binvalid_client\b/i,
  /\bunauthorized_client\b/i,
  /\blogin_required\b/i,
  /\btoken has been expired or revoked\b/i,
  /\bauthorization expired\b/i,
  /\bauth token missing\b/i,
  /\boauth client id\/secret not configured\b/i,
  /\binsufficient authentication scopes\b/i,
  /\bauthentication\s*failed\b/i,
  /\bauthenticationfailed\b/i,
  /\binvalid credentials\b/i,
  /\binvalid login\b/i,
  /\blogin failed\b/i,
  /\bwrong password\b/i,
  /\bincorrect password\b/i,
  /\bbad username or password\b/i,
  /\bapp(?:lication-specific)? password\b/i,
  /\bimap password missing\b/i,
  /\bno credentials\b/i,
  /\bauth failed\b/i,
  /\b535\b/
]

const NETWORK_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ESOCKET',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET'
])

const NETWORK_ERROR_PATTERNS: RegExp[] = [
  /\beconnreset\b/i,
  /\beconnrefused\b/i,
  /\betimedout\b/i,
  /\benotfound\b/i,
  /\beai_again\b/i,
  /\behostunreach\b/i,
  /\benetunreach\b/i,
  /\bepipe\b/i,
  /\btimed out\b/i,
  /\btimeout\b/i,
  /\bsocket hang up\b/i,
  /\bsocket closed\b/i,
  /\bconnection closed\b/i,
  /\bconnection lost\b/i,
  /\bconnection reset\b/i,
  /\bnetwork error\b/i,
  /\bfetch failed\b/i,
  /\bgetaddrinfo\b/i,
  /\bunable to connect\b/i,
  /\btemporarily unavailable\b/i
]

function collectSyncErrorMeta(err: unknown): {
  text: string
  codes: string[]
  httpStatus?: number
  authenticationFailed: boolean
} {
  const parts: string[] = []
  const codes: string[] = []
  let httpStatus: number | undefined
  let authenticationFailed = false

  const visit = (node: unknown, depth: number): void => {
    if (depth > 3 || node === null || node === undefined) return
    if (typeof node === 'string') {
      parts.push(node)
      return
    }
    if (typeof node !== 'object') {
      parts.push(String(node))
      return
    }
    const rec = node as Record<string, unknown>
    if (rec.authenticationFailed === true) authenticationFailed = true
    if (typeof rec.message === 'string') parts.push(rec.message)
    if (typeof rec.responseText === 'string') parts.push(rec.responseText)
    if (typeof rec.responseStatus === 'string') parts.push(rec.responseStatus)
    if (typeof rec.error === 'string') parts.push(rec.error)
    if (typeof rec.error_description === 'string') parts.push(rec.error_description)
    if (typeof rec.code === 'string') {
      codes.push(rec.code.toUpperCase())
      parts.push(rec.code)
    }
    for (const candidate of [rec.status, rec.statusCode, typeof rec.code === 'number' ? rec.code : undefined]) {
      const num = Number(candidate)
      if (httpStatus === undefined && Number.isFinite(num) && num >= 100 && num <= 599) {
        httpStatus = num
      }
    }
    if (rec.response && typeof rec.response === 'object') {
      const resp = rec.response as Record<string, unknown>
      const respStatus = Number(resp.status)
      if (httpStatus === undefined && Number.isFinite(respStatus) && respStatus >= 100 && respStatus <= 599) {
        httpStatus = respStatus
      }
      if (resp.data) visit(resp.data, depth + 1)
    }
    if (rec.error && typeof rec.error === 'object') visit(rec.error, depth + 1)
    if (rec.cause && typeof rec.cause === 'object') visit(rec.cause, depth + 1)
  }

  visit(err, 0)
  return { text: parts.join(' '), codes, httpStatus, authenticationFailed }
}

/**
 * Classifies a sync failure so the UI can distinguish actionable authentication errors
 * (re-authenticate / fix password) from transient network or rate-limit errors.
 */
export function classifySyncError(err: unknown, _provider?: Account['provider']): SyncErrorKind {
  if (parseGmailRateLimit(err).isRateLimit) {
    return 'rate_limit'
  }
  const meta = collectSyncErrorMeta(err)
  if (meta.httpStatus === 429) {
    return 'rate_limit'
  }
  if (meta.authenticationFailed || meta.httpStatus === 401) {
    return 'auth'
  }
  if (AUTH_ERROR_PATTERNS.some((re) => re.test(meta.text))) {
    return 'auth'
  }
  if (meta.codes.some((code) => NETWORK_ERROR_CODES.has(code))) {
    return 'network'
  }
  if (meta.httpStatus === 502 || meta.httpStatus === 503 || meta.httpStatus === 504) {
    return 'network'
  }
  if (NETWORK_ERROR_PATTERNS.some((re) => re.test(meta.text))) {
    return 'network'
  }
  return 'other'
}

export const OUTBOX_RETRY_BACKOFF_MS = [
  15_000,
  30_000,
  60_000,
  2 * 60_000,
  5 * 60_000,
  10 * 60_000,
  20 * 60_000,
  30 * 60_000
]
export const MAX_OUTBOX_ATTEMPTS = 8

export const SCHEDULED_RETRY_BACKOFF_MS = [30_000, 60_000, 2 * 60_000, 5 * 60_000]
export const MAX_SCHEDULED_ATTEMPTS = 5

export interface ClassifiedRemoteError {
  kind: RemoteMutationErrorKind
  retryable: boolean
  retryAfterMs?: number
  message: string
}

export function computeOutboxBackoffMs(attempt: number, isRateLimit = false): number {
  const idx = Math.max(0, Math.min(attempt - 1, OUTBOX_RETRY_BACKOFF_MS.length - 1))
  const base = OUTBOX_RETRY_BACKOFF_MS[idx]
  return isRateLimit ? Math.max(base, 60_000) : base
}

export function classifyRemoteMutationError(
  err: unknown,
  account: Pick<Account, 'provider'> | null | undefined,
  attempt: number,
  now = Date.now()
): ClassifiedRemoteError {
  const message = err instanceof Error ? err.message : String(err || 'Unknown error')
  const lower = message.toLowerCase()
  const status =
    err && typeof err === 'object'
      ? Number(
          (err as { status?: unknown; code?: unknown; response?: { status?: unknown } }).status ??
            (err as { response?: { status?: unknown } }).response?.status ??
            (err as { code?: unknown }).code
        )
      : NaN

  if (account?.provider === 'gmail') {
    const rl = parseGmailRateLimit(err, now, attempt)
    if (rl.isRateLimit) {
      return {
        kind: 'rate_limit',
        retryable: true,
        retryAfterMs: rl.retryAfterMs || now + computeOutboxBackoffMs(attempt, true),
        message: rl.formattedMessage || message
      }
    }
  }

  if (
    status === 429 ||
    lower.includes('too many requests') ||
    lower.includes('rate limit') ||
    lower.includes('rate-limit') ||
    lower.includes('quota exceeded') ||
    lower.includes('throttl')
  ) {
    const errRetryAt =
      err && typeof err === 'object' ? Number((err as { retryAt?: unknown }).retryAt) : NaN
    return {
      kind: 'rate_limit',
      retryable: true,
      retryAfterMs:
        Number.isFinite(errRetryAt) && errRetryAt > now
          ? errRetryAt
          : now + computeOutboxBackoffMs(attempt, true),
      message
    }
  }

  if (
    status === 401 ||
    status === 403 ||
    lower.includes('invalid_grant') ||
    lower.includes('invalid credentials') ||
    lower.includes('authentication failed') ||
    lower.includes('auth token missing') ||
    lower.includes('authorization expired') ||
    lower.includes('unauthorized') ||
    lower.includes('login failed') ||
    lower.includes('bad credentials') ||
    lower.includes('no password') ||
    lower.includes('insufficient permission') ||
    lower.includes('permission denied')
  ) {
    return {
      kind: 'auth',
      retryable: false,
      message
    }
  }

  if (
    isGmailNotFoundError(err) ||
    status === 404 ||
    lower.includes('not found') ||
    lower.includes('does not exist') ||
    lower.includes('nonexistent') ||
    lower.includes('no such mailbox') ||
    lower.includes('unknown folder') ||
    lower.includes('missing remote thread')
  ) {
    return {
      kind: 'not_found',
      retryable: false,
      message
    }
  }

  if (
    lower.includes('account not found') ||
    /has no (?:trash|junk) folder/.test(lower) ||
    lower.includes('there are several folders named') ||
    lower.includes('invalid recipient') ||
    lower.includes('recipient rejected') ||
    lower.includes('blocked unauthorized attachment') ||
    lower.includes('enoent') ||
    /\b55[0-4]\b/.test(lower)
  ) {
    return {
      kind: 'permanent',
      retryable: false,
      message
    }
  }

  if (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('enotfound') ||
    lower.includes('eai_again') ||
    lower.includes('econnrefused') ||
    lower.includes('ehostunreach') ||
    lower.includes('enetunreach') ||
    lower.includes('epipe') ||
    lower.includes('socket') ||
    lower.includes('network') ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('fetch failed') ||
    lower.includes('temporarily unavailable') ||
    lower.includes('service unavailable') ||
    lower.includes('bad gateway') ||
    lower.includes('gateway timeout') ||
    lower.includes('internal server error') ||
    lower.includes('try again') ||
    lower.includes('connection closed') ||
    lower.includes('disconnected') ||
    lower.includes('offline') ||
    lower.includes('rpc server') ||
    lower.includes('outlook is busy')
  ) {
    return {
      kind: 'transient',
      retryable: true,
      retryAfterMs: now + computeOutboxBackoffMs(attempt, false),
      message
    }
  }

  // Unknown errors default to bounded transient retry so temporary server/COM hiccups don't fail permanently on attempt #1
  return {
    kind: 'transient',
    retryable: true,
    retryAfterMs: now + computeOutboxBackoffMs(attempt, false),
    message
  }
}

// The messages a queued change names to the server (see messagesActedOn). Gmail moves whole conversations,
// so only its deletes are narrowed.
function mutationMessages(
  provider: Account['provider'],
  action: RemoteMutationAction,
  targetRole: Folder['role'] | undefined,
  thread: { folderRole: Folder['role']; folderName?: string },
  remoteIds: string[],
  messages: NonNullable<ThreadMutationSnapshot['messageFolders']>
): { messageRemoteIds: string[]; messageFolders: NonNullable<ThreadMutationSnapshot['messageFolders']> } {
  const flagsOnly = action === 'read' || action === 'unread' || action === 'star' || action === 'unstar'
  const rows = messages.map(({ id, remoteId, messageIdHeader, sender, folderRole, folderName }) => ({
    id,
    remoteId,
    messageIdHeader,
    sender,
    folderRole,
    folderName
  }))
  if (rows.length === 0 || flagsOnly || (provider === 'gmail' && action !== 'delete')) {
    return { messageRemoteIds: remoteIds, messageFolders: rows }
  }
  const covered = messagesActedOn(
    rows,
    thread,
    action === 'delete' ? 'delete' : 'move',
    action === 'move' ? targetRole : action === 'trash' ? 'trash' : undefined,
    sentCopiesStay(provider)
  )
  return { messageRemoteIds: covered.map((m) => m.remoteId), messageFolders: covered }
}

// A mail server's clock can be a little behind this computer's
const SENT_COPY_CLOCK_SKEW_MS = 60_000

export class SyncManager {
  private timer: NodeJS.Timeout | null = null
  private startupSyncTimer: NodeJS.Timeout | null = null
  private backfillStartupTimer: NodeJS.Timeout | null = null
  private backfillTimer: NodeJS.Timeout | null = null
  private backfillRunning = false
  private gmailCheckTimer: NodeJS.Timeout | null = null
  private lastQuietBroadcastAt = 0
  // One open Inbox connection per IMAP account; `key` is the connection details it was opened with
  private inboxWatchers = new Map<string, { key: string; stop: () => void }>()
  private pushedDuringSync = new Set<string>()
  private inFlight = new Set<string>()
  private inFlightPromises = new Map<string, Promise<unknown>>()
  private deletingAccounts = new Set<string>()
  private inFlightFolders = new Set<string>()
  private pendingRemoteMutations = new Map<string, number>()
  private accountMutationChains = new Map<string, Promise<void>>()
  private recentFolderMutations = new Map<
    string,
    { accountId: string; remoteId: string; action: 'create' | 'rename-old' | 'delete'; expiresAt: number }
  >()
  // The accounts whose due scheduled mail is being sent, each with the message that is going out right now
  private sendingScheduled = new Map<string, string>()
  // How long to wait before each look in Sent for a message whose send got no answer
  private sentCopyChecksMs = [2_000, 8_000, 20_000]

  private recordFolderMutation(
    accountId: string,
    remoteId: string,
    action: 'create' | 'rename-old' | 'delete',
    ttlMs = 90_000
  ): void {
    const key = `${accountId}|${remoteId.toLowerCase()}`
    this.recentFolderMutations.set(key, {
      accountId,
      remoteId,
      action,
      expiresAt: Date.now() + ttlMs
    })
    this.db.recordFolderGuard(accountId, remoteId, action, ttlMs)
  }

  isFolderMutationActive(accountId: string, remoteId: string): boolean {
    const key = `${accountId}|${remoteId.toLowerCase()}`
    const entry = this.recentFolderMutations.get(key)
    if (!entry) return false
    if (Date.now() > entry.expiresAt) {
      this.recentFolderMutations.delete(key)
      return false
    }
    return true
  }

  private onSyncProgress?: (progress: AccountSyncProgress) => void
  private onDraftAttachmentPathsCleared?: (paths: string[]) => Promise<void> | void

  constructor(
    private db: GlassmailDB,
    private secrets: SecretStore,
    private onSyncUpdate: (topics?: DataUpdateTopic[]) => void,
    private onThreadsSynced?: (threadIds: string[]) => void
  ) {}

  setOnThreadsSynced(cb: (threadIds: string[]) => void): void {
    this.onThreadsSynced = cb
  }

  setOnSyncProgress(cb: (progress: AccountSyncProgress) => void): void {
    this.onSyncProgress = cb
  }

  setOnDraftAttachmentPathsCleared(cb: (paths: string[]) => Promise<void> | void): void {
    this.onDraftAttachmentPathsCleared = cb
  }

  startBackgroundLoop(): void {
    if (this.timer) return
    // Sync immediately on launch so new mail arrives right away instead of waiting for the first poll interval
    this.startupSyncTimer = setTimeout(() => {
      this.startupSyncTimer = null
      void this.drainRemoteMutationOutbox()
      void this.processScheduledEmails()
      void this.syncAllAccounts(true)
      this.watchImapInboxes()
    }, 1_200)

    // Every 45 seconds: drain queued remote mutations, process due scheduled emails, and sync active real accounts
    this.timer = setInterval(() => {
      void this.drainRemoteMutationOutbox()
      void this.processScheduledEmails()
      void this.syncAllAccounts(false)
      this.watchImapInboxes()
    }, BACKGROUND_SYNC_INTERVAL_MS)

    // New mail in between: IMAP servers announce it (watchImapInboxes); Gmail and Microsoft are asked on a short timer.
    // The timer re-reads the setting each round, so a change in Settings applies without a restart.
    const scheduleGmailCheck = (): void => {
      this.gmailCheckTimer = setTimeout(() => {
        scheduleGmailCheck()
        void this.checkForNewMail()
      }, this.db.getSettings().gmailCheckSeconds * 1000)
    }
    scheduleGmailCheck()

    // Gentle background custom-folder backfill so all folders are indexed for local search
    this.backfillStartupTimer = setTimeout(() => {
      this.backfillStartupTimer = null
      void trackOperation('sync:folder-backfill', () => this.runCustomFolderBackfillPass())
    }, 12_000)
    this.backfillTimer = setInterval(() => {
      void trackOperation('sync:folder-backfill', () => this.runCustomFolderBackfillPass())
    }, 30_000)
  }

  stop(): void {
    if (this.startupSyncTimer) {
      clearTimeout(this.startupSyncTimer)
      this.startupSyncTimer = null
    }
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.backfillStartupTimer) {
      clearTimeout(this.backfillStartupTimer)
      this.backfillStartupTimer = null
    }
    if (this.backfillTimer) {
      clearInterval(this.backfillTimer)
      this.backfillTimer = null
    }
    if (this.gmailCheckTimer) {
      clearTimeout(this.gmailCheckTimer)
      this.gmailCheckTimer = null
    }
    for (const watcher of this.inboxWatchers.values()) watcher.stop()
    this.inboxWatchers.clear()
  }

  /** Marks an account as being deleted so background sync, IDLE watchers, and outbox drains skip it immediately. */
  markAccountDeleting(accountId: string): void {
    this.deletingAccounts.add(accountId)
    this.pushedDuringSync.delete(accountId)
    const watcher = this.inboxWatchers.get(accountId)
    if (watcher) {
      watcher.stop()
      this.inboxWatchers.delete(accountId)
    }
  }

  clearAccountDeleting(accountId: string): void {
    this.deletingAccounts.delete(accountId)
  }

  /**
   * Stops sync for an account before deleting its local data: marks it deleting, closes any IMAP
   * IDLE watcher, and waits (bounded by `timeoutMs`) for any in-flight sync or outbox drain to finish.
   */
  async stopAccount(accountId: string, timeoutMs = 5_000): Promise<void> {
    this.markAccountDeleting(accountId)
    const pending: Promise<unknown>[] = []
    const syncPromise = this.inFlightPromises.get(accountId)
    if (syncPromise) pending.push(syncPromise.catch(() => undefined))
    const mutChain = this.accountMutationChains.get(accountId)
    if (mutChain) pending.push(mutChain.catch(() => undefined))
    if (pending.length === 0) return
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, timeoutMs)
        t.unref?.()
      })
    ])
  }

  /** Pauses background timers and closes IMAP IDLE watchers cleanly before OS sleep/hibernation. */
  suspendForSleep(): void {
    this.stop()
  }

  /**
   * Recovers cleanly after OS wake/resume: clears generic (non-rate-limit) sync backoffs,
   * force-restarts IMAP IDLE watchers on fresh sockets, restarts background timers,
   * drains the persistent mutation outbox, processes due scheduled emails, and triggers a full sync.
   */
  async resumeFromSleep(): Promise<void> {
    const accounts = this.db.listAccounts().filter((a) => a.isEnabled && !a.isDemo)
    for (const account of accounts) {
      if (account.syncBackoffUntil && !this.isRateLimitBackoff(account)) {
        this.db.updateAccountSyncState(account.id, 'idle', undefined, null, 0)
      }
    }
    this.watchImapInboxes({ forceRestart: true })
    this.startBackgroundLoop()
    await this.drainRemoteMutationOutbox()
    // Not waited for: one mail server that does not answer would hold up new mail for every account
    void this.processScheduledEmails()
    await this.syncAllAccounts(true)
  }

  /** Opens an Inbox watcher for each IMAP account that lacks one and closes those whose account is gone or changed. */
  watchImapInboxes(opts?: { forceRestart?: boolean }): void {
    if (opts?.forceRestart) {
      for (const watcher of this.inboxWatchers.values()) watcher.stop()
      this.inboxWatchers.clear()
    }
    const wanted = new Map(
      this.db
        .listAccounts()
        .filter((a) => a.provider === 'imap' && a.isEnabled && !a.isDemo && !this.deletingAccounts.has(a.id))
        .map((a) => [a.id, { account: a, key: `${a.email}|${a.imapHost}|${a.imapPort}|${a.imapSecure}` }])
    )
    for (const [id, watcher] of this.inboxWatchers) {
      if (wanted.get(id)?.key === watcher.key) continue
      watcher.stop()
      this.inboxWatchers.delete(id)
    }
    for (const [id, { account, key }] of wanted) {
      if (this.inboxWatchers.has(id)) continue
      const stop = watchImapInbox(account, this.secrets, () => {
        // A sync already running may have read the Inbox before this message landed: run again when it ends
        if (this.inFlight.has(id)) this.pushedDuringSync.add(id)
        else void this.syncAccount(id, { inboxOnly: true })
      })
      this.inboxWatchers.set(id, { key, stop })
    }
  }

  /** Asks the change feeds of Gmail and Microsoft what is new (one small request per account when nothing is). */
  private async checkForNewMail(): Promise<void> {
    const accounts = this.db
      .listAccounts()
      .filter(
        (a) =>
          (a.provider === 'gmail' || a.provider === 'microsoft') &&
          a.isEnabled &&
          !a.isDemo &&
          !this.deletingAccounts.has(a.id) &&
          !this.pendingRemoteMutations.get(a.id)
      )
    if (accounts.length === 0) return
    await Promise.all(accounts.map((a) => this.syncAccount(a.id, { quiet: true, inboxOnly: true })))
    // Quiet checks repaint the window only when mail changed; this keeps "last synced" in the sidebar current
    if (Date.now() - this.lastQuietBroadcastAt >= 30_000) {
      this.lastQuietBroadcastAt = Date.now()
      this.onSyncUpdate(['accounts'])
    }
  }

  /**
   * Gently backfills custom folders in the background so older filed emails appear in local search
   * without waiting for the user to manually click each folder.
   */
  async runCustomFolderBackfillPass(): Promise<void> {
    if (this.backfillRunning) return
    this.backfillRunning = true
    try {
      const accounts = this.db
        .listAccounts()
        .filter((a) => a.isEnabled && !a.isDemo && !this.deletingAccounts.has(a.id))
      if (accounts.length === 0) return

      const now = Date.now()
      const staleBeforeMs = now - 12 * 3600_000 // Re-check already-backfilled folders every 12h
      const settings = this.db.getSettings()
      let totalSynced = 0
      const versionsBefore = new Map(
        accounts.map((a) => [a.id, this.db.getAccountMailChangeVersion?.(a.id) ?? 0])
      )

      for (const account of accounts) {
        if (this.inFlight.has(account.id)) continue
        if (this.isRateLimitBackoff(account)) continue
        if (account.syncBackoffUntil && now < account.syncBackoffUntil) continue

        const batchLimit = account.provider === 'imap' ? 4 : account.provider === 'outlook-local' ? 2 : 1
        const dueFolders = this.db.listFoldersDueForBackfill(account.id, staleBeforeMs, batchLimit)
        if (dueFolders.length === 0) continue

        if (account.provider === 'imap') {
          const unlocked = dueFolders.filter((f) => {
            const key = `${account.id}|${(f.path || f.remoteId || f.name).toLowerCase()}`
            return !this.inFlightFolders.has(key)
          })
          if (unlocked.length === 0) continue
          const lockKeys = unlocked.map((f) => `${account.id}|${(f.path || f.remoteId || f.name).toLowerCase()}`)
          for (const k of lockKeys) this.inFlightFolders.add(k)
          try {
            const res = await syncImapAccount(account, this.secrets, this.db, 100, unlocked)
            totalSynced += res.synced
            for (const f of unlocked) this.db.markFolderSynced(f.id)
          } catch (err) {
            console.warn('[EveryBox backfill IMAP]', account.email, err instanceof Error ? err.message : err)
          } finally {
            for (const k of lockKeys) this.inFlightFolders.delete(k)
          }
        } else if (account.provider === 'outlook-local') {
          for (const folder of dueFolders) {
            if (this.inFlight.has(account.id)) break
            const key = `${account.id}|${(folder.path || folder.remoteId || folder.name).toLowerCase()}`
            if (this.inFlightFolders.has(key)) continue
            this.inFlightFolders.add(key)
            try {
              const res = await syncOutlookComAccount(account, this.db, folder)
              totalSynced += res.synced
              if (!res.cutShort) this.db.markFolderSynced(folder.id)
            } catch (err) {
              console.warn('[EveryBox backfill Outlook]', account.email, folder.name, err instanceof Error ? err.message : err)
            } finally {
              this.inFlightFolders.delete(key)
            }
          }
        } else if (account.provider === 'gmail') {
          const auth = getAuthorizedGoogleClient(
            account.id,
            settings,
            this.secrets
          )
          if (!auth) continue
          const folder = dueFolders[0]
          const key = `${account.id}|${(folder.path || folder.remoteId || folder.name).toLowerCase()}`
          if (this.inFlightFolders.has(key)) continue
          this.inFlightFolders.add(key)
          try {
            const res = await syncGmailLabel(account, auth, this.db, folder, 40)
            totalSynced += res.synced
            this.db.markFolderSynced(folder.id)
          } catch (err) {
            const nextErrors = (account.syncConsecutiveErrors || 0) + 1
            const rl = parseGmailRateLimit(err, Date.now(), nextErrors)
            if (rl.isRateLimit && rl.retryAfterMs) {
              const msg = rl.formattedMessage || `Gmail rate-limited — paused until ${formatRetryTime(rl.retryAfterMs)}`
              this.db.updateAccountSyncState(account.id, 'error', msg, rl.retryAfterMs, nextErrors, 'rate_limit')
              this.onSyncUpdate(['accounts'])
            } else {
              console.warn('[EveryBox backfill Gmail]', account.email, folder.name, err instanceof Error ? err.message : err)
            }
          } finally {
            this.inFlightFolders.delete(key)
          }
        } else if (account.provider === 'microsoft') {
          const folder = dueFolders[0]
          const key = `${account.id}|${(folder.path || folder.remoteId || folder.name).toLowerCase()}`
          if (this.inFlightFolders.has(key)) continue
          this.inFlightFolders.add(key)
          try {
            totalSynced += (await syncMicrosoftAccount(account, createGraphClient(account.id, this.secrets), this.db, folder)).synced
            this.db.markFolderSynced(folder.id)
          } catch (err) {
            if (!this.pauseWhenMicrosoftLimits(account, err)) {
              console.warn('[EveryBox backfill Microsoft]', account.email, folder.name, err instanceof Error ? err.message : err)
            }
          } finally {
            this.inFlightFolders.delete(key)
          }
        }
      }

      const backfillMutated = accounts.some(
        (a) => (this.db.getAccountMailChangeVersion?.(a.id) ?? 0) !== (versionsBefore.get(a.id) ?? 0)
      )
      if (totalSynced > 0 || backfillMutated) {
        this.onSyncUpdate(['threads', 'counts', 'folders'])
      }
    } finally {
      this.backfillRunning = false
    }
  }

  /** Waits as long as Microsoft asks for when it says a mailbox was asked too much; whether that was the error. */
  private pauseWhenMicrosoftLimits(account: Account, err: unknown): boolean {
    if (!(err instanceof GraphError) || !err.retryAt) return false
    const msg = `Microsoft asked EveryBox to slow down — paused until ${formatRetryTime(err.retryAt)}`
    this.db.updateAccountSyncState(account.id, 'error', msg, err.retryAt, (account.syncConsecutiveErrors || 0) + 1, 'rate_limit')
    this.onSyncUpdate(['accounts'])
    return true
  }

  private isRateLimitBackoff(account: Account): boolean {
    return Boolean(
      (account.provider === 'gmail' || account.provider === 'microsoft') &&
        account.syncBackoffUntil &&
        Date.now() < account.syncBackoffUntil &&
        (account.syncErrorKind === 'rate_limit' || account.syncError?.startsWith('Gmail rate-limited'))
    )
  }

  async syncAllAccounts(force = true): Promise<SyncAllResult> {
    const accounts = this.db.listAccounts().filter((a) => a.isEnabled && !a.isDemo)
    if (accounts.length === 0) return { ok: true, accounts: [] }
    const now = Date.now()

    const results: SyncAllAccountResult[] = await Promise.all(
      accounts.map(async (account): Promise<SyncAllAccountResult> => {
        if (this.inFlight.has(account.id)) {
          return { accountId: account.id, email: account.email, ok: true, synced: 0, skipped: true }
        }
        if (!force && (this.pendingRemoteMutations.get(account.id) || 0) > 0) {
          return { accountId: account.id, email: account.email, ok: true, synced: 0, skipped: true }
        }
        // Never bypass an active Gmail 429/rate-limit lockout (calling early resets Google's penalty timer)
        if (this.isRateLimitBackoff(account)) {
          return {
            accountId: account.id,
            email: account.email,
            ok: false,
            synced: 0,
            skipped: true,
            error: account.syncError || `Sync paused until ${formatRetryTime(account.syncBackoffUntil!)}`,
            errorKind: 'rate_limit'
          }
        }
        if (!force && account.syncBackoffUntil && now < account.syncBackoffUntil) {
          return {
            accountId: account.id,
            email: account.email,
            ok: false,
            synced: 0,
            skipped: true,
            error: account.syncError || `Sync paused until ${formatRetryTime(account.syncBackoffUntil)}`,
            errorKind: account.syncErrorKind || 'other'
          }
        }
        if (!force && account.lastSyncAt && now - account.lastSyncAt < BACKGROUND_SYNC_MIN_GAP_MS) {
          return { accountId: account.id, email: account.email, ok: true, synced: 0, skipped: true }
        }
        const res = await this.syncAccount(account.id, { ignoreGenericBackoff: force })
        return {
          accountId: account.id,
          email: account.email,
          ok: res.ok,
          synced: res.synced,
          error: res.error,
          errorKind: res.errorKind
        }
      })
    )

    return {
      ok: results.every((r) => r.ok),
      accounts: results
    }
  }

  async syncAccount(
    accountId: string,
    opts?: {
      ignoreGenericBackoff?: boolean
      ignoreRateLimit?: boolean
      /** No "syncing" state and no window repaint unless something changed (the frequent check for new mail). */
      quiet?: boolean
      /** IMAP and Microsoft: read only the Inbox. */
      inboxOnly?: boolean
    }
  ): Promise<{ ok: boolean; synced: number; error?: string; errorKind?: SyncErrorKind }> {
    if (this.inFlight.has(accountId) || this.deletingAccounts.has(accountId)) {
      return { ok: true, synced: 0 }
    }
    const account = this.db.getAccount(accountId)
    if (!account || account.isDemo) return { ok: true, synced: 0 }

    const now = Date.now()
    if (account.syncBackoffUntil && now < account.syncBackoffUntil) {
      const rateLimited = this.isRateLimitBackoff(account)
      if ((rateLimited && !opts?.ignoreRateLimit) || (!rateLimited && !opts?.ignoreGenericBackoff)) {
        return {
          ok: false,
          synced: 0,
          error: account.syncError || `Sync paused until ${formatRetryTime(account.syncBackoffUntil)}`,
          errorKind: rateLimited ? 'rate_limit' : account.syncErrorKind || 'other'
        }
      }
    }

    let resolveInFlight!: () => void
    const inFlightDone = new Promise<void>((resolve) => {
      resolveInFlight = resolve
    })
    this.inFlightPromises.set(accountId, inFlightDone)
    this.inFlight.add(accountId)
    const isInitialSync = !account.lastSyncAt
    let arrivedCount = 0
    let lastProgressAt = 0
    let lastInitialUiRefreshAt = 0
    const emitProgress = (stage: AccountSyncProgress['stage'], count: number, done?: boolean): void => {
      if (opts?.quiet) return
      this.onSyncProgress?.({
        accountId,
        email: account.email,
        name: account.name,
        stage,
        messagesArrived: count,
        ...(done ? { done: true } : {})
      })
    }
    this.db.beginSyncThreadCapture(accountId, (count) => {
      arrivedCount = count
      if (opts?.quiet) return
      const nowMs = Date.now()
      if (count === 1 || nowMs - lastProgressAt >= 350) {
        lastProgressAt = nowMs
        emitProgress('downloading', count)
      }
      if (isInitialSync && (count === 1 || nowMs - lastInitialUiRefreshAt >= 1500)) {
        lastInitialUiRefreshAt = nowMs
        this.onSyncUpdate(['threads', 'counts'])
      }
    })
    const mailVersionBefore = this.db.getAccountMailChangeVersion?.(accountId) ?? 0
    if (!opts?.quiet) {
      this.db.updateAccountSyncState(accountId, 'syncing')
      emitProgress('connecting', 0)
      this.onSyncUpdate(['accounts'])
    }

    try {
      // Push any durable pending local mutations to the server before pulling remote state
      await this.drainRemoteMutationOutbox(accountId)

      let synced = 0
      if (account.provider === 'gmail') {
        const settings = this.db.getSettings()
        const auth = getAuthorizedGoogleClient(
          account.id,
          settings,
          this.secrets
        )
        if (!auth) throw new Error('Gmail authorization expired. Please reconnect account.')
        const res = await syncGmailAccount(account, auth, this.db)
        synced = res.synced
      } else if (account.provider === 'outlook-local') {
        const res = await syncOutlookComAccount(account, this.db)
        synced = res.synced
      } else if (account.provider === 'microsoft') {
        const inbox = opts?.inboxOnly ? this.db.listFolders([accountId]).find((f) => f.role === 'inbox') : undefined
        synced = (await syncMicrosoftAccount(account, createGraphClient(account.id, this.secrets), this.db, inbox)).synced
      } else {
        const inbox = opts?.inboxOnly
          ? this.db.listFolders([accountId]).find((f) => f.role === 'inbox')
          : undefined
        const res = await syncImapAccount(account, this.secrets, this.db, 50, inbox)
        synced = res.synced
      }
      this.db.removeSentLocalDrafts(accountId)

      const touchedThreadIds = this.db.endSyncThreadCapture(accountId)
      this.sortArrivals(accountId, touchedThreadIds)
      const syncMutatedMail =
        (this.db.getAccountMailChangeVersion?.(accountId) ?? 0) !== mailVersionBefore
      this.db.updateAccountSyncState(accountId, 'idle')
      emitProgress('downloading', arrivedCount, true)
      const mailChanged = synced > 0 || touchedThreadIds.length > 0 || syncMutatedMail
      if (mailChanged) {
        this.onSyncUpdate(['threads', 'counts', 'accounts', 'folders'])
      } else if (!opts?.quiet || account.syncStatus === 'error') {
        this.onSyncUpdate(['accounts'])
      }
      if (touchedThreadIds.length > 0) {
        this.onThreadsSynced?.(touchedThreadIds)
      }
      return { ok: true, synced }
    } catch (err) {
      // What came in before the sync failed is stored, and shown
      emitProgress('downloading', arrivedCount, true)
      const stored = this.db.endSyncThreadCapture(accountId)
      this.sortArrivals(accountId, stored)
      const syncMutatedMail =
        (this.db.getAccountMailChangeVersion?.(accountId) ?? 0) !== mailVersionBefore
      if (stored.length > 0 || syncMutatedMail) {
        this.onSyncUpdate(['threads', 'counts', 'folders'])
        if (stored.length > 0) this.onThreadsSynced?.(stored)
      }
      const nextErrors = (account.syncConsecutiveErrors || 0) + 1
      const errNow = Date.now()
      if (account.provider === 'gmail') {
        const rl = parseGmailRateLimit(err, errNow, nextErrors)
        if (rl.isRateLimit && rl.retryAfterMs) {
          const msg = rl.formattedMessage || `Gmail rate-limited — paused until ${formatRetryTime(rl.retryAfterMs)}`
          console.warn('[EveryBox Gmail rate-limit]', account.email, msg)
          this.db.updateAccountSyncState(accountId, 'error', msg, rl.retryAfterMs, nextErrors, 'rate_limit')
          this.onSyncUpdate(['accounts'])
          return { ok: false, synced: 0, error: msg, errorKind: 'rate_limit' }
        }
      }
      if (this.pauseWhenMicrosoftLimits(account, err)) {
        return { ok: false, synced: 0, error: this.db.getAccount(accountId)?.syncError, errorKind: 'rate_limit' }
      }
      const msg = err instanceof Error ? err.message : String(err)
      const errorKind = classifySyncError(err, account.provider)
      const backoffUntil = computeGenericErrorBackoffMs(nextErrors, errNow)
      this.db.updateAccountSyncState(accountId, 'error', msg, backoffUntil, nextErrors, errorKind)
      this.onSyncUpdate(['accounts'])
      return { ok: false, synced: 0, error: msg, errorKind }
    } finally {
      this.inFlight.delete(accountId)
      this.inFlightPromises.delete(accountId)
      resolveInFlight()
      if (this.pushedDuringSync.delete(accountId) && !this.deletingAccounts.has(accountId)) {
        void this.syncAccount(accountId, { inboxOnly: true })
      }
    }
  }

  /**
   * Sends `send`'s message. When it breaks off with no answer, this looks for the message in Sent before
   * reporting that it may not have gone out, so mail that was delivered is not offered for sending again.
   */
  private async deliver(accountId: string, payload: SendEmailPayload, confirm: boolean, send: () => Promise<unknown>): Promise<void> {
    const since = Date.now() - SENT_COPY_CLOCK_SKEW_MS
    const sentCopies = (): string[] => this.db.listSentCopyIds(accountId, payload.subject, payload.to, since)
    const before = confirm ? new Set(sentCopies()) : undefined
    try {
      await send()
    } catch (err) {
      if (!before || !(err instanceof MaybeSentError)) throw err
      for (const wait of this.sentCopyChecksMs) {
        await new Promise((resolve) => setTimeout(resolve, wait))
        await this.syncAccount(accountId, { quiet: true, ignoreGenericBackoff: true })
        if (sentCopies().some((id) => !before.has(id))) return
      }
      throw err
    }
  }

  /** `confirm`: wait for the Sent folder to settle a send that got no answer. */
  async sendEmail(
    payload: SendEmailPayload,
    opts?: { confirm?: boolean }
  ): Promise<{ ok: boolean; scheduledId?: string; error?: string; maybeSent?: boolean }> {
    const account = this.db.getAccount(payload.accountId)
    if (!account) return { ok: false, error: 'Account not found.' }

    if (payload.scheduleAt && payload.scheduleAt > Date.now() + 10_000) {
      const id = randomUUID()
      const attachments = payload.attachments || []
      this.db.insertScheduledEmail({
        id,
        accountId: payload.accountId,
        to: payload.to,
        cc: payload.cc || [],
        bcc: payload.bcc || [],
        subject: payload.subject,
        bodyHtml: payload.bodyHtml,
        bodyText: payload.bodyText,
        replyToThreadId: payload.threadId,
        replyToMessageId: payload.replyToMessageId,
        attachments,
        sendAt: payload.scheduleAt,
        status: 'pending',
        attempts: 0
      })
      const localPaths = attachments.map((a) => a.localPath).filter((p): p is string => Boolean(p))
      if (localPaths.length > 0) {
        this.db.authorizeDraftAttachmentPaths(`scheduled:${id}`, payload.accountId, localPaths)
      }
      this.onSyncUpdate(['threads', 'counts'])
      return { ok: true, scheduledId: id }
    }

    if (account.isDemo) {
      // Save locally into Sent for demo testing
      const msgId = `demo-sent-${Date.now()}`
      const threadId = payload.threadId || `${account.id}|${msgId}`
      if (payload.draftRemoteId && this.db.hasDraftMessage(account.id, payload.draftRemoteId)) {
        this.db.removeLocalMessagesByRemoteIds(account.id, [payload.draftRemoteId], 'drafts')
      }
      this.db.upsertMessageAndThread(
        {
          id: msgId,
          accountId: account.id,
          threadId,
          remoteId: msgId,
          from: { name: account.name, email: account.email },
          to: payload.to.map((e) => ({ name: e.split('@')[0], email: e })),
          cc: (payload.cc || []).map((e) => ({ name: e.split('@')[0], email: e })),
          bcc: [],
          subject: payload.subject,
          snippet: payload.bodyText.slice(0, 140),
          bodyText: payload.bodyText,
          bodyHtml: payload.bodyHtml,
          date: Date.now(),
          isRead: true,
          isStarred: false,
          isDraft: false,
          isSent: true,
          folderRole: 'sent',
          folderName: 'Sent',
          labels: ['Sent'],
          category: 'people',
          hasAttachments: false,
          attachments: [],
          trackersBlocked: 0
        },
        threadId.split('|')[1] || msgId
      )
      this.onSyncUpdate(['threads', 'counts'])
      this.onThreadsSynced?.([threadId])
      return { ok: true }
    }

    // A calendar part goes out as an attached .ics file on every kind of account (SMTP also sends it
    // as a calendar body part). The file lives only for the length of this send.
    let calendarTempDir: string | undefined
    if (payload.calendarPart) {
      calendarTempDir = mkdtempSync(join(tmpdir(), 'everybox-invite-'))
      const icsPath = join(calendarTempDir, 'invite.ics')
      writeFileSync(icsPath, payload.calendarPart.content, 'utf8')
      payload = {
        ...payload,
        attachments: [
          ...(payload.attachments || []),
          {
            id: 'calendar-part',
            filename: payload.calendarPart.filename || 'invite.ics',
            mimeType: 'text/calendar',
            size: Buffer.byteLength(payload.calendarPart.content, 'utf8'),
            localPath: icsPath
          }
        ]
      }
    }

    // The page names the draft to remove after sending; only a message stored in this account's Drafts is removed
    const draftRemoteId =
      payload.draftRemoteId && this.db.hasDraftMessage(account.id, payload.draftRemoteId) ? payload.draftRemoteId : undefined
    const deliver = (send: () => Promise<unknown>): Promise<void> =>
      this.deliver(account.id, payload, Boolean(opts?.confirm), send)
    try {
      if (account.provider === 'gmail') {
        const settings = this.db.getSettings()
        const auth = getAuthorizedGoogleClient(
          account.id,
          settings,
          this.secrets
        )
        if (!auth) throw new Error('Gmail auth token missing.')
        const remoteThreadId = payload.threadId?.includes('|') ? payload.threadId.split('|')[1] : undefined
        await deliver(() => sendGmailMessage(account, auth, payload, remoteThreadId))
      } else if (account.provider === 'outlook-local') {
        await deliver(async () => {
          const res = await sendOrSaveOutlookComMessage(account, payload, 'send')
          if (!res.ok) throw new Error(res.error || 'Could not send via Classic Outlook.')
        })
      } else if (account.provider === 'microsoft') {
        const graph = createGraphClient(account.id, this.secrets)
        await deliver(() => sendMicrosoftMessage(graph, payload))
      } else {
        await deliver(() => sendImapSmtpMessage(account, this.secrets, payload, this.db))
      }
      // The message is out: a draft that could not be removed must not report it as unsent
      if (draftRemoteId) await this.deleteRemoteDraft(account, draftRemoteId).catch(() => undefined)
      // The page names this conversation too: it goes only when it is this account's and holds nothing but drafts
      const draftThread = payload.draftThreadId ? this.db.getThreadMetadata(payload.draftThreadId, { includeDuplicates: true }) : null
      if (draftThread?.accountId === account.id && draftThread.messages.every((m) => m.isDraft)) {
        this.db.deleteThreadsPermanently([draftThread.id])
      } else if (draftRemoteId) {
        this.db.removeLocalMessagesByRemoteIds(account.id, [draftRemoteId], 'drafts')
      }
      if (payload.threadId) {
        this.db.deletePreDraft(payload.threadId)
      }
      this.onSyncUpdate(['threads', 'counts'])
      // Refresh this account in the background so the newly sent message appears in Sent promptly
      void this.syncAccount(account.id)
      return { ok: true }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        ...(err instanceof MaybeSentError ? { maybeSent: true } : {})
      }
    } finally {
      if (calendarTempDir) {
        try {
          rmSync(calendarTempDir, { recursive: true, force: true })
        } catch {
          // Left for the startup sweep of orphaned temp folders
        }
      }
    }
  }

  private async deleteRemoteDraft(account: Account, draftRemoteId: string): Promise<void> {
    if (draftRemoteId.startsWith('local-draft-')) return
    if (account.provider === 'gmail') {
      const auth = getAuthorizedGoogleClient(account.id, this.db.getSettings(), this.secrets)
      if (!auth) throw new Error('Gmail auth token missing.')
      await deleteGmailDraftByMessageId(auth, draftRemoteId)
    } else if (account.provider === 'outlook-local') {
      await mutateOutlookComMessages(account, { entryIds: [draftRemoteId], action: 'deleteDraft' })
    } else if (account.provider === 'microsoft') {
      await deleteMicrosoftDraft(createGraphClient(account.id, this.secrets), draftRemoteId)
    } else {
      const uid = Number(draftRemoteId)
      if (!(Number.isFinite(uid) && uid > 0)) return
      await mutateImapMessages(account, this.secrets, {
        uids: [uid],
        // Some programs save a draft without marking it as one; then it is known by these
        messageIdHeaders: [this.db.getOwnDraftMessageId(account.id, draftRemoteId)],
        senders: [account.email],
        sourceRole: 'drafts',
        action: 'delete',
        db: this.db
      })
    }
  }

  /** Removes one saved draft and nothing else of the conversation it answers. */
  async discardDraft(accountId: string, draftRemoteId: string): Promise<{ ok: boolean; error?: string }> {
    const account = this.db.getAccount(accountId)
    if (!account || !this.db.hasDraftMessage(accountId, draftRemoteId)) return { ok: false, error: 'The draft was not found.' }
    const draftThreadIds = this.db.getDraftThreadIds(accountId, draftRemoteId)
    try {
      if (!account.isDemo) await this.deleteRemoteDraft(account, draftRemoteId)
    } catch (err) {
      return { ok: false, error: `The draft is still in Drafts. ${err instanceof Error ? err.message : String(err)}` }
    }
    this.db.removeLocalMessagesByRemoteIds(accountId, [draftRemoteId], 'drafts')
    const clearedPaths: string[] = []
    for (const threadId of draftThreadIds) {
      if (this.db.hasAnyOpenDraftInThread(accountId, threadId)) continue
      const draftKey = `draft:${threadId}`
      clearedPaths.push(...this.db.listDraftAttachmentPaths(draftKey, accountId))
      this.db.clearDraftAttachmentPaths(draftKey, accountId)
    }
    if (clearedPaths.length > 0 && this.onDraftAttachmentPathsCleared) {
      try {
        await this.onDraftAttachmentPathsCleared(clearedPaths)
      } catch {
        // Best-effort cleanup of orphaned forwarded files; periodic sweep handles any remainder
      }
    }
    this.onSyncUpdate(['threads', 'counts'])
    return { ok: true }
  }

  /** A fault in sorting must not fail the sync that brought the mail. */
  private sortArrivals(accountId: string, threadIds: string[]): void {
    try {
      sortArrivals(this.db, this, accountId, threadIds)
    } catch (err) {
      console.error('[EveryBox] New mail could not be sorted by sender:', err)
    }
  }

  async syncFolder(folderName: string, accountIds?: string[]): Promise<{ ok: boolean; synced: number; changed?: boolean }> {
    const accounts = this.db
      .listAccounts()
      .filter((a) => a.isEnabled && !a.isDemo && (!accountIds || accountIds.length === 0 || accountIds.includes(a.id)))
    let totalSynced = 0
    const settings = this.db.getSettings()
    let changed = false

    await Promise.all(
      accounts.map(async (account) => {
        if (this.isRateLimitBackoff(account)) return
        const folder = this.db.getFolderByName(account.id, folderName)
        if (!folder) return
        const folderLockKey = `${account.id}|${(folder.path || folder.remoteId || folder.name).toLowerCase()}`
        if (this.inFlightFolders.has(folderLockKey)) return
        this.inFlightFolders.add(folderLockKey)
        let touched: string[] = []
        const mailVersionBefore = this.db.getAccountMailChangeVersion?.(account.id) ?? 0
        try {
          this.db.beginSyncThreadCapture(account.id)
          if (account.provider === 'gmail') {
            const auth = getAuthorizedGoogleClient(
              account.id,
              settings,
              this.secrets
            )
            if (!auth) return
            const res = await syncGmailLabel(account, auth, this.db, folder, 50)
            totalSynced += res.synced
            this.db.markFolderSynced(folder.id)
          } else if (account.provider === 'outlook-local') {
            const res = await syncOutlookComAccount(account, this.db, folder)
            totalSynced += res.synced
            if (!res.cutShort) this.db.markFolderSynced(folder.id)
          } else if (account.provider === 'microsoft') {
            totalSynced += (await syncMicrosoftAccount(account, createGraphClient(account.id, this.secrets), this.db, folder)).synced
            this.db.markFolderSynced(folder.id)
          } else {
            const res = await syncImapAccount(account, this.secrets, this.db, 50, folder)
            totalSynced += res.synced
            this.db.markFolderSynced(folder.id)
          }
        } catch (err) {
          if (account.provider === 'gmail') {
            const nextErrors = (account.syncConsecutiveErrors || 0) + 1
            const rl = parseGmailRateLimit(err, Date.now(), nextErrors)
            if (rl.isRateLimit && rl.retryAfterMs) {
              const msg = rl.formattedMessage || `Gmail rate-limited — paused until ${formatRetryTime(rl.retryAfterMs)}`
              console.warn('[EveryBox Gmail rate-limit]', account.email, msg)
              this.db.updateAccountSyncState(account.id, 'error', msg, rl.retryAfterMs, nextErrors, 'rate_limit')
              this.onSyncUpdate(['accounts'])
              return
            }
          }
          if (this.pauseWhenMicrosoftLimits(account, err)) return
          console.error('[EveryBox syncFolder error]', account.email, folderName, err)
        } finally {
          this.inFlightFolders.delete(folderLockKey)
          touched = this.db.endSyncThreadCapture(account.id)
          this.sortArrivals(account.id, touched)
          const syncMutatedMail =
            (this.db.getAccountMailChangeVersion?.(account.id) ?? 0) !== mailVersionBefore
          if (touched.length > 0 || syncMutatedMail) {
            changed = true
            if (touched.length > 0) this.onThreadsSynced?.(touched)
          }
        }
      })
    )

    if (totalSynced > 0 || changed) {
      this.onSyncUpdate(['threads', 'counts', 'folders'])
    }
    return { ok: true, synced: totalSynced, changed }
  }

  /**
   * Enqueues `remote_mutation_outbox` rows for pre-built snapshots inside the caller's active
   * SQLite transaction (so chunked local deletes like Empty Trash commit atomically alongside
   * their durable server delete rows). Returns the set of account IDs that should be drained.
   */
  enqueueMutationSnapshotsInCurrentTx(
    snapshots: ThreadMutationSnapshot[],
    action: RemoteMutationAction,
    targetRole?: Folder['role'],
    targetFolderName?: string
  ): Set<string> {
    const accountsToDrain = new Set<string>()
    if (snapshots.length === 0) return accountsToDrain
    const accountCache = new Map<string, Account | null>()
    const getAccountCached = (accountId: string): Account | null => {
      if (!accountCache.has(accountId)) {
        accountCache.set(accountId, this.db.getAccount(accountId))
      }
      return accountCache.get(accountId) ?? null
    }
    for (const snap of snapshots) {
      try {
        const accountId = snap.accountId
        if (!accountId || this.deletingAccounts.has(accountId)) continue
        const account = getAccountCached(accountId)
        if (!account || account.isDemo) continue

        const { messageRemoteIds, messageFolders } = mutationMessages(
          account.provider,
          action,
          targetRole,
          { folderRole: snap.folderRole, folderName: snap.folderName },
          snap.messageRemoteIds || [],
          snap.messageFolders || []
        )
        if (action === 'delete' && messageRemoteIds.length === 0) continue

        const durableSnapshot: ThreadMutationSnapshot = {
          threadId: snap.threadId,
          accountId,
          folderRole: snap.folderRole,
          folderName: snap.folderName,
          partial: snap.partial,
          byMessage: snap.byMessage,
          keepInTrash: snap.keepInTrash,
          report: snap.report,
          messageRemoteIds,
          messageFolders
        }
        const enqueued = this.db.enqueueRemoteMutation({
          accountId,
          threadId: snap.threadId,
          action,
          targetRole,
          targetFolderName,
          snapshotJson: JSON.stringify(durableSnapshot)
        })
        if (enqueued) {
          accountsToDrain.add(accountId)
        }
      } catch (err) {
        console.warn(
          '[EveryBox sync] Failed to queue remote "%s" mutation for thread %s: %s',
          action,
          snap.threadId,
          err instanceof Error ? err.message : String(err)
        )
      }
    }
    return accountsToDrain
  }

  async syncThreadMutationToRemote(
    threadIds: string[],
    action: RemoteMutationAction,
    targetRole?: Folder['role'],
    snapshots?: ThreadMutationSnapshot[],
    targetFolderName?: string
  ): Promise<void> {
    if (threadIds.length === 0) return
    const snapshotById = new Map((snapshots || []).map((s) => [s.threadId, s]))
    const accountsToDrain = new Set<string>()
    const accountCache = new Map<string, Account | null>()
    const getAccountCached = (accountId: string): Account | null => {
      if (!accountCache.has(accountId)) {
        accountCache.set(accountId, this.db.getAccount(accountId))
      }
      return accountCache.get(accountId) ?? null
    }
    const readThreadMeta = (tid: string) =>
      this.db.getThreadMetadata
        ? this.db.getThreadMetadata(tid, { includeDuplicates: true })
        : this.db.getThreadDetail(tid, { includeDuplicates: true })

    // Batch all metadata lookups and outbox writes into one SQLite transaction (strictly synchronous)
    // so bulk read/star/archive/empty-trash actions commit once instead of one WAL flush per thread.
    // Isolate per-thread failures so one corrupt thread never rolls back the rest of the batch.
    const enqueueAll = (): void => {
      for (const tid of threadIds) {
        try {
          const snap = snapshotById.get(tid)
          const detail = snap ? null : readThreadMeta(tid)
          const accountId = snap?.accountId || detail?.accountId
          const sourceRole = snap?.folderRole || detail?.folderRole || 'inbox'
          const sourceFolderName = snap?.folderName || detail?.folderName
          if (!accountId) continue
          const account = getAccountCached(accountId)
          if (!account || account.isDemo) continue

          const { messageRemoteIds, messageFolders } = mutationMessages(
            account.provider,
            action,
            targetRole,
            { folderRole: sourceRole, folderName: sourceFolderName },
            snap?.messageRemoteIds || detail?.messages.map((m) => m.remoteId) || [],
            snap?.messageFolders || detail?.messages || []
          )
          if (action === 'delete' && messageRemoteIds.length === 0) continue

          const durableSnapshot: ThreadMutationSnapshot = {
            threadId: tid,
            accountId,
            folderRole: sourceRole,
            folderName: sourceFolderName,
            partial: snap?.partial,
            byMessage: snap?.byMessage,
            keepInTrash: snap?.keepInTrash,
            report: snap?.report,
            messageRemoteIds,
            messageFolders
          }
          const enqueued = this.db.enqueueRemoteMutation({
            accountId,
            threadId: tid,
            action,
            targetRole,
            targetFolderName,
            snapshotJson: JSON.stringify(durableSnapshot)
          })
          if (enqueued) {
            accountsToDrain.add(accountId)
          }
        } catch (err) {
          console.warn(
            '[EveryBox sync] Failed to queue remote "%s" mutation for thread %s: %s',
            action,
            tid,
            err instanceof Error ? err.message : String(err)
          )
        }
      }
    }

    if (this.db.runTransaction) this.db.runTransaction(enqueueAll)
    else enqueueAll()

    for (const accountId of accountsToDrain) {
      await this.drainRemoteMutationOutbox(accountId)
    }
  }

  /**
   * Drains due pending mutations from SQLite `remote_mutation_outbox` for one or all accounts.
   * Serialized per account so IMAP UID updates and folder moves execute in strict FIFO order.
   */
  async drainRemoteMutationOutbox(
    accountId?: string
  ): Promise<{ processed: number; failed: number; deferred: number }> {
    const targetAccountIds = accountId
      ? [accountId]
      : this.db
          .listAccounts()
          .filter((a) => a.isEnabled && !a.isDemo)
          .map((a) => a.id)

    let totalProcessed = 0
    let totalFailed = 0
    let totalDeferred = 0

    for (const accId of targetAccountIds) {
      if (this.deletingAccounts.has(accId)) continue
      const account = this.db.getAccount(accId)
      if (!account || account.isDemo || !account.isEnabled) continue
      if (this.db.getDueRemoteMutations(accId, Date.now()).length === 0) continue

      const prevChain = this.accountMutationChains.get(accId) || Promise.resolve()
      let res = { processed: 0, failed: 0, deferred: 0 }
      // Mark pending synchronously before chaining so same-tick non-forced syncs wait for this drain
      this.pendingRemoteMutations.set(accId, (this.pendingRemoteMutations.get(accId) || 0) + 1)
      const runDrain = async (): Promise<void> => {
        try {
          res = await this.drainAccountMutationOutbox(accId)
        } finally {
          const nextCount = (this.pendingRemoteMutations.get(accId) || 1) - 1
          if (nextCount <= 0) this.pendingRemoteMutations.delete(accId)
          else this.pendingRemoteMutations.set(accId, nextCount)
        }
      }
      const nextChain = prevChain.then(runDrain, runDrain)
      this.accountMutationChains.set(accId, nextChain)
      await nextChain
      totalProcessed += res.processed
      totalFailed += res.failed
      totalDeferred += res.deferred
    }

    return { processed: totalProcessed, failed: totalFailed, deferred: totalDeferred }
  }

  /** Called when network connectivity returns so queued mutations and due scheduled sends flush promptly. */
  async handleNetworkReconnect(): Promise<void> {
    await this.drainRemoteMutationOutbox()
    await this.processScheduledEmails()
  }

  private async drainAccountMutationOutbox(
    accountId: string
  ): Promise<{ processed: number; failed: number; deferred: number }> {
    const account = this.db.getAccount(accountId)
    if (!account || account.isDemo || !account.isEnabled) {
      return { processed: 0, failed: 0, deferred: 0 }
    }

    const now = Date.now()
    const pending = this.db.listRemoteMutations
      ? this.db.listRemoteMutations({ accountIds: [accountId], status: 'pending' })
      : this.db.getDueRemoteMutations(accountId, now)
    if (pending.length === 0) return { processed: 0, failed: 0, deferred: 0 }

    // Honor active Gmail rate-limit lockout without dropping queued mutations
    if (this.isRateLimitBackoff(account) && account.syncBackoffUntil) {
      const due = pending.filter((item) => item.nextRetryAt <= now)
      for (const item of due) {
        this.db.updateRemoteMutation(item.id, {
          status: 'pending',
          nextRetryAt: Math.max(item.nextRetryAt, account.syncBackoffUntil),
          errorKind: 'rate_limit',
          lastError: account.syncError || `Gmail rate-limited — paused until ${formatRetryTime(account.syncBackoffUntil)}`
        })
      }
      return { processed: 0, failed: 0, deferred: due.length }
    }

    let processed = 0
    let failed = 0
    let deferred = 0
    let notified = false
    const blockedThreads = new Set<string>()

    const recordItemError = (
      item: RemoteMutationOutboxItem,
      err: unknown
    ): { stopDrain: boolean } => {
      const nextAttempt = item.attempts + 1
      const attemptNow = Date.now()
      const classified = classifyRemoteMutationError(err, account, nextAttempt, attemptNow)

      // If the message/thread is already gone on the server during a delete/trash, treat as completed
      if (classified.kind === 'not_found' && (item.action === 'delete' || item.action === 'trash')) {
        this.db.deleteRemoteMutation(item.id)
        processed++
        return { stopDrain: false }
      }

      if (classified.kind === 'rate_limit') {
        const retryAt = classified.retryAfterMs || attemptNow + computeOutboxBackoffMs(nextAttempt, true)
        if (account.provider === 'gmail') {
          const nextErrors = (account.syncConsecutiveErrors || 0) + 1
          this.db.updateAccountSyncState(account.id, 'error', classified.message, retryAt, nextErrors)
        }
        this.db.updateRemoteMutation(item.id, {
          status: 'pending',
          attempts: nextAttempt,
          nextRetryAt: retryAt,
          lastError: classified.message,
          errorKind: 'rate_limit',
          updatedAt: attemptNow
        })
        blockedThreads.add(item.threadId)
        deferred++
        notified = true
        return { stopDrain: true }
      }

      if (!classified.retryable || nextAttempt >= MAX_OUTBOX_ATTEMPTS) {
        this.db.updateRemoteMutation(item.id, {
          status: 'failed',
          attempts: nextAttempt,
          lastError: classified.message,
          errorKind: classified.kind,
          updatedAt: attemptNow
        })
        failed++
        notified = true
        return { stopDrain: classified.kind === 'auth' }
      }

      const retryAt = classified.retryAfterMs || attemptNow + computeOutboxBackoffMs(nextAttempt, false)
      this.db.updateRemoteMutation(item.id, {
        status: 'pending',
        attempts: nextAttempt,
        nextRetryAt: retryAt,
        lastError: classified.message,
        errorKind: classified.kind,
        updatedAt: attemptNow
      })
      blockedThreads.add(item.threadId)
      deferred++
      notified = true
      return { stopDrain: true }
    }

    const canCoalesceProvider = account.provider === 'microsoft' || account.provider === 'outlook-local'
    const reportOf = (item: RemoteMutationOutboxItem): ThreadMutationSnapshot['report'] => {
      try {
        return (JSON.parse(item.snapshotJson || 'null') as ThreadMutationSnapshot | null)?.report
      } catch {
        return undefined
      }
    }
    const coalesceKey = (item: RemoteMutationOutboxItem): string =>
      `${item.action}|${item.targetRole || ''}|${item.targetFolderName || ''}|${reportOf(item) || ''}`
    const MAX_COALESCE_BATCH = 100
    const MAX_IMAP_COALESCE_UIDS = 500
    const estimateItemUidCount = (item: RemoteMutationOutboxItem): number => {
      if (!item.snapshotJson) return 1
      try {
        const snap = JSON.parse(item.snapshotJson) as ThreadMutationSnapshot
        const n = snap.messageFolders?.length || snap.messageRemoteIds?.length || 1
        return Math.max(1, n)
      } catch {
        return 1
      }
    }
    const isImapConnectionError = (err: unknown): boolean => {
      const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err || '')
      return /\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|ESOCKETTIMEDOUT)\b|connection not available|socket timeout|network error|tls/i.test(
        msg
      )
    }

    for (let idx = 0; idx < pending.length; ) {
      const first = pending[idx]
      // Never execute a newer mutation for a thread while an older pending mutation for that thread is waiting to retry
      if (blockedThreads.has(first.threadId)) {
        deferred++
        idx++
        continue
      }
      if (first.nextRetryAt > now) {
        blockedThreads.add(first.threadId)
        deferred++
        idx++
        continue
      }

      if (account.provider === 'imap') {
        // Coalesce consecutive due IMAP rows with compatible (action, targetRole, targetFolderName)
        // and distinct threadIds (preserving strict per-thread FIFO order and blockedThreads),
        // bounded to MAX_IMAP_COALESCE_UIDS UIDs per fresh-connection batch.
        const key = coalesceKey(first)
        const group: RemoteMutationOutboxItem[] = [first]
        const groupThreads = new Set<string>([first.threadId])
        let estimatedUids = estimateItemUidCount(first)
        let nextIdx = idx + 1
        while (nextIdx < pending.length && group.length < MAX_IMAP_COALESCE_UIDS) {
          const cand = pending[nextIdx]
          if (coalesceKey(cand) !== key) break
          if (groupThreads.has(cand.threadId)) break
          if (blockedThreads.has(cand.threadId) || cand.nextRetryAt > now) break
          const candEst = estimateItemUidCount(cand)
          if (estimatedUids + candEst > MAX_IMAP_COALESCE_UIDS) break
          group.push(cand)
          groupThreads.add(cand.threadId)
          estimatedUids += candEst
          nextIdx++
        }
        idx = nextIdx

        const claimedItems: RemoteMutationOutboxItem[] = []
        for (const item of group) {
          const claimed = this.db.claimRemoteMutationForExecution
            ? this.db.claimRemoteMutationForExecution(item.id)
            : (this.db.updateRemoteMutation(item.id, { status: 'executing' }), true)
          if (claimed) claimedItems.push(item)
        }
        if (claimedItems.length === 0) continue

        // Single claimed item uses the standard per-item path directly.
        if (claimedItems.length === 1) {
          const single = claimedItems[0]
          try {
            await this.executeRemoteMutationItem(account, single)
            this.db.deleteRemoteMutation(single.id)
            processed++
          } catch (err) {
            if (recordItemError(single, err).stopDrain) break
          }
          continue
        }

        type ImapBatchEntry = {
          item: RemoteMutationOutboxItem
          uid: number
          messageIdHeader: string
          sender: string
          rowId?: string
        }
        const folderGroups = new Map<
          string,
          { role: Folder['role']; name?: string; entries: ImapBatchEntry[] }
        >()
        const itemOrder: RemoteMutationOutboxItem[] = []
        const unconfirmedItems = new Set<RemoteMutationOutboxItem>()
        const remainingChunksByItem = new Map<string, number>()

        for (const item of claimedItems) {
          const resolved = this.resolveImapOutboxEntries(item)
          if (resolved.length === 0) {
            this.db.deleteRemoteMutation(item.id)
            processed++
            continue
          }
          itemOrder.push(item)
          unconfirmedItems.add(item)
          for (const e of resolved) {
            const folderKey = `${e.folderRole}|${e.folderName || ''}`
            const g = folderGroups.get(folderKey) || { role: e.folderRole, name: e.folderName, entries: [] }
            g.entries.push({
              item,
              uid: e.uid,
              messageIdHeader: e.messageIdHeader,
              sender: e.sender,
              rowId: e.rowId
            })
            folderGroups.set(folderKey, g)
          }
        }
        if (itemOrder.length === 0) continue

        // Partition each folder group into <= MAX_IMAP_COALESCE_UIDS slices (and isolate uid === 0
        // entries so stale-UID map key 0 can never collide across items).
        const slices: Array<{ role: Folder['role']; name?: string; entries: ImapBatchEntry[] }> = []
        for (const g of folderGroups.values()) {
          const positiveEntries: ImapBatchEntry[] = []
          for (const e of g.entries) {
            if (e.uid > 0) {
              positiveEntries.push(e)
            } else {
              slices.push({ role: g.role, name: g.name, entries: [e] })
            }
          }
          for (let i = 0; i < positiveEntries.length; i += MAX_IMAP_COALESCE_UIDS) {
            slices.push({
              role: g.role,
              name: g.name,
              entries: positiveEntries.slice(i, i + MAX_IMAP_COALESCE_UIDS)
            })
          }
        }

        for (const s of slices) {
          const seenInSlice = new Set<string>()
          for (const e of s.entries) {
            if (!seenInSlice.has(e.item.id)) {
              seenInSlice.add(e.item.id)
              remainingChunksByItem.set(e.item.id, (remainingChunksByItem.get(e.item.id) || 0) + 1)
            }
          }
        }

        let batchError: unknown = null
        for (const s of slices) {
          try {
            const movedUidMap = await mutateImapMessages(account, this.secrets, {
              uids: s.entries.map((e) => e.uid),
              messageIdHeaders: s.entries.map((e) => e.messageIdHeader),
              senders: s.entries.map((e) => e.sender),
              sourceRole: s.role,
              sourceFolderName: s.name,
              action: first.action,
              targetRole: first.targetRole,
              targetFolderName: first.targetFolderName,
              db: this.db
            })
            const seenInSlice = new Set<RemoteMutationOutboxItem>()
            for (const e of s.entries) {
              const newUid = movedUidMap.get(e.uid)
              if (e.rowId && newUid) this.db.updateMessageRemoteId(e.rowId, String(newUid))
              seenInSlice.add(e.item)
            }
            for (const item of seenInSlice) {
              const rem = (remainingChunksByItem.get(item.id) || 1) - 1
              remainingChunksByItem.set(item.id, rem)
              if (rem <= 0 && unconfirmedItems.has(item)) {
                unconfirmedItems.delete(item)
                this.db.deleteRemoteMutation(item.id)
                processed++
              }
            }
          } catch (err) {
            batchError = err
            break
          }
        }

        if (batchError !== null) {
          const remaining = itemOrder.filter((item) => unconfirmedItems.has(item))
          const classified = classifyRemoteMutationError(batchError, account, 1, Date.now())
          const accountWideFailure =
            classified.kind === 'auth' ||
            classified.kind === 'rate_limit' ||
            isImapConnectionError(batchError)

          if (!accountWideFailure && remaining.length > 1) {
            // Fall back one-by-one for unconfirmed items so an edge-case error on one message/folder
            // never blocks healthy conversations in the batch.
            let stopDrain = false
            for (let rIdx = 0; rIdx < remaining.length; rIdx++) {
              const uItem = remaining[rIdx]
              try {
                await this.executeRemoteMutationItem(account, uItem)
                this.db.deleteRemoteMutation(uItem.id)
                processed++
              } catch (itemErr) {
                const itemClassified = classifyRemoteMutationError(itemErr, account, uItem.attempts + 1, Date.now())
                const res = recordItemError(uItem, itemErr)
                if (
                  res.stopDrain &&
                  (itemClassified.kind === 'auth' ||
                    itemClassified.kind === 'rate_limit' ||
                    isImapConnectionError(itemErr))
                ) {
                  for (let restIdx = rIdx + 1; restIdx < remaining.length; restIdx++) {
                    recordItemError(remaining[restIdx], itemErr)
                  }
                  stopDrain = true
                  break
                }
              }
            }
            if (stopDrain) break
          } else {
            let stopDrain = false
            for (const uItem of remaining) {
              if (recordItemError(uItem, batchError).stopDrain) stopDrain = true
            }
            if (stopDrain) break
          }
        }
        continue
      }

      if (account.provider === 'gmail') {
        const firstSub = this.buildGmailBatchSubRequest(account, first)
        if (firstSub) {
          const key = coalesceKey(first)
          const group: Array<{ item: RemoteMutationOutboxItem; req: GmailBatchThreadRequest }> = [
            { item: first, req: firstSub }
          ]
          const groupThreads = new Set<string>([first.threadId])
          let nextIdx = idx + 1
          while (nextIdx < pending.length && group.length < GMAIL_BATCH_MAX_REQUESTS) {
            const cand = pending[nextIdx]
            if (coalesceKey(cand) !== key) break
            if (groupThreads.has(cand.threadId)) break
            if (blockedThreads.has(cand.threadId) || cand.nextRetryAt > now) break
            const candSub = this.buildGmailBatchSubRequest(account, cand)
            if (!candSub) break
            group.push({ item: cand, req: candSub })
            groupThreads.add(cand.threadId)
            nextIdx++
          }

          if (group.length >= 2) {
            idx = nextIdx
            const claimedGroup: Array<{ item: RemoteMutationOutboxItem; req: GmailBatchThreadRequest }> = []
            for (const entry of group) {
              const claimed = this.db.claimRemoteMutationForExecution
                ? this.db.claimRemoteMutationForExecution(entry.item.id)
                : (this.db.updateRemoteMutation(entry.item.id, { status: 'executing' }), true)
              if (claimed) claimedGroup.push(entry)
            }
            if (claimedGroup.length === 0) continue

            if (claimedGroup.length === 1) {
              const single = claimedGroup[0].item
              try {
                await this.executeRemoteMutationItem(account, single)
                this.db.deleteRemoteMutation(single.id)
                processed++
              } catch (err) {
                if (recordItemError(single, err).stopDrain) break
              }
              continue
            }

            const settings = this.db.getSettings()
            const auth = getAuthorizedGoogleClient(
              account.id,
              settings,
              this.secrets
            )
            if (!auth) {
              const authErr = new Error('Gmail authorization expired. Please reconnect account.')
              for (const { item } of claimedGroup) recordItemError(item, authErr)
              break
            }

            let outcomes: Map<string, { ok: boolean; status?: number; error?: unknown }>
            try {
              outcomes = await executeGmailThreadBatch(
                account.id,
                auth,
                claimedGroup.map((g) => g.req)
              )
            } catch (err) {
              let stopDrain = false
              for (const { item } of claimedGroup) {
                if (recordItemError(item, err).stopDrain) stopDrain = true
              }
              if (stopDrain) break
              continue
            }

            let stopDrain = false
            const batchSucceededCount = claimedGroup.filter(({ item }) => outcomes.get(item.id)?.ok === true).length
            for (const { item } of claimedGroup) {
              const outcome = outcomes.get(item.id)
              if (outcome?.ok) {
                this.db.deleteRemoteMutation(item.id)
                processed++
                continue
              }
              const err =
                outcome?.error instanceof Error
                  ? outcome.error
                  : new Error(String(outcome?.error || 'Gmail batch sub-request did not complete.'))
              const classified = classifyRemoteMutationError(err, account, item.attempts + 1, Date.now())
              const res = recordItemError(item, err)
              if (
                res.stopDrain &&
                (classified.kind === 'rate_limit' ||
                  classified.kind === 'auth' ||
                  batchSucceededCount === 0)
              ) {
                stopDrain = true
              }
            }
            if (stopDrain) break
            continue
          }
        }
      }

      if (canCoalesceProvider) {
        // Coalesce consecutive due rows with identical (action, targetRole, targetFolderName) and distinct threadIds
        const key = coalesceKey(first)
        const group: RemoteMutationOutboxItem[] = [first]
        const groupThreads = new Set<string>([first.threadId])
        let nextIdx = idx + 1
        while (nextIdx < pending.length && group.length < MAX_COALESCE_BATCH) {
          const cand = pending[nextIdx]
          if (coalesceKey(cand) !== key) break
          if (groupThreads.has(cand.threadId)) break
          if (blockedThreads.has(cand.threadId) || cand.nextRetryAt > now) break
          group.push(cand)
          groupThreads.add(cand.threadId)
          nextIdx++
        }
        idx = nextIdx

        const claimedItems: RemoteMutationOutboxItem[] = []
        for (const item of group) {
          const claimed = this.db.claimRemoteMutationForExecution
            ? this.db.claimRemoteMutationForExecution(item.id)
            : (this.db.updateRemoteMutation(item.id, { status: 'executing' }), true)
          if (claimed) claimedItems.push(item)
        }
        if (claimedItems.length === 0) continue

        const activeItems: { item: RemoteMutationOutboxItem; remoteIds: string[] }[] = []
        const allRemoteIds: string[] = []
        const seenRemoteIds = new Set<string>()
        for (const item of claimedItems) {
          const remoteIds = this.resolveOutboxMessageRemoteIds(account, item)
          if (remoteIds.length === 0) {
            this.db.deleteRemoteMutation(item.id)
            processed++
            continue
          }
          activeItems.push({ item, remoteIds })
          for (const rid of remoteIds) {
            if (!seenRemoteIds.has(rid)) {
              seenRemoteIds.add(rid)
              allRemoteIds.push(rid)
            }
          }
        }
        if (activeItems.length === 0) continue

        let outcomes: Map<string, { ok: boolean; error?: unknown }> | undefined
        try {
          if (account.provider === 'microsoft') {
            outcomes = await mutateMicrosoftMessages(account, createGraphClient(account.id, this.secrets), this.db, {
              remoteIds: allRemoteIds,
              action: first.action,
              targetRole: first.targetRole,
              targetFolderName: first.targetFolderName,
              report: reportOf(first),
              allowPartialFailure: true
            })
          } else {
            outcomes = await mutateOutlookComMessages(account, {
              entryIds: allRemoteIds,
              action: first.action,
              targetRole: first.targetRole,
              targetFolderName: first.targetFolderName,
              allowPartialFailure: true
            })
          }
        } catch (err) {
          let stopDrain = false
          for (const { item } of activeItems) {
            if (recordItemError(item, err).stopDrain) stopDrain = true
          }
          if (stopDrain) break
          continue
        }

        let stopDrain = false
        const outcomeMap = outcomes instanceof Map ? outcomes : undefined
        const batchSucceededCount = activeItems.filter(({ remoteIds }) =>
          !remoteIds.some((rid) => outcomeMap?.get(rid)?.ok === false)
        ).length
        for (const { item, remoteIds } of activeItems) {
          const failedOutcome = remoteIds
            .map((rid) => outcomeMap?.get(rid))
            .find((o) => o && !o.ok)
          if (!failedOutcome) {
            this.db.deleteRemoteMutation(item.id)
            processed++
            continue
          }
          const err =
            failedOutcome.error instanceof Error
              ? failedOutcome.error
              : new Error(String(failedOutcome.error || 'Remote mutation failed.'))
          const classified = classifyRemoteMutationError(err, account, item.attempts + 1, Date.now())
          const res = recordItemError(item, err)
          if (
            res.stopDrain &&
            (classified.kind === 'rate_limit' ||
              classified.kind === 'auth' ||
              batchSucceededCount === 0)
          ) {
            stopDrain = true
          }
        }
        if (stopDrain) break
        continue
      }

      idx++
      try {
        // Atomically claim the row before executing; if a concurrent Undo/supersede already deleted
        // or updated this row while an earlier row in the same drain was running, skip it.
        const claimed = this.db.claimRemoteMutationForExecution
          ? this.db.claimRemoteMutationForExecution(first.id)
          : (this.db.updateRemoteMutation(first.id, { status: 'executing' }), true)
        if (!claimed) continue
        await this.executeRemoteMutationItem(account, first)
        this.db.deleteRemoteMutation(first.id)
        processed++
      } catch (err) {
        if (recordItemError(first, err).stopDrain) break
      }
    }

    if (notified) {
      this.onSyncUpdate()
    }
    return { processed, failed, deferred }
  }

  private resolveOutboxMessageRemoteIds(account: Account, item: RemoteMutationOutboxItem): string[] {
    if (item.threadId.startsWith('local-draft-')) return []
    let snap: ThreadMutationSnapshot | null = null
    if (item.snapshotJson) {
      try {
        snap = JSON.parse(item.snapshotJson) as ThreadMutationSnapshot
      } catch {
        snap = null
      }
    }
    const detail = snap
      ? null
      : this.db.getThreadMetadata
        ? this.db.getThreadMetadata(item.threadId, { includeDuplicates: true })
        : this.db.getThreadDetail(item.threadId, { includeDuplicates: true })
    const sourceRole = snap?.folderRole || detail?.folderRole || 'inbox'
    const sourceFolderName = snap?.folderName || detail?.folderName
    const { action, targetRole } = item
    const { messageRemoteIds, messageFolders } = mutationMessages(
      account.provider,
      action,
      targetRole,
      { folderRole: sourceRole, folderName: sourceFolderName },
      snap?.messageRemoteIds || detail?.messages.map((m) => m.remoteId) || [],
      snap?.messageFolders || detail?.messages || []
    )
    const sent = new Set(
      action === 'delete' && sourceRole === 'inbox'
        ? messageFolders.filter((m) => m.folderRole === 'sent').map((m) => m.remoteId)
        : []
    )
    return messageRemoteIds.filter((id) => Boolean(id) && !id.startsWith('local-draft-') && !sent.has(id))
  }

  private buildGmailBatchSubRequest(
    account: Account,
    item: RemoteMutationOutboxItem
  ): GmailBatchThreadRequest | null {
    if (item.threadId.startsWith('local-draft-')) return null
    const remoteThreadId = item.threadId.split('|')[1]
    if (!remoteThreadId) return null

    let snap: ThreadMutationSnapshot | null = null
    if (item.snapshotJson) {
      try {
        snap = JSON.parse(item.snapshotJson) as ThreadMutationSnapshot
      } catch {
        snap = null
      }
    }
    const { action, targetRole, targetFolderName } = item
    if (snap?.byMessage) return null

    if (action === 'archive' || (action === 'move' && targetRole === 'archive')) {
      return { id: item.id, kind: 'modify', remoteThreadId, addLabelIds: [], removeLabelIds: ['INBOX'] }
    }
    if (action === 'trash' || (action === 'move' && targetRole === 'trash')) {
      if (snap?.partial) return null
      return { id: item.id, kind: 'trash', remoteThreadId }
    }
    if (action === 'read') {
      return { id: item.id, kind: 'modify', remoteThreadId, addLabelIds: [], removeLabelIds: ['UNREAD'] }
    }
    if (action === 'unread') {
      return { id: item.id, kind: 'modify', remoteThreadId, addLabelIds: ['UNREAD'], removeLabelIds: [] }
    }
    if (action === 'star') {
      return { id: item.id, kind: 'modify', remoteThreadId, addLabelIds: ['STARRED'], removeLabelIds: [] }
    }
    if (action === 'unstar') {
      return { id: item.id, kind: 'modify', remoteThreadId, addLabelIds: [], removeLabelIds: ['STARRED'] }
    }
    if (action === 'move' && targetRole === 'inbox') {
      if (snap?.keepInTrash?.length) return null
      return { id: item.id, kind: 'modify', remoteThreadId, addLabelIds: ['INBOX'], removeLabelIds: ['TRASH', 'SPAM'] }
    }
    if (action === 'move' && targetRole === 'junk') {
      return { id: item.id, kind: 'modify', remoteThreadId, addLabelIds: ['SPAM'], removeLabelIds: ['INBOX'] }
    }
    if (action === 'move' && targetRole === 'custom' && targetFolderName) {
      if (snap?.keepInTrash?.length) return null
      const targetFolder = this.db.getFolderByName(account.id, targetFolderName)
      if (!targetFolder?.remoteId) return null
      const detail = snap
        ? null
        : this.db.getThreadMetadata
          ? this.db.getThreadMetadata(item.threadId, { includeDuplicates: true })
          : this.db.getThreadDetail(item.threadId, { includeDuplicates: true })
      const sourceRole = snap?.folderRole || detail?.folderRole || 'inbox'
      const sourceFolderName = snap?.folderName || detail?.folderName
      const removeIds = ['INBOX']
      if (
        sourceRole === 'custom' &&
        sourceFolderName &&
        sourceFolderName.toLowerCase() !== targetFolderName.toLowerCase()
      ) {
        const sourceFolder = this.db.getFolderByName(account.id, sourceFolderName)
        if (sourceFolder?.remoteId && sourceFolder.remoteId !== targetFolder.remoteId) {
          removeIds.push(sourceFolder.remoteId)
        }
      }
      return {
        id: item.id,
        kind: 'modify',
        remoteThreadId,
        addLabelIds: [targetFolder.remoteId],
        removeLabelIds: removeIds
      }
    }
    return null
  }

  private resolveImapOutboxEntries(item: RemoteMutationOutboxItem): Array<{
    uid: number
    messageIdHeader: string
    sender: string
    rowId?: string
    folderRole: Folder['role']
    folderName?: string
  }> {
    if (item.threadId.startsWith('local-draft-')) return []
    let snap: ThreadMutationSnapshot | null = null
    if (item.snapshotJson) {
      try {
        snap = JSON.parse(item.snapshotJson) as ThreadMutationSnapshot
      } catch {
        snap = null
      }
    }
    // Refresh each message row's own UID from SQLite in case a prior serialized move updated it. UIDs are
    // numbered per folder and a Message-ID can be shared by unrelated messages, so a row is matched only by
    // its id (or, for snapshots without one, by its own UID and Message-ID), never by Message-ID alone.
    const liveDetail = this.db.getThreadMetadata
      ? this.db.getThreadMetadata(item.threadId, { includeDuplicates: true })
      : this.db.getThreadDetail(item.threadId, { includeDuplicates: true })
    const sourceRole = snap?.folderRole || liveDetail?.folderRole || 'inbox'
    const sourceFolderName = snap?.folderName || liveDetail?.folderName
    const { action, targetRole } = item
    const { messageRemoteIds, messageFolders } = mutationMessages(
      'imap',
      action,
      targetRole,
      { folderRole: sourceRole, folderName: sourceFolderName },
      snap?.messageRemoteIds || liveDetail?.messages.map((m) => m.remoteId) || [],
      snap?.messageFolders || liveDetail?.messages || []
    )
    const liveMessages = liveDetail?.messages || []
    const rows: NonNullable<ThreadMutationSnapshot['messageFolders']> =
      messageFolders.length > 0
        ? messageFolders
        : messageRemoteIds.map((remoteId) => ({ remoteId, folderRole: sourceRole, folderName: sourceFolderName }))

    const entries: Array<{
      uid: number
      messageIdHeader: string
      sender: string
      rowId?: string
      folderRole: Folder['role']
      folderName?: string
    }> = []
    for (const mf of rows) {
      if (mf.remoteId.startsWith('local-draft-')) continue
      const live = liveMessages.find((m) =>
        mf.id
          ? m.id === mf.id
          : m.remoteId === mf.remoteId && (!mf.messageIdHeader || m.messageIdHeader === mf.messageIdHeader)
      )
      const uid = Number(live?.remoteId ?? mf.remoteId)
      const messageIdHeader = mf.messageIdHeader || live?.messageIdHeader || ''
      if ((!Number.isFinite(uid) || uid <= 0) && !messageIdHeader) continue
      // A delete with an Inbox source took over a move to Trash that never reached the server, so like that
      // move it leaves the Sent copies
      if (action === 'delete' && sourceRole === 'inbox' && mf.folderRole === 'sent') continue
      entries.push({
        uid: Number.isFinite(uid) && uid > 0 ? uid : 0,
        messageIdHeader,
        sender: mf.sender || live?.from?.email || '',
        rowId: live?.id,
        folderRole: mf.folderRole,
        folderName: mf.folderName
      })
    }
    return entries
  }

  private async executeRemoteMutationItem(account: Account, item: RemoteMutationOutboxItem): Promise<void> {
    if (item.threadId.startsWith('local-draft-')) return
    const settings = this.db.getSettings()
    let snap: ThreadMutationSnapshot | null = null
    if (item.snapshotJson) {
      try {
        snap = JSON.parse(item.snapshotJson) as ThreadMutationSnapshot
      } catch {
        snap = null
      }
    }
    const detail = snap
      ? null
      : this.db.getThreadMetadata
        ? this.db.getThreadMetadata(item.threadId, { includeDuplicates: true })
        : this.db.getThreadDetail(item.threadId, { includeDuplicates: true })
    const sourceRole = snap?.folderRole || detail?.folderRole || 'inbox'
    const sourceFolderName = snap?.folderName || detail?.folderName
    const { action, targetRole, targetFolderName } = item
    // Applied again here for a mutation queued by a version that did not have this rule
    const { messageRemoteIds, messageFolders } = mutationMessages(
      account.provider,
      action,
      targetRole,
      { folderRole: sourceRole, folderName: sourceFolderName },
      snap?.messageRemoteIds || detail?.messages.map((m) => m.remoteId) || [],
      snap?.messageFolders || detail?.messages || []
    )

    if (account.provider === 'gmail') {
      const auth = getAuthorizedGoogleClient(
        account.id,
        settings,
        this.secrets
      )
      if (!auth) throw new Error('Gmail authorization expired. Please reconnect account.')
      const remoteThreadId = item.threadId.split('|')[1]
      if (!remoteThreadId) throw new Error('Missing remote thread ID.')

      if (snap?.byMessage && action === 'move' && targetRole !== 'trash') {
        const label =
          targetRole === 'junk'
            ? 'SPAM'
            : targetRole === 'inbox'
              ? 'INBOX'
              : targetRole === 'custom' && targetFolderName
                ? this.db.getFolderByName(account.id, targetFolderName)?.remoteId
                : undefined
        await modifyGmailMessages(
          auth,
          messageRemoteIds.filter((id) => !id.startsWith('local-draft-')),
          label ? [label] : [],
          ['INBOX', 'SPAM'].filter((l) => l !== label),
          account.id
        )
      } else if (action === 'archive' || (action === 'move' && targetRole === 'archive')) {
        await modifyGmailThread(auth, remoteThreadId, [], ['INBOX'], account.id)
      } else if (action === 'delete') {
        // Named one by one: the server can hold more of the conversation than is stored here
        await trashGmailMessages(
          auth,
          messageRemoteIds.filter((id) => !id.startsWith('local-draft-')),
          account.id
        )
      } else if (action === 'trash' || (action === 'move' && targetRole === 'trash')) {
        if (snap?.partial) {
          await trashGmailMessages(
            auth,
            messageRemoteIds.filter((id) => !id.startsWith('local-draft-')),
            account.id
          )
        } else {
          await trashGmailThread(auth, remoteThreadId, account.id)
        }
      } else if (action === 'move' && targetRole === 'custom' && targetFolderName) {
        const targetFolder = this.db.getFolderByName(account.id, targetFolderName)
        if (!targetFolder?.remoteId) {
          throw new Error(`Target folder "${targetFolderName}" not found.`)
        }
        const removeIds = ['INBOX']
        if (
          sourceRole === 'custom' &&
          sourceFolderName &&
          sourceFolderName.toLowerCase() !== targetFolderName.toLowerCase()
        ) {
          const sourceFolder = this.db.getFolderByName(account.id, sourceFolderName)
          if (sourceFolder?.remoteId && sourceFolder.remoteId !== targetFolder.remoteId) {
            removeIds.push(sourceFolder.remoteId)
          }
        }
        await modifyGmailThread(auth, remoteThreadId, [targetFolder.remoteId], removeIds, account.id)
        if (snap?.keepInTrash?.length) await trashGmailMessages(auth, snap.keepInTrash, account.id)
      } else if (action === 'move' && targetRole === 'inbox') {
        await modifyGmailThread(auth, remoteThreadId, ['INBOX'], ['TRASH', 'SPAM'], account.id)
        if (snap?.keepInTrash?.length) await trashGmailMessages(auth, snap.keepInTrash, account.id)
      } else if (action === 'move' && targetRole === 'junk') {
        await modifyGmailThread(auth, remoteThreadId, ['SPAM'], ['INBOX'], account.id)
      } else if (action === 'read') {
        await modifyGmailThread(auth, remoteThreadId, [], ['UNREAD'], account.id)
      } else if (action === 'unread') {
        await modifyGmailThread(auth, remoteThreadId, ['UNREAD'], [], account.id)
      } else if (action === 'star') {
        await modifyGmailThread(auth, remoteThreadId, ['STARRED'], [], account.id)
      } else if (action === 'unstar') {
        await modifyGmailThread(auth, remoteThreadId, [], ['STARRED'], account.id)
      }
      return
    }

    // A delete with an Inbox source took over a move to Trash that never reached the server, so like that move
    // it leaves the Sent copies
    const sent = new Set(
      action === 'delete' && sourceRole === 'inbox' ? messageFolders.filter((m) => m.folderRole === 'sent').map((m) => m.remoteId) : []
    )

    if (account.provider === 'outlook-local') {
      const entryIds = messageRemoteIds.filter((id) => Boolean(id) && !id.startsWith('local-draft-') && !sent.has(id))
      if (entryIds.length === 0) return
      await mutateOutlookComMessages(account, {
        entryIds,
        action,
        targetRole,
        targetFolderName
      })
      return
    }

    if (account.provider === 'microsoft') {
      await mutateMicrosoftMessages(account, createGraphClient(account.id, this.secrets), this.db, {
        remoteIds: messageRemoteIds.filter((id) => !sent.has(id)),
        action,
        targetRole,
        targetFolderName,
        report: snap?.report
      })
      return
    }

    if (account.provider === 'imap') {
      // Group UIDs by their actual source IMAP folder so multi-folder threads (e.g. Inbox + Sent) move cleanly
      const groups = new Map<
        string,
        { role: Folder['role']; name?: string; uids: number[]; messageIdHeaders: string[]; senders: string[]; rowIds: (string | undefined)[] }
      >()
      for (const e of this.resolveImapOutboxEntries(item)) {
        const key = `${e.folderRole}|${e.folderName || ''}`
        const g = groups.get(key) || {
          role: e.folderRole,
          name: e.folderName,
          uids: [],
          messageIdHeaders: [],
          senders: [],
          rowIds: []
        }
        g.uids.push(e.uid)
        g.messageIdHeaders.push(e.messageIdHeader)
        g.senders.push(e.sender)
        g.rowIds.push(e.rowId)
        groups.set(key, g)
      }
      for (const g of groups.values()) {
        const movedUidMap = await mutateImapMessages(account, this.secrets, {
          uids: g.uids,
          messageIdHeaders: g.messageIdHeaders,
          senders: g.senders,
          sourceRole: g.role,
          sourceFolderName: g.name,
          action,
          targetRole,
          targetFolderName,
          db: this.db
        })
        for (const [i, rowId] of g.rowIds.entries()) {
          const newUid = movedUidMap.get(g.uids[i])
          if (rowId && newUid) this.db.updateMessageRemoteId(rowId, String(newUid))
        }
      }
    }
  }

  async processScheduledEmails(): Promise<void> {
    const now = Date.now()
    const due = new Map<string, ScheduledEmail[]>()
    for (const s of this.db.listScheduledEmails()) {
      if (s.status !== 'pending' || s.sendAt > now || (s.nextRetryAt ?? 0) > now) continue
      if (!this.sendingScheduled.has(s.accountId)) due.set(s.accountId, [...(due.get(s.accountId) ?? []), s])
    }
    // Each account on its own, so a mail server that keeps a send waiting holds up no other account
    await Promise.all([...due].map(([accountId, items]) => this.sendScheduledEmails(accountId, items)))
  }

  // Whether a scheduled message is on its way to the mail server, when it can no longer be cancelled
  isSendingScheduled(id: string): boolean {
    return [...this.sendingScheduled.values()].includes(id)
  }

  private async sendScheduledEmails(accountId: string, items: ScheduledEmail[]): Promise<void> {
    const isPending = (id: string): boolean => this.db.getScheduledEmail(id)?.status === 'pending'
    try {
      for (const item of items) {
        // It can have been cancelled while an earlier one was being sent
        if (!isPending(item.id)) continue
        this.sendingScheduled.set(accountId, item.id)
        const res = await this.sendEmail({
          accountId: item.accountId,
          to: item.to,
          cc: item.cc,
          bcc: item.bcc,
          subject: item.subject,
          bodyHtml: item.bodyHtml,
          bodyText: item.bodyText,
          threadId: item.replyToThreadId,
          replyToMessageId: item.replyToMessageId,
          attachments: item.attachments
        }, { confirm: true })
        if (res.ok) {
          this.db.updateScheduledStatus(item.id, 'sent')
          this.db.clearDraftAttachmentPaths(`scheduled:${item.id}`, item.accountId)
          if (typeof this.db.listSchedulingHoldsByDraftKey === 'function') {
            const scheduledHolds = this.db.listSchedulingHoldsByDraftKey(`scheduled:${item.id}`, item.accountId)
            if (scheduledHolds.length > 0 && typeof this.db.finalizeSchedulingHoldsOnSend === 'function') {
              this.db.finalizeSchedulingHoldsOnSend({
                batchIds: scheduledHolds.map((b) => b.id),
                accountId: item.accountId,
                threadId: item.replyToThreadId || null,
                subject: item.subject,
                recipients: [...item.to, ...(item.cc || [])],
                sentAt: Date.now()
              })
            }
          }
          this.onSyncUpdate()
        } else if (isPending(item.id)) {
          const attemptNow = Date.now()
          const nextAttempts = (item.attempts || 0) + 1
          const account = this.db.getAccount(item.accountId)
          const classified = classifyRemoteMutationError(
            new Error(res.error || 'Failed to send scheduled email'),
            account,
            nextAttempts,
            attemptNow
          )
          if (!res.maybeSent && classified.retryable && nextAttempts < MAX_SCHEDULED_ATTEMPTS) {
            const backoffIdx = Math.min(nextAttempts - 1, SCHEDULED_RETRY_BACKOFF_MS.length - 1)
            const retryAt = classified.retryAfterMs || attemptNow + SCHEDULED_RETRY_BACKOFF_MS[backoffIdx]
            this.db.updateScheduledRetry(item.id, nextAttempts, retryAt, classified.message)
          } else {
            this.db.updateScheduledStatus(item.id, 'failed', classified.message, nextAttempts)
          }
          this.onSyncUpdate()
        }
      }
    } finally {
      this.sendingScheduled.delete(accountId)
    }
  }

  // ---- Unified Cross-Provider Folder CRUD ----

  getFolderDeletePreview(folderId: string): FolderDeletePreview | null {
    return this.db.getFolderDeletePreview(folderId)
  }

  async createFolder(input: FolderCreateInput): Promise<FolderMutationResult> {
    const cleanName = (input.name || '').trim()
    if (!cleanName) return { ok: false, error: 'Folder name cannot be empty.' }
    const account = this.db.getAccount(input.accountId)
    if (!account) return { ok: false, error: 'Account not found.' }

    if (account.isDemo) {
      const fullPath = input.parentPath ? `${input.parentPath}/${cleanName}` : cleanName
      const folder: Folder = {
        id: `${account.id}|${fullPath}`,
        accountId: account.id,
        remoteId: fullPath,
        name: fullPath,
        path: fullPath,
        parentPath: input.parentPath ?? null,
        delimiter: '/',
        color: input.color ?? null,
        icon: input.icon ?? null,
        role: 'custom',
        unreadCount: 0,
        totalCount: 0,
        isSelectable: true,
        syncEnabled: true
      }
      this.db.upsertFolder(folder)
      this.onSyncUpdate(['folders'])
      return { ok: true, folder: this.db.getFolderById(folder.id) || folder }
    }

    this.pendingRemoteMutations.set(account.id, (this.pendingRemoteMutations.get(account.id) || 0) + 1)
    try {
      if (account.provider === 'gmail') {
        const settings = this.db.getSettings()
        const auth = getAuthorizedGoogleClient(
          account.id,
          settings,
          this.secrets
        )
        if (!auth) return { ok: false, error: 'Gmail authorization expired. Please reconnect account.' }
        const fullLabelName = input.parentPath ? `${input.parentPath}/${cleanName}` : cleanName
        const created = await createGmailLabel(auth, fullLabelName, input.color)
        const folder: Folder = {
          id: `${account.id}|${created.id}`,
          accountId: account.id,
          remoteId: created.id,
          name: created.name,
          path: created.name,
          parentPath: input.parentPath ?? null,
          delimiter: '/',
          color: input.color ?? created.color ?? null,
          icon: input.icon ?? null,
          role: 'custom',
          unreadCount: 0,
          totalCount: 0,
          isSelectable: true,
          syncEnabled: true
        }
        this.recordFolderMutation(account.id, created.id, 'create')
        this.db.upsertFolder(folder)
        if (input.color !== undefined || input.icon !== undefined) {
          this.db.updateFolderPrefs(folder.id, { color: input.color, icon: input.icon })
        }
        this.onSyncUpdate(['folders'])
        return { ok: true, folder: this.db.getFolderById(folder.id) || folder }
      } else if (account.provider === 'outlook-local') {
        const res = await createOutlookFolder(account, cleanName, input.parentPath)
        if (!res.ok || !res.path) {
          return { ok: false, error: res.error || 'Could not create Outlook folder.' }
        }
        const parentFolder = input.parentPath ? this.db.getFolderByName(account.id, input.parentPath) : null
        const displayName = parentFolder ? `${parentFolder.name}/${res.name || cleanName}` : res.name || cleanName
        const folder: Folder = {
          id: `${account.id}|${res.path}`,
          accountId: account.id,
          remoteId: res.path,
          name: displayName,
          path: res.path,
          parentPath: res.parentPath ?? null,
          delimiter: '\\',
          color: input.color ?? null,
          icon: input.icon ?? null,
          role: 'custom',
          unreadCount: 0,
          totalCount: 0,
          isSelectable: true,
          syncEnabled: true
        }
        this.recordFolderMutation(account.id, res.path, 'create')
        this.db.upsertFolder(folder)
        if (input.color !== undefined || input.icon !== undefined) {
          this.db.updateFolderPrefs(folder.id, { color: input.color, icon: input.icon })
        }
        this.onSyncUpdate(['folders'])
        return { ok: true, folder: this.db.getFolderById(folder.id) || folder }
      } else if (account.provider === 'microsoft') {
        const parentFolder = input.parentPath ? this.db.getFolderByName(account.id, input.parentPath) : null
        const remoteId = await createMicrosoftFolder(createGraphClient(account.id, this.secrets), cleanName, parentFolder?.remoteId)
        const path = parentFolder ? `${parentFolder.path}/${cleanName}` : cleanName
        const folder: Folder = {
          id: `${account.id}|${remoteId}`,
          accountId: account.id,
          remoteId,
          name: path,
          path,
          parentPath: parentFolder?.path ?? null,
          delimiter: '/',
          color: input.color ?? null,
          icon: input.icon ?? null,
          role: 'custom',
          unreadCount: 0,
          totalCount: 0,
          isSelectable: true,
          syncEnabled: true
        }
        this.recordFolderMutation(account.id, remoteId, 'create')
        this.db.upsertFolder(folder)
        this.onSyncUpdate(['folders'])
        return { ok: true, folder: this.db.getFolderById(folder.id) || folder }
      } else {
        // IMAP
        const parentFolder = input.parentPath ? this.db.getFolderByName(account.id, input.parentPath) : null
        const delim = parentFolder?.delimiter || '/'
        const segments = input.parentPath ? [...input.parentPath.split(delim).filter(Boolean), cleanName] : [cleanName]
        const created = await createImapFolder(account, this.secrets, segments)
        const folder: Folder = {
          id: `${account.id}|${created.path}`,
          accountId: account.id,
          remoteId: created.path,
          name: created.name,
          path: created.path,
          parentPath: created.parentPath,
          delimiter: created.delimiter,
          color: input.color ?? null,
          icon: input.icon ?? null,
          role: 'custom',
          unreadCount: 0,
          totalCount: 0,
          isSelectable: true,
          syncEnabled: true
        }
        this.recordFolderMutation(account.id, created.path, 'create')
        this.db.upsertFolder(folder)
        if (input.color !== undefined || input.icon !== undefined) {
          this.db.updateFolderPrefs(folder.id, { color: input.color, icon: input.icon })
        }
        this.onSyncUpdate(['folders'])
        return { ok: true, folder: this.db.getFolderById(folder.id) || folder }
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      const nextCount = (this.pendingRemoteMutations.get(account.id) || 1) - 1
      if (nextCount <= 0) this.pendingRemoteMutations.delete(account.id)
      else this.pendingRemoteMutations.set(account.id, nextCount)
    }
  }

  async renameFolder(input: FolderRenameInput): Promise<FolderMutationResult> {
    const cleanLeaf = (input.newName || '').trim()
    if (!cleanLeaf) return { ok: false, error: 'New folder name cannot be empty.' }
    const folder = this.db.getFolderById(input.folderId)
    if (!folder) return { ok: false, error: 'Folder not found.' }
    if (folder.role !== 'custom') return { ok: false, error: 'Cannot rename a system folder.' }
    const account = this.db.getAccount(folder.accountId)
    if (!account) return { ok: false, error: 'Account not found.' }

    const delim = folder.delimiter || '/'
    const descendants = this.db.findDescendantFolders(folder)

    if (account.isDemo) {
      const nextPath = folder.parentPath ? `${folder.parentPath}${delim}${cleanLeaf}` : cleanLeaf
      const updated = this.db.renameFolderCascade(folder.id, nextPath, nextPath, nextPath)
      this.onSyncUpdate(['folders'])
      return { ok: true, folder: updated || undefined }
    }

    this.pendingRemoteMutations.set(account.id, (this.pendingRemoteMutations.get(account.id) || 0) + 1)
    try {
      if (account.provider === 'gmail') {
        const settings = this.db.getSettings()
        const auth = getAuthorizedGoogleClient(
          account.id,
          settings,
          this.secrets
        )
        if (!auth) return { ok: false, error: 'Gmail authorization expired. Please reconnect account.' }
        const nextFullName = folder.parentPath ? `${folder.parentPath}/${cleanLeaf}` : cleanLeaf
        const res = await renameGmailLabel(auth, folder.remoteId, folder.path, nextFullName)
        const childRenames = res.childRenames.map((cr) => {
          const match = descendants.find((d) => d.remoteId === cr.remoteId)
          return {
            folderId: match ? match.id : `${account.id}|${cr.remoteId}`,
            newName: cr.newPath,
            newPath: cr.newPath,
            newRemoteId: cr.remoteId
          }
        })
        this.recordFolderMutation(account.id, folder.remoteId, 'create')
        const updated = this.db.renameFolderCascade(folder.id, res.name, res.name, folder.remoteId, childRenames)
        this.onSyncUpdate(['folders'])
        return { ok: true, folder: updated || undefined }
      } else if (account.provider === 'outlook-local') {
        const res = await renameOutlookFolder(account, folder.path, cleanLeaf)
        if (!res.ok || !res.path) {
          return { ok: false, error: res.error || 'Could not rename Outlook folder.' }
        }
        const oldNamePrefix = folder.name.includes('/') ? folder.name.slice(0, folder.name.lastIndexOf('/')) : ''
        const nextDisplayName = oldNamePrefix ? `${oldNamePrefix}/${res.name || cleanLeaf}` : res.name || cleanLeaf

        this.recordFolderMutation(account.id, folder.remoteId, 'rename-old')
        this.recordFolderMutation(account.id, res.path, 'create')
        for (const d of descendants) {
          this.recordFolderMutation(account.id, d.remoteId, 'rename-old')
        }

        const childRenames = (res.childRenames || [])
          .map((cr) => {
            const match = descendants.find((d) => d.path.toLowerCase() === cr.oldPath.toLowerCase())
            if (!match) return null
            this.recordFolderMutation(account.id, cr.newPath, 'create')
            const cNewName = match.name.toLowerCase().startsWith(`${folder.name.toLowerCase()}/`)
              ? `${nextDisplayName}${match.name.slice(folder.name.length)}`
              : match.name
            return {
              folderId: match.id,
              newName: cNewName,
              newPath: cr.newPath,
              newRemoteId: cr.newPath
            }
          })
          .filter((x): x is NonNullable<typeof x> => Boolean(x))

        const updated = this.db.renameFolderCascade(folder.id, nextDisplayName, res.path, res.path, childRenames)
        this.onSyncUpdate(['folders'])
        return { ok: true, folder: updated || undefined }
      } else if (account.provider === 'microsoft') {
        await renameMicrosoftFolder(createGraphClient(account.id, this.secrets), folder.remoteId, cleanLeaf)
        return this.renameMicrosoftFolderHere(folder, folder.parentPath ? `${folder.parentPath}/${cleanLeaf}` : cleanLeaf)
      } else {
        // IMAP
        const nextPath = folder.parentPath ? `${folder.parentPath}${delim}${cleanLeaf}` : cleanLeaf
        const res = await renameImapFolder(account, this.secrets, folder.path, nextPath)

        this.recordFolderMutation(account.id, folder.remoteId, 'rename-old')
        this.recordFolderMutation(account.id, res.newPath, 'create')
        for (const d of descendants) {
          this.recordFolderMutation(account.id, d.remoteId, 'rename-old')
        }

        const childRenames = res.childRenames
          .map((cr) => {
            const match = descendants.find((d) => d.path.toLowerCase() === cr.oldPath.toLowerCase())
            if (!match) return null
            this.recordFolderMutation(account.id, cr.newPath, 'create')
            const parts = cr.newPath.split(res.delimiter)
            return {
              folderId: match.id,
              newName: parts[parts.length - 1] || match.name,
              newPath: cr.newPath,
              newRemoteId: cr.newPath
            }
          })
          .filter((x): x is NonNullable<typeof x> => Boolean(x))

        const updated = this.db.renameFolderCascade(folder.id, cleanLeaf, res.newPath, res.newPath, childRenames)
        this.onSyncUpdate(['folders'])
        return { ok: true, folder: updated || undefined }
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      const nextCount = (this.pendingRemoteMutations.get(account.id) || 1) - 1
      if (nextCount <= 0) this.pendingRemoteMutations.delete(account.id)
      else this.pendingRemoteMutations.set(account.id, nextCount)
    }
  }

  /** A Microsoft folder keeps its id whatever it is called and wherever it is, and so do the folders in it. */
  private renameMicrosoftFolderHere(folder: Folder, path: string): FolderMutationResult {
    const inside = this.db.findDescendantFolders(folder).map((d) => {
      const next = `${path}${d.path.slice(folder.path.length)}`
      return { folderId: d.id, newName: next, newPath: next, newRemoteId: d.remoteId }
    })
    const updated = this.db.renameFolderCascade(folder.id, path, path, folder.remoteId, inside)
    this.onSyncUpdate(['folders'])
    return { ok: true, folder: updated || undefined }
  }

  reorderFolders(accountId: string, orderedFolderIds: string[]): { ok: boolean } {
    if (!accountId || !Array.isArray(orderedFolderIds) || orderedFolderIds.length === 0) {
      return { ok: false }
    }
    this.db.reorderFolders(accountId, orderedFolderIds)
    this.onSyncUpdate(['folders'])
    return { ok: true }
  }

  async moveFolder(input: FolderMoveInput): Promise<FolderMutationResult> {
    const folder = this.db.getFolderById(input.folderId)
    if (!folder) return { ok: false, error: 'Folder not found.' }
    if (folder.role !== 'custom') return { ok: false, error: 'Cannot move a system folder.' }
    const account = this.db.getAccount(folder.accountId)
    if (!account) return { ok: false, error: 'Account not found.' }

    const targetParent = input.targetParentFolderId
      ? this.db.getFolderById(input.targetParentFolderId)
      : null
    if (input.targetParentFolderId && !targetParent) {
      return { ok: false, error: 'Destination folder not found.' }
    }
    if (targetParent) {
      if (targetParent.accountId !== folder.accountId) {
        return { ok: false, error: 'Folders can only be moved within the same account.' }
      }
      if (targetParent.id === folder.id) {
        return { ok: false, error: 'Cannot move a folder into itself.' }
      }
    }

    const descendants = this.db.findDescendantFolders(folder)
    if (targetParent && descendants.some((d) => d.id === targetParent.id)) {
      return { ok: false, error: 'Cannot move a folder into one of its own subfolders.' }
    }

    const delim = folder.delimiter || '/'
    const leafParts = (folder.name || folder.path).split(delim).filter(Boolean)
    const leaf = leafParts[leafParts.length - 1] || folder.name

    // No-op if already under this exact parent
    const currentParentLower = (folder.parentPath || '').toLowerCase()
    const targetParentPathLower = (targetParent?.path || '').toLowerCase()
    if (targetParent && currentParentLower === targetParentPathLower) {
      return { ok: true, folder }
    }
    if (!targetParent && (!folder.parentPath || currentParentLower === 'inbox')) {
      return { ok: true, folder }
    }

    if (account.isDemo) {
      const nextPath = targetParent ? `${targetParent.path}${delim}${leaf}` : leaf
      const updated = this.db.renameFolderCascade(folder.id, nextPath, nextPath, nextPath)
      this.onSyncUpdate(['folders'])
      return { ok: true, folder: updated || undefined }
    }

    this.pendingRemoteMutations.set(account.id, (this.pendingRemoteMutations.get(account.id) || 0) + 1)
    try {
      if (account.provider === 'gmail') {
        const settings = this.db.getSettings()
        const auth = getAuthorizedGoogleClient(
          account.id,
          settings,
          this.secrets
        )
        if (!auth) return { ok: false, error: 'Gmail authorization expired. Please reconnect account.' }
        const nextFullName = targetParent ? `${targetParent.path}/${leaf}` : leaf
        const res = await renameGmailLabel(auth, folder.remoteId, folder.path, nextFullName)
        const childRenames = res.childRenames.map((cr) => {
          const match = descendants.find((d) => d.remoteId === cr.remoteId)
          return {
            folderId: match ? match.id : `${account.id}|${cr.remoteId}`,
            newName: cr.newPath,
            newPath: cr.newPath,
            newRemoteId: cr.remoteId
          }
        })
        this.recordFolderMutation(account.id, folder.remoteId, 'create')
        const updated = this.db.renameFolderCascade(folder.id, res.name, res.name, folder.remoteId, childRenames)
        this.onSyncUpdate(['folders'])
        return { ok: true, folder: updated || undefined }
      } else if (account.provider === 'outlook-local') {
        const res = await moveOutlookFolder(account, folder.path, targetParent ? targetParent.path : null)
        if (!res.ok || !res.path) {
          return { ok: false, error: res.error || 'Could not move Outlook folder.' }
        }
        const nextDisplayName = targetParent
          ? `${targetParent.name}/${res.name || leaf}`
          : res.name || leaf

        this.recordFolderMutation(account.id, folder.remoteId, 'rename-old')
        this.recordFolderMutation(account.id, res.path, 'create')
        for (const d of descendants) {
          this.recordFolderMutation(account.id, d.remoteId, 'rename-old')
        }

        const childRenames = (res.childRenames || [])
          .map((cr) => {
            const match = descendants.find((d) => d.path.toLowerCase() === cr.oldPath.toLowerCase())
            if (!match) return null
            this.recordFolderMutation(account.id, cr.newPath, 'create')
            const cNewName = match.name.toLowerCase().startsWith(`${folder.name.toLowerCase()}/`)
              ? `${nextDisplayName}${match.name.slice(folder.name.length)}`
              : match.name
            return {
              folderId: match.id,
              newName: cNewName,
              newPath: cr.newPath,
              newRemoteId: cr.newPath
            }
          })
          .filter((x): x is NonNullable<typeof x> => Boolean(x))

        const updated = this.db.renameFolderCascade(folder.id, nextDisplayName, res.path, res.path, childRenames)
        this.onSyncUpdate(['folders'])
        return { ok: true, folder: updated || undefined }
      } else if (account.provider === 'microsoft') {
        await moveMicrosoftFolder(createGraphClient(account.id, this.secrets), folder.remoteId, targetParent?.remoteId)
        return this.renameMicrosoftFolderHere(folder, targetParent ? `${targetParent.path}/${leaf}` : leaf)
      } else {
        // IMAP: preserve INBOX.<prefix> namespace if the server stores top-level folders under INBOX
        const usesInboxPrefix = folder.path.toLowerCase().startsWith(`inbox${delim.toLowerCase()}`)
        const nextPath = targetParent
          ? `${targetParent.path}${delim}${leaf}`
          : usesInboxPrefix
            ? `INBOX${delim}${leaf}`
            : leaf
        if (nextPath.toLowerCase() === folder.path.toLowerCase()) {
          return { ok: true, folder }
        }
        const res = await renameImapFolder(account, this.secrets, folder.path, nextPath)

        this.recordFolderMutation(account.id, folder.remoteId, 'rename-old')
        this.recordFolderMutation(account.id, res.newPath, 'create')
        for (const d of descendants) {
          this.recordFolderMutation(account.id, d.remoteId, 'rename-old')
        }

        const childRenames = res.childRenames
          .map((cr) => {
            const match = descendants.find((d) => d.path.toLowerCase() === cr.oldPath.toLowerCase())
            if (!match) return null
            this.recordFolderMutation(account.id, cr.newPath, 'create')
            const parts = cr.newPath.split(res.delimiter)
            return {
              folderId: match.id,
              newName: parts[parts.length - 1] || match.name,
              newPath: cr.newPath,
              newRemoteId: cr.newPath
            }
          })
          .filter((x): x is NonNullable<typeof x> => Boolean(x))

        const updated = this.db.renameFolderCascade(folder.id, leaf, res.newPath, res.newPath, childRenames)
        this.onSyncUpdate(['folders'])
        return { ok: true, folder: updated || undefined }
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      const nextCount = (this.pendingRemoteMutations.get(account.id) || 1) - 1
      if (nextCount <= 0) this.pendingRemoteMutations.delete(account.id)
      else this.pendingRemoteMutations.set(account.id, nextCount)
    }
  }

  async deleteFolder(input: FolderDeleteInput): Promise<FolderMutationResult> {
    const folder = this.db.getFolderById(input.folderId)
    if (!folder) return { ok: false, error: 'Folder not found.' }
    if (folder.role !== 'custom') return { ok: false, error: 'Cannot delete a system folder.' }
    const account = this.db.getAccount(folder.accountId)
    if (!account) return { ok: false, error: 'Account not found.' }

    const deleteChildren = input.deleteChildren !== false
    const strategy =
      input.strategy || (account.provider === 'gmail' ? 'remove-label' : 'move-messages')
    // The question the person answered says what happens to the mail, so a way that does something else here is refused
    if ((strategy === 'remove-label') !== (account.provider === 'gmail') && !account.isDemo) {
      return { ok: false, error: 'A folder of this account cannot be deleted that way.' }
    }
    const moveMessagesToRole =
      strategy === 'move-messages' ? input.moveMessagesToRole || 'archive' : undefined

    const descendants = deleteChildren ? this.db.findDescendantFolders(folder) : []
    // Arm 90s TTL guard before remote call so an in-flight sync cannot resurrect the folder
    this.recordFolderMutation(account.id, folder.remoteId, 'delete')
    for (const d of descendants) {
      this.recordFolderMutation(account.id, d.remoteId, 'delete')
    }

    if (account.isDemo) {
      const { disabledRuleNames } = this.db.deleteFolderCascade(folder.id, {
        strategy,
        moveMessagesToRole,
        deleteChildren
      })
      this.onSyncUpdate(['folders', 'threads', 'counts'])
      return { ok: true, disabledRuleNames }
    }

    this.pendingRemoteMutations.set(account.id, (this.pendingRemoteMutations.get(account.id) || 0) + 1)
    try {
      if (account.provider === 'gmail') {
        const settings = this.db.getSettings()
        const auth = getAuthorizedGoogleClient(
          account.id,
          settings,
          this.secrets
        )
        if (!auth) return { ok: false, error: 'Gmail authorization expired. Please reconnect account.' }
        await deleteGmailLabel(auth, folder.remoteId, {
          deleteChildren,
          oldPath: folder.path
        })
      } else if (account.provider === 'outlook-local') {
        const res = await deleteOutlookFolder(account, folder.path, { moveMessagesToRole, deleteChildren })
        if (!res.ok) return { ok: false, error: res.error || 'Could not delete Outlook folder.' }
      } else if (account.provider === 'microsoft') {
        await deleteMicrosoftFolder(account, createGraphClient(account.id, this.secrets), this.db, folder.remoteId, moveMessagesToRole ?? 'trash')
      } else {
        await deleteImapFolder(account, this.secrets, folder.path, {
          moveMessagesToRole,
          deleteChildren
        })
      }

      const { disabledRuleNames } = this.db.deleteFolderCascade(folder.id, {
        strategy,
        moveMessagesToRole,
        deleteChildren
      })
      this.onSyncUpdate(['folders', 'threads', 'counts'])
      return { ok: true, disabledRuleNames }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      const nextCount = (this.pendingRemoteMutations.get(account.id) || 1) - 1
      if (nextCount <= 0) this.pendingRemoteMutations.delete(account.id)
      else this.pendingRemoteMutations.set(account.id, nextCount)
    }
  }

  async updateFolderPrefs(input: FolderPrefsInput): Promise<FolderMutationResult> {
    const existing = this.db.getFolderById(input.folderId)
    if (!existing) return { ok: false, error: 'Folder not found.' }

    const { folderId, ...prefs } = input
    const updated = this.db.updateFolderPrefs(folderId, prefs)
    if (!updated) return { ok: false, error: 'Could not update folder preferences.' }

    // Best-effort sync color to Gmail when changing color on a custom Gmail label
    if (prefs.color !== undefined && existing.role === 'custom') {
      const account = this.db.getAccount(existing.accountId)
      if (account && !account.isDemo && account.provider === 'gmail' && !this.isRateLimitBackoff(account)) {
        try {
          const settings = this.db.getSettings()
          const auth = getAuthorizedGoogleClient(
            account.id,
            settings,
            this.secrets
          )
          if (auth) {
            await updateGmailLabelColor(auth, existing.remoteId, prefs.color)
          }
        } catch {
          // Local color pref is already saved; don't fail the user's pref edit on remote error
        }
      }
    }

    this.onSyncUpdate(['folders'])
    return { ok: true, folder: updated }
  }

  /**
   * Moves one or more threads from their source account(s) into a target account and folder.
   * Safe copy-then-trash order: every message in a thread must be imported into the destination
   * server before the source copy is moved to Trash, so no mail is ever lost on a partial failure.
   */
  async moveThreadsToAccount(
    threadIds: string[],
    targetAccountId: string,
    targetRole: Folder['role'],
    targetFolderName?: string
  ): Promise<{ ok: boolean; movedThreads: number; movedMessages: number; error?: string }> {
    if (!threadIds.length) return { ok: true, movedThreads: 0, movedMessages: 0 }

    const targetAccount = this.db.getAccount(targetAccountId)
    if (!targetAccount || !targetAccount.isEnabled) {
      return { ok: false, movedThreads: 0, movedMessages: 0, error: 'Destination account not found or disabled.' }
    }
    if (targetAccount.provider === 'outlook-local' || targetAccount.provider === 'microsoft') {
      const kind = targetAccount.provider === 'microsoft' ? 'a Microsoft account' : 'a Classic Outlook account'
      return {
        ok: false,
        movedThreads: 0,
        movedMessages: 0,
        error: `Moving emails into ${kind} is not supported yet. You can move emails from it into Gmail or IMAP accounts.`
      }
    }

    const settings = this.db.getSettings()
    const getGmailAuth = (accountId: string) => {
      return getAuthorizedGoogleClient(accountId, settings, this.secrets)
    }

    const destGmailAuth = targetAccount.provider === 'gmail' ? getGmailAuth(targetAccount.id) : null
    if (targetAccount.provider === 'gmail' && !targetAccount.isDemo && !destGmailAuth) {
      return {
        ok: false,
        movedThreads: 0,
        movedMessages: 0,
        error: `Destination Gmail account (${targetAccount.email}) is not authorized.`
      }
    }

    const destFolderRow =
      targetRole === 'custom' && targetFolderName
        ? this.db.getFolderByName(targetAccount.id, targetFolderName)
        : null

    let movedThreads = 0
    let movedMessages = 0
    let lastError: string | undefined

    for (const tid of threadIds) {
      // Every stored message is moved to Trash at the end, so every one is copied first, except the exact copy of another
      const fullDetail = this.db.getThreadDetail(tid, { includeDuplicates: true })
      if (!fullDetail || fullDetail.messages.length === 0) continue
      const detail = { ...fullDetail, messages: dedupeThreadMessages(fullDetail.messages, true) }

      const srcAccount = this.db.getAccount(detail.accountId)
      if (!srcAccount) continue

      const snapshot: ThreadMutationSnapshot = {
        threadId: fullDetail.id,
        accountId: fullDetail.accountId,
        folderRole: fullDetail.folderRole,
        folderName: fullDetail.folderName,
        // Going to another account, only what is copied is trashed: Gmail can hold more of the conversation
        partial: srcAccount.id !== targetAccount.id || undefined,
        messageRemoteIds: fullDetail.messages.map((m) => m.remoteId),
        messageFolders: fullDetail.messages.map((m) => ({
          id: m.id,
          remoteId: m.remoteId,
          messageIdHeader: m.messageIdHeader,
          folderRole: m.folderRole,
          folderName: m.folderName
        }))
      }

      // Same-account drop: delegate to the regular move path
      if (srcAccount.id === targetAccount.id) {
        this.db.moveThreads([tid], targetRole, targetFolderName)
        void this.syncThreadMutationToRemote([tid], 'move', targetRole, [snapshot], targetFolderName)
        movedThreads++
        movedMessages += detail.messages.length
        continue
      }

      if (srcAccount.isDemo || targetAccount.isDemo) {
        lastError = 'Cannot move emails between demo and live accounts.'
        continue
      }

      const bumpPending = (accId: string, delta: number) => {
        const next = (this.pendingRemoteMutations.get(accId) || 0) + delta
        if (next <= 0) this.pendingRemoteMutations.delete(accId)
        else this.pendingRemoteMutations.set(accId, next)
      }

      bumpPending(srcAccount.id, 1)
      bumpPending(targetAccount.id, 1)
      try {
        const orderedMessages = [...detail.messages].sort((a, b) => a.date - b.date)
        let gmailThreadId: string | undefined
        const srcGmailAuth = srcAccount.provider === 'gmail' ? getGmailAuth(srcAccount.id) : null
        if (srcAccount.provider === 'gmail' && !srcGmailAuth) {
          throw new Error(`Source Gmail account (${srcAccount.email}) is not authorized.`)
        }

        // Phase A: Export every message in the thread and import it into the destination server.
        for (const msg of orderedMessages) {
          let raw: Buffer | null = null
          let isRead = msg.isRead
          let isStarred = msg.isStarred
          let internalDate: Date | undefined = Number.isFinite(msg.date) ? new Date(msg.date) : undefined

          if (srcAccount.provider === 'imap') {
            const uid = Number(msg.remoteId)
            const fetched = await fetchImapRawMessage(srcAccount, this.secrets, {
              uid: Number.isFinite(uid) ? uid : 0,
              known: { messageId: msg.messageIdHeader, sender: msg.from.email, draft: msg.isDraft },
              folderRole: msg.folderRole,
              folderName: msg.folderName
            })
            if (fetched) {
              raw = fetched.raw
              isRead = fetched.isRead
              isStarred = fetched.isStarred
              internalDate = fetched.internalDate || internalDate
            } else if (msg.attachments.length === 0) {
              raw = await buildRfc822FromMessage(msg)
            } else {
              throw new Error(`Could not fetch raw message "${msg.subject || '(No Subject)'}" from ${srcAccount.email}.`)
            }
          } else if (srcAccount.provider === 'gmail' && srcGmailAuth) {
            const fetched = await fetchGmailRawMessage(srcGmailAuth, msg.remoteId)
            if (fetched) {
              raw = fetched.raw
              isRead = fetched.isRead
              isStarred = fetched.isStarred
              internalDate = fetched.internalDate || internalDate
            } else if (msg.attachments.length === 0) {
              raw = await buildRfc822FromMessage(msg)
            } else {
              throw new Error(`Could not fetch raw message "${msg.subject || '(No Subject)'}" from ${srcAccount.email}.`)
            }
          } else if (srcAccount.provider === 'microsoft') {
            raw = await fetchMicrosoftRawMessage(createGraphClient(srcAccount.id, this.secrets), msg.remoteId)
          } else if (srcAccount.provider === 'outlook-local') {
            const exportedAttachments: Rfc822AttachmentInput[] = []
            for (const att of msg.attachments) {
              const tempPath = join(tmpdir(), `everybox-move-${randomUUID()}.bin`)
              try {
                const saveRes = await saveOutlookComAttachment(msg.remoteId, att.filename, tempPath)
                if (!saveRes.ok) {
                  throw new Error(saveRes.error || `Failed to export attachment "${att.filename}" from Outlook.`)
                }
                exportedAttachments.push({
                  filename: att.filename,
                  content: readFileSync(tempPath),
                  contentType: att.mimeType,
                  cid: att.contentId,
                  isInline: att.isInline
                })
              } finally {
                try {
                  unlinkSync(tempPath)
                } catch {
                  // Already deleted or never created
                }
              }
            }
            raw = await buildRfc822FromMessage(msg, exportedAttachments)
          } else {
            raw = await buildRfc822FromMessage(msg)
          }

          if (!raw || raw.length === 0) {
            throw new Error(`Empty message body while exporting "${msg.subject || '(No Subject)'}".`)
          }
          if (!msg.senderVerified) raw = withoutAuthResults(raw)

          if (targetAccount.provider === 'gmail' && destGmailAuth) {
            const ins = await insertGmailRawMessage(destGmailAuth, {
              raw,
              targetRole,
              targetFolderName,
              targetLabelId: destFolderRow?.remoteId,
              isRead,
              isStarred,
              threadId: gmailThreadId
            })
            if (!ins.ok) {
              throw new Error(ins.error || `Failed to insert message into ${targetAccount.email}.`)
            }
            if (!gmailThreadId && ins.threadId) {
              gmailThreadId = ins.threadId
            }
          } else if (targetAccount.provider === 'imap') {
            const app = await appendImapRawMessage(targetAccount, this.secrets, {
              raw,
              targetRole,
              targetFolderName,
              isRead,
              isStarred,
              internalDate
            })
            if (!app.ok) {
              throw new Error(app.error || `Failed to append message to ${targetAccount.email}.`)
            }
          } else {
            throw new Error(`Destination provider "${targetAccount.provider}" is not supported for cross-account move.`)
          }
        }

        // Phase B: All messages succeeded on the destination server — now move the source thread to Trash.
        this.db.moveThreads([tid], 'trash', 'Trash')
        await this.syncThreadMutationToRemote([tid], 'trash', 'trash', [snapshot], 'Trash')
        movedThreads++
        movedMessages += orderedMessages.length
      } catch (err) {
        console.error('[EveryBox cross-account move error]', tid, err)
        lastError = err instanceof Error ? err.message : String(err)
      } finally {
        bumpPending(srcAccount.id, -1)
        bumpPending(targetAccount.id, -1)
      }
    }

    if (movedThreads > 0) {
      this.onSyncUpdate(['threads', 'counts'])
      try {
        if (targetRole === 'custom' && targetFolderName) {
          await this.syncFolder(targetFolderName, [targetAccount.id])
        } else if (targetRole === 'inbox') {
          await this.syncAccount(targetAccount.id, { inboxOnly: true })
        } else {
          await this.syncAccount(targetAccount.id)
        }
      } catch (err) {
        console.warn('[EveryBox post-move destination sync warning]', targetAccount.email, err)
      }
      this.onSyncUpdate(['threads', 'counts'])
    }

    return {
      ok: movedThreads > 0 && !lastError,
      movedThreads,
      movedMessages,
      error: lastError
    }
  }
}
