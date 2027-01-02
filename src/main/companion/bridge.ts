import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import { networkInterfaces, hostname } from 'os'
import { createHash, randomBytes, randomUUID } from 'crypto'
import { mkdir, open, readdir, rm, stat } from 'fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'path'
import type { GlassmailDB } from '../db/database'
import type { SecretStore } from '../security/secrets'
import type { SyncManager, ThreadMutationSnapshot } from '../mail/sync-manager'
import type { CalendarManager } from '../calendar/calendar-manager'
import type {
  Account,
  AssistantHistoryTurn,
  AssistantResponse,
  CalendarInvite,
  CalendarRsvpStatus,
  CalendarEvent,
  CreateCalendarEventPayload,
  DataUpdateTopic,
  Folder,
  ComposerAttachment,
  ImplicitCalendarEvent,
  ParsedSearchQuery,
  Reminder,
  SchedulingHoldBatch,
  Workspace,
  SendEmailPayload,
  ThreadSummary
} from '../../shared/types'
import { parseNaturalLanguageSearch } from '../ai/nl-search'
import { extractMeetingUrl, normalizeEventDescription } from '../calendar/calendar-utils'
import { resolveInlineCidImagesForThread } from '../mail/inline-cid'
import { getSenderRules, markSpam, saveSenderRules } from '../mail/spam'
import { parseSenderRules } from '../../../packages/shared/src/sender-rules'
import { stripHiddenCharacters } from '../../../packages/shared/src/classifier'
import { getInviteCardActions } from '../../../packages/shared/src/invite-actions'
import { isOpenDraft } from '../../../packages/shared/src/message-folder'
import { MAX_SCHEDULING_HOLD_SLOTS } from '../../../packages/shared/src/scheduling-holds'
import { parseSendEmailPayload } from '../security/ipc-input'
import { parseAutopilotRule } from '../security/guards'
import { threadUnsubscribeMessage } from '../db/unsubscribe'
import {
  COMPANION_CLOCK_SLACK_MS,
  COMPANION_MAX_KNOWN_MESSAGE_HASHES,
  COMPANION_MAX_KNOWN_MESSAGE_IDS,
  agreePairing,
  buildPairingLink,
  hashCompanionMessageId,
  newPairingKeys,
  openCompanionRequest,
  pairingCommitment,
  sealCompanionReply,
  sealPairingAnswer,
  type CompanionReply,
  type PairingKeys
} from '../../../packages/shared/src/companion'

export const COMPANION_DEFAULT_PORT = 47832

/** Native Node base64url encoder (unpadded RFC 4648) passed to `sealCompanionReply` on desktop to avoid JS char-concat stalls on large sync replies. */
export function encodeBase64UrlBuffer(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url')
}
const DESKTOP_SEAL_OPTIONS = { encodeBase64Url: encodeBase64UrlBuffer } as const
// Paired phones, each with its own id and key: JSON array of CompanionDevice in the secret store
const COMPANION_DEVICES_SECRET_KEY = 'companion:devices'
const COMPANION_ENABLED_KV = 'companion_bridge_enabled'
// Generated once; a phone remembers it so a different desktop cannot take over its accounts
const COMPANION_DESKTOP_ID_KV = 'companion_desktop_id'
// Persistent outbox for in-flight /mutate handoffs so a desktop crash mid-mutation replays on restart
const COMPANION_MUTATION_OUTBOX_KV = 'companion_mutation_outbox'
// Non-secret per-device lastSeenAt timestamps persisted in kv_settings (avoids DPAPI re-encryption on bursts)
const COMPANION_DEVICE_LAST_SEEN_KV = 'companion_device_last_seen'
const MAX_BODY_BYTES = 1_048_576 // 1 MiB
// Requests that do not open (wrong key, replayed, garbage) allowed per source address per minute.
// Failures never cancel the active pairing secret, so a stranger cannot stop a phone pairing.
const MAX_FAILED_PER_MINUTE = 10
// Per-device sliding-window rate limit for Companion Bridge AI routes (/assistant/ask, /autopilot/compile).
export const COMPANION_AI_RATE_LIMIT_MAX = 15
export const COMPANION_AI_RATE_LIMIT_WINDOW_MS = 60_000
// Per-device sliding-window rate limit for destructive Companion Bridge actions
// (/calendar/delete, /autopilot/delete, and /mutate with action === 'delete').
export const COMPANION_DESTRUCTIVE_RATE_LIMIT_MAX = 30
export const COMPANION_DESTRUCTIVE_RATE_LIMIT_WINDOW_MS = 60_000
// Files cross the bridge in pieces, because one request or reply stays under MAX_BODY_BYTES once sealed
export const COMPANION_FILE_CHUNK_BYTES = 256 * 1024
export const COMPANION_FILE_FETCH_MAX_CHUNK_BYTES = 1024 * 1024
export const COMPANION_FILE_MAX_BYTES = 25 * 1024 * 1024
const UPLOADS_PER_MESSAGE_MAX = 10
// A file a phone started sending but never used is removed after this long
const UPLOAD_STALE_MS = 2 * 86_400_000
// Files phones may leave waiting here at once, together
const UPLOADS_WAITING_MAX = 100
const UPLOADS_WAITING_MAX_BYTES = 500 * 1024 * 1024
// How long a request may take to arrive in full
const REQUEST_ARRIVAL_MS = 60_000
// Sizes are counted as they travel: one byte per ASCII character, six for any other. A reply is
// sealed in one step on the main thread, so what goes into it is bounded.
const REPLY_MAIL_MAX = 12 * 1024 * 1024
const REPLY_CALENDAR_MAX = 4 * 1024 * 1024
const REPLY_IMAGES_MAX = 32 * 1024 * 1024
const REPLY_BODY_MAX = 1024 * 1024
const REPLY_MESSAGE_MAX = 3 * 1024 * 1024
const BODY_CUT_NOTICE = '\n\n[This message is too long to show in full here. Open it on your computer.]'
const EVENT_CUT_NOTICE = '[The notes of this event are left out here. Open it on your computer.]'
// Stands for a picture stored inside a message: the phone asks for the pictures of a message that names one
const PICTURE_ON_REQUEST = 'cid:picture-on-request'
// How much HTML one reply may read to take the pictures out of it
const REPLY_HTML_READ_MAX = 100 * 1024 * 1024
// Replies in a row that may leave some mail for the next one while the phone takes in nothing new, before
// it is told it has it all
const MAX_PARTIAL_SYNCS = 12
const SCHEDULED_WAITING_MAX = 50
const SCHEDULED_TEXT_MAX = 100_000
const SEARCH_RESULT_LIMIT = 60
const SNIPPET_TITLE_MAX = 120
const SNIPPET_SHORTCUT_MAX = 40
const SNIPPET_BODY_MAX = 20_000
const SNIPPETS_MAX = 200
const TRUSTED_SENDERS_MAX = 500
const SYNC_DEFAULT_LIMIT = 120
const SYNC_MAX_LIMIT = 250
const SYNC_INBOX_ID_LIMIT = 500
const SYNC_EXTRA_FOLDER_LIMIT = 40
const SYNC_HYDRATE_BATCH_SIZE = 16
const SYNC_METADATA_CACHE_MAX_ENTRIES = 64
const SYNC_DEVICE_STATE_MAX_ENTRIES = 128
const SYNC_DEVICE_KNOWN_IDS_MAX = COMPANION_MAX_KNOWN_MESSAGE_HASHES
const SYNC_PAGE_SESSION_MAX_ENTRIES = 64
const SYNC_PAGE_SESSION_TTL_MS = 10 * 60_000
const SYNC_COMPLETED_FINAL_PAGE_MAX_ENTRIES = 32
const SYNC_COMPLETED_FINAL_PAGE_TTL_MS = 60_000
export const COMPANION_SYNC_DEFAULT_PAGE_BYTES = 1024 * 1024
const COMPANION_SYNC_MIN_PAGE_BYTES = 16 * 1024
const UPLOAD_SWEEP_INTERVAL_MS = 60_000
const UTC_DAY_MS = 86_400_000
const DEVICE_LAST_SEEN_PERSIST_INTERVAL_MS = 60_000
const SEEN_NONCES_PERSIST_DEBOUNCE_MS = 2_000
// Read-only routes debounce seen-nonce persistence for 2 s (flushed on stop()); all pairing and
// state-changing routes (/send, /mutate, /move, etc.) flush immediately to survive abrupt crashes.
const READ_ONLY_COMPANION_PATHS = new Set([
  '/accounts',
  '/sync',
  '/folders',
  '/folders/threads',
  '/attachment/fetch',
  '/contacts/search',
  '/scheduled/list',
  '/snippets/list',
  '/search',
  '/image-trust/list',
  '/sender-rules/list',
  '/thread/inline-images',
  '/workflow/state',
  '/reminders/list',
  '/workspaces/list',
  '/subscriptions/list',
  '/autopilot/list',
  '/invite/conflicts',
  '/assistant/ask',
  '/autopilot/compile'
])
const utcDayBucket = (nowMs: number): number => Math.floor(nowMs / UTC_DAY_MS)
const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const EXTRA_SYNC_FOLDERS: ReadonlyArray<'sent' | 'drafts' | 'archive' | 'trash' | 'junk'> = [
  'sent',
  'drafts',
  'archive',
  'trash',
  'junk'
]
const ALLOWED_MUTATE_ACTIONS = new Set([
  'read',
  'unread',
  'star',
  'unstar',
  'archive',
  'unarchive',
  'trash',
  'delete'
])
const LISTEN_RETRY_DELAYS_MS = [3_000, 6_000, 10_000, 15_000, 20_000]
// Where a paired phone may move a conversation. Sent and Drafts are filled by sending and saving only.
const ALLOWED_MOVE_ROLES = new Set<Folder['role']>(['inbox', 'archive', 'trash', 'junk', 'custom'])
const MOVE_MAX_THREADS = 100
const FOLDER_THREADS_DEFAULT_LIMIT = 60
const FOLDER_THREADS_MAX_LIMIT = 150
const FOLDER_NAME_MAX_LENGTH = 120
// A move into another account copies mail to a second server, which can outlast one request. The
// phone gets an answer after this long, and a repeat of the same request joins the running move.
const CROSS_ACCOUNT_MOVE_REPLY_MS = 8_000
const CROSS_ACCOUNT_MOVE_REMEMBER_MS = 60_000
const SEND_REMEMBER_MS = 60_000
const NO_REQUESTED_ACCOUNT =
  'None of the accounts you are showing is shared by EveryBox on your computer. Show another account or all accounts, then try again.'
// Sends that went out, by the id the phone gave them: a phone that never got the answer asks again, perhaps
// days later or after a restart, and gets the first answer instead of sending the mail twice
const COMPANION_SENT_KV = 'companion_sent_requests'
const SENT_REQUESTS_KEPT = 500

/** How much of a reply a text takes up once sealed. */
function wireSize(text: string): number {
  let size = text.length
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x7e) size += 5
  return size
}

/** The start of a text that is too long for a phone, with a note to read the rest on the computer. */
function cutBody(text: string): string {
  let size = 0
  let end = 0
  while (end < text.length && size < REPLY_BODY_MAX) size += text.charCodeAt(end++) > 0x7e ? 6 : 1
  return text.slice(0, end) + BODY_CUT_NOTICE
}

/** The paired phone that asked; `onAnswered` runs once it has been sent the answer, never when it hung up. */
interface CompanionCaller {
  deviceId: string
  onAnswered: (then: () => void) => void
}
const NO_CALLER: CompanionCaller = { deviceId: '', onAnswered: () => undefined }

type CrossAccountMoveResult = { ok: boolean; movedThreads: number; movedMessages: number; error?: string }

/** A folder name a phone may create or rename to: one line of visible text, or null. */
function cleanFolderName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const name = raw.trim()
  if (!name || name.length > FOLDER_NAME_MAX_LENGTH) return null
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return null
  }
  return name
}

function folderPayload(f: Folder): Record<string, unknown> {
  return {
    id: f.id,
    accountId: f.accountId,
    name: f.name,
    path: f.path,
    role: f.role,
    parentPath: f.parentPath ?? null,
    delimiter: f.delimiter || '/',
    unreadCount: f.unreadCount || 0,
    totalCount: f.totalCount || 0,
    color: f.color ?? null,
    icon: f.icon ?? null,
    isPinned: Boolean(f.isPinned),
    sortOrder: f.sortOrder ?? 0
  }
}

function parseKnownMessages(body: Record<string, unknown>): { knownIds: Set<string>; knownHashes: Set<string> } {
  const knownIds = new Set<string>(
    Array.isArray(body.knownMessageIds)
      ? body.knownMessageIds
          .slice(0, COMPANION_MAX_KNOWN_MESSAGE_IDS)
          .filter((v): v is string => typeof v === 'string' && v.length > 0)
      : []
  )
  const knownHashes = new Set<string>()
  if (typeof body.knownMessageHashes === 'string' && body.knownMessageHashes.length >= 16) {
    const maxLen = Math.min(body.knownMessageHashes.length, COMPANION_MAX_KNOWN_MESSAGE_HASHES * 16)
    for (let idx = 0; idx + 16 <= maxLen; idx += 16) {
      knownHashes.add(body.knownMessageHashes.slice(idx, idx + 16))
    }
  } else if (Array.isArray(body.knownMessageHashes)) {
    for (const h of body.knownMessageHashes.slice(0, COMPANION_MAX_KNOWN_MESSAGE_HASHES)) {
      if (typeof h === 'string' && h.length === 16) knownHashes.add(h)
    }
  }
  return { knownIds, knownHashes }
}

const INVITE_DESCRIPTION_MAX = 2000
const INVITE_ATTENDEES_MAX = 50

/**
 * An invite as a phone needs it: what the card shows and which actions this account can carry
 * out. The raw calendar file stays on the desktop, which sends it when an invite is forwarded.
 */
function invitePayload(invite: CalendarInvite, account: Account | null | undefined): Record<string, unknown> {
  const actions = getInviteCardActions({ invite, account })
  const { cancelled, isOrganizer } = actions
  return {
    uid: invite.uid,
    summary: invite.summary,
    description: (invite.description || '').slice(0, INVITE_DESCRIPTION_MAX),
    location: invite.location || '',
    meetingUrl: invite.meetingUrl,
    startIso: invite.startIso,
    endIso: invite.endIso,
    allDay: Boolean(invite.allDay),
    organizerEmail: invite.organizerEmail,
    organizerName: invite.organizerName,
    attendees: (invite.attendees || []).slice(0, INVITE_ATTENDEES_MAX).map((a) => ({
      name: a.name,
      email: a.email,
      status: a.status
    })),
    attendeeCount: (invite.attendees || []).length,
    method: invite.method,
    // The phone reads a removed attendee as a cancellation, and an answer found on the calendar as the status
    status: cancelled ? 'CANCELLED' : actions.answer || invite.status,
    calendarEventId: invite.calendarEventId,
    calendarMismatch: Boolean(invite.calendarMismatch),
    canRsvp: actions.canRsvp,
    canRemoveCancelled: actions.canRemove,
    canProposeNewTime: !cancelled && !isOrganizer,
    canForward: !cancelled && Boolean(invite.rawIcs)
  }
}

function implicitEventPayload(ev: ImplicitCalendarEvent): Record<string, unknown> {
  return {
    title: ev.title,
    startIso: ev.startIso,
    endIso: ev.endIso,
    location: ev.location,
    confidence: ev.confidence,
    addedEventId: ev.addedEventId
  }
}

interface HydratedCompanionThread {
  id: string
  subject: string
  snippet: string
  latestFrom: { name?: string; email: string }
  lastMessageAt: number
  messageCount: number
  isRead: boolean
  isStarred: boolean
  isReplied: boolean
  hasAttachments: boolean
  category: string
  folderRole: string
  folderName?: string
  labels: string[]
  signInCode?: string
  scamWarning?: string
  trackersBlocked: number
  listUnsubscribe?: string
  /** A meeting the desktop's AI found in the conversation's text, when it has one */
  implicitEvent?: Record<string, unknown>
  messages: Array<{
    id: string
    remoteId: string
    messageId?: string
    messageIdHeader: string
    fromName: string
    fromEmail: string
    to: Array<{ name: string; email: string }>
    cc: Array<{ name: string; email: string }>
    bcc: Array<{ name: string; email: string }>
    subject: string
    snippet: string
    bodyText: string
    bodyHtml: string
    bodyOmitted: boolean
    sentAt: number
    folderRole: string
    folderName?: string
    labels: string[]
    isRead: boolean
    isStarred: boolean
    isSelf: boolean
    senderVerified?: boolean
    listUnsubscribe?: string
    calendarInvite?: Record<string, unknown>
    attachments: Array<{
      id: string
      filename: string
      mimeType: string
      contentType: string
      size: number
    }>
  }>
}

/**
 * Deterministic SHA-256 hash covering every wire field sent for one conversation (thread + every
 * message's metadata, flags, labels, invites, attachments, and body-delivery state) so incremental
 * sync never omits a conversation whose observable wire payload changed.
 */
function hashHydratedThread(
  thread: HydratedCompanionThread,
  effectiveKnownIds: ReadonlySet<string>
): string {
  const canonical = {
    id: thread.id,
    subject: thread.subject,
    snippet: thread.snippet,
    latestFrom: thread.latestFrom,
    lastMessageAt: thread.lastMessageAt,
    messageCount: thread.messageCount,
    isRead: thread.isRead,
    isStarred: thread.isStarred,
    isReplied: thread.isReplied,
    hasAttachments: thread.hasAttachments,
    category: thread.category,
    folderRole: thread.folderRole,
    folderName: thread.folderName ?? null,
    labels: thread.labels,
    signInCode: thread.signInCode ?? null,
    scamWarning: thread.scamWarning ?? null,
    trackersBlocked: thread.trackersBlocked,
    listUnsubscribe: thread.listUnsubscribe ?? null,
    implicitEvent: thread.implicitEvent ?? null,
    messages: thread.messages.map((m) => ({
      id: m.id,
      remoteId: m.remoteId,
      messageId: m.messageId ?? null,
      messageIdHeader: m.messageIdHeader,
      fromName: m.fromName,
      fromEmail: m.fromEmail,
      to: m.to,
      cc: m.cc,
      bcc: m.bcc,
      subject: m.subject,
      snippet: m.snippet,
      sentAt: m.sentAt,
      folderRole: m.folderRole,
      folderName: m.folderName ?? null,
      labels: m.labels,
      isRead: m.isRead,
      isStarred: m.isStarred,
      isSelf: m.isSelf,
      senderVerified: m.senderVerified,
      listUnsubscribe: m.listUnsubscribe ?? null,
      calendarInvite: m.calendarInvite ?? null,
      attachments: m.attachments,
      bodyDelivered: !m.bodyOmitted || effectiveKnownIds.has(m.id)
    }))
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

interface DeviceSyncState {
  token: string
  includeFolders: boolean
  limit: number
  threadHashes: Map<string, string>
  knownMessageIds: Set<string>
  updatedAt: number
}

interface SyncPageSession {
  id: string
  deviceKey: string
  accountId: string
  includeFolders: boolean
  limit: number
  mailSyncToken: string
  /** Last page sequence confirmed committed by the client */
  pageSeq: number
  deliveredThreadHashes: Map<string, string>
  knownMessageIds: Set<string>
  /** Last page handed out, committed into delivered/known only when the client advances to pendingPageSeq */
  pendingPageSeq: number
  pendingEnd: number
  pendingThreadHashes: Map<string, string>
  pendingKnownMessageIds: Set<string>
  foldersSent: boolean
  incremental: boolean
  updatedAt: number
}

function parseSyncPageCursor(cursor: string): { sessionId: string; index: number; pageSeq: number } | null {
  const parts = cursor.split(':')
  if (parts.length !== 2 && parts.length !== 3) return null
  const sessionId = parts[0]
  const index = Number(parts[1])
  const pageSeq = parts.length === 3 ? Number(parts[2]) : 0
  if (
    !sessionId ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    !Number.isSafeInteger(pageSeq) ||
    pageSeq < 0
  ) {
    return null
  }
  return { sessionId, index, pageSeq }
}

function formatListUnsubscribe(url?: string, mailto?: string): string | undefined {
  const parts: string[] = []
  if (url) parts.push(`<${url}>`)
  if (mailto) parts.push(`<${mailto}>`)
  return parts.length > 0 ? parts.join(', ') : undefined
}

function normalizeAddrList(list?: Array<{ name?: string; email?: string }>): Array<{ name: string; email: string }> {
  return (list || []).map((addr) => ({
    name: addr.name || '',
    email: addr.email || ''
  }))
}

function cleanHeaderValue(value?: string | null): string | undefined {
  if (!value) return undefined
  const cleaned = value.replace(/[\r\n]+/g, ' ').trim()
  return cleaned || undefined
}

interface CompanionDevice {
  id: string
  key: string
  // Random id the phone keeps across pairings, so re-pairing the same phone replaces its entry
  phoneId: string
  deviceName?: string
  pairedAt: number
  lastSeenAt?: number
}

export interface CompanionPairedDeviceSummary {
  id: string
  deviceName: string
  pairedAt: number
  lastSeenAt: number | null
}

interface PendingCompanionMutation {
  id: string
  threadId: string
  action: 'read' | 'unread' | 'star' | 'unstar' | 'move' | 'delete'
  targetRole?: Folder['role']
  targetFolderName?: string
  snapshots?: ThreadMutationSnapshot[]
  createdAt: number
}

interface SyncMetadataCacheEntry {
  accountId: string
  includeFolders: boolean
  limit: number
  mailRevision: number
  dbMailVersion: number
  mailSyncToken: string
  inboxThreadIds: string[]
  inboxTruncated: boolean
  folderList: Array<ReturnType<typeof folderPayload>>
  nextSnoozeExpiryAt: number | null
  calendarDayBucket: number | null
  calendarRevision: number | null
  calendarFingerprint?: string
}

// True when a request names this computer the way a phone app does: by IP address, by
// `localhost`, or by this computer's own name. A web page that has been pointed at this port
// through a look-alike domain name (DNS rebinding) arrives under that other name and is refused.
export function isDirectBridgeHost(hostHeader: string | undefined, computerName: string): boolean {
  const host = (hostHeader || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
  const name = computerName.toLowerCase()
  return (
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) ||
    host.includes(':') ||
    host === 'localhost' ||
    (name !== '' && (host === name || host === `${name}.local`))
  )
}

export interface CompanionBridgeAddress {
  url: string
  label: string
  kind: 'lan' | 'vpn'
  interfaceName: string
}

export interface CompanionBridgeStatus {
  enabled: boolean
  running: boolean
  port: number
  hostName: string
  urls: string[]
  addresses: CompanionBridgeAddress[]
  hasPairedToken: boolean
  devices: CompanionPairedDeviceSummary[]
  pairingLink: string | null
  pairingExpiresAt: number | null
  bindError: string | null
  bindErrorCode: string | null
  bindRetrying: boolean
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  res.end(payload)
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf-8')
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        reject(new Error('Invalid JSON payload'))
      }
    })
    req.on('error', reject)
  })
}

const VIRTUAL_IFACE_RE =
  /vethernet|default switch|hyper-v|wsl|docker|vmware|vmnet|virtualbox|vbox|bluetooth|npcap|loopback|isatap|teredo|virbr|^br-/i
const VPN_IFACE_RE = /tailscale|wireguard|zerotier|^wg\d*|^tun\d*|^tap\d*|nordlynx|mullvad|openvpn|vpn/i

function isTailscaleCgnat(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127
}

export function classifyReachableAddresses(
  ifaces: ReturnType<typeof networkInterfaces>,
  port: number
): CompanionBridgeAddress[] {
  const seen = new Set<string>()
  const lan: CompanionBridgeAddress[] = []
  const vpn: CompanionBridgeAddress[] = []

  for (const [ifaceName, entries] of Object.entries(ifaces)) {
    if (VIRTUAL_IFACE_RE.test(ifaceName)) continue
    for (const info of entries || []) {
      if (info.family !== 'IPv4' || info.internal) continue
      if (info.address.startsWith('169.254.') || info.address.startsWith('127.')) continue
      if (seen.has(info.address)) continue
      seen.add(info.address)

      const url = `http://${info.address}:${port}`
      if (isTailscaleCgnat(info.address) || VPN_IFACE_RE.test(ifaceName)) {
        vpn.push({
          url,
          label: 'VPN (works away from home)',
          kind: 'vpn',
          interfaceName: ifaceName
        })
      } else {
        lan.push({
          url,
          label: 'Wi-Fi / Local Network',
          kind: 'lan',
          interfaceName: ifaceName
        })
      }
    }
  }

  // LAN first (fast direct home/office Wi-Fi for every user), VPN second (automatic away-from-home fallback)
  return [...lan, ...vpn]
}

function listReachableAddresses(port: number): CompanionBridgeAddress[] {
  return classifyReachableAddresses(networkInterfaces(), port)
}

function listReachableUrls(port: number): string[] {
  return listReachableAddresses(port).map((a) => a.url)
}

/** What the desktop app lends the bridge so a phone can read and send files. */
export interface CompanionFileAccess {
  /** Brings a received attachment onto this computer and says where it is. */
  resolveAttachment(input: {
    accountId: string
    filename: string
    mimeType?: string
    remoteMessageId?: string
    remoteAttachmentId?: string
    folderRole?: Folder['role']
    folderName?: string
  }): Promise<{ ok: true; filePath: string; safeName: string } | { ok: false; error: string }>
  /** Folder that keeps the files a phone is sending until their message has gone. */
  uploadDir: string
}

/** Where a conversation is filed. */
interface FiledThread {
  accountId: string
  folderRole?: string
  folderName?: string
  labels?: string[]
}

/** What the desktop app lends the bridge so a phone can use its private AI and its rules. */
export interface CompanionAssistantAccess {
  /** Asks the Inbox Assistant, limited to the accounts given. */
  ask(
    question: string,
    accountIds: string[],
    about: { subject: string; text: string } | undefined,
    history: AssistantHistoryTurn[] | undefined,
    /** Every account shared with phones, and which of their conversations are not */
    phone: { accountIds: string[]; isWithheld: (thread: FiledThread) => boolean }
  ): Promise<AssistantResponse>
  /** Turns a plain-language instruction into a rule a person can review before saving. */
  compileRule(prompt: string): Promise<{ rule: unknown; usedAI: boolean }>
  /** Told when a rule was saved, so mail it already looked at is looked at again. */
  ruleSaved(ruleId: string): void
}

/** The furthest ahead a phone may snooze a conversation or set a reminder. */
export const COMPANION_MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000

/** A time a phone asked for, when it is a real moment in the coming year; otherwise null. */
export function cleanFutureTime(value: unknown, now: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value <= now || value > now + COMPANION_MAX_AHEAD_MS) return null
  return Math.floor(value)
}

/** The turns of an assistant conversation a phone sent back, trimmed to what the assistant reads. */
export function cleanAssistantHistory(raw: unknown): AssistantHistoryTurn[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const ids = (value: unknown): string[] | undefined =>
    Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string').slice(0, 20) : undefined
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .slice(-6)
    .map((item) => ({
      question: typeof item.question === 'string' ? item.question.slice(0, 400) : '',
      answer: typeof item.answer === 'string' ? item.answer.slice(0, 600) : '',
      referencedThreadIds: ids(item.referencedThreadIds),
      referencedEventIds: ids(item.referencedEventIds)
    }))
}

// An upload id is made by the phone; it becomes a file name here, so only plain characters pass
function cleanUploadId(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : ''
}

function cleanUploadDeviceScope(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  const safe = trimmed.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'device'
  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 12)
  return `dev-${safe}-${hash}`
}

/** Canonical on-disk storage name for a device-scoped companion attachment upload. */
export function companionUploadStorageName(deviceId: string, uploadId: string): string {
  const scope = cleanUploadDeviceScope(deviceId)
  const cleanId = cleanUploadId(uploadId)
  if (!scope || !cleanId) return ''
  return `${scope}__${cleanId}`
}

function isManagedUploadFilename(name: string): boolean {
  if (cleanUploadId(name)) return true
  const sepIdx = name.indexOf('__')
  if (sepIdx <= 0) return false
  const scope = name.slice(0, sepIdx)
  const uploadId = name.slice(sepIdx + 2)
  return /^dev-[A-Za-z0-9_-]{1,32}-[0-9a-f]{12}$/.test(scope) && Boolean(cleanUploadId(uploadId))
}

function isPathInsideDir(filePath: string, dirPath: string): boolean {
  const rel = relative(dirPath, filePath)
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function cleanUploadFilename(value: unknown): string {
  const raw = typeof value === 'string' ? value : ''
  const name = raw
    .replace(/[\\/:*?"<>|\0-\x1f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 180)
  return name || 'attachment'
}

/** One sender a person trusts to load pictures from: an address, or a whole domain. */
export function cleanTrustedSender(value: unknown): string {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (v.length > 254) return ''
  if (/^[^\s@<>,;"']+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v)) return v
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v)) return v
  return ''
}

function searchDate(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/** The filters a phone's search chips send, laid over what was typed in the search box. */
export function applySearchFilters(parsed: ParsedSearchQuery, raw: unknown): ParsedSearchQuery {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return parsed
  const f = raw as Record<string, unknown>
  const next: ParsedSearchQuery = { ...parsed, pills: [...parsed.pills] }
  const textOf = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')
  const from = textOf(f.from, 254)
  if (from) next.from = from
  const folder = textOf(f.folder, 120)
  if (folder) next.folder = folder
  if (f.hasAttachment === true) next.hasAttachment = true
  if (f.isUnread === true) next.isUnread = true
  const after = searchDate(f.after)
  if (after !== undefined) next.afterDate = after
  const before = searchDate(f.before)
  if (before !== undefined) next.beforeDate = before
  return next
}

// How long the person has to compare the codes; the phone waits a little longer (PAIRING_WAIT_MS there)
const PAIRING_ANSWER_MS = 2 * 60_000

/** Resolves to true only when the person says the phone shows the same code. `signal` takes the question back. */
export type ConfirmPairing = (opts: { deviceName: string; code: string; signal: AbortSignal }) => Promise<boolean>

interface PendingPairing {
  secret: string
  keys: PairingKeys
  commitment: string
  phoneId: string
  deviceName: string
  revealBy: number
  asked: boolean
  ended: AbortController
}

export class CompanionBridge {
  private server: Server | null = null
  private port = COMPANION_DEFAULT_PORT
  private listenRetryTimer: ReturnType<typeof setTimeout> | null = null
  private listenRetryAttempt = 0
  private bindError: string | null = null
  private bindErrorCode: string | null = null
  private bindRetrying = false
  // Shown only inside the pairing QR code / link; never sent over the network
  private pairingSecret: string | null = null
  private pairingExpiresAt: number | null = null
  // The phone that used the pairing secret, until the person has answered on this computer
  private pendingPairing: PendingPairing | null = null
  private confirmPairing: ConfirmPairing | null = null
  // Nonces of requests already answered, with their arrival time, persisted across restarts in kv_settings
  // so a recording cannot be replayed even within COMPANION_CLOCK_SLACK_MS of a restart.
  private seenNonces = new Map<string, number>()
  private seenNoncesPersistTimer: ReturnType<typeof setTimeout> | null = null
  private seenNoncesDirty = false
  // Cached decrypted paired devices so requests do not call DPAPI safeStorage.decryptString per HTTP hit
  private cachedDevices: readonly CompanionDevice[] | null = null
  private failures = new Map<string, { count: number; since: number }>()
  private aiCallsByDevice = new Map<string, number[]>()
  private destructiveCallsByDevice = new Map<string, number[]>()
  private lastSeenByDeviceId = new Map<string, number>()
  private lastSeenPersistedAt = new Map<string, number>()
  private lastSeenPersistTimer: ReturnType<typeof setTimeout> | null = null
  private lastSeenDirty = false
  private inFlightMutationIds = new Set<string>()
  private crossAccountMoves = new Map<string, Promise<CrossAccountMoveResult>>()
  private recentSends = new Map<string, Promise<CompanionReply>>()
  private partialSyncs = new Map<string, { token: string; held: number; count: number }>()
  // Bounded per-(deviceId, accountId) last-sent conversation hashes bound to mailSyncToken
  private deviceSyncState = new Map<string, DeviceSyncState>()
  // Bounded in-progress paginated /sync sessions for resumable 1 MiB first syncs
  private syncPageSessions = new Map<string, SyncPageSession>()
  // Short-lived cache of completed final-page replies so a repeated final-page cursor answers idempotently
  private completedPageReplies = new Map<
    string,
    { body: Record<string, unknown>; mailSyncToken: string; createdAt: number }
  >()
  // Revision-guarded per-account metadata cache for unchanged /sync polls
  private syncRevisionSeq = 0
  private globalMailRevision = 0
  private mailRevisionByAccount = new Map<string, number>()
  private calendarRevision = 0
  private syncMetadataCache = new Map<string, SyncMetadataCacheEntry>()
  private uploadQueue: Promise<unknown> = Promise.resolve()
  private uploadDirPath: string | null = null
  private uploadDirSizes: Map<string, number> | null = null
  private uploadDirTotalBytes = 0
  private lastUploadSweepAt = 0
  private fileAccess: CompanionFileAccess | null = null
  private assistantAccess: CompanionAssistantAccess | null = null

  constructor(
    private db: GlassmailDB,
    private secrets: SecretStore,
    private syncManager: SyncManager,
    private broadcastDataUpdated: () => void,
    private calendarManager?: CalendarManager
  ) {
    this.loadSeenNonces()
    this.loadDeviceLastSeen()
  }

  /** Asks the person at this computer whether to pair a phone. Without it no phone can pair. */
  setPairingConfirmation(confirm: ConfirmPairing): void {
    this.confirmPairing = confirm
  }

  private endPairing(): void {
    this.pairingSecret = null
    this.pairingExpiresAt = null
    this.pendingPairing?.ended.abort()
    this.pendingPairing = null
  }

  /** Lets paired phones read received attachments and send files of their own. */
  setFileAccess(access: CompanionFileAccess): void {
    this.fileAccess = access
    this.uploadDirPath = null
    this.uploadDirSizes = null
    this.uploadDirTotalBytes = 0
    this.lastUploadSweepAt = 0
  }

  setAssistantAccess(access: CompanionAssistantAccess): void {
    this.assistantAccess = access
  }

  /** Reminders a phone may see: ones about a shared account, and ones about no account at all. */
  private sharedReminders(): Reminder[] {
    const shared = new Set(this.sharedAccountIds())
    return this.db.listReminders().filter((r) => {
      if (r.accountId && !shared.has(r.accountId)) return false
      const thread = r.threadId ? this.db.getThreadMetadata(r.threadId) : null
      return !thread || !this.isWithheld(thread)
    })
  }

  /** Live, sent scheduling hold batches belonging to accounts shared with the phone. */
  private sharedSchedulingHolds(): SchedulingHoldBatch[] {
    if (typeof this.db.listActiveReconciledSchedulingHolds !== 'function') return []
    const shared = this.sharedAccountIds()
    if (shared.length === 0) return []
    const hidden = this.hiddenFolderKeys(shared)
    return this.db.listActiveReconciledSchedulingHolds(shared).filter((b) => {
      const thread = b.threadId
        ? typeof this.db.getThreadMetadata === 'function'
          ? this.db.getThreadMetadata(b.threadId)
          : this.db.getThreadDetail(b.threadId)
        : null
      return !thread || !this.isWithheld(thread, hidden)
    })
  }

  /** Looks up one scheduling hold batch the phone is permitted to act on (shared account, non-withheld thread). */
  private sharedSchedulingHoldBatch(batchId: unknown): SchedulingHoldBatch | null {
    if (typeof batchId !== 'string' || !batchId.trim()) return null
    if (typeof this.db.getSchedulingHoldBatch !== 'function') return null
    const batch = this.db.getSchedulingHoldBatch(batchId.trim())
    if (!batch) return null
    const shared = this.sharedAccountIds()
    if (!shared.includes(batch.accountId)) return null
    const thread = batch.threadId
      ? typeof this.db.getThreadMetadata === 'function'
        ? this.db.getThreadMetadata(batch.threadId)
        : this.db.getThreadDetail(batch.threadId)
      : null
    if (thread && this.isWithheld(thread, this.hiddenFolderKeys(shared))) return null
    return batch
  }

  /** Saved workspaces as a phone sees them: only shared accounts, and none that would be empty of them. */
  private sharedWorkspaces(): Workspace[] {
    const shared = new Set(this.sharedAccountIds())
    return this.db
      .listWorkspaces()
      .map((w) => ({ ...w, wasAll: w.accountIds.length === 0, accountIds: w.accountIds.filter((id) => shared.has(id)) }))
      .filter((w) => w.wasAll || w.accountIds.length > 0)
      .map(({ wasAll: _wasAll, ...w }) => w)
  }

  /** Archives every Inbox conversation from one mailing-list sender; returns how many moved. */
  private async archiveSubscription(accountId: string, senderEmail: string): Promise<number | null> {
    const group = this.sharedSubscriptions([accountId]).find((g) => g.senderEmail === senderEmail)
    if (!group) return null
    let archived = 0
    for (const threadId of group.threadIds) {
      const thread = this.db.getThreadMetadata(threadId)
      if (!thread || thread.folderRole !== 'inbox') continue
      const reply = await this.route('/mutate', { threadId, action: 'archive' })
      if (reply.status === 200) archived++
    }
    return archived
  }

  private sharedSubscriptions(accountIds: string[]): ReturnType<GlassmailDB['listSubscriptions']> {
    const hidden = this.hiddenFolderKeys(accountIds)
    return this.db.listSubscriptions(accountIds, (t) => this.isWithheld(t, hidden))
  }

  private uploadPath(deviceId: string | undefined, uploadId: string): string | null {
    if (!this.fileAccess || !deviceId) return null
    const storageName = companionUploadStorageName(deviceId, uploadId)
    if (!storageName) return null
    // Both device scope and uploadId are limited to [A-Za-z0-9_-], so there are no separators and it stays inside uploadDir
    return join(this.fileAccess.uploadDir, storageName) // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- both parts are restricted to [A-Za-z0-9_-]
  }

  private isScheduledAttachmentInUse(filePath: string): boolean {
    if (typeof this.db.listScheduledEmails !== 'function') return false
    for (const item of this.db.listScheduledEmails()) {
      const status = item.status as string
      const active =
        status === 'pending' ||
        status === 'sending' ||
        Boolean(this.syncManager?.isSendingScheduled?.(item.id))
      if (!active) continue
      for (const att of item.attachments || []) {
        if (att.localPath && relative(filePath, att.localPath) === '') return true
      }
    }
    return false
  }

  private async ensureUploadDirInventory(dir: string): Promise<Map<string, number>> {
    if (this.uploadDirSizes !== null && this.uploadDirPath === dir) {
      return this.uploadDirSizes
    }
    await mkdir(dir, { recursive: true })
    const names = await readdir(dir).catch(() => [] as string[])
    const sizes = new Map<string, number>()
    let totalBytes = 0
    await Promise.all(
      names.map(async (name) => {
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- names read from the app's own upload folder
        const p = join(dir, name)
        const size = await stat(p).then((i) => i.size, () => -1)
        if (size >= 0) {
          sizes.set(p, size)
          totalBytes += size
        }
      })
    )
    this.uploadDirPath = dir
    this.uploadDirSizes = sizes
    this.uploadDirTotalBytes = totalBytes
    return sizes
  }

  private recordUploadRemoved(filePath: string): void {
    if (!this.uploadDirSizes) return
    const prev = this.uploadDirSizes.get(filePath)
    if (prev !== undefined) {
      this.uploadDirSizes.delete(filePath)
      this.uploadDirTotalBytes = Math.max(0, this.uploadDirTotalBytes - prev)
    }
  }

  /** Removes files a phone began sending and then abandoned; files of a message still waiting stay. */
  private async sweepStaleUploads(): Promise<void> {
    if (!this.fileAccess) return
    const dir = this.fileAccess.uploadDir
    const now = Date.now()
    this.lastUploadSweepAt = now
    const waiting = new Set<string>()
    for (const item of this.db.listScheduledEmails()) {
      for (const att of item.attachments || []) if (att.localPath) waiting.add(resolve(att.localPath))
    }
    const names = await readdir(dir).catch(() => [] as string[])
    const refreshedSizes = new Map<string, number>()
    let refreshedTotal = 0
    for (const name of names) {
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- names read from the app's own upload folder
      const filePath = join(dir, name)
      const info = await stat(filePath).catch(() => null)
      if (!info || !info.isFile()) continue
      if (isManagedUploadFilename(name) && !waiting.has(resolve(filePath)) && now - info.mtimeMs > UPLOAD_STALE_MS) {
        await rm(filePath, { force: true }).catch(() => {})
        continue
      }
      refreshedSizes.set(filePath, info.size)
      refreshedTotal += info.size
    }
    this.uploadDirPath = dir
    this.uploadDirSizes = refreshedSizes
    this.uploadDirTotalBytes = refreshedTotal
  }

  private async storeUploadPiece(filePath: string, offset: number, chunk: Buffer): Promise<CompanionReply> {
    if (offset === 0 && this.isScheduledAttachmentInUse(filePath)) {
      return {
        status: 409,
        body: { ok: false, error: 'This uploaded file is attached to a scheduled message and cannot be overwritten.' }
      }
    }
    const dir = this.fileAccess!.uploadDir
    let inventory = await this.ensureUploadDirInventory(dir)
    if (offset === 0 && Date.now() - this.lastUploadSweepAt >= UPLOAD_SWEEP_INTERVAL_MS) {
      await this.sweepStaleUploads()
      inventory = await this.ensureUploadDirInventory(dir)
    }
    let current: number
    if (offset === 0) {
      current = 0
    } else {
      const tracked = inventory.get(filePath)
      if (tracked !== undefined) {
        current = tracked
      } else {
        current = await stat(filePath).then((i) => i.size, () => -1)
        if (current >= 0) {
          inventory.set(filePath, current)
          this.uploadDirTotalBytes += current
        }
      }
    }
    // Pieces arrive in order; a piece that does not continue the file means the phone must start over
    if (current !== offset) {
      return { status: 409, body: { ok: false, error: 'Upload out of order', received: Math.max(0, current) } }
    }
    const existingSize = inventory.get(filePath) ?? 0
    const existingPresent = inventory.has(filePath)
    let otherCount = inventory.size - (existingPresent ? 1 : 0)
    let otherBytes = this.uploadDirTotalBytes - existingSize
    if (otherCount >= UPLOADS_WAITING_MAX || otherBytes + offset + chunk.length > UPLOADS_WAITING_MAX_BYTES) {
      // Re-scan and evict any stale uploads before refusing with 413
      await this.sweepStaleUploads()
      inventory = await this.ensureUploadDirInventory(dir)
      const refreshedSize = inventory.get(filePath) ?? 0
      const refreshedPresent = inventory.has(filePath)
      otherCount = inventory.size - (refreshedPresent ? 1 : 0)
      otherBytes = this.uploadDirTotalBytes - refreshedSize
      if (otherCount >= UPLOADS_WAITING_MAX || otherBytes + offset + chunk.length > UPLOADS_WAITING_MAX_BYTES) {
        const error = 'Too many files are waiting on your computer. Send or cancel some messages first.'
        return { status: 413, body: { ok: false, error } }
      }
    }
    const handle = await open(filePath, offset === 0 ? 'w' : 'a')
    try {
      await handle.write(chunk)
    } finally {
      await handle.close()
    }
    const nextSize = offset + chunk.length
    const prevSize = inventory.get(filePath) ?? 0
    inventory.set(filePath, nextSize)
    this.uploadDirTotalBytes = Math.max(0, this.uploadDirTotalBytes - prevSize + nextSize)
    return { status: 200, body: { ok: true, received: nextSize } }
  }

  /** The uploaded files a message names, as attachments the mail sender can read. */
  private async uploadedAttachments(
    raw: unknown,
    deviceId: string | undefined
  ): Promise<{ ok: true; attachments: ComposerAttachment[] } | { ok: false; error: string }> {
    if (raw === undefined || raw === null) return { ok: true, attachments: [] }
    if (!Array.isArray(raw)) return { ok: false, error: 'Attachments must be a list.' }
    if (raw.length === 0) return { ok: true, attachments: [] }
    if (raw.length > UPLOADS_PER_MESSAGE_MAX) {
      return { ok: false, error: `A message can carry up to ${UPLOADS_PER_MESSAGE_MAX} files.` }
    }
    const attachments: ComposerAttachment[] = []
    let total = 0
    for (const item of raw) {
      const entry = item && typeof item === 'object' ? (item as Record<string, unknown>) : {}
      const uploadId = cleanUploadId(entry.uploadId)
      const filePath = uploadId ? this.uploadPath(deviceId, uploadId) : null
      const info = filePath ? await stat(filePath).catch(() => null) : null
      if (!uploadId || !filePath || !info || !info.isFile()) {
        return { ok: false, error: 'An attached file did not finish uploading. Attach it again.' }
      }
      total += info.size
      if (total > COMPANION_FILE_MAX_BYTES) {
        return { ok: false, error: 'The attached files are larger than 25 MB in total.' }
      }
      attachments.push({
        id: `upload-${uploadId}`,
        filename: cleanUploadFilename(entry.filename),
        mimeType:
          typeof entry.mimeType === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(entry.mimeType)
            ? entry.mimeType
            : 'application/octet-stream',
        size: info.size,
        localPath: filePath
      })
    }
    return { ok: true, attachments }
  }

  private loadDeviceLastSeen(): void {
    try {
      const raw = this.db.getRawKv?.(COMPANION_DEVICE_LAST_SEEN_KV)
      if (!raw) return
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [id, ts] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof id === 'string' && typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
          this.lastSeenByDeviceId.set(id, ts)
          this.lastSeenPersistedAt.set(id, ts)
        }
      }
    } catch {
      // Ignore malformed persisted lastSeen cache
    }
  }

  private persistDeviceLastSeenNow(): void {
    if (this.lastSeenPersistTimer) {
      clearTimeout(this.lastSeenPersistTimer)
      this.lastSeenPersistTimer = null
    }
    this.lastSeenDirty = false
    try {
      if (!this.db.setRawKv) return
      const obj: Record<string, number> = {}
      for (const [id, ts] of this.lastSeenByDeviceId) {
        obj[id] = ts
      }
      this.db.setRawKv(COMPANION_DEVICE_LAST_SEEN_KV, JSON.stringify(obj))
    } catch {
      // Non-fatal; in-memory map still reflects latest lastSeenAt
    }
  }

  private schedulePersistDeviceLastSeen(): void {
    this.lastSeenDirty = true
    if (this.lastSeenPersistTimer) return
    this.lastSeenPersistTimer = setTimeout(() => {
      this.lastSeenPersistTimer = null
      this.persistDeviceLastSeenNow()
    }, 0)
    this.lastSeenPersistTimer.unref?.()
  }

  private loadSeenNonces(): void {
    try {
      const raw = this.db.getRawKv?.('companion_seen_nonces')
      if (!raw) return
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed)) return
      const cutoff = Date.now() - 2 * COMPANION_CLOCK_SLACK_MS
      for (const entry of parsed) {
        if (
          Array.isArray(entry) &&
          typeof entry[0] === 'string' &&
          typeof entry[1] === 'number' &&
          entry[1] >= cutoff
        ) {
          this.seenNonces.set(entry[0], entry[1])
        }
      }
    } catch {
      // Ignore malformed persisted nonce cache
    }
  }

  private schedulePersistSeenNonces(): void {
    this.seenNoncesDirty = true
    if (this.seenNoncesPersistTimer) return
    this.seenNoncesPersistTimer = setTimeout(() => {
      this.seenNoncesPersistTimer = null
      this.persistSeenNoncesNow(Date.now())
    }, SEEN_NONCES_PERSIST_DEBOUNCE_MS)
    this.seenNoncesPersistTimer.unref?.()
  }

  private persistSeenNoncesNow(now = Date.now()): void {
    if (this.seenNoncesPersistTimer) {
      clearTimeout(this.seenNoncesPersistTimer)
      this.seenNoncesPersistTimer = null
    }
    this.seenNoncesDirty = false
    try {
      if (!this.db.setRawKv) return
      const cutoff = now - 2 * COMPANION_CLOCK_SLACK_MS
      const entries: Array<[string, number]> = []
      for (const [nonce, seenAt] of this.seenNonces) {
        if (seenAt >= cutoff) entries.push([nonce, seenAt])
        else this.seenNonces.delete(nonce)
      }
      const bounded = entries.length > 2000 ? entries.slice(entries.length - 2000) : entries
      this.db.setRawKv('companion_seen_nonces', JSON.stringify(bounded))
    } catch {
      // Non-fatal; in-memory replay map still guards this process
    }
  }

  setCalendarManager(calendarManager: CalendarManager): void {
    this.calendarManager = calendarManager
  }

  /**
   * Advances the mail/folder sync metadata revision (globally, or for one account) so subsequent
   * `/sync` polls recompute mail tokens instead of serving stale cached metadata.
   */
  bumpMailRevision(accountId?: string): void {
    const rev = ++this.syncRevisionSeq
    const id = typeof accountId === 'string' ? accountId.trim() : ''
    if (id) {
      this.mailRevisionByAccount.set(id, rev)
    } else {
      this.globalMailRevision = rev
    }
  }

  /**
   * Advances the calendar sync metadata revision so subsequent `/sync` polls with
   * `includeCalendar: true` recompute the calendar fingerprint.
   */
  bumpCalendarRevision(): void {
    this.calendarRevision = ++this.syncRevisionSeq
  }

  /** Clears all cached `/sync` metadata and advances both mail and calendar revisions. */
  invalidateSyncCache(): void {
    const rev = ++this.syncRevisionSeq
    this.globalMailRevision = rev
    this.calendarRevision = rev
    this.mailRevisionByAccount.clear()
    this.syncMetadataCache.clear()
  }

  /**
   * Invalidates the relevant portion of the `/sync` metadata cache for a `broadcastDataUpdated`
   * topic list. Idle status-only `'accounts'` heartbeats and unrelated `'habits'`/`'reminders'`
   * updates leave the cache warm; callers that mutate account config directly call
   * `invalidateSyncCache()`.
   */
  invalidateForTopics(topics?: DataUpdateTopic | readonly DataUpdateTopic[]): void {
    if (!topics || (Array.isArray(topics) && topics.length === 0)) {
      this.invalidateSyncCache()
      return
    }
    const list = typeof topics === 'string' ? [topics] : topics
    let bumpMail = false
    let bumpCalendar = false
    for (const topic of list) {
      if (topic === 'settings') {
        bumpMail = true
        bumpCalendar = true
      } else if (topic === 'threads' || topic === 'counts' || topic === 'folders') {
        bumpMail = true
      } else if (topic === 'calendar') {
        bumpCalendar = true
      }
    }
    if (bumpMail && bumpCalendar) {
      this.invalidateSyncCache()
    } else if (bumpMail) {
      this.bumpMailRevision()
    } else if (bumpCalendar) {
      this.bumpCalendarRevision()
    }
  }

  private getMailRevision(accountId: string): number {
    const perAccount = this.mailRevisionByAccount.get(accountId) ?? 0
    return perAccount > this.globalMailRevision ? perAccount : this.globalMailRevision
  }

  private storeDeviceSyncState(deviceKey: string, state: DeviceSyncState): void {
    // Keep knownMessageIds bounded to prevent unbounded memory growth
    if (state.knownMessageIds.size > SYNC_DEVICE_KNOWN_IDS_MAX) {
      const trimmed = new Set<string>()
      const arr = Array.from(state.knownMessageIds)
      for (let i = arr.length - SYNC_DEVICE_KNOWN_IDS_MAX; i < arr.length; i++) {
        trimmed.add(arr[i])
      }
      state.knownMessageIds = trimmed
    }
    if (this.deviceSyncState.has(deviceKey)) {
      this.deviceSyncState.delete(deviceKey)
    } else if (this.deviceSyncState.size >= SYNC_DEVICE_STATE_MAX_ENTRIES) {
      const oldest = this.deviceSyncState.keys().next().value
      if (oldest !== undefined) this.deviceSyncState.delete(oldest)
    }
    this.deviceSyncState.set(deviceKey, state)
  }

  private clearDeviceSyncStateForDevice(deviceId: string): void {
    const prefix = `${deviceId}|`
    for (const key of Array.from(this.deviceSyncState.keys())) {
      if (key.startsWith(prefix)) this.deviceSyncState.delete(key)
    }
    for (const [id, session] of Array.from(this.syncPageSessions.entries())) {
      if (session.deviceKey.startsWith(prefix)) this.syncPageSessions.delete(id)
    }
    for (const key of Array.from(this.completedPageReplies.keys())) {
      if (key.startsWith(prefix)) this.completedPageReplies.delete(key)
    }
    for (const key of Array.from(this.partialSyncs.keys())) {
      if (key.startsWith(prefix)) this.partialSyncs.delete(key)
    }
  }

  private clearAllDeviceSyncState(): void {
    this.deviceSyncState.clear()
    this.syncPageSessions.clear()
    this.completedPageReplies.clear()
    this.partialSyncs.clear()
  }

  private storeCompletedPageReply(
    key: string,
    mailSyncToken: string,
    body: Record<string, unknown>,
    now: number
  ): void {
    for (const [k, v] of Array.from(this.completedPageReplies.entries())) {
      if (now - v.createdAt > SYNC_COMPLETED_FINAL_PAGE_TTL_MS) this.completedPageReplies.delete(k)
    }
    if (this.completedPageReplies.has(key)) {
      this.completedPageReplies.delete(key)
    } else if (this.completedPageReplies.size >= SYNC_COMPLETED_FINAL_PAGE_MAX_ENTRIES) {
      const oldest = this.completedPageReplies.keys().next().value
      if (oldest !== undefined) this.completedPageReplies.delete(oldest)
    }
    this.completedPageReplies.set(key, { body, mailSyncToken, createdAt: now })
  }

  private storeSyncPageSession(session: SyncPageSession, now: number): void {
    for (const [id, existing] of Array.from(this.syncPageSessions.entries())) {
      if (now - existing.updatedAt > SYNC_PAGE_SESSION_TTL_MS) {
        this.syncPageSessions.delete(id)
      }
    }
    if (this.syncPageSessions.has(session.id)) {
      this.syncPageSessions.delete(session.id)
    } else if (this.syncPageSessions.size >= SYNC_PAGE_SESSION_MAX_ENTRIES) {
      const oldest = this.syncPageSessions.keys().next().value
      if (oldest !== undefined) this.syncPageSessions.delete(oldest)
    }
    this.syncPageSessions.set(session.id, session)
  }

  private getSyncPageSession(
    cursor: string,
    deviceKey: string,
    includeFolders: boolean,
    limit: number,
    now: number
  ): { session: SyncPageSession; requestedIndex: number; requestedPageSeq: number } | null {
    const parsed = parseSyncPageCursor(cursor)
    if (!parsed) return null
    const session = this.syncPageSessions.get(parsed.sessionId)
    if (!session) return null
    if (now - session.updatedAt > SYNC_PAGE_SESSION_TTL_MS) {
      this.syncPageSessions.delete(parsed.sessionId)
      return null
    }
    if (
      session.deviceKey !== deviceKey ||
      session.includeFolders !== includeFolders ||
      session.limit !== limit
    ) {
      return null
    }
    return { session, requestedIndex: parsed.index, requestedPageSeq: parsed.pageSeq }
  }

  private storeSyncMetadataCache(key: string, entry: SyncMetadataCacheEntry): void {
    if (this.syncMetadataCache.has(key)) {
      this.syncMetadataCache.delete(key)
    } else if (this.syncMetadataCache.size >= SYNC_METADATA_CACHE_MAX_ENTRIES) {
      const oldest = this.syncMetadataCache.keys().next().value
      if (oldest !== undefined) this.syncMetadataCache.delete(oldest)
    }
    this.syncMetadataCache.set(key, entry)
  }

  isEnabled(): boolean {
    try {
      const row = this.db.getRawKv?.(COMPANION_ENABLED_KV)
      return row === '1'
    } catch {
      return false
    }
  }

  getStatus(): CompanionBridgeStatus {
    const enabled = this.isEnabled()
    const now = Date.now()
    if (this.pairingExpiresAt && this.pairingExpiresAt < now) {
      this.pairingSecret = null
      this.pairingExpiresAt = null
    }
    const addresses = listReachableAddresses(this.port)
    const devices = this.listPairedDevices()
    return {
      enabled,
      running: Boolean(this.server?.listening),
      port: this.port,
      hostName: hostname(),
      urls: addresses.map((a) => a.url),
      addresses,
      hasPairedToken: devices.length > 0,
      devices,
      pairingLink: this.pairingSecret
        ? buildPairingLink(
            addresses.map((a) => a.url),
            this.pairingSecret
          )
        : null,
      pairingExpiresAt: this.pairingExpiresAt,
      bindError: this.bindError,
      bindErrorCode: this.bindErrorCode,
      bindRetrying: this.bindRetrying
    }
  }

  startIfEnabled(): void {
    if (this.isEnabled()) {
      this.start()
    }
  }

  /** Restarts the bridge listener after system wake/network change if enabled but no longer listening. */
  ensureHealthy(): boolean {
    if (!this.isEnabled()) return false
    if (this.server?.listening) return true
    this.start()
    return Boolean(this.server?.listening)
  }

  setEnabled(enabled: boolean): CompanionBridgeStatus {
    this.db.setRawKv?.(COMPANION_ENABLED_KV, enabled ? '1' : '0')
    this.invalidateSyncCache()
    if (enabled) {
      this.start()
    } else {
      this.stop()
    }
    return this.getStatus()
  }

  generatePairingCode(): { link: string; expiresAt: number; urls: string[] } {
    if (!this.isEnabled()) {
      this.setEnabled(true)
    } else if (!this.server?.listening) {
      this.start()
    }
    this.endPairing()
    // 256 random bits per attempt, single use, valid five minutes
    this.pairingSecret = randomBytes(32).toString('base64url')
    this.pairingExpiresAt = Date.now() + 5 * 60_000
    const urls = listReachableUrls(this.port)
    return {
      link: buildPairingLink(urls, this.pairingSecret),
      expiresAt: this.pairingExpiresAt,
      urls
    }
  }

  listPairedDevices(): CompanionPairedDeviceSummary[] {
    return this.loadDevices().map((d) => ({
      id: d.id,
      deviceName: d.deviceName?.trim() || 'Mobile Device',
      pairedAt: d.pairedAt,
      lastSeenAt: this.lastSeenByDeviceId.get(d.id) ?? d.lastSeenAt ?? null
    }))
  }

  revokeDevice(deviceId: string): CompanionBridgeStatus {
    const id = typeof deviceId === 'string' ? deviceId.trim() : ''
    if (!id) return this.getStatus()
    const remaining = this.loadDevices().filter((d) => d.id !== id)
    this.clearDeviceSyncStateForDevice(id)
    this.aiCallsByDevice.delete(id)
    this.destructiveCallsByDevice.delete(id)
    this.lastSeenByDeviceId.delete(id)
    this.lastSeenPersistedAt.delete(id)
    this.persistDeviceLastSeenNow()
    this.saveDevices(remaining)
    return this.getStatus()
  }

  revokeTokens(): CompanionBridgeStatus {
    this.saveDevices([])
    this.clearAllDeviceSyncState()
    this.aiCallsByDevice.clear()
    this.destructiveCallsByDevice.clear()
    this.lastSeenByDeviceId.clear()
    this.lastSeenPersistedAt.clear()
    this.persistDeviceLastSeenNow()
    this.endPairing()
    return this.getStatus()
  }

  start(): void {
    if (this.server?.listening) return
    this.clearListenRetry()
    if (this.server) {
      try {
        this.server.close()
      } catch {
        // ignore
      }
      this.server = null
    }
    const srv = createServer((req, res) => {
      void this.handleRequest(req, res)
    })
    srv.requestTimeout = REQUEST_ARRIVAL_MS
    srv.headersTimeout = 15_000
    srv.on('error', (err: NodeJS.ErrnoException) => {
      console.error('[CompanionBridge] Server error:', err.message)
      if (this.server === srv) {
        this.server = null
      }
      try {
        srv.close()
      } catch {
        // ignore
      }
      this.bindErrorCode = err.code || 'LISTEN_ERROR'
      if (err.code === 'EADDRINUSE' && this.isEnabled()) {
        this.scheduleListenRetry()
      } else {
        this.bindRetrying = false
        this.bindError = err.message || `Could not start Phone Sync on port ${this.port}.`
      }
    })
    srv.listen(this.port, '0.0.0.0', () => {
      this.listenRetryAttempt = 0
      this.bindError = null
      this.bindErrorCode = null
      this.bindRetrying = false
      this.clearListenRetry()
      console.log(`[CompanionBridge] Listening on port ${this.port}`)
      void this.flushMutationOutbox()
      void this.sweepStaleUploads()
    })
    this.server = srv
  }

  private scheduleListenRetry(): void {
    this.clearListenRetry()
    if (this.listenRetryAttempt >= LISTEN_RETRY_DELAYS_MS.length) {
      this.bindRetrying = false
      this.bindErrorCode = 'EADDRINUSE'
      this.bindError = `Port ${this.port} is already in use by another app or EveryBox instance. Close the conflicting app or restart EveryBox to enable Phone Sync.`
      console.error(
        `[CompanionBridge] Port ${this.port} still in use after ${this.listenRetryAttempt} retries; giving up.`
      )
      return
    }
    const delayMs = LISTEN_RETRY_DELAYS_MS[this.listenRetryAttempt++]
    this.bindRetrying = true
    this.bindErrorCode = 'EADDRINUSE'
    this.bindError = `Port ${this.port} is currently in use (retrying ${this.listenRetryAttempt}/${LISTEN_RETRY_DELAYS_MS.length})…`
    console.warn(
      `[CompanionBridge] Port ${this.port} in use (EADDRINUSE); retrying in ${Math.round(delayMs / 1000)}s (attempt ${this.listenRetryAttempt}/${LISTEN_RETRY_DELAYS_MS.length})`
    )
    this.listenRetryTimer = setTimeout(() => {
      this.listenRetryTimer = null
      if (!this.server?.listening && this.isEnabled()) {
        this.start()
      }
    }, delayMs)
    this.listenRetryTimer.unref?.()
  }

  private clearListenRetry(): void {
    if (this.listenRetryTimer) {
      clearTimeout(this.listenRetryTimer)
      this.listenRetryTimer = null
    }
  }

  stop(): void {
    this.clearListenRetry()
    if (this.lastSeenDirty || this.lastSeenPersistTimer) {
      this.persistDeviceLastSeenNow()
    }
    if (this.seenNoncesDirty || this.seenNoncesPersistTimer) {
      this.persistSeenNoncesNow(Date.now())
    }
    this.listenRetryAttempt = 0
    this.bindError = null
    this.bindErrorCode = null
    this.bindRetrying = false
    this.endPairing()
    this.clearAllDeviceSyncState()
    if (this.server) {
      try {
        this.server.close()
      } catch {
        // ignore
      }
      // close() alone leaves a connection that is in the middle of a request working
      this.server.closeAllConnections()
      this.server = null
    }
  }

  private loadMutationOutbox(): PendingCompanionMutation[] {
    try {
      const raw = this.db.getRawKv?.(COMPANION_MUTATION_OUTBOX_KV)
      if (!raw) return []
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? (parsed as PendingCompanionMutation[]) : []
    } catch {
      return []
    }
  }

  private saveMutationOutbox(entries: PendingCompanionMutation[]): void {
    try {
      this.db.setRawKv?.(COMPANION_MUTATION_OUTBOX_KV, JSON.stringify(entries))
    } catch {
      // ignore storage errors on minimal test mocks
    }
  }

  private enqueueMutationOutbox(entry: PendingCompanionMutation): void {
    const existing = this.loadMutationOutbox()
    existing.push(entry)
    this.saveMutationOutbox(existing)
  }

  private removeMutationOutbox(entryId: string): void {
    const existing = this.loadMutationOutbox()
    const next = existing.filter((e) => e.id !== entryId)
    if (next.length !== existing.length) {
      this.saveMutationOutbox(next)
    }
  }

  private async flushMutationOutbox(): Promise<void> {
    const pending = this.loadMutationOutbox()
    for (const entry of pending) {
      if (this.inFlightMutationIds.has(entry.id)) continue
      this.inFlightMutationIds.add(entry.id)
      try {
        await this.syncManager.syncThreadMutationToRemote(
          [entry.threadId],
          entry.action,
          entry.targetRole,
          entry.snapshots,
          entry.targetFolderName
        )
        this.removeMutationOutbox(entry.id)
      } catch {
        // Leave in outbox for the next restart/flush
      } finally {
        this.inFlightMutationIds.delete(entry.id)
      }
    }
  }

  private touchDeviceLastSeen(deviceId: string, now: number): void {
    this.lastSeenByDeviceId.set(deviceId, now)
    const prevPersisted = this.lastSeenPersistedAt.get(deviceId) ?? 0
    if (now - prevPersisted >= DEVICE_LAST_SEEN_PERSIST_INTERVAL_MS) {
      this.lastSeenPersistedAt.set(deviceId, now)
      this.schedulePersistDeviceLastSeen()
    }
  }

  private loadDevices(): readonly CompanionDevice[] {
    if (this.cachedDevices !== null) return this.cachedDevices
    const parsed = JSON.parse(this.secrets.get(COMPANION_DEVICES_SECRET_KEY) || '[]') as CompanionDevice[]
    this.cachedDevices = Array.isArray(parsed) ? parsed : []
    return this.cachedDevices
  }

  private saveDevices(devices: CompanionDevice[]): void {
    this.cachedDevices = devices
    if (devices.length === 0) {
      this.secrets.delete(COMPANION_DEVICES_SECRET_KEY)
    } else {
      this.secrets.set(COMPANION_DEVICES_SECRET_KEY, JSON.stringify(devices))
    }
  }

  private desktopId(): string {
    const existing = this.db.getRawKv?.(COMPANION_DESKTOP_ID_KV)
    if (existing) return existing
    const fresh = randomBytes(16).toString('base64url')
    this.db.setRawKv?.(COMPANION_DESKTOP_ID_KV, fresh)
    return fresh
  }

  // The accounts a paired phone is shown, and the only ones it may read, change or send from
  private isSharedAccount(accountId: string): boolean {
    const account = this.db.getAccount(accountId)
    return Boolean(account && !account.isDemo && account.isEnabled)
  }

  /** The person's own folders that are hidden on the desktop, by account and name. */
  private hiddenFolderKeys(accountIds: string[]): Set<string> {
    if (typeof this.db.listFolders !== 'function') return new Set()
    return new Set(
      this.db
        .listFolders(accountIds)
        .filter((f) => f.isHidden && f.role === 'custom')
        .flatMap((f) => [f.name, f.path].map((name) => `${f.accountId}\n${name.toLowerCase()}`))
    )
  }

  /**
   * Whether a conversation is filed in a folder (or, on Gmail, under a label) hidden on the desktop.
   * Such mail stays on the desktop, whatever a phone asks for. The Inbox is never hidden: what has
   * just arrived reaches the phone whatever label it carries.
   */
  private isWithheld(thread: FiledThread, hidden = this.hiddenFolderKeys([thread.accountId])): boolean {
    if (hidden.size === 0 || thread.folderRole === 'inbox') return false
    return [thread.folderName, ...(thread.labels || [])].some(
      (name) => Boolean(name) && hidden.has(`${thread.accountId}\n${name!.toLowerCase()}`)
    )
  }

  /** Whether one message of a conversation the phone may see is itself filed in a hidden folder. */
  private isWithheldMessage(accountId: string, m: { folderRole?: string; folderName?: string }, hidden?: Set<string>): boolean {
    return m.folderRole === 'custom' && this.isWithheld({ accountId, folderRole: m.folderRole, folderName: m.folderName }, hidden)
  }

  /** Whether a paired phone may read and change this conversation. */
  private isSharedThread<T extends FiledThread>(thread: T | null | undefined): thread is T {
    return Boolean(thread && this.isSharedAccount(thread.accountId) && !this.isWithheld(thread))
  }

  private checkAiRateLimit(deviceId: string | undefined, now = Date.now()): CompanionReply | null {
    const key = deviceId || '__unknown__'
    const cutoff = now - COMPANION_AI_RATE_LIMIT_WINDOW_MS
    const recent = (this.aiCallsByDevice.get(key) ?? []).filter((at) => at > cutoff)
    if (recent.length >= COMPANION_AI_RATE_LIMIT_MAX) {
      this.aiCallsByDevice.set(key, recent)
      const retryAfterMs = Math.max(1_000, (recent[0] ?? now) + COMPANION_AI_RATE_LIMIT_WINDOW_MS - now)
      return {
        status: 429,
        body: {
          ok: false,
          error: 'Too many AI requests from this device. Please wait a minute and try again.',
          retryable: true,
          retryAfterMs
        }
      }
    }
    recent.push(now)
    this.aiCallsByDevice.set(key, recent)
    return null
  }

  private checkDestructiveRateLimit(deviceId: string | undefined, now = Date.now()): CompanionReply | null {
    const key = deviceId || '__unknown__'
    const cutoff = now - COMPANION_DESTRUCTIVE_RATE_LIMIT_WINDOW_MS
    const recent = (this.destructiveCallsByDevice.get(key) ?? []).filter((at) => at > cutoff)
    if (recent.length >= COMPANION_DESTRUCTIVE_RATE_LIMIT_MAX) {
      this.destructiveCallsByDevice.set(key, recent)
      const retryAfterMs = Math.max(1_000, (recent[0] ?? now) + COMPANION_DESTRUCTIVE_RATE_LIMIT_WINDOW_MS - now)
      return {
        status: 429,
        body: {
          ok: false,
          error: 'Too many delete requests from this device. Please wait a minute and try again.',
          retryable: true,
          retryAfterMs
        }
      }
    }
    recent.push(now)
    this.destructiveCallsByDevice.set(key, recent)
    return null
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The phone app is not a web page: it sends no Origin header and names this computer
    // directly. Anything else is a browser being used to reach this port.
    if (req.headers.origin || !isDirectBridgeHost(req.headers.host, hostname())) {
      sendJson(res, 403, { ok: false, error: 'This address only accepts the EveryBox phone app.' })
      return
    }
    if (req.method !== 'POST' || new URL(req.url || '/', 'http://127.0.0.1').pathname !== '/api/companion') {
      sendJson(res, 404, { ok: false, error: 'Not found' })
      return
    }

    const source = req.socket.remoteAddress || ''
    const tooManyFailures = (): boolean => {
      const f = this.failures.get(source)
      return Boolean(f && Date.now() - f.since < 60_000 && f.count >= MAX_FAILED_PER_MINUTE)
    }
    if (tooManyFailures()) {
      sendJson(res, 429, { ok: false, error: 'Too many attempts. Try again in a minute.' })
      return
    }
    // The sender decides how long this takes, so the clock, the paired phones, the pairing secret and
    // the on/off switch are all read after it, and nothing waits between reading them and using them.
    const raw = await readJsonBody(req).catch(() => null)
    if (!this.isEnabled()) {
      req.destroy()
      return
    }
    if (tooManyFailures()) {
      sendJson(res, 429, { ok: false, error: 'Too many attempts. Try again in a minute.' })
      return
    }
    const now = Date.now()
    const failed = this.failures.get(source)
    for (const [nonce, seenAt] of this.seenNonces) {
      if (now - seenAt > 2 * COMPANION_CLOCK_SLACK_MS) this.seenNonces.delete(nonce)
    }

    // Every request is sealed: a pairing request under the secret shown in the QR code, every
    // other request under the key of the device id it names in the clear.
    const devices = this.loadDevices()
    const pending = this.pendingPairing
    const pairingSecret =
      this.pairingSecret && this.pairingExpiresAt && this.pairingExpiresAt >= now
        ? this.pairingSecret
        : pending && !pending.asked && pending.revealBy >= now
          ? pending.secret
          : null
    const request = openCompanionRequest(
      raw,
      (deviceId) => (deviceId === undefined ? pairingSecret : devices.find((d) => d.id === deviceId)?.key),
      now
    )
    // A pairing secret opens one request: the first, or the second for the phone that sent it
    const outOfTurn = request && request.deviceId === undefined && (request.path === '/pair/confirm') !== (request.secret === pending?.secret)
    if (!request || outOfTurn || this.seenNonces.has(request.nonce)) {
      // One answer whether or not a pairing is active; a failure never cancels the pairing secret
      this.failures.set(source, failed && now - failed.since < 60_000 ? { count: failed.count + 1, since: failed.since } : { count: 1, since: now })
      sendJson(res, 401, { ok: false, error: 'This phone is not paired with this computer. Pair it again from Settings › Phone Sync.' })
      return
    }
    this.seenNonces.set(request.nonce, now)
    if (request.deviceId !== undefined && READ_ONLY_COMPANION_PATHS.has(request.path)) {
      this.schedulePersistSeenNonces()
    } else {
      this.persistSeenNoncesNow(now)
    }
    if (request.deviceId !== undefined) {
      this.touchDeviceLastSeen(request.deviceId, now)
    }

    const reply = await (request.deviceId === undefined
      ? this.pair(request.path, request.body, request.secret, now, res)
      : this.route(request.path, request.body, {
          deviceId: request.deviceId,
          onAnswered: (then) => void res.once('finish', then)
        })
    ).catch((err: unknown) => ({
      status: 500,
      body: { ok: false, error: err instanceof Error ? err.message : String(err) }
    }))
    if (res.destroyed) return
    const seal = (r: CompanionReply) =>
      sealCompanionReply(request.secret, request.nonce, r, (n) => randomBytes(n), DESKTOP_SEAL_OPTIONS)
    let sealed
    try {
      sealed = seal(reply)
    } catch {
      sealed = seal({ status: 500, body: { ok: false, error: 'This is too large to send to the phone. Open it on your computer.' } })
    }
    sendJson(res, 200, sealed)
  }

  private async pair(path: string, body: Record<string, unknown>, secret: string, now: number, res: ServerResponse): Promise<CompanionReply> {
    if (path === '/pair/confirm') return this.finishPairing(body, res)
    // Phone apps that show no code ask here. Newer ones begin at /pair/start, which an older desktop refuses
    // before it uses up the link or replaces the key this phone has
    if (path === '/pair') {
      return { status: 426, body: { ok: false, error: 'Update EveryBox on this phone, then pair it again.' } }
    }
    if (path !== '/pair/start' || typeof body.commitment !== 'string') return { status: 404, body: { ok: false, error: 'Not found' } }
    // Single use, and one desktop key for each pairing link
    this.endPairing()
    const keys = newPairingKeys((n) => randomBytes(n))
    const name = typeof body.deviceName === 'string' ? stripHiddenCharacters(body.deviceName.slice(0, 200)).replace(/\s+/g, ' ').trim() : ''
    this.pendingPairing = {
      secret,
      keys,
      commitment: body.commitment,
      phoneId: typeof body.phoneId === 'string' ? body.phoneId.slice(0, 64) : '',
      deviceName: name.slice(0, 80) || 'Mobile Device',
      revealBy: now + 60_000,
      asked: false,
      ended: new AbortController()
    }
    return { status: 200, body: { ok: true, desktopKey: keys.publicKey } }
  }

  private async finishPairing(body: Record<string, unknown>, res: ServerResponse): Promise<CompanionReply> {
    const pending = this.pendingPairing!
    pending.asked = true
    const { phoneId, deviceName, keys, ended } = pending
    const phoneKey = typeof body.phoneKey === 'string' ? body.phoneKey : ''
    const agreed = pairingCommitment(phoneKey) === pending.commitment ? agreePairing(keys.secretKey, phoneKey, keys.publicKey, 'desktop') : null
    // A phone that hangs up, a newer QR code and turning Phone Sync off all take the question away
    const hungUp = (): void => ended.abort()
    res.once('close', hungUp)
    const timer = setTimeout(hungUp, PAIRING_ANSWER_MS)
    const yes = Boolean(agreed) && (await this.confirmPairing?.({ deviceName, code: agreed!.code, signal: ended.signal }).catch(() => false))
    clearTimeout(timer)
    res.off('close', hungUp)
    const stillWanted = this.pendingPairing === pending && !ended.signal.aborted && this.isEnabled()
    if (this.pendingPairing === pending) this.pendingPairing = null
    if (!agreed || !yes || !stillWanted) {
      return { status: 403, body: { ok: false, error: 'This phone was not paired. To try again, make a new QR code in EveryBox Desktop.' } }
    }
    const now = Date.now()
    const devices = this.loadDevices()
    const device: CompanionDevice = {
      id: randomBytes(16).toString('base64url'),
      key: randomBytes(32).toString('base64url'),
      phoneId,
      deviceName,
      pairedAt: now,
      lastSeenAt: now
    }
    this.lastSeenByDeviceId.set(device.id, now)
    for (const prev of devices) {
      if (phoneId && prev.phoneId === phoneId) this.clearDeviceSyncStateForDevice(prev.id)
    }
    this.saveDevices([...devices.filter((d) => !phoneId || d.phoneId !== phoneId), device])
    const accounts = this.db
      .listAccounts()
      .filter((acc) => !acc.isDemo && acc.isEnabled)
      .map((acc) => ({
        id: acc.id,
        provider: acc.provider,
        name: acc.name,
        email: acc.email,
        color: acc.color,
        icon: acc.icon,
        calendarEnabled: acc.calendarEnabled !== false
      }))
    const answer = { deviceId: device.id, deviceKey: device.key, desktopId: this.desktopId(), hostName: hostname(), accounts }
    return {
      status: 200,
      body: { ok: true, answer: sealPairingAnswer(agreed.key, answer, (n) => randomBytes(n), DESKTOP_SEAL_OPTIONS) }
    }
  }

  /**
   * The invite a request names, when its conversation belongs to an account this phone was shown.
   * Every invite action goes through this, so a phone can never act on another account's meeting.
   */
  private sharedInvite(
    body: Record<string, unknown>
  ): { threadId: string; messageId: string; accountId: string; invite: CalendarInvite } | null {
    const threadId = typeof body.threadId === 'string' ? body.threadId.trim() : ''
    const messageId = typeof body.messageId === 'string' ? body.messageId.trim() : ''
    if (!threadId || !messageId) return null
    const thread = this.db.getThreadDetail(threadId)
    if (!this.isSharedThread(thread)) return null
    const message = thread.messages.find((m) => m.id === messageId)
    if (!message?.calendarInvite || this.isWithheldMessage(message.accountId, message)) return null
    return { threadId, messageId, accountId: message.accountId, invite: message.calendarInvite }
  }

  /**
   * The accounts a request is about: all shared ones when it names no list, else the shared ones among those it
   * names. That can be none, and is then never widened: the phone names what its account filter leaves.
   */
  private requestedAccountIds(body: Record<string, unknown>): string[] {
    const shared = this.sharedAccountIds()
    if (body.accountIds === undefined || body.accountIds === null) return shared
    const named: unknown[] = Array.isArray(body.accountIds) ? body.accountIds : []
    return shared.filter((id) => named.includes(id))
  }

  private sharedAccountIds(): string[] {
    return this.db
      .listAccounts()
      .filter((acc) => !acc.isDemo && acc.isEnabled)
      .map((acc) => acc.id)
  }

  /** The folders of one shared account as a phone sees them: hidden folders stay on the desktop. */
  private listSharedFolders(accountId: string): Array<ReturnType<typeof folderPayload>> {
    if (typeof this.db.listFolders !== 'function') return []
    return this.db
      .listFolders([accountId])
      .filter((f) => !f.isHidden)
      .map(folderPayload)
  }

  /** A folder the person made and shows, in an account this phone was shown; system folders are never returned. */
  private sharedCustomFolder(folderId: unknown): Folder | null {
    if (typeof folderId !== 'string' || !folderId.trim()) return null
    const folder = this.db.getFolderById(folderId.trim())
    if (!folder || folder.role !== 'custom' || folder.isHidden || !this.isSharedAccount(folder.accountId)) return null
    return folder
  }

  /**
   * Records a change already made locally in the companion outbox, then hands it to SyncManager
   * without waiting, so a slow mail server never holds up the phone's request.
   */
  private handOffToRemote(
    threadIds: string[],
    action: PendingCompanionMutation['action'],
    targetRole: Folder['role'] | undefined,
    snapshots: NonNullable<PendingCompanionMutation['snapshots']>,
    targetFolderName: string | undefined
  ): void {
    const createdAt = Date.now()
    const entries: PendingCompanionMutation[] = threadIds.map((threadId) => ({
      id: `${createdAt}-${randomBytes(6).toString('hex')}`,
      threadId,
      action,
      targetRole,
      targetFolderName,
      snapshots: snapshots.filter((s) => s.threadId === threadId),
      createdAt
    }))
    this.saveMutationOutbox([...this.loadMutationOutbox(), ...entries])
    for (const entry of entries) this.inFlightMutationIds.add(entry.id)
    const affectedAccounts = new Set(snapshots.map((s) => s.accountId).filter(Boolean))
    if (affectedAccounts.size > 0) {
      for (const accountId of affectedAccounts) this.bumpMailRevision(accountId)
    } else {
      this.bumpMailRevision()
    }
    this.broadcastDataUpdated()
    void Promise.resolve()
      .then(() =>
        this.syncManager.syncThreadMutationToRemote(threadIds, action, targetRole, snapshots, targetFolderName)
      )
      .then(() => {
        const done = new Set(entries.map((e) => e.id))
        this.saveMutationOutbox(this.loadMutationOutbox().filter((e) => !done.has(e.id)))
      })
      .catch(() => {
        // Left in companion_mutation_outbox for the next start
      })
      .finally(() => {
        for (const entry of entries) this.inFlightMutationIds.delete(entry.id)
      })
  }

  /**
   * Moves conversations into another shared account. The same request arriving again (the phone
   * tries each of the desktop's addresses in turn) joins the move already running, or gets the
   * answer of the one that just finished, so mail is never copied twice.
   */
  private async moveToAccount(
    threadIds: string[],
    targetAccountId: string,
    role: Folder['role'],
    folderName: string | undefined
  ): Promise<CrossAccountMoveResult | 'pending'> {
    const key = JSON.stringify([[...threadIds].sort(), targetAccountId, role, folderName || ''])
    let run = this.crossAccountMoves.get(key)
    if (!run) {
      run = this.syncManager
        .moveThreadsToAccount(threadIds, targetAccountId, role, folderName)
        .catch(
          (err: unknown): CrossAccountMoveResult => ({
            ok: false,
            movedThreads: 0,
            movedMessages: 0,
            error: err instanceof Error ? err.message : String(err)
          })
        )
        .then((result) => {
          this.bumpMailRevision()
          this.broadcastDataUpdated()
          const forget = setTimeout(() => this.crossAccountMoves.delete(key), CROSS_ACCOUNT_MOVE_REMEMBER_MS)
          forget.unref?.()
          return result
        })
      this.crossAccountMoves.set(key, run)
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const waited = new Promise<'pending'>((resolve) => {
      timer = setTimeout(() => resolve('pending'), CROSS_ACCOUNT_MOVE_REPLY_MS)
      timer.unref?.()
    })
    try {
      return await Promise.race([run, waited])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Full payloads for a list of threads, bodies left out for messages the phone already holds.
   * Reads metadata first and yields between batches so a large reply never freezes the main thread.
   * One reply carries a bounded amount: the newest messages go in first, the ones that do not fit are
   * left out and `complete` is false, so the phone's next request gets them.
   */
  private async hydrateThreads(
    threads: ThreadSummary[],
    knownIds: Set<string>,
    knownHashes: Set<string>,
    opts?: {
      maxReplyBytes?: number
      stopOnBudget?: boolean
      skipThreadHashes?: ReadonlyMap<string, string>
      collectThreadHashes?: Map<string, string>
      collectKnownMessageIds?: Set<string>
    }
  ): Promise<{ threads: HydratedCompanionThread[]; complete: boolean; held: number; processedCount: number }> {
    const hydratedThreads: HydratedCompanionThread[] = []
    const stopOnBudget = opts?.stopOnBudget === true
    const maxReplyBytes = Math.min(REPLY_MAIL_MAX, Math.max(COMPANION_SYNC_MIN_PAGE_BYTES, opts?.maxReplyBytes ?? REPLY_MAIL_MAX))
    const skipThreadHashes = opts?.skipThreadHashes
    const collectThreadHashes = opts?.collectThreadHashes
    const collectKnownMessageIds = opts?.collectKnownMessageIds
    const needThreadHash = Boolean(skipThreadHashes || collectThreadHashes)
    let room = maxReplyBytes
    let htmlRead = 0
    let complete = true
    // How many of these messages the phone already holds
    let held = 0
    let processedCount = 0
    let stoppedEarly = false
    const hidden = this.hiddenFolderKeys([...new Set(threads.map((t) => t.accountId))])
    const useMetadataLookup = typeof this.db.getThreadMetadata === 'function'
    const useBatchBodyLookup = typeof this.db.getMessageBodies === 'function'
    for (let batchStart = 0; batchStart < threads.length && !stoppedEarly; batchStart += SYNC_HYDRATE_BATCH_SIZE) {
      // Yield to the event loop between batches so large /sync responses never freeze Electron's main thread
      if (batchStart > 0) {
        await yieldToEventLoop()
      }
      const batch = threads.slice(batchStart, batchStart + SYNC_HYDRATE_BATCH_SIZE)
      const batchDetails = batch.map((t) => ({
        thread: t,
        detail: useMetadataLookup
          ? this.db.getThreadMetadata(t.id, { includeAttachments: true })
          : this.db.getThreadDetail(t.id)
      }))

      const omittedByMsgId = new Map<string, boolean>()
      for (const { detail } of batchDetails) {
        for (const m of detail?.messages || []) {
          // Only the desktop's own id says which message the phone holds: a sender can reuse a Message-ID
          omittedByMsgId.set(m.id, knownIds.has(m.id) || (knownHashes.size > 0 && knownHashes.has(hashCompanionMessageId(m.id))))
        }
      }

      // The metadata lookup leaves invites out; they are read for this batch in one query
      const invitesById =
        useMetadataLookup && typeof this.db.getMessageCalendarInvites === 'function'
          ? this.db.getMessageCalendarInvites(Array.from(omittedByMsgId.keys()))
          : null

      for (let localIdx = 0; localIdx < batchDetails.length; localIdx++) {
        const globalIdx = batchStart + localIdx
        const { thread: t, detail } = batchDetails[localIdx]
        const maySkipUnchanged = Boolean(skipThreadHashes?.has(t.id))
        if (stopOnBudget && hydratedThreads.length > 0 && room <= 0 && !maySkipUnchanged) {
          complete = false
          stoppedEarly = true
          break
        }
        const detailMessages = (detail?.messages || []).filter((m) => !this.isWithheldMessage(t.accountId, m, hidden))
        const unsubscribe = threadUnsubscribeMessage(detailMessages)
        const threadAccount = this.db.getAccount(t.accountId)
        const implicitEvent =
          typeof this.db.getThreadAiMeta === 'function' ? this.db.getThreadAiMeta(t.id)?.implicitEvent : null
        const payloads: HydratedCompanionThread['messages'] = []
        const payloadSizes: number[] = []
        const allowFullFirst = stopOnBudget && hydratedThreads.length === 0
        let threadRoom = allowFullFirst || maySkipUnchanged ? REPLY_MAIL_MAX : room
        let threadHtmlRead = 0
        let threadComplete = true
        let threadHeld = 0
        let threadPayloadBytes = 0
        let threadOverflowedPage = false
        for (const m of [...detailMessages].reverse()) {
          const invite = invitesById ? invitesById.get(m.id) : m.calendarInvite
          const bodyOmitted = omittedByMsgId.get(m.id) ?? false
          if (bodyOmitted) threadHeld++
          const body =
            bodyOmitted || threadRoom <= 0
              ? { bodyText: '', bodyHtml: '' }
              : (useMetadataLookup && useBatchBodyLookup
                  ? this.db.getMessageBodies([m.id], REPLY_BODY_MAX + 1).get(m.id)
                  : undefined) || { bodyText: m.bodyText || '', bodyHtml: m.bodyHtml || '' }
          // Pictures stored inside a message can make it many times longer than all of its text and layout
          if (wireSize(body.bodyHtml) > REPLY_BODY_MAX) {
            const cutShort = useMetadataLookup && useBatchBodyLookup && body.bodyHtml.length > REPLY_BODY_MAX
            const html = (cutShort && this.db.getMessageBodies([m.id]).get(m.id)?.bodyHtml) || body.bodyHtml
            threadHtmlRead += html.length
            body.bodyHtml = html.replace(/data:image\/[^"'\s)<>]*/gi, PICTURE_ON_REQUEST)
            await yieldToEventLoop()
          }
          // Half a page of HTML is not a page, so a message that is too long is sent as the start of its text
          const tooLong = wireSize(body.bodyText) > REPLY_BODY_MAX || wireSize(body.bodyHtml) > REPLY_BODY_MAX
          const payload = {
            id: m.id,
            remoteId: m.remoteId,
            messageId: m.messageIdHeader || undefined,
            messageIdHeader: m.messageIdHeader || m.id,
            fromName: m.from?.name || m.from?.email || 'Unknown',
            fromEmail: m.from?.email || '',
            to: normalizeAddrList(m.to),
            cc: normalizeAddrList(m.cc),
            bcc: normalizeAddrList(m.bcc),
            subject: m.subject,
            snippet: m.snippet,
            bodyText: tooLong ? cutBody(body.bodyText || m.snippet || '') : body.bodyText,
            bodyHtml: tooLong ? '' : body.bodyHtml,
            bodyOmitted,
            sentAt: m.date,
            // Where this one message is filed: a conversation holds mail from several folders
            folderRole: m.folderRole || t.folderRole,
            folderName: m.folderName || undefined,
            labels: Array.isArray(m.labels) ? m.labels : [],
            isRead: m.isRead,
            isStarred: m.isStarred,
            isSelf: m.isSent,
            senderVerified: m.senderVerified,
            listUnsubscribe: formatListUnsubscribe(m.unsubscribeUrl, m.unsubscribeMailto),
            ...(invite ? { calendarInvite: invitePayload(invite, threadAccount) } : {}),
            attachments: (m.attachments || [])
              .filter((a) => !a.isInline)
              .map((a) => ({
                id: a.id,
                filename: a.filename,
                mimeType: a.mimeType || 'application/octet-stream',
                contentType: a.mimeType || 'application/octet-stream',
                size: a.size || 0
              }))
          }
          let size = wireSize(JSON.stringify(payload))
          // With its text already bounded, only absurd lists or a huge subject make one message this large
          if (size > REPLY_MESSAGE_MAX) {
            const cut = <T>(list: T[] | undefined): T[] => (list || []).slice(0, 100)
            Object.assign(payload, {
              to: cut(payload.to),
              cc: cut(payload.cc),
              bcc: cut(payload.bcc),
              labels: cut(payload.labels),
              attachments: cut(payload.attachments),
              subject: payload.subject.slice(0, 1000),
              snippet: payload.snippet.slice(0, 1000)
            })
            size = wireSize(JSON.stringify(payload))
          }
          if (size > threadRoom) {
            if (stopOnBudget && !allowFullFirst && !maySkipUnchanged) {
              threadOverflowedPage = true
              break
            }
            threadRoom = 0
            if (!bodyOmitted) threadComplete = false
            continue
          }
          threadRoom = htmlRead + threadHtmlRead > REPLY_HTML_READ_MAX ? 0 : threadRoom - size
          threadPayloadBytes += size
          payloads.unshift(payload)
          payloadSizes.unshift(size)
        }
        if (threadOverflowedPage) {
          complete = false
          stoppedEarly = true
          break
        }
        if (payloads.length === 0 && detailMessages.length > 0) {
          if (!threadComplete) complete = false
          held += threadHeld
          processedCount = globalIdx + 1
          continue
        }
        const hydratedThread: HydratedCompanionThread = {
          id: t.id,
          subject: t.subject.slice(0, 1000),
          snippet: t.snippet,
          latestFrom: t.latestFrom,
          lastMessageAt: t.lastMessageAt,
          messageCount: t.messageCount,
          isRead: t.isRead,
          isStarred: t.isStarred,
          isReplied: detailMessages.some((m) => m.isSent),
          hasAttachments: t.hasAttachments,
          category: t.category,
          folderRole: t.folderRole,
          folderName: t.folderName || undefined,
          labels: Array.isArray(t.labels) ? t.labels : [],
          signInCode: t.signInCode,
          scamWarning: t.scamWarning,
          trackersBlocked: t.trackersBlocked ?? 0,
          listUnsubscribe: formatListUnsubscribe(unsubscribe?.unsubscribeUrl, unsubscribe?.unsubscribeMailto),
          ...(implicitEvent ? { implicitEvent: implicitEventPayload(implicitEvent) } : {}),
          messages: payloads
        }
        const threadHash = needThreadHash ? hashHydratedThread(hydratedThread, knownIds) : ''
        if (skipThreadHashes && threadComplete && skipThreadHashes.get(t.id) === threadHash) {
          collectThreadHashes?.set(t.id, threadHash)
          if (collectKnownMessageIds) {
            for (const p of payloads) collectKnownMessageIds.add(p.id)
          }
          held += threadHeld
          processedCount = globalIdx + 1
          continue
        }

        const shellBytes = stopOnBudget
          ? wireSize(JSON.stringify({ ...hydratedThread, messages: [] }))
          : 0
        const threadTotalBytes = threadPayloadBytes + shellBytes

        if (stopOnBudget) {
          if (!allowFullFirst && (!threadComplete || threadTotalBytes > room)) {
            complete = false
            stoppedEarly = true
            break
          }
          hydratedThreads.push(hydratedThread)
          held += threadHeld
          htmlRead += threadHtmlRead
          room = htmlRead > REPLY_HTML_READ_MAX ? 0 : Math.max(0, room - threadTotalBytes)
          if (collectKnownMessageIds) {
            for (const p of payloads) {
              if (!p.bodyOmitted || knownIds.has(p.id) || (knownHashes.size > 0 && knownHashes.has(hashCompanionMessageId(p.id)))) {
                collectKnownMessageIds.add(p.id)
              }
            }
          }
          if (threadComplete) {
            if (collectThreadHashes) collectThreadHashes.set(t.id, threadHash)
            processedCount = globalIdx + 1
          } else {
            // Mega-thread exceeded REPLY_MAIL_MAX on slot 0: leave processedCount at globalIdx so
            // the next page delivers its remaining messages while skipping the ones just sent.
            complete = false
            stoppedEarly = true
            break
          }
        } else {
          // Non-paginated legacy mode: if we hydrated with REPLY_MAIL_MAX to test skipThreadHashes
          // and the thread turned out to have changed, enforce the remaining `room` budget now.
          if (maySkipUnchanged && threadPayloadBytes > room) {
            const fitted: HydratedCompanionThread['messages'] = []
            let localRoom = room
            let fittedComplete = threadComplete
            for (let i = payloads.length - 1; i >= 0; i--) {
              const sz = payloadSizes[i]
              if (sz > localRoom) {
                localRoom = 0
                if (!payloads[i].bodyOmitted) fittedComplete = false
                continue
              }
              localRoom -= sz
              fitted.unshift(payloads[i])
            }
            if (!fittedComplete) complete = false
            held += threadHeld
            htmlRead += threadHtmlRead
            room = htmlRead > REPLY_HTML_READ_MAX ? 0 : localRoom
            if (fitted.length > 0 || detailMessages.length === 0) {
              hydratedThreads.push({ ...hydratedThread, messages: fitted })
              if (collectKnownMessageIds) {
                for (const p of fitted) {
                  if (!p.bodyOmitted || knownIds.has(p.id) || (knownHashes.size > 0 && knownHashes.has(hashCompanionMessageId(p.id)))) {
                    collectKnownMessageIds.add(p.id)
                  }
                }
              }
              if (fittedComplete && collectThreadHashes) {
                collectThreadHashes.set(t.id, threadHash)
              }
            }
            processedCount = globalIdx + 1
            continue
          }
          if (!threadComplete) complete = false
          held += threadHeld
          htmlRead += threadHtmlRead
          room = htmlRead > REPLY_HTML_READ_MAX ? 0 : Math.max(0, room - threadPayloadBytes)
          hydratedThreads.push(hydratedThread)
          if (collectKnownMessageIds) {
            for (const p of payloads) {
              if (!p.bodyOmitted || knownIds.has(p.id) || (knownHashes.size > 0 && knownHashes.has(hashCompanionMessageId(p.id)))) {
                collectKnownMessageIds.add(p.id)
              }
            }
          }
          if (threadComplete && collectThreadHashes) {
            collectThreadHashes.set(t.id, threadHash)
          }
          processedCount = globalIdx + 1
        }
      }
    }
    return { threads: hydratedThreads, complete, held, processedCount }
  }

  /**
   * True once a phone may be told it has this state of an account's mail: when the reply carries all
   * of it, or after many replies in a row from which it kept nothing, so it never fetches the same mail
   * for ever.
   */
  private syncIsSettled(syncKey: string, token: string, mail: { complete: boolean; held: number }): boolean {
    const before = this.partialSyncs.get(syncKey)
    const count = before?.token === token && mail.held <= before.held ? before.count + 1 : 1
    if (mail.complete || count >= MAX_PARTIAL_SYNCS) {
      this.partialSyncs.delete(syncKey)
      return true
    }
    this.partialSyncs.set(syncKey, { token, held: mail.held, count })
    return false
  }

  // What an authenticated, paired phone may do
  private async route(path: string, body: Record<string, unknown>, phone = NO_CALLER): Promise<CompanionReply> {
    if (path === '/accounts') {
      const accounts = this.db
        .listAccounts()
        .filter((acc) => !acc.isDemo && acc.isEnabled)
        .map((acc) => ({
          id: acc.id,
          provider: acc.provider,
          name: acc.name,
          email: acc.email,
          color: acc.color,
          icon: acc.icon,
          calendarEnabled: acc.calendarEnabled !== false
        }))
      return { status: 200, body: { ok: true, accounts } }
    }

    if (path === '/sync') {
      const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
      const limit = Math.min(SYNC_MAX_LIMIT, Math.max(10, Number(body.limit) || SYNC_DEFAULT_LIMIT))
      const includeCalendar = body.includeCalendar !== false
      const includeFolders = body.includeFolders !== false
      const clientMailSyncToken = typeof body.mailSyncToken === 'string' ? body.mailSyncToken : ''
      const clientCalendarFingerprint =
        typeof body.calendarFingerprint === 'string' ? body.calendarFingerprint : ''
      const clientOmittedKnown = body.omitKnownMessages === true
      const rawPageBytes = typeof body.pageBytes === 'number' && Number.isFinite(body.pageBytes) ? Math.floor(body.pageBytes) : 0
      const pageBytes =
        rawPageBytes > 0
          ? Math.min(REPLY_MAIL_MAX, Math.max(COMPANION_SYNC_MIN_PAGE_BYTES, rawPageBytes))
          : 0
      const clientCursor = typeof body.cursor === 'string' && body.cursor.trim().length > 0 ? body.cursor.trim() : ''
      const { knownIds, knownHashes } = parseKnownMessages(body)
      if (!accountId || !this.isSharedAccount(accountId)) {
        return { status: 400, body: { ok: false, error: 'Unknown account' } }
      }

      const now = Date.now()
      const deviceKey = `${phone.deviceId}|${accountId}`
      const deviceState = this.deviceSyncState.get(deviceKey)
      const activePageSession =
        pageBytes > 0 && clientCursor
          ? this.getSyncPageSession(clientCursor, deviceKey, includeFolders, limit, now)
          : null
      const calendarDayBucket = utcDayBucket(now)
      const mailRevision = this.getMailRevision(accountId)
      const dbMailVersion =
        typeof this.db.getAccountMailChangeVersion === 'function'
          ? this.db.getAccountMailChangeVersion(accountId)
          : 0
      const calendarRevision = this.calendarRevision
      const cacheKey = `${accountId}|${includeFolders ? 1 : 0}|${limit}`
      const cached = this.syncMetadataCache.get(cacheKey)

      const mailCacheValid = Boolean(
        cached &&
          cached.mailRevision === mailRevision &&
          cached.dbMailVersion === dbMailVersion &&
          (cached.nextSnoozeExpiryAt === null || cached.nextSnoozeExpiryAt > now)
      )
      const calendarCacheValid = Boolean(
        cached &&
          cached.calendarFingerprint !== undefined &&
          cached.calendarDayBucket === calendarDayBucket &&
          cached.calendarRevision === calendarRevision
      )
      const mailCacheUnchanged = Boolean(
        !clientCursor && mailCacheValid && clientMailSyncToken && clientMailSyncToken === cached!.mailSyncToken
      )
      const calendarCacheUnchanged =
        !includeCalendar ||
        Boolean(
          calendarCacheValid &&
            clientCalendarFingerprint &&
            clientCalendarFingerprint === cached!.calendarFingerprint
        )

      if (mailCacheUnchanged && calendarCacheUnchanged) {
        return {
          status: 200,
          body: {
            ok: true,
            syncedAt: now,
            unchanged: true,
            mailSyncToken: cached!.mailSyncToken,
            inboxThreadIds: cached!.inboxThreadIds,
            inboxTruncated: cached!.inboxTruncated,
            threads: [],
            calendarEvents: [],
            ...(includeCalendar && cached!.calendarFingerprint
              ? { calendarFingerprint: cached!.calendarFingerprint }
              : {}),
            calendarSynced: false,
            incrementalCapable: true
          }
        }
      }

      let inboxThreadIds: string[]
      let inboxTruncated: boolean
      let combinedThreads: ThreadSummary[] = []
      let folderList: Array<ReturnType<typeof folderPayload>>
      let mailSyncToken: string
      let nextSnoozeExpiryAt: number | null
      let mailUnchanged: boolean

      if (mailCacheUnchanged) {
        inboxThreadIds = cached!.inboxThreadIds
        inboxTruncated = cached!.inboxTruncated
        folderList = cached!.folderList
        mailSyncToken = cached!.mailSyncToken
        nextSnoozeExpiryAt = cached!.nextSnoozeExpiryAt
        mailUnchanged = true
      } else {
        const hidden = this.hiddenFolderKeys([accountId])
        const inboxAll = this.db.listThreads({
          accountIds: [accountId],
          mailbox: 'inbox',
          limit: SYNC_INBOX_ID_LIMIT
        })
        inboxThreadIds = inboxAll.map((t) => t.id)
        inboxTruncated = inboxThreadIds.length >= SYNC_INBOX_ID_LIMIT

        const inboxThreads = inboxAll.slice(0, limit)
        const seenThreadIds = new Set<string>(inboxThreads.map((t) => t.id))
        combinedThreads = [...inboxThreads]
        if (includeFolders) {
          for (const mailbox of EXTRA_SYNC_FOLDERS) {
            const folderThreads = this.db.listThreads({
              accountIds: [accountId],
              mailbox,
              limit: SYNC_EXTRA_FOLDER_LIMIT
            })
            for (const t of folderThreads) {
              if (seenThreadIds.has(t.id) || this.isWithheld(t, hidden)) continue
              seenThreadIds.add(t.id)
              combinedThreads.push(t)
            }
          }
        }

        // The account's folder list rides along with changed mail, so the phone's folder pane and
        // Move-to-Folder picker follow folders made, renamed or removed on the desktop.
        folderList = this.listSharedFolders(accountId)
        mailSyncToken = createHash('sha256')
          .update(
            [
              includeFolders ? 'folders:1' : 'folders:0',
              `inbox:${inboxThreadIds.join(',')}`,
              ...folderList.map((f) => `folder:${f.id}|${f.name}|${f.role}|${f.parentPath ?? ''}|${f.sortOrder}`),
              ...combinedThreads.map(
                (t) =>
                  `${t.id}|${t.folderRole}|${t.folderName || ''}|${t.category}|${t.isRead ? 1 : 0}|${t.isStarred ? 1 : 0}|${t.messageCount}|${t.lastMessageAt}|${t.hasAttachments ? 1 : 0}|${t.trackersBlocked ?? 0}|${t.subject}|${t.snippet}|${(t.labels || []).join(',')}|${t.signInCode || ''}|${t.scamWarning || ''}|${t.unsubscribeUrl || ''}|${t.latestFrom?.name || ''}|${t.latestFrom?.email || ''}`
              )
            ].join('\n')
          )
          .digest('hex')
          .slice(0, 24)
        nextSnoozeExpiryAt =
          typeof this.db.getNextInboxSnoozeExpiry === 'function'
            ? this.db.getNextInboxSnoozeExpiry(accountId, now)
            : null
        mailUnchanged = Boolean(!clientCursor && clientMailSyncToken && clientMailSyncToken === mailSyncToken)
      }

      let calendarRoom = REPLY_CALENDAR_MAX
      let calendarCut = false
      let events: Array<{
        id: string
        calendarId: string
        calendarName: string
        remoteId: string
        title: string
        description: string
        location: string
        startAt: number
        endAt: number
        allDay: boolean
        meetingUrl: string | undefined
        attendees: NonNullable<ReturnType<GlassmailDB['listCalendarEvents']>[number]['attendees']>
        status: CalendarEvent['status']
        readOnly: boolean
      }> = []
      let calendarFingerprint: string | undefined
      let calendarUnchanged: boolean

      if (mailUnchanged && calendarCacheUnchanged) {
        calendarFingerprint = includeCalendar ? cached!.calendarFingerprint : undefined
        calendarUnchanged = true
      } else {
        events = includeCalendar
          ? this.db
              .listCalendarEvents(now - 7 * UTC_DAY_MS, now + 35 * UTC_DAY_MS, [accountId])
              .map((ev) => ({
                id: ev.id,
                calendarId: ev.calendarId,
                calendarName: ev.calendarName,
                remoteId: ev.remoteId,
                title: ev.title,
                description: ev.description || '',
                location: ev.location || '',
                startAt: ev.startAt,
                endAt: ev.endAt,
                allDay: ev.allDay,
                meetingUrl: ev.meetingUrl,
                attendees: ev.attendees || [],
                status: ev.status,
                readOnly: Boolean(ev.readOnly)
              }))
              .flatMap((ev) => {
                let size = wireSize(JSON.stringify(ev))
                // The phone removes what a reply leaves out, so an event is made short before it is left out
                if (size > calendarRoom) {
                  ev = { ...ev, description: ev.description && EVENT_CUT_NOTICE, attendees: ev.attendees.slice(0, 10) }
                  size = wireSize(JSON.stringify(ev))
                }
                calendarRoom -= size
                if (calendarRoom > -REPLY_CALENDAR_MAX) return [ev]
                calendarCut = true
                return []
              })
          : []

        calendarFingerprint = includeCalendar
          ? createHash('sha256')
              .update(
                [...events]
                  .sort((a, b) => a.id.localeCompare(b.id))
                  .map(
                    (ev) =>
                      `${ev.id}|${ev.calendarId}|${ev.title}|${ev.location}|${ev.description}|${ev.startAt}|${ev.endAt}|${ev.allDay ? 1 : 0}|${ev.meetingUrl || ''}|${ev.status}|${ev.attendees.map((a) => a.status || '').join()}`
                  )
                  .join('\n')
              )
              .digest('hex')
              .slice(0, 24)
          : undefined

        calendarUnchanged =
          !includeCalendar ||
          Boolean(clientCalendarFingerprint && calendarFingerprint && clientCalendarFingerprint === calendarFingerprint)
      }

      this.storeSyncMetadataCache(cacheKey, {
        accountId,
        includeFolders,
        limit,
        mailRevision,
        dbMailVersion,
        mailSyncToken,
        inboxThreadIds,
        inboxTruncated,
        folderList,
        nextSnoozeExpiryAt,
        calendarDayBucket: includeCalendar
          ? calendarDayBucket
          : calendarCacheValid
            ? cached!.calendarDayBucket
            : null,
        calendarRevision: includeCalendar
          ? calendarRevision
          : calendarCacheValid
            ? cached!.calendarRevision
            : null,
        calendarFingerprint: includeCalendar
          ? calendarFingerprint
          : calendarCacheValid
            ? cached!.calendarFingerprint
            : undefined
      })

      const unchanged = mailUnchanged && calendarUnchanged

      if (unchanged) {
        return {
          status: 200,
          body: {
            ok: true,
            syncedAt: now,
            unchanged: true,
            mailSyncToken,
            inboxThreadIds,
            inboxTruncated,
            threads: [],
            calendarEvents: [],
            ...(calendarFingerprint ? { calendarFingerprint } : {}),
            calendarSynced: false,
            incrementalCapable: true
          }
        }
      }

      if (mailUnchanged) {
        return {
          status: 200,
          body: {
            ok: true,
            syncedAt: now,
            unchanged: false,
            mailSyncToken,
            inboxThreadIds,
            inboxTruncated,
            threads: [],
            calendarEvents: events,
            ...(calendarFingerprint ? { calendarFingerprint } : {}),
            calendarSynced: includeCalendar,
            ...(calendarCut ? { calendarCut } : {}),
            incrementalCapable: true
          }
        }
      }

      const hasMatchingDeviceState = Boolean(
        !clientCursor &&
          deviceState &&
          clientMailSyncToken &&
          deviceState.token === clientMailSyncToken &&
          deviceState.includeFolders === includeFolders &&
          deviceState.limit === limit
      )

      // If a repeated final-page cursor arrives right after the session finished (e.g. a retried
      // final page), answer idempotently with the completed final reply instead of needKnownMessages.
      if (pageBytes > 0 && clientCursor && !activePageSession) {
        const completedKey = `${deviceKey}|${clientCursor}`
        const completed = this.completedPageReplies.get(completedKey)
        if (
          completed &&
          now - completed.createdAt <= SYNC_COMPLETED_FINAL_PAGE_TTL_MS &&
          completed.mailSyncToken === mailSyncToken
        ) {
          return {
            status: 200,
            body: { ...completed.body, syncedAt: now }
          }
        }
      }

      // When a phone omitted its large knownMessageIds list because it assumed this desktop still
      // held per-device state (or an active pagination session), ask it once for knownMessageIds
      // instead of needlessly re-sending full bodies after a desktop restart.
      if (clientOmittedKnown && !hasMatchingDeviceState && !activePageSession) {
        return {
          status: 200,
          body: {
            ok: true,
            syncedAt: now,
            unchanged: false,
            needKnownMessages: true,
            threads: [],
            calendarEvents: [],
            calendarSynced: false,
            incrementalCapable: true
          }
        }
      }

      // Paginated resumable sync path (requested only by phones that pass `pageBytes`)
      if (pageBytes > 0) {
        let session: SyncPageSession
        let targetThreads: ThreadSummary[]
        let skipHashes: ReadonlyMap<string, string> | undefined
        let baseIndex = 0

        if (activePageSession) {
          session = activePageSession.session
          const requestedIndex = activePageSession.requestedIndex
          const requestedPageSeq = activePageSession.requestedPageSeq
          session.updatedAt = now
          // Commit the previous page into delivered/known state ONLY when the client proves it
          // persisted that page by advancing to `pendingPageSeq`. Retrying an uncommitted page
          // (including giant-thread continuations where index stayed the same) discards `pending*`
          // and re-sends full bodies so zero message bodies are ever dropped.
          if (requestedPageSeq === session.pendingPageSeq && session.pendingPageSeq > session.pageSeq) {
            for (const [tid, hash] of session.pendingThreadHashes) {
              session.deliveredThreadHashes.set(tid, hash)
            }
            for (const mid of session.pendingKnownMessageIds) {
              session.knownMessageIds.add(mid)
            }
            session.pageSeq = requestedPageSeq
          }
          session.pendingThreadHashes.clear()
          session.pendingKnownMessageIds.clear()
          if (session.mailSyncToken === mailSyncToken) {
            baseIndex = Math.min(requestedIndex, combinedThreads.length)
            targetThreads = combinedThreads.slice(baseIndex)
            skipHashes = session.incremental ? session.deliveredThreadHashes : undefined
          } else {
            // Mailbox changed while paginated sync was in progress: skip already-delivered
            // unchanged threads and deliver new/changed/remaining ones without losing anything.
            session.mailSyncToken = mailSyncToken
            baseIndex = 0
            targetThreads = combinedThreads
            skipHashes = session.deliveredThreadHashes
          }
        } else {
          const seedHashes = hasMatchingDeviceState ? new Map(deviceState!.threadHashes) : new Map<string, string>()
          const seedKnown = new Set<string>(knownIds)
          if (hasMatchingDeviceState) {
            for (const id of deviceState!.knownMessageIds) seedKnown.add(id)
          }
          session = {
            id: randomBytes(12).toString('base64url'),
            deviceKey,
            accountId,
            includeFolders,
            limit,
            mailSyncToken,
            pageSeq: 0,
            deliveredThreadHashes: seedHashes,
            knownMessageIds: seedKnown,
            pendingPageSeq: 0,
            pendingEnd: 0,
            pendingThreadHashes: new Map<string, string>(),
            pendingKnownMessageIds: new Set<string>(),
            foldersSent: false,
            incremental: hasMatchingDeviceState,
            updatedAt: now
          }
          targetThreads = combinedThreads
          skipHashes = hasMatchingDeviceState ? deviceState!.threadHashes : undefined
        }

        const effectiveKnownIds = new Set<string>(session.knownMessageIds)
        for (const id of knownIds) effectiveKnownIds.add(id)

        const pageThreadHashes = new Map<string, string>()
        const pageKnownIds = new Set<string>()
        const mail = await this.hydrateThreads(targetThreads, effectiveKnownIds, knownHashes, {
          maxReplyBytes: pageBytes,
          stopOnBudget: true,
          skipThreadHashes: skipHashes,
          collectThreadHashes: pageThreadHashes,
          collectKnownMessageIds: pageKnownIds
        })

        const nextIndex = baseIndex + mail.processedCount
        const hasMore = !mail.complete || mail.processedCount < targetThreads.length
        if (hasMore) {
          const nextPageSeq = session.pageSeq + 1
          session.pendingPageSeq = nextPageSeq
          session.pendingEnd = nextIndex
          session.pendingThreadHashes = pageThreadHashes
          session.pendingKnownMessageIds = pageKnownIds
          const sendFoldersNow = !session.foldersSent
          session.foldersSent = true
          this.storeSyncPageSession(session, now)
          return {
            status: 200,
            body: {
              ok: true,
              syncedAt: now,
              unchanged: false,
              hasMore: true,
              nextCursor: `${session.id}:${nextIndex}:${nextPageSeq}`,
              threads: mail.threads,
              ...(sendFoldersNow ? { folders: folderList } : {}),
              calendarEvents: [],
              calendarSynced: false,
              ...(session.incremental ? { incremental: true } : {}),
              incrementalCapable: true
            }
          }
        }

        // Final page of paginated sync: clean up session, commit per-device hashes, emit token + inboxThreadIds
        this.syncPageSessions.delete(session.id)
        for (const [tid, hash] of pageThreadHashes) session.deliveredThreadHashes.set(tid, hash)
        for (const mid of pageKnownIds) session.knownMessageIds.add(mid)
        const currentIds = new Set(combinedThreads.map((t) => t.id))
        const committedHashes = new Map<string, string>()
        for (const [tid, hash] of session.deliveredThreadHashes) {
          if (currentIds.has(tid)) committedHashes.set(tid, hash)
        }
        this.storeDeviceSyncState(deviceKey, {
          token: mailSyncToken,
          includeFolders,
          limit,
          threadHashes: committedHashes,
          knownMessageIds: session.knownMessageIds,
          updatedAt: now
        })
        const finalBody: Record<string, unknown> = {
          ok: true,
          syncedAt: now,
          unchanged: false,
          hasMore: false,
          mailSyncToken,
          inboxThreadIds,
          inboxTruncated,
          threads: mail.threads,
          folders: folderList,
          calendarEvents: events,
          ...(calendarFingerprint ? { calendarFingerprint } : {}),
          calendarSynced: includeCalendar,
          ...(calendarCut ? { calendarCut } : {}),
          ...(session.incremental ? { incremental: true } : {}),
          incrementalCapable: true
        }
        if (clientCursor) {
          this.storeCompletedPageReply(`${deviceKey}|${clientCursor}`, mailSyncToken, finalBody, now)
        }
        return {
          status: 200,
          body: finalBody
        }
      }

      // Single-reply path (legacy clients without `pageBytes`, or single-shot incremental sync)
      const effectiveKnownIds = new Set<string>(knownIds)
      if (hasMatchingDeviceState) {
        for (const id of deviceState!.knownMessageIds) effectiveKnownIds.add(id)
      }
      const nextThreadHashes = new Map<string, string>()
      const nextKnownMessageIds = new Set<string>(effectiveKnownIds)
      const mail = await this.hydrateThreads(combinedThreads, effectiveKnownIds, knownHashes, {
        skipThreadHashes: hasMatchingDeviceState ? deviceState!.threadHashes : undefined,
        collectThreadHashes: nextThreadHashes,
        collectKnownMessageIds: nextKnownMessageIds
      })
      const settled = this.syncIsSettled(deviceKey, mailSyncToken, mail)
      if (settled && mail.complete) {
        this.storeDeviceSyncState(deviceKey, {
          token: mailSyncToken,
          includeFolders,
          limit,
          threadHashes: nextThreadHashes,
          knownMessageIds: nextKnownMessageIds,
          updatedAt: now
        })
      }

      return {
        status: 200,
        body: {
          ok: true,
          syncedAt: now,
          unchanged: false,
          // Without a token the phone asks again, and gets what did not fit
          ...(settled ? { mailSyncToken } : {}),
          inboxThreadIds,
          inboxTruncated,
          threads: mail.threads,
          folders: folderList,
          calendarEvents: events,
          ...(calendarFingerprint ? { calendarFingerprint } : {}),
          calendarSynced: includeCalendar,
          ...(calendarCut ? { calendarCut } : {}),
          ...(hasMatchingDeviceState ? { incremental: true } : {}),
          incrementalCapable: true
        }
      }
    }

    if (path === '/folders') {
      const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
      if (!accountId || !this.isSharedAccount(accountId)) {
        return { status: 400, body: { ok: false, error: 'Unknown account' } }
      }
      return { status: 200, body: { ok: true, folders: this.listSharedFolders(accountId) } }
    }

    if (path === '/folders/threads') {
      const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
      if (!accountId || !this.isSharedAccount(accountId)) {
        return { status: 400, body: { ok: false, error: 'Unknown account' } }
      }
      const folder = this.sharedCustomFolder(body.folderId)
      if (!folder || folder.accountId !== accountId) {
        return { status: 404, body: { ok: false, error: 'Folder not found' } }
      }
      const limit = Math.min(
        FOLDER_THREADS_MAX_LIMIT,
        Math.max(10, Number(body.limit) || FOLDER_THREADS_DEFAULT_LIMIT)
      )
      const { knownIds, knownHashes } = parseKnownMessages(body)
      // One more than asked for tells the phone whether the folder holds more than it was sent
      const listed = this.db.listThreads({
        accountIds: [accountId],
        mailbox: 'inbox',
        folderName: folder.name,
        limit: limit + 1
      })
      const page = listed.slice(0, limit)
      const mail = await this.hydrateThreads(page, knownIds, knownHashes)
      return {
        status: 200,
        body: {
          ok: true,
          folder: folderPayload(folder),
          threadIds: page.map((t) => t.id),
          truncated: listed.length > limit || !mail.complete,
          threads: mail.threads
        }
      }
    }

    if (path === '/folders/create') {
      const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
      if (!accountId || !this.isSharedAccount(accountId)) {
        return { status: 400, body: { ok: false, error: 'Unknown account' } }
      }
      const name = cleanFolderName(body.name)
      if (!name) {
        return { status: 400, body: { ok: false, error: 'Enter a folder name.' } }
      }
      let parentPath: string | undefined
      if (body.parentFolderId !== undefined && body.parentFolderId !== null) {
        const parent = this.sharedCustomFolder(body.parentFolderId)
        if (!parent || parent.accountId !== accountId) {
          return { status: 404, body: { ok: false, error: 'Parent folder not found' } }
        }
        parentPath = parent.path
      }
      const result = await this.syncManager.createFolder({ accountId, name, parentPath })
      if (!result.ok) {
        return { status: 400, body: { ok: false, error: result.error || 'The folder could not be created.' } }
      }
      this.bumpMailRevision(accountId)
      this.broadcastDataUpdated()
      return {
        status: 200,
        body: { ok: true, ...(result.folder ? { folder: folderPayload(result.folder) } : {}) }
      }
    }

    if (path === '/folders/rename') {
      const folder = this.sharedCustomFolder(body.folderId)
      if (!folder) {
        return { status: 404, body: { ok: false, error: 'Folder not found' } }
      }
      const newName = cleanFolderName(body.newName)
      if (!newName) {
        return { status: 400, body: { ok: false, error: 'Enter a folder name.' } }
      }
      const result = await this.syncManager.renameFolder({ folderId: folder.id, newName })
      if (!result.ok) {
        return { status: 400, body: { ok: false, error: result.error || 'The folder could not be renamed.' } }
      }
      this.bumpMailRevision(folder.accountId)
      this.broadcastDataUpdated()
      return {
        status: 200,
        body: { ok: true, ...(result.folder ? { folder: folderPayload(result.folder) } : {}) }
      }
    }

    if (path === '/folders/delete') {
      const folder = this.sharedCustomFolder(body.folderId)
      if (!folder) {
        return { status: 404, body: { ok: false, error: 'Folder not found' } }
      }
      const preview = this.syncManager.getFolderDeletePreview(folder.id)
      if (!preview) {
        return { status: 404, body: { ok: false, error: 'Folder not found' } }
      }
      // A phone removes one folder at a time and never the mail in it: a folder that holds other
      // folders is left for the desktop, which shows what the deletion takes with it.
      if (preview.childCount > 0) {
        return {
          status: 400,
          body: {
            ok: false,
            error: 'This folder contains other folders. Delete it from EveryBox on your computer.'
          }
        }
      }
      const provider = this.db.getAccount(folder.accountId)?.provider
      const result = await this.syncManager.deleteFolder(
        provider === 'gmail'
          ? { folderId: folder.id, strategy: 'remove-label', deleteChildren: false }
          : { folderId: folder.id, strategy: 'move-messages', moveMessagesToRole: 'archive', deleteChildren: false }
      )
      if (!result.ok) {
        return { status: 400, body: { ok: false, error: result.error || 'The folder could not be deleted.' } }
      }
      this.bumpMailRevision(folder.accountId)
      this.broadcastDataUpdated()
      return {
        status: 200,
        body: {
          ok: true,
          keptMessages: preview.messageCount,
          messagesMovedTo: provider === 'gmail' ? null : 'archive'
        }
      }
    }

    if (path === '/move') {
      const threadIds = Array.isArray(body.threadIds)
        ? Array.from(
            new Set(body.threadIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0))
          )
        : []
      if (threadIds.length === 0 || threadIds.length > MOVE_MAX_THREADS) {
        return {
          status: 400,
          body: { ok: false, error: `Choose between 1 and ${MOVE_MAX_THREADS} conversations to move.` }
        }
      }
      const role = typeof body.folderRole === 'string' ? (body.folderRole as Folder['role']) : undefined
      if (!role || !ALLOWED_MOVE_ROLES.has(role)) {
        return { status: 400, body: { ok: false, error: 'Unknown destination folder' } }
      }
      if (body.folderName !== undefined && body.folderName !== null && typeof body.folderName !== 'string') {
        return { status: 400, body: { ok: false, error: 'Unknown destination folder' } }
      }
      const requestedFolderName = typeof body.folderName === 'string' ? body.folderName.trim() : ''
      if (role === 'custom' && !requestedFolderName) {
        return { status: 400, body: { ok: false, error: 'Unknown destination folder' } }
      }
      if (
        body.targetAccountId !== undefined &&
        body.targetAccountId !== null &&
        typeof body.targetAccountId !== 'string'
      ) {
        return { status: 400, body: { ok: false, error: 'Unknown account' } }
      }
      const targetAccountId = typeof body.targetAccountId === 'string' ? body.targetAccountId.trim() : ''
      if (targetAccountId && !this.isSharedAccount(targetAccountId)) {
        return { status: 400, body: { ok: false, error: 'Unknown account' } }
      }

      const details = threadIds.map((id) =>
        typeof this.db.getThreadMetadata === 'function'
          ? this.db.getThreadMetadata(id, { includeDuplicates: true })
          : this.db.getThreadDetail(id, { includeDuplicates: true })
      )
      // Every conversation must be one this phone was shown, or nothing moves
      if (details.some((d) => !this.isSharedThread(d))) {
        return { status: 400, body: { ok: false, error: 'Unknown thread' } }
      }
      const threads = details.filter((d): d is NonNullable<typeof d> => Boolean(d))

      // A custom destination must be a folder that exists in the account the mail ends up in,
      // so a phone can never file mail under a name no folder has.
      const destinationAccountIds = new Set(threads.map((t) => targetAccountId || t.accountId))
      let folderName: string | undefined
      if (role === 'custom') {
        for (const destAccountId of destinationAccountIds) {
          const folder = this.db.getFolderByName(destAccountId, requestedFolderName)
          if (!folder || folder.role !== 'custom' || folder.isHidden) {
            return { status: 404, body: { ok: false, error: 'Folder not found' } }
          }
          folderName = folder.name
        }
        // Two accounts may spell the same folder differently; each move below names its own
        if (destinationAccountIds.size > 1) folderName = requestedFolderName
      } else if (role === 'inbox') {
        folderName = 'Inbox'
      }

      const sameAccount = threads.filter((t) => !targetAccountId || t.accountId === targetAccountId)
      const crossAccount = threads.filter((t) => targetAccountId && t.accountId !== targetAccountId)

      if (sameAccount.length > 0 && typeof body.spam === 'boolean') {
        // Spam or Not spam on the phone: the folder says the same, for a desktop that does not know of it yet
        const spam = body.spam
        const { threadIds: markedIds, snapshots } = markSpam(
          this.db,
          sameAccount.map((t) => t.id),
          spam
        )
        this.handOffToRemote(markedIds, 'move', spam ? 'junk' : 'inbox', snapshots, undefined)
      } else if (sameAccount.length > 0) {
        const sameIds = sameAccount.map((t) => t.id)
        const snapshots = sameAccount.map((t) => ({
          threadId: t.id,
          accountId: t.accountId,
          folderRole: t.folderRole,
          folderName: t.folderName,
          messageRemoteIds: t.messages.map((m) => m.remoteId),
          messageFolders: t.messages.map((m) => ({
            id: m.id,
            remoteId: m.remoteId,
            messageIdHeader: m.messageIdHeader,
            folderRole: m.folderRole,
            folderName: m.folderName
          }))
        }))
        this.db.moveThreads(sameIds, role, folderName)
        this.handOffToRemote(sameIds, 'move', role, snapshots, folderName)
      }

      if (crossAccount.length === 0) {
        return { status: 200, body: { ok: true, durable: true, moved: sameAccount.length, movedToAccount: 0 } }
      }

      const crossIds = crossAccount.map((t) => t.id)
      const outcome = await this.moveToAccount(crossIds, targetAccountId, role, folderName)
      if (outcome === 'pending') {
        return {
          status: 200,
          body: { ok: true, durable: true, moved: sameAccount.length, movedToAccount: 0, pending: true }
        }
      }
      if (!outcome.ok) {
        return {
          status: 500,
          body: {
            ok: false,
            moved: sameAccount.length,
            movedToAccount: outcome.movedThreads,
            error: outcome.error || 'The conversations could not be moved to the other account.'
          }
        }
      }
      return {
        status: 200,
        body: { ok: true, durable: true, moved: sameAccount.length, movedToAccount: outcome.movedThreads }
      }
    }

    if (path === '/calendar/create') {
      const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
      if (!accountId || !this.isSharedAccount(accountId)) {
        return { status: 400, body: { ok: false, error: 'Unknown account' } }
      }
      const title = typeof body.title === 'string' ? body.title.trim().slice(0, 500) : ''
      if (!title) {
        return { status: 400, body: { ok: false, error: 'Event title is required' } }
      }
      const startAt = body.startAt
      const endAt = body.endAt
      if (
        typeof startAt !== 'number' ||
        !Number.isFinite(startAt) ||
        typeof endAt !== 'number' ||
        !Number.isFinite(endAt) ||
        endAt < startAt
      ) {
        return { status: 400, body: { ok: false, error: 'Invalid start or end time' } }
      }
      if (body.description !== undefined && body.description !== null && typeof body.description !== 'string') {
        return { status: 400, body: { ok: false, error: 'Invalid event description' } }
      }
      if (body.location !== undefined && body.location !== null && typeof body.location !== 'string') {
        return { status: 400, body: { ok: false, error: 'Invalid event location' } }
      }
      if (body.calendarId !== undefined && body.calendarId !== null && typeof body.calendarId !== 'string') {
        return { status: 400, body: { ok: false, error: 'Invalid calendarId' } }
      }
      if (
        body.attendees !== undefined &&
        body.attendees !== null &&
        (!Array.isArray(body.attendees) || !body.attendees.every((a) => typeof a === 'string'))
      ) {
        return { status: 400, body: { ok: false, error: 'Invalid attendees list' } }
      }

      if (
        body.showAs !== undefined &&
        body.showAs !== null &&
        body.showAs !== 'tentative' &&
        body.showAs !== 'busy'
      ) {
        return { status: 400, body: { ok: false, error: 'Invalid showAs value' } }
      }
      const showAs =
        body.showAs === 'tentative' || body.showAs === 'busy'
          ? (body.showAs as 'tentative' | 'busy')
          : undefined

      const payload: CreateCalendarEventPayload = {
        accountId,
        calendarId: typeof body.calendarId === 'string' && body.calendarId.trim() ? body.calendarId.trim() : undefined,
        title,
        description: typeof body.description === 'string' ? body.description : undefined,
        location: typeof body.location === 'string' ? body.location : undefined,
        startAt,
        endAt,
        allDay: Boolean(body.allDay),
        attendees: Array.isArray(body.attendees) ? (body.attendees as string[]) : undefined,
        recurrence: typeof body.recurrence === 'string' ? body.recurrence : undefined,
        timeZone: typeof body.timeZone === 'string' ? body.timeZone : undefined,
        ...(showAs !== undefined ? { showAs } : {})
      }
      if (payload.recurrence) {
        const { provider, caldavUrl } = this.db.getAccount(accountId) ?? {}
        if (provider === 'outlook-local' || (provider === 'imap' && !caldavUrl)) {
          return { status: 400, body: { ok: false, error: 'This calendar is kept only on your computer, so its events cannot repeat.' } }
        }
      }

      let result: { ok: boolean; id?: string; error?: string }
      if (this.calendarManager) {
        result = await this.calendarManager.createEvent(payload)
      } else {
        const account = this.db.getAccount(accountId)
        if (!account) return { status: 400, body: { ok: false, error: 'Unknown account' } }
        const id = `${account.id}|local|primary|${Date.now()}-${randomBytes(4).toString('hex')}`
        const { description, descriptionHtml } = normalizeEventDescription(payload.description || '')
        const meetingUrl = extractMeetingUrl(`${payload.location || ''}\n${description}`, descriptionHtml)
        this.db.upsertCalendarEvent({
          id,
          accountId: account.id,
          calendarId: payload.calendarId || 'primary',
          calendarName: account.name,
          remoteId: id,
          title: payload.title,
          description,
          descriptionHtml,
          location: payload.location || '',
          meetingUrl,
          organizer: { name: account.name || undefined, email: account.email },
          startAt: payload.startAt,
          endAt: payload.endAt,
          allDay: payload.allDay,
          attendees: (payload.attendees || []).map((email) => ({ email })),
          status: payload.showAs === 'tentative' ? 'tentative' : 'confirmed',
          source: 'local',
          readOnly: false
        })
        result = { ok: true, id }
      }

      if (result.ok) {
        this.bumpCalendarRevision()
        this.broadcastDataUpdated()
      }
      return { status: result.ok ? 200 : 500, body: { ...result } }
    }

    if (path === '/calendar/delete') {
      const rateLimited = this.checkDestructiveRateLimit(phone.deviceId)
      if (rateLimited) return rateLimited
      const eventId = typeof body.eventId === 'string' ? body.eventId.trim() : ''
      if (!eventId) {
        return { status: 400, body: { ok: false, error: 'Missing eventId' } }
      }
      if (body.accountId !== undefined && body.accountId !== null && typeof body.accountId !== 'string') {
        return { status: 400, body: { ok: false, error: 'Invalid accountId' } }
      }
      const requestedAccountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
      const ev = this.db.getCalendarEventById(eventId)
      if (!ev) {
        return { status: 404, body: { ok: false, error: 'Event not found' } }
      }
      if (requestedAccountId && ev.accountId !== requestedAccountId) {
        return { status: 403, body: { ok: false, error: 'Event does not belong to this account' } }
      }
      if (!this.isSharedAccount(ev.accountId)) {
        return { status: 400, body: { ok: false, error: 'Unknown account' } }
      }
      if (ev.readOnly) {
        return { status: 403, body: { ok: false, error: 'Read-only calendar events cannot be deleted' } }
      }

      const allowSeriesDelete = body.allowSeriesDelete === true
      let result: { ok: boolean; error?: string; code?: string }
      if (this.calendarManager) {
        // The phone shows and removes one date unless the user explicitly confirmed deleting the full series
        result = await this.calendarManager.deleteEvent(eventId, !allowSeriesDelete)
      } else {
        this.db.deleteCalendarEvent(eventId)
        result = { ok: true }
      }

      if (result.ok) {
        this.bumpCalendarRevision()
        this.broadcastDataUpdated()
      }
      return {
        status: result.ok ? 200 : result.code === 'caldav_series_only' ? 409 : 500,
        body: { ...result }
      }
    }

    if (path.startsWith('/invite/') || path === '/calendar/update' || path === '/calendar/create-from-implicit') {
      if (!this.calendarManager) {
        return { status: 503, body: { ok: false, error: 'The calendar is not ready yet. Try again in a moment.' } }
      }
    }

    if (path === '/invite/respond') {
      const target = this.sharedInvite(body)
      if (!target) return { status: 404, body: { ok: false, error: 'Invite not found' } }
      const response = body.response
      if (response !== 'accepted' && response !== 'tentative' && response !== 'declined') {
        return { status: 400, body: { ok: false, error: 'Unknown response' } }
      }
      const result = await this.calendarManager!.respondToInvite(
        target.threadId,
        target.messageId,
        response as CalendarRsvpStatus
      )
      if (result.ok) {
        this.bumpCalendarRevision()
        this.bumpMailRevision(target.accountId)
        this.broadcastDataUpdated()
      }
      return { status: result.ok ? 200 : 400, body: { ...result } }
    }

    if (path === '/invite/conflicts') {
      const target = this.sharedInvite(body)
      if (!target) return { status: 404, body: { ok: false, error: 'Invite not found' } }
      // Clashes are looked for in every account the phone was shown, as on the desktop
      const conflicts = this.calendarManager!.inviteConflicts(
        target.threadId,
        target.messageId,
        this.sharedAccountIds()
      )
      return {
        status: 200,
        body: {
          ok: true,
          conflicts: conflicts.slice(0, 20).map((ev) => ({
            id: ev.id,
            accountId: ev.accountId,
            title: ev.title,
            startAt: ev.startAt,
            endAt: ev.endAt,
            calendarName: ev.calendarName
          }))
        }
      }
    }

    if (path === '/invite/remove-cancelled') {
      const target = this.sharedInvite(body)
      if (!target) return { status: 404, body: { ok: false, error: 'Invite not found' } }
      // The manager refuses anything that is not a verified cancellation from the event's organizer
      const result = await this.calendarManager!.removeCancelledInvite(target.threadId, target.messageId)
      if (result.ok) {
        this.bumpCalendarRevision()
        this.bumpMailRevision(target.accountId)
        this.broadcastDataUpdated()
      }
      return { status: result.ok ? 200 : 400, body: { ...result } }
    }

    if (path === '/invite/propose-time') {
      const target = this.sharedInvite(body)
      if (!target) return { status: 404, body: { ok: false, error: 'Invite not found' } }
      if (typeof body.startAt !== 'number' || typeof body.endAt !== 'number') {
        return { status: 400, body: { ok: false, error: 'Invalid start or end time' } }
      }
      if (body.comment !== undefined && body.comment !== null && typeof body.comment !== 'string') {
        return { status: 400, body: { ok: false, error: 'Invalid note' } }
      }
      const result = await this.calendarManager!.proposeNewTime(target.threadId, target.messageId, {
        startAt: body.startAt,
        endAt: body.endAt,
        comment: typeof body.comment === 'string' ? body.comment : undefined
      })
      if (result.ok) {
        this.bumpMailRevision(target.accountId)
        this.broadcastDataUpdated()
      }
      return { status: result.ok ? 200 : 400, body: { ...result } }
    }

    if (path === '/invite/forward') {
      const target = this.sharedInvite(body)
      if (!target) return { status: 404, body: { ok: false, error: 'Invite not found' } }
      if (!Array.isArray(body.to) || !body.to.every((v) => typeof v === 'string')) {
        return { status: 400, body: { ok: false, error: 'Add at least one recipient.' } }
      }
      if (body.note !== undefined && body.note !== null && typeof body.note !== 'string') {
        return { status: 400, body: { ok: false, error: 'Invalid note' } }
      }
      const result = await this.calendarManager!.forwardInvite(target.threadId, target.messageId, {
        to: body.to as string[],
        note: typeof body.note === 'string' ? body.note : undefined
      })
      if (result.ok) {
        this.bumpMailRevision(target.accountId)
        this.broadcastDataUpdated()
      }
      return { status: result.ok ? 200 : 400, body: { ...result } }
    }

    if (path === '/calendar/update') {
      const eventId = typeof body.eventId === 'string' ? body.eventId.trim() : ''
      const ev = eventId ? this.db.getCalendarEventById(eventId) : null
      if (!ev || !this.isSharedAccount(ev.accountId)) {
        return { status: 404, body: { ok: false, error: 'Event not found' } }
      }
      if (ev.readOnly) {
        return { status: 403, body: { ok: false, error: 'Read-only calendar events cannot be edited' } }
      }
      const title = typeof body.title === 'string' ? body.title.trim().slice(0, 500) : ''
      if (!title) return { status: 400, body: { ok: false, error: 'Event title is required' } }
      const { startAt, endAt } = body
      if (
        typeof startAt !== 'number' ||
        !Number.isFinite(startAt) ||
        typeof endAt !== 'number' ||
        !Number.isFinite(endAt) ||
        endAt <= startAt
      ) {
        return { status: 400, body: { ok: false, error: 'Invalid start or end time' } }
      }
      for (const field of ['description', 'location'] as const) {
        if (body[field] !== undefined && body[field] !== null && typeof body[field] !== 'string') {
          return { status: 400, body: { ok: false, error: `Invalid event ${field}` } }
        }
      }
      let attendees: string[] | undefined
      if (body.attendees !== undefined && body.attendees !== null) {
        if (
          !Array.isArray(body.attendees) ||
          body.attendees.length > 50 ||
          !body.attendees.every((v) => typeof v === 'string')
        ) {
          return { status: 400, body: { ok: false, error: 'Invalid event attendees' } }
        }
        const cleaned: string[] = []
        const seen = new Set<string>()
        for (const raw of body.attendees) {
          const trimmed = raw.trim().slice(0, 320)
          if (!trimmed) continue
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
            return { status: 400, body: { ok: false, error: `Invalid attendee email: ${trimmed}` } }
          }
          const key = trimmed.toLowerCase()
          if (seen.has(key)) continue
          seen.add(key)
          cleaned.push(trimmed)
        }
        attendees = cleaned
      }
      if (
        body.sendUpdates !== undefined &&
        body.sendUpdates !== null &&
        body.sendUpdates !== 'all' &&
        body.sendUpdates !== 'none'
      ) {
        return { status: 400, body: { ok: false, error: 'Invalid sendUpdates value' } }
      }
      const sendUpdates =
        body.sendUpdates === 'all' || body.sendUpdates === 'none'
          ? (body.sendUpdates as 'all' | 'none')
          : undefined
      if (
        body.showAs !== undefined &&
        body.showAs !== null &&
        body.showAs !== 'tentative' &&
        body.showAs !== 'busy'
      ) {
        return { status: 400, body: { ok: false, error: 'Invalid showAs value' } }
      }
      const showAs =
        body.showAs === 'tentative' || body.showAs === 'busy'
          ? (body.showAs as 'tentative' | 'busy')
          : undefined
      // Guests are left as they are unless explicitly supplied (e.g. confirming a scheduling hold)
      const result = await this.calendarManager!.updateEvent({
        eventId: ev.id,
        title,
        description:
          typeof body.description === 'string'
            ? body.description.replace(EVENT_CUT_NOTICE, () => ev.description || '')
            : undefined,
        location: typeof body.location === 'string' ? body.location : undefined,
        startAt,
        endAt,
        allDay: Boolean(body.allDay),
        ...(attendees !== undefined ? { attendees } : {}),
        ...(sendUpdates !== undefined ? { sendUpdates } : {}),
        ...(showAs !== undefined ? { showAs } : {})
      })
      if (result.ok) {
        this.bumpCalendarRevision()
        this.broadcastDataUpdated()
      }
      return { status: result.ok ? 200 : 400, body: { ...result } }
    }

    if (path === '/calendar/create-from-implicit') {
      const threadId = typeof body.threadId === 'string' ? body.threadId.trim() : ''
      const thread = threadId
        ? typeof this.db.getThreadMetadata === 'function'
          ? this.db.getThreadMetadata(threadId)
          : this.db.getThreadDetail(threadId)
        : null
      if (!this.isSharedThread(thread)) {
        return { status: 404, body: { ok: false, error: 'Conversation not found' } }
      }
      // The event is the one the desktop found, never one the phone describes
      const implicit = this.db.getThreadAiMeta(thread.id)?.implicitEvent
      if (!implicit) return { status: 404, body: { ok: false, error: 'No event was found in this conversation' } }
      const result = await this.calendarManager!.createEventFromImplicit({
        accountId: thread.accountId,
        threadId: thread.id,
        event: implicit
      })
      if (result.ok) {
        this.bumpCalendarRevision()
        this.bumpMailRevision(thread.accountId)
        this.broadcastDataUpdated()
      }
      return { status: result.ok ? 200 : 400, body: { ...result } }
    }

    if (path === '/mutate') {
      const rawAction = typeof body.action === 'string' ? body.action : ''
      const action = ALLOWED_MUTATE_ACTIONS.has(rawAction)
        ? (rawAction as 'read' | 'unread' | 'star' | 'unstar' | 'archive' | 'unarchive' | 'trash' | 'delete')
        : undefined
      const thread =
        typeof body.threadId === 'string'
          ? typeof this.db.getThreadMetadata === 'function'
            ? this.db.getThreadMetadata(body.threadId)
            : this.db.getThreadDetail(body.threadId)
          : null
      if (!action || !this.isSharedThread(thread)) {
        return { status: 400, body: { ok: false, error: 'Unknown thread or action' } }
      }
      if (action === 'delete') {
        const rateLimited = this.checkDestructiveRateLimit(phone.deviceId)
        if (rateLimited) return rateLimited
      }
      // Mail can only be deleted for good from Trash, as on the desktop
      if (action === 'delete' && thread.folderRole !== 'trash') {
        return { status: 400, body: { ok: false, error: 'Move the conversation to Trash first.' } }
      }
      // Google does not let EveryBox delete mail for good. An older phone app still asks: the mail stays in Trash
      if (action === 'delete' && this.db.getAccount(thread.accountId)?.provider === 'gmail') {
        return { status: 200, body: { ok: true, durable: true } }
      }
      const tid = thread.id
      let remoteAction: PendingCompanionMutation['action']
      let remoteTargetRole: Folder['role'] | undefined
      let remoteTargetFolderName: string | undefined
      let remoteSnapshots: PendingCompanionMutation['snapshots']

      if (action === 'read' || action === 'unread') {
        this.db.setThreadRead([tid], action === 'read')
        remoteAction = action
      } else if (action === 'star' || action === 'unstar') {
        this.db.setThreadStarred([tid], action === 'star')
        remoteAction = action
      } else if (action === 'archive' || action === 'unarchive' || action === 'trash') {
        const role: Folder['role'] =
          action === 'archive' ? 'archive' : action === 'trash' ? 'trash' : 'inbox'
        const targetFolderName = action === 'unarchive' ? 'Inbox' : undefined
        const snapshots = [
          {
            threadId: thread.id,
            accountId: thread.accountId,
            folderRole: thread.folderRole,
            folderName: thread.folderName,
            messageRemoteIds: thread.messages.map((m) => m.remoteId),
            messageFolders: thread.messages.map((m) => ({
              id: m.id,
              remoteId: m.remoteId,
              messageIdHeader: m.messageIdHeader,
              folderRole: m.folderRole,
              folderName: m.folderName
            }))
          }
        ]
        this.db.moveThreads([tid], role, targetFolderName)
        remoteAction = 'move'
        remoteTargetRole = role
        remoteTargetFolderName = targetFolderName
        remoteSnapshots = snapshots
      } else {
        remoteAction = 'delete'
        remoteSnapshots = this.db.deleteMessagesInFolder([tid], 'trash')
      }

      // Durably record in the persistent mutation outbox before handing off to SyncManager's
      // SQLite remote_mutation_outbox, then reply immediately so slow IMAP/Gmail servers never
      // exceed the mobile client's per-URL timeout and trigger duplicate retries across LAN/VPN.
      const outboxEntry: PendingCompanionMutation = {
        id: `${Date.now()}-${randomBytes(6).toString('hex')}`,
        threadId: tid,
        action: remoteAction,
        targetRole: remoteTargetRole,
        targetFolderName: remoteTargetFolderName,
        snapshots: remoteSnapshots,
        createdAt: Date.now()
      }
      this.enqueueMutationOutbox(outboxEntry)
      this.inFlightMutationIds.add(outboxEntry.id)
      this.bumpMailRevision(thread.accountId)
      this.broadcastDataUpdated()
      void Promise.resolve()
        .then(() =>
          this.syncManager.syncThreadMutationToRemote(
            [tid],
            remoteAction,
            remoteTargetRole,
            remoteSnapshots,
            remoteTargetFolderName
          )
        )
        .then(() => {
          this.removeMutationOutbox(outboxEntry.id)
        })
        .catch(() => {
          // Leave in companion_mutation_outbox for next startup/flush if SyncManager handoff threw
        })
        .finally(() => {
          this.inFlightMutationIds.delete(outboxEntry.id)
        })
      return { status: 200, body: { ok: true, durable: true } }
    }

    if (path === '/attachment/fetch') {
      if (!this.fileAccess) {
        return { status: 503, body: { ok: false, error: 'Attachments are not available on this computer yet.' } }
      }
      const threadId = typeof body.threadId === 'string' ? body.threadId.trim() : ''
      const messageId = typeof body.messageId === 'string' ? body.messageId.trim() : ''
      const attachmentId = typeof body.attachmentId === 'string' ? body.attachmentId.trim() : ''
      const offset = Number.isSafeInteger(body.offset) && (body.offset as number) >= 0 ? (body.offset as number) : 0
      const chunkBytes =
        typeof body.chunkBytes === 'number' && Number.isFinite(body.chunkBytes) && body.chunkBytes >= 1
          ? Math.min(COMPANION_FILE_FETCH_MAX_CHUNK_BYTES, Math.floor(body.chunkBytes))
          : COMPANION_FILE_CHUNK_BYTES

      let message:
        | { accountId: string; remoteId: string; folderRole: Folder['role']; folderName?: string }
        | undefined
      let attachment:
        | { id: string; filename: string; mimeType: string; size?: number; remoteAttachmentId?: string }
        | undefined

      if (typeof this.db.getAttachmentAuthMetadata === 'function') {
        const meta = threadId && messageId && attachmentId
          ? this.db.getAttachmentAuthMetadata(threadId, messageId, attachmentId)
          : null
        if (meta && this.isSharedThread(meta.thread) && this.isSharedAccount(meta.message.accountId)) {
          message = meta.message
          attachment = meta.attachment
        }
      } else {
        const thread =
          threadId && messageId
            ? typeof this.db.getThreadMetadata === 'function'
              ? this.db.getThreadMetadata(threadId, { includeAttachments: true })
              : this.db.getThreadDetail(threadId)
            : null
        const foundMessage = this.isSharedThread(thread) ? thread.messages.find((m) => m.id === messageId) : undefined
        message = foundMessage
        attachment = foundMessage?.attachments?.find((a) => a.id === attachmentId)
      }

      if (!message || !attachment || this.isWithheldMessage(message.accountId, message)) {
        return { status: 404, body: { ok: false, error: 'Attachment not found' } }
      }
      if ((attachment.size || 0) > COMPANION_FILE_MAX_BYTES) {
        return { status: 413, body: { ok: false, error: 'This file is larger than 25 MB. Open it on your computer.' } }
      }
      const resolved = await this.fileAccess.resolveAttachment({
        accountId: message.accountId,
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        remoteMessageId: message.remoteId,
        remoteAttachmentId: attachment.remoteAttachmentId,
        folderRole: message.folderRole,
        folderName: message.folderName
      })
      if (!resolved.ok) return { status: 502, body: { ok: false, error: resolved.error } }
      const handle = await open(resolved.filePath, 'r')
      try {
        const size = (await handle.stat()).size
        if (size > COMPANION_FILE_MAX_BYTES) {
          return { status: 413, body: { ok: false, error: 'This file is larger than 25 MB. Open it on your computer.' } }
        }
        if (offset > size) return { status: 400, body: { ok: false, error: 'Offset is past the end of the file' } }
        const length = Math.min(chunkBytes, size - offset)
        const chunk = Buffer.alloc(length)
        if (length > 0) await handle.read(chunk, 0, length, offset)
        return {
          status: 200,
          body: {
            ok: true,
            filename: resolved.safeName,
            mimeType: attachment.mimeType || 'application/octet-stream',
            size,
            offset,
            data: chunk.toString('base64'),
            done: offset + length >= size
          }
        }
      } finally {
        await handle.close()
      }
    }

    if (path === '/attachment/upload') {
      if (!this.fileAccess) {
        return { status: 503, body: { ok: false, error: 'Attachments are not available on this computer yet.' } }
      }
      const uploadId = cleanUploadId(body.uploadId)
      const filePath = uploadId ? this.uploadPath(phone.deviceId, uploadId) : null
      if (!uploadId || !filePath) return { status: 400, body: { ok: false, error: 'Invalid upload' } }
      if (body.discard === true) {
        const run = this.uploadQueue.then(async (): Promise<CompanionReply> => {
          if (this.isScheduledAttachmentInUse(filePath)) {
            return {
              status: 409,
              body: { ok: false, error: 'This uploaded file is attached to a scheduled message and cannot be discarded.' }
            }
          }
          await rm(filePath, { force: true })
          this.recordUploadRemoved(filePath)
          return { status: 200, body: { ok: true, discarded: true } }
        })
        this.uploadQueue = run.catch(() => undefined)
        return run
      }
      const offset = Number.isSafeInteger(body.offset) && (body.offset as number) >= 0 ? (body.offset as number) : -1
      const data = typeof body.data === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(body.data) ? body.data : null
      if (offset < 0 || data === null) return { status: 400, body: { ok: false, error: 'Invalid upload' } }
      const chunk = Buffer.from(data, 'base64')
      if (chunk.length > COMPANION_FILE_CHUNK_BYTES * 2 || offset + chunk.length > COMPANION_FILE_MAX_BYTES) {
        return { status: 413, body: { ok: false, error: 'Files larger than 25 MB cannot be sent from the phone.' } }
      }
      // One piece at a time, so what is checked still holds when the piece is written
      const run = this.uploadQueue.then(() => this.storeUploadPiece(filePath, offset, chunk))
      this.uploadQueue = run.catch(() => undefined)
      return run
    }

    if (path === '/contacts/search') {
      const query = typeof body.query === 'string' ? body.query.slice(0, 120) : ''
      const limit = Math.min(12, Math.max(1, Number(body.limit) || 8))
      const contacts = this.db.searchContacts(query, limit, this.sharedAccountIds()).map((c) => ({
        email: c.email,
        name: c.name || '',
        sentCount: c.sentCount,
        lastContactedAt: c.lastContactedAt
      }))
      return { status: 200, body: { ok: true, contacts } }
    }

    if (path === '/scheduled/list') {
      const shared = this.sharedAccountIds()
      const items = shared.length
        ? this.db.listScheduledEmails(shared).map((s) => ({
            id: s.id,
            accountId: s.accountId,
            to: s.to,
            cc: s.cc,
            bcc: s.bcc,
            subject: s.subject,
            preview: (s.bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 160),
            sendAt: s.sendAt,
            status: s.status,
            error: s.error || undefined,
            attachmentCount: (s.attachments || []).length
          }))
        : []
      return { status: 200, body: { ok: true, scheduled: items } }
    }

    if (path === '/scheduled/cancel') {
      const id = typeof body.id === 'string' ? body.id.trim() : ''
      const item = id ? this.db.getScheduledEmail(id) : null
      if (!item || !this.isSharedAccount(item.accountId)) {
        return { status: 404, body: { ok: false, error: 'Scheduled message not found' } }
      }
      if (item.status !== 'pending' && item.status !== 'failed') {
        return { status: 409, body: { ok: false, error: 'This message has already been sent or cancelled.' } }
      }
      if (this.syncManager.isSendingScheduled(id)) {
        return { status: 409, body: { ok: false, error: 'This message is already being sent.' } }
      }
      this.db.updateScheduledStatus(id, 'cancelled')
      this.db.clearDraftAttachmentPaths(`scheduled:${id}`)
      if (this.calendarManager && typeof this.db.listSchedulingHoldsByDraftKey === 'function') {
        const heldBatches = this.db.listSchedulingHoldsByDraftKey(`scheduled:${id}`, item.accountId)
        if (heldBatches.length > 0) {
          let releasedAny = false
          for (const hb of heldBatches) {
            const r = await this.calendarManager.releaseSchedulingHolds(hb.id).catch(() => ({ ok: false, releasedCount: 0 }))
            if (r.releasedCount > 0 || r.ok) releasedAny = true
          }
          if (releasedAny) this.bumpCalendarRevision()
        }
      }
      // Files that came from a phone were kept only for this message
      const uploadDir = this.fileAccess?.uploadDir
      for (const att of item.attachments || []) {
        if (uploadDir && att.localPath && att.id.startsWith('upload-') && isPathInsideDir(att.localPath, uploadDir)) {
          await rm(att.localPath, { force: true }).catch(() => {})
          this.recordUploadRemoved(att.localPath)
        }
      }
      this.bumpMailRevision(item.accountId)
      this.broadcastDataUpdated()
      return { status: 200, body: { ok: true } }
    }

    if (path === '/snippets/list') {
      return { status: 200, body: { ok: true, snippets: this.db.listSnippets() } }
    }

    if (path === '/snippets/save') {
      const raw = body.snippet && typeof body.snippet === 'object' ? (body.snippet as Record<string, unknown>) : {}
      const id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw.id) ? raw.id : ''
      const title = typeof raw.title === 'string' ? raw.title.trim() : ''
      const snippetBody = typeof raw.body === 'string' ? raw.body : ''
      const shortcut = typeof raw.shortcut === 'string' ? raw.shortcut.trim() : ''
      if (!id || !title || !snippetBody.trim()) {
        return { status: 400, body: { ok: false, error: 'A snippet needs a name and some text.' } }
      }
      if (title.length > SNIPPET_TITLE_MAX || shortcut.length > SNIPPET_SHORTCUT_MAX || snippetBody.length > SNIPPET_BODY_MAX) {
        return { status: 400, body: { ok: false, error: 'That snippet is too long.' } }
      }
      const existing = this.db.listSnippets()
      if (!existing.some((s) => s.id === id) && existing.length >= SNIPPETS_MAX) {
        return { status: 400, body: { ok: false, error: `You can keep up to ${SNIPPETS_MAX} snippets.` } }
      }
      this.db.upsertSnippet({ id, title, shortcut, body: snippetBody })
      this.broadcastDataUpdated()
      return { status: 200, body: { ok: true, snippets: this.db.listSnippets() } }
    }

    if (path === '/snippets/delete') {
      const id = typeof body.id === 'string' ? body.id.trim() : ''
      if (!id) return { status: 400, body: { ok: false, error: 'Missing snippet' } }
      this.db.deleteSnippet(id)
      this.broadcastDataUpdated()
      return { status: 200, body: { ok: true, snippets: this.db.listSnippets() } }
    }

    if (path === '/search') {
      const query = typeof body.query === 'string' ? body.query.slice(0, 300) : ''
      const accountIds = this.requestedAccountIds(body)
      if (accountIds.length === 0) {
        return { status: 200, body: { ok: true, threadIds: [], threads: [], truncated: false, notice: NO_REQUESTED_ACCOUNT } }
      }
      const parsed = applySearchFilters(parseNaturalLanguageSearch(query), body.filters)
      const hasFilter = Boolean(
        parsed.textQuery.trim() ||
          parsed.from ||
          parsed.to ||
          parsed.folder ||
          parsed.hasAttachment ||
          parsed.attachmentType ||
          parsed.afterDate ||
          parsed.beforeDate ||
          parsed.isUnread
      )
      if (!hasFilter) return { status: 200, body: { ok: true, threadIds: [], threads: [], truncated: false } }
      const includeTrashAndJunk = body.includeTrashAndJunk === true
      const hidden = this.hiddenFolderKeys(accountIds)
      const found = this.db
        .searchThreads(parsed, accountIds, includeTrashAndJunk)
        .filter((t) => !this.isWithheld(t, hidden))
      const page = found.slice(0, SEARCH_RESULT_LIMIT)
      const { knownIds, knownHashes } = parseKnownMessages(body)
      const mail = await this.hydrateThreads(page, knownIds, knownHashes)
      return {
        status: 200,
        body: {
          ok: true,
          threadIds: page.map((t) => t.id),
          truncated: found.length > page.length || !mail.complete,
          threads: mail.threads
        }
      }
    }

    if (path === '/sender-rules/list' || path === '/sender-rules/change') {
      let rules = getSenderRules(this.db)
      if (path === '/sender-rules/change') {
        // What was decided on the phone since it last asked: a rule, or a sender it forgot
        const removed = Array.isArray(body.removed) ? body.removed.filter((s): s is string => typeof s === 'string') : []
        const added = parseSenderRules(body.added)
        const changed = new Set([...removed, ...added.map((r) => r.sender)])
        rules = parseSenderRules([...rules.filter((r) => !changed.has(r.sender)), ...added])
        saveSenderRules(this.db, rules)
      }
      return { status: 200, body: { ok: true, rules } }
    }

    if (
      path === '/image-trust/list' ||
      path === '/image-trust/add' ||
      path === '/image-trust/remove' ||
      path === '/image-trust/policy'
    ) {
      const settings = this.db.getSettings()
      const current = (settings.privacy?.trustedImageSenders || []).map((s) => s.toLowerCase())
      const blockRemoteImages = settings.privacy?.blockRemoteImages !== false
      if (path === '/image-trust/list') {
        return {
          status: 200,
          body: { ok: true, senders: current, blockRemoteImages }
        }
      }
      if (path === '/image-trust/policy') {
        if (typeof body.blockRemoteImages !== 'boolean') {
          return { status: 400, body: { ok: false, error: 'Missing blockRemoteImages boolean.' } }
        }
        if (body.blockRemoteImages !== blockRemoteImages) {
          this.db.saveSettings({
            ...settings,
            privacy: { ...settings.privacy, blockRemoteImages: body.blockRemoteImages }
          })
          this.invalidateSyncCache()
          this.broadcastDataUpdated()
        }
        return {
          status: 200,
          body: { ok: true, senders: current, blockRemoteImages: body.blockRemoteImages }
        }
      }
      const sender = cleanTrustedSender(body.sender)
      if (!sender) return { status: 400, body: { ok: false, error: 'That is not an email address or a domain.' } }
      let next = current
      if (path === '/image-trust/add') {
        if (!current.includes(sender)) {
          if (current.length >= TRUSTED_SENDERS_MAX) {
            return { status: 400, body: { ok: false, error: 'The trusted sender list is full.' } }
          }
          next = [...current, sender]
        }
      } else {
        next = current.filter((s) => s !== sender)
      }
      if (next !== current) {
        this.db.saveSettings({ ...settings, privacy: { ...settings.privacy, trustedImageSenders: next } })
        this.invalidateSyncCache()
        this.broadcastDataUpdated()
      }
      return { status: 200, body: { ok: true, senders: next, blockRemoteImages } }
    }

    if (path === '/thread/inline-images') {
      const threadId = typeof body.threadId === 'string' ? body.threadId.trim() : ''
      if (!threadId) {
        return { status: 400, body: { ok: false, error: 'Missing threadId.' } }
      }
      const detail = this.db.getThreadDetail(threadId)
      if (!this.isSharedThread(detail)) {
        return { status: 404, body: { ok: false, error: 'Conversation not found.' } }
      }
      const visible = { ...detail, messages: detail.messages.filter((m) => !this.isWithheldMessage(detail.accountId, m)) }
      const resolved = await resolveInlineCidImagesForThread(visible, this.db, this.secrets)
      let room = REPLY_IMAGES_MAX
      const messages = (resolved?.messages || visible.messages)
        .map((m) => ({ id: m.id, bodyHtml: m.bodyHtml || '' }))
        .filter((m) => (room -= wireSize(m.bodyHtml)) > 0)
      return { status: 200, body: { ok: true, messages } }
    }

    if (path === '/workflow/state') {
      const shared = this.sharedAccountIds()
      const hidden = this.hiddenFolderKeys(shared)
      const snoozed = shared.length
        ? this.db
            .listThreads({ accountIds: shared, mailbox: 'snoozed', limit: 500 })
            .filter((t) => typeof t.snoozedUntil === 'number' && !this.isWithheld(t, hidden))
            .map((t) => ({ threadId: t.id, accountId: t.accountId, until: t.snoozedUntil as number }))
        : []
      return {
        status: 200,
        body: { ok: true, snoozed, reminders: this.sharedReminders(), schedulingHolds: this.sharedSchedulingHolds() }
      }
    }

    if (path === '/scheduling-holds/create') {
      if (!this.calendarManager) {
        return { status: 503, body: { ok: false, error: 'Calendar is unavailable on desktop.' } }
      }
      const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
      if (!accountId || !this.sharedAccountIds().includes(accountId)) {
        return { status: 404, body: { ok: false, error: 'That account is not shared with this device.' } }
      }
      const threadId = typeof body.threadId === 'string' && body.threadId.trim() ? body.threadId.trim() : null
      if (threadId) {
        const thread =
          typeof this.db.getThreadMetadata === 'function'
            ? this.db.getThreadMetadata(threadId)
            : this.db.getThreadDetail(threadId)
        if (!this.isSharedThread(thread) || thread?.accountId !== accountId) {
          return { status: 404, body: { ok: false, error: 'Unknown conversation' } }
        }
      }
      const rawSlots = Array.isArray(body.slots)
        ? (body.slots as unknown[])
            .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
            .map((s) => ({ startAt: Number(s.startAt), endAt: Number(s.endAt) }))
            .filter((s) => Number.isFinite(s.startAt) && Number.isFinite(s.endAt) && s.endAt > s.startAt)
            .slice(0, MAX_SCHEDULING_HOLD_SLOTS)
        : []
      if (rawSlots.length === 0) {
        return { status: 400, body: { ok: false, error: 'Provide at least one valid time slot.' } }
      }
      const recipients = Array.isArray(body.recipients)
        ? (body.recipients as unknown[])
            .filter((r): r is string => typeof r === 'string' && Boolean(r.trim()))
            .map((r) => r.trim())
            .slice(0, 50)
        : []
      const res = await this.calendarManager.createSchedulingHolds({
        accountId,
        threadId,
        draftKey: typeof body.draftKey === 'string' && body.draftKey.trim() ? body.draftKey.trim().slice(0, 120) : null,
        sentAt: typeof body.sentAt === 'number' && Number.isFinite(body.sentAt) ? body.sentAt : null,
        subject: typeof body.subject === 'string' ? body.subject.trim().slice(0, 200) : '',
        recipients,
        title: typeof body.title === 'string' ? body.title.trim().slice(0, 120) : '',
        timeZone: typeof body.timeZone === 'string' ? body.timeZone.trim() : undefined,
        secondaryTimeZone:
          typeof body.secondaryTimeZone === 'string' && body.secondaryTimeZone.trim()
            ? body.secondaryTimeZone.trim()
            : null,
        slots: rawSlots
      })
      if (res.created > 0) {
        this.bumpCalendarRevision()
        this.broadcastDataUpdated()
      }
      return {
        status: res.ok ? 200 : 500,
        body: { ...res, schedulingHolds: this.sharedSchedulingHolds() }
      }
    }

    if (path === '/scheduling-holds/confirm') {
      if (!this.calendarManager) {
        return { status: 503, body: { ok: false, error: 'Calendar is unavailable on desktop.' } }
      }
      const batch = this.sharedSchedulingHoldBatch(body.batchId)
      if (!batch) {
        return { status: 404, body: { ok: false, error: 'These calendar holds are no longer there.' } }
      }
      const eventId = typeof body.eventId === 'string' ? body.eventId.trim() : ''
      if (!eventId) {
        return { status: 400, body: { ok: false, error: 'Choose a held time slot to confirm.' } }
      }
      if (body.attendees !== undefined && body.attendees !== null) {
        if (!Array.isArray(body.attendees) || body.attendees.length > 50) {
          return { status: 400, body: { ok: false, error: 'Attendees must be a list of up to 50 email addresses.' } }
        }
      }
      let attendees: string[] | undefined
      if (Array.isArray(body.attendees)) {
        attendees = []
        const seen = new Set<string>()
        for (const raw of body.attendees) {
          if (typeof raw !== 'string') {
            return { status: 400, body: { ok: false, error: 'Attendees must be a list of email addresses.' } }
          }
          const trimmed = raw.trim().slice(0, 320)
          if (!trimmed) continue
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
            return { status: 400, body: { ok: false, error: `Invalid attendee email: ${trimmed}` } }
          }
          const key = trimmed.toLowerCase()
          if (seen.has(key)) continue
          seen.add(key)
          attendees.push(trimmed)
        }
      }
      if (body.sendUpdates !== undefined && body.sendUpdates !== 'all' && body.sendUpdates !== 'none') {
        return { status: 400, body: { ok: false, error: 'sendUpdates must be all or none.' } }
      }
      const res = await this.calendarManager.confirmSchedulingHold({
        batchId: batch.id,
        eventId,
        title: typeof body.title === 'string' ? body.title.trim().slice(0, 160) : undefined,
        attendees,
        description: typeof body.description === 'string' ? body.description.slice(0, 2000) : undefined,
        sendUpdates: body.sendUpdates === 'none' ? 'none' : 'all'
      })
      if (res.ok) {
        this.bumpCalendarRevision()
        this.broadcastDataUpdated()
      }
      return {
        status: res.ok ? 200 : 400,
        body: { ...res, schedulingHolds: this.sharedSchedulingHolds() }
      }
    }

    if (path === '/scheduling-holds/release') {
      const rateLimited = this.checkDestructiveRateLimit(phone.deviceId)
      if (rateLimited) return rateLimited
      if (!this.calendarManager) {
        return { status: 503, body: { ok: false, error: 'Calendar is unavailable on desktop.' } }
      }
      const batch = this.sharedSchedulingHoldBatch(body.batchId)
      if (!batch) {
        return { status: 404, body: { ok: false, error: 'These calendar holds are no longer there.' } }
      }
      const res = await this.calendarManager.releaseSchedulingHolds(batch.id)
      if (res.releasedCount > 0 || res.ok) {
        this.bumpCalendarRevision()
        this.broadcastDataUpdated()
      }
      return {
        status: res.ok ? 200 : 500,
        body: { ...res, schedulingHolds: this.sharedSchedulingHolds() }
      }
    }

    if (path === '/snooze') {
      const now = Date.now()
      const until = body.until === null ? null : cleanFutureTime(body.until, now)
      if (body.until !== null && until === null) {
        return { status: 400, body: { ok: false, error: 'Pick a time in the future, within a year.' } }
      }
      const asked = Array.isArray(body.threadIds) ? body.threadIds : [body.threadId]
      const threadIds = asked
        .filter((id): id is string => typeof id === 'string')
        .slice(0, 200)
        .filter((id) => this.isSharedThread(this.db.getThreadMetadata(id)))
      if (threadIds.length === 0) return { status: 404, body: { ok: false, error: 'Unknown conversation' } }
      this.db.snoozeThreads(threadIds, until)
      this.bumpMailRevision()
      this.broadcastDataUpdated()
      return { status: 200, body: { ok: true, threadIds, until } }
    }

    if (path === '/reminders/list') {
      return { status: 200, body: { ok: true, reminders: this.sharedReminders() } }
    }

    if (path === '/reminders/create') {
      const dueAt = cleanFutureTime(body.dueAt, Date.now())
      if (dueAt === null) return { status: 400, body: { ok: false, error: 'Pick a time in the future, within a year.' } }
      const thread = typeof body.threadId === 'string' ? this.db.getThreadMetadata(body.threadId) : null
      if (typeof body.threadId === 'string' && !this.isSharedThread(thread)) {
        return { status: 404, body: { ok: false, error: 'Unknown conversation' } }
      }
      const typed = typeof body.title === 'string' ? body.title.trim().slice(0, 200) : ''
      const title = typed || (thread ? `Follow up: ${thread.subject || '(no subject)'}`.slice(0, 200) : '')
      if (!title) return { status: 400, body: { ok: false, error: 'Give the reminder a title.' } }
      const sender = thread?.messages[thread.messages.length - 1]?.from
      const reminder = this.db.createReminder(randomUUID(), {
        accountId: thread?.accountId,
        threadId: thread?.id,
        threadSubject: thread?.subject,
        threadSender: sender ? sender.name || sender.email : undefined,
        title,
        note: typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 1000) : undefined,
        dueAt,
        onlyIfNoReply: body.onlyIfNoReply === true
      })
      this.broadcastDataUpdated()
      return { status: 200, body: { ok: true, reminder } }
    }

    if (path === '/reminders/complete' || path === '/reminders/snooze' || path === '/reminders/delete') {
      const reminder = this.sharedReminders().find((r) => r.id === body.id)
      if (!reminder) return { status: 404, body: { ok: false, error: 'That reminder is no longer there.' } }
      if (path === '/reminders/complete') {
        this.db.completeReminder(reminder.id)
      } else if (path === '/reminders/delete') {
        this.db.deleteReminder(reminder.id)
      } else {
        const dueAt = cleanFutureTime(body.dueAt, Date.now())
        if (dueAt === null) return { status: 400, body: { ok: false, error: 'Pick a time in the future, within a year.' } }
        this.db.snoozeReminder(reminder.id, dueAt)
      }
      this.broadcastDataUpdated()
      return { status: 200, body: { ok: true, reminders: this.sharedReminders() } }
    }

    if (path === '/workspaces/list') {
      return { status: 200, body: { ok: true, workspaces: this.sharedWorkspaces() } }
    }

    if (path === '/workspaces/save') {
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 60) : ''
      if (!name) return { status: 400, body: { ok: false, error: 'Give the workspace a name.' } }
      const shared = new Set(this.sharedAccountIds())
      const asked = Array.isArray(body.accountIds)
        ? [...new Set(body.accountIds.filter((id): id is string => typeof id === 'string'))]
        : []
      if (asked.some((id) => !shared.has(id))) {
        return { status: 400, body: { ok: false, error: 'That account is not shared with this device.' } }
      }
      const all = this.db.listWorkspaces()
      const listed = typeof body.id === 'string' ? this.sharedWorkspaces().find((w) => w.id === body.id) : undefined
      const existing = listed && all.find((w) => w.id === listed.id)
      if (typeof body.id === 'string' && body.id && !existing) {
        return { status: 404, body: { ok: false, error: 'That workspace is no longer there.' } }
      }
      if (!existing && all.length >= 30) {
        return { status: 400, body: { ok: false, error: 'There are already 30 workspaces.' } }
      }
      // Accounts the phone cannot see stay in the workspace; it only chooses among the shared ones
      const unseen = existing ? existing.accountIds.filter((id) => !shared.has(id)) : []
      const color = typeof body.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.color) ? body.color : existing?.color || '#3b82f6'
      const saved: Workspace = {
        id: existing?.id || randomUUID(),
        name,
        accountIds: asked.length === 0 && unseen.length === 0 ? [] : [...asked, ...unseen],
        color,
        shortcutIndex: existing?.shortcutIndex
      }
      this.db.upsertWorkspace(saved)
      this.broadcastDataUpdated()
      return { status: 200, body: { ok: true, id: saved.id, workspaces: this.sharedWorkspaces() } }
    }

    if (path === '/workspaces/delete') {
      const target = this.sharedWorkspaces().find((w) => w.id === body.id)
      if (!target) return { status: 404, body: { ok: false, error: 'That workspace is no longer there.' } }
      this.db.deleteWorkspace(target.id)
      this.broadcastDataUpdated()
      return { status: 200, body: { ok: true, workspaces: this.sharedWorkspaces() } }
    }

    if (path === '/subscriptions/list') {
      const shared = this.sharedAccountIds()
      const subscriptions = shared.length
        ? this.sharedSubscriptions(shared).map((g) => ({
            senderEmail: g.senderEmail,
            senderName: g.senderName,
            accountId: g.accountId,
            count: g.count,
            latestAt: g.latestAt,
            // Only an HTTPS address is handed to the phone to open; plain http and other schemes are left out
            unsubscribeUrl: g.unsubscribeUrl && /^https:\/\//i.test(g.unsubscribeUrl) ? g.unsubscribeUrl : undefined,
            unsubscribeMailto: g.unsubscribeMailto,
            threadIds: g.threadIds.slice(0, 200)
          }))
        : []
      return { status: 200, body: { ok: true, subscriptions } }
    }

    if (path === '/subscriptions/archive-all' || path === '/subscriptions/unsubscribe') {
      const accountId = typeof body.accountId === 'string' ? body.accountId : ''
      const senderEmail = typeof body.senderEmail === 'string' ? body.senderEmail.trim().toLowerCase() : ''
      if (!accountId || !senderEmail || !this.isSharedAccount(accountId)) {
        return { status: 404, body: { ok: false, error: 'Unknown sender' } }
      }
      const group = this.sharedSubscriptions([accountId]).find((g) => g.senderEmail === senderEmail)
      if (!group) return { status: 404, body: { ok: false, error: 'Unknown sender' } }
      const unsubscribeUrl =
        group.unsubscribeUrl && /^https:\/\//i.test(group.unsubscribeUrl) ? group.unsubscribeUrl : undefined
      if (path === '/subscriptions/unsubscribe' && !unsubscribeUrl && !group.unsubscribeMailto) {
        return { status: 400, body: { ok: false, error: 'This sender gave no way to unsubscribe.' } }
      }
      const archive = path === '/subscriptions/archive-all' || body.archive === true
      const archived = archive ? (await this.archiveSubscription(accountId, senderEmail)) ?? 0 : 0
      return {
        status: 200,
        body: {
          ok: true,
          archived,
          ...(path === '/subscriptions/unsubscribe'
            ? { unsubscribeUrl, unsubscribeMailto: group.unsubscribeMailto }
            : {})
        }
      }
    }

    if (path === '/assistant/ask') {
      if (!this.assistantAccess) return { status: 503, body: { ok: false, error: 'The assistant is not ready yet.' } }
      const rateLimited = this.checkAiRateLimit(phone.deviceId)
      if (rateLimited) return rateLimited
      const question = typeof body.question === 'string' ? body.question.trim().slice(0, 2000) : ''
      if (!question) return { status: 400, body: { ok: false, error: 'Ask a question first.' } }
      const accountIds = this.requestedAccountIds(body)
      if (accountIds.length === 0) return { status: 400, body: { ok: false, error: NO_REQUESTED_ACCOUNT } }
      const about = body.about as { subject?: unknown; text?: unknown } | undefined
      const answer = await this.assistantAccess.ask(
        question,
        accountIds,
        about && typeof about.subject === 'string' && typeof about.text === 'string'
          ? { subject: about.subject.slice(0, 500), text: about.text.slice(0, 2000) }
          : undefined,
        cleanAssistantHistory(body.history),
        // Also the limit for a question that says "all my accounts"
        { accountIds, isWithheld: (t) => this.isWithheld(t) }
      )
      return { status: 200, body: { ok: true, answer } }
    }

    if (path === '/autopilot/list') {
      return { status: 200, body: { ok: true, rules: this.db.listAutopilotRules() } }
    }

    if (path === '/autopilot/compile') {
      if (!this.assistantAccess) return { status: 503, body: { ok: false, error: 'Rules are not ready yet.' } }
      const rateLimited = this.checkAiRateLimit(phone.deviceId)
      if (rateLimited) return rateLimited
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim().slice(0, 2000) : ''
      if (!prompt) return { status: 400, body: { ok: false, error: 'Describe what the rule should do.' } }
      const compiled = await this.assistantAccess.compileRule(prompt)
      return { status: 200, body: { ok: true, rule: compiled.rule, usedAI: compiled.usedAI } }
    }

    if (path === '/autopilot/save') {
      let rule
      try {
        rule = parseAutopilotRule(body.rule)
      } catch (err) {
        return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : 'That rule cannot be saved.' } }
      }
      const rules = this.db.listAutopilotRules()
      const existing = rule.id ? rules.find((r) => r.id === rule.id) : undefined
      if (rule.id && !existing) return { status: 404, body: { ok: false, error: 'That rule is no longer there.' } }
      if (!existing && rules.length >= 200) return { status: 400, body: { ok: false, error: 'There are already 200 rules.' } }
      // How often a rule has run is the desktop's own record, never the phone's
      const saved = {
        ...rule,
        id: existing?.id || randomUUID(),
        runCount: existing?.runCount ?? 0,
        lastRunAt: existing?.lastRunAt ?? null,
        createdAt: existing?.createdAt || Date.now(),
        source: existing?.source ?? rule.source
      }
      this.db.upsertAutopilotRule(saved)
      this.assistantAccess?.ruleSaved(saved.id)
      this.broadcastDataUpdated()
      return { status: 200, body: { ok: true, rule: saved, rules: this.db.listAutopilotRules() } }
    }

    if (path === '/autopilot/toggle' || path === '/autopilot/delete') {
      if (path === '/autopilot/delete') {
        const rateLimited = this.checkDestructiveRateLimit(phone.deviceId)
        if (rateLimited) return rateLimited
      }
      const rule = this.db.listAutopilotRules().find((r) => r.id === body.id)
      if (!rule) return { status: 404, body: { ok: false, error: 'That rule is no longer there.' } }
      if (path === '/autopilot/toggle') this.db.toggleAutopilotRule(rule.id, body.enabled === true)
      else this.db.deleteAutopilotRule(rule.id)
      this.broadcastDataUpdated()
      return { status: 200, body: { ok: true, rules: this.db.listAutopilotRules() } }
    }

    if (path === '/send') {
      // A phone that got no answer sends the same request again, to each of the desktop's addresses in
      // turn: it joins the send already running, or gets the answer of the one that just finished.
      const requestId =
        typeof body.requestId === 'string' && /^[\w-]{1,100}$/.test(body.requestId) ? `${String(body.accountId)}|${body.requestId}` : undefined
      const key = requestId ?? createHash('sha256').update(JSON.stringify(body)).digest('base64')
      const remember = (send: Promise<CompanionReply>): (() => void) => {
        const forget = (): void => void (this.recentSends.get(key) === send && this.recentSends.delete(key))
        // An older phone app gives no id: once it has its answer, the same words again are another message
        if (!requestId) phone.onAnswered(forget)
        return forget
      }
      const running = this.recentSends.get(key)
      if (running) {
        remember(running)
        return running
      }
      const answered = requestId && this.sentRequests().find(([id]) => id === requestId)
      if (answered) return { status: 200, body: answered[1] }
      const run = this.sendFromPhone(body, phone.deviceId).then((reply) => {
        if (requestId && reply.status === 200) {
          this.db.setRawKv?.(COMPANION_SENT_KV, JSON.stringify([...this.sentRequests(), [requestId, reply.body]].slice(-SENT_REQUESTS_KEPT)))
        }
        return reply
      })
      this.recentSends.set(key, run)
      const forget = remember(run)
      run.then((reply) => (reply.status === 200 ? setTimeout(forget, SEND_REMEMBER_MS).unref?.() : forget()), forget)
      return run
    }

    return { status: 404, body: { ok: false, error: 'Not found' } }
  }

  private sentRequests(): [string, Record<string, unknown>][] {
    try {
      const saved = JSON.parse(this.db.getRawKv?.(COMPANION_SENT_KV) || '[]')
      return Array.isArray(saved) ? saved : []
    } catch {
      return []
    }
  }

  private async sendFromPhone(body: Record<string, unknown>, deviceId?: string): Promise<CompanionReply> {
    // Checked like a message from the desktop window: every field must be plain text
    // The phone names its files by upload id; a path on this computer is never taken from it
    const sent = parseSendEmailPayload({ ...body, attachments: undefined })
    if (sent.to.length === 0 || !this.isSharedAccount(sent.accountId)) {
      return { status: 400, body: { ok: false, error: 'Missing recipients or unknown account' } }
    }
    const uploads = await this.uploadedAttachments(body.attachments, deviceId)
    if (!uploads.ok) return { status: 400, body: { ok: false, error: uploads.error } }
    const scheduleAt =
      typeof sent.scheduleAt === 'number' && sent.scheduleAt > Date.now() + 10_000 ? sent.scheduleAt : undefined
    if (scheduleAt && scheduleAt > Date.now() + 366 * 86_400_000) {
      return { status: 400, body: { ok: false, error: 'Pick a send time within the next year.' } }
    }
    // Every message that waits is read again on each sync, so their number and length are limited
    if (scheduleAt && (sent.bodyText.length > SCHEDULED_TEXT_MAX || sent.subject.length > 1000)) {
      return { status: 400, body: { ok: false, error: 'This message is too long to send later. Shorten it, or send it now.' } }
    }
    const waiting = scheduleAt ? this.db.listScheduledEmails([sent.accountId]).filter((s) => s.status === 'pending').length : 0
    if (waiting >= SCHEDULED_WAITING_MAX) {
      const error = `There are already ${SCHEDULED_WAITING_MAX} messages waiting to be sent. Cancel one, or send this one now.`
      return { status: 400, body: { ok: false, error } }
    }
    if (body.inReplyTo !== undefined && body.inReplyTo !== null && typeof body.inReplyTo !== 'string') {
      throw new TypeError('inReplyTo must be text.')
    }
    if (body.references !== undefined && body.references !== null && typeof body.references !== 'string') {
      throw new TypeError('references must be text.')
    }
    const inReplyTo = cleanHeaderValue(body.inReplyTo)
    const references = cleanHeaderValue(body.references)
    const replyToMessageId = cleanHeaderValue(sent.replyToMessageId) || inReplyTo
    const rawDraftThreadId = typeof body.draftThreadId === 'string' ? body.draftThreadId.trim() : ''
    const rawDraftMessageId = typeof body.draftMessageId === 'string' ? body.draftMessageId.trim() : ''
    const preserveDraftHtml = body.preserveDraftHtml === true
    const keepDraftAttachmentIds = Array.isArray(body.keepDraftAttachmentIds)
      ? body.keepDraftAttachmentIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).slice(0, 25)
      : null

    let resolvedDraftThreadId: string | undefined
    let resolvedDraftRemoteId: string | undefined
    let resolvedDraftHtml: string | undefined
    let resolvedDraftText: string | undefined
    let draftReplyThreadId: string | undefined
    const keptDraftAttachments: NonNullable<SendEmailPayload['attachments']> = []

    if (rawDraftThreadId) {
      const draftDetail = this.db.getThreadDetail(rawDraftThreadId)
      const draftMsg =
        draftDetail && draftDetail.accountId === sent.accountId && this.isSharedThread(draftDetail)
          ? rawDraftMessageId
            ? draftDetail.messages.find((m) => m.id === rawDraftMessageId)
            : [...draftDetail.messages].reverse().find(isOpenDraft)
          : undefined
      if (!draftDetail || !draftMsg || !isOpenDraft(draftMsg)) {
        return { status: 404, body: { ok: false, error: 'Draft not found' } }
      }
      resolvedDraftRemoteId = draftMsg.remoteId
      if (draftDetail.messages.length === 1) {
        resolvedDraftThreadId = draftDetail.id
      } else {
        draftReplyThreadId = draftDetail.id
      }
      if (preserveDraftHtml && draftMsg.bodyHtml?.trim()) {
        resolvedDraftHtml = draftMsg.bodyHtml
        resolvedDraftText = draftMsg.bodyText || ''
      }
      if (keepDraftAttachmentIds && keepDraftAttachmentIds.length > 0) {
        const wanted = new Set(keepDraftAttachmentIds)
        for (const a of draftMsg.attachments || []) {
          if (a.isInline || !wanted.has(a.id)) continue
          keptDraftAttachments.push({
            id: a.id,
            filename: a.filename,
            mimeType: a.mimeType || 'application/octet-stream',
            size: a.size || 0,
            localPath: a.localPath,
            remoteMessageId: draftMsg.remoteId,
            remoteAttachmentId: a.remoteAttachmentId
          })
        }
      }
    }

    const replyThread = sent.threadId
      ? typeof this.db.getThreadMetadata === 'function'
        ? this.db.getThreadMetadata(sent.threadId)
        : this.db.getThreadDetail(sent.threadId)
      : null
    const threadId =
      (sent.threadId && replyThread?.accountId === sent.accountId ? sent.threadId : undefined) || draftReplyThreadId

    const finalBodyText = sent.bodyText.trim() ? sent.bodyText : resolvedDraftText ?? sent.bodyText
    const escapedText = finalBodyText.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const allAttachments = [...keptDraftAttachments, ...uploads.attachments]
    const payload: SendEmailPayload & { inReplyTo?: string; references?: string } = {
      accountId: sent.accountId,
      to: sent.to,
      cc: sent.cc || [],
      bcc: sent.bcc || [],
      subject: sent.subject || '(No subject)',
      bodyHtml: resolvedDraftHtml || `<p>${escapedText.replace(/\n/g, '<br/>')}</p>`,
      bodyText: finalBodyText,
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(references ? { references } : {}),
      ...(threadId ? { threadId } : {}),
      ...(resolvedDraftThreadId ? { draftThreadId: resolvedDraftThreadId } : {}),
      ...(resolvedDraftRemoteId ? { draftRemoteId: resolvedDraftRemoteId } : {}),
      ...(allAttachments.length > 0 ? { attachments: allAttachments } : {}),
      ...(scheduleAt ? { scheduleAt } : {})
    }
    const result = await this.syncManager.sendEmail(payload)
    if (result.ok) {
      const candidateHoldIds = new Set<string>(sent.schedulingHoldBatchIds || [])
      if (typeof this.db.listSchedulingHoldsByDraftKey === 'function') {
        if (resolvedDraftThreadId) {
          for (const b of this.db.listSchedulingHoldsByDraftKey(`draft:${resolvedDraftThreadId}`, sent.accountId)) {
            candidateHoldIds.add(b.id)
          }
        }
        if (draftReplyThreadId && resolvedDraftRemoteId) {
          for (const b of this.db.listSchedulingHoldsByDraftKey(`reply:${draftReplyThreadId}`, sent.accountId)) {
            candidateHoldIds.add(b.id)
          }
        }
      }
      const allowedIds = Array.from(candidateHoldIds).filter((id) => {
        const b = this.sharedSchedulingHoldBatch(id)
        return Boolean(b && b.accountId === sent.accountId)
      })
      if (allowedIds.length > 0) {
        if (result.scheduledId && typeof this.db.rebindDraftSchedulingHolds === 'function') {
          this.db.rebindDraftSchedulingHolds(
            allowedIds,
            sent.accountId,
            `scheduled:${result.scheduledId}`,
            sent.subject,
            [...sent.to, ...(sent.cc || [])]
          )
        } else if (!result.scheduledId && typeof this.db.finalizeSchedulingHoldsOnSend === 'function') {
          this.db.finalizeSchedulingHoldsOnSend({
            batchIds: allowedIds,
            accountId: sent.accountId,
            threadId: threadId || null,
            subject: sent.subject,
            recipients: [...sent.to, ...(sent.cc || [])],
            sentAt: Date.now()
          })
        }
      }
    }
    // A file sent now is finished with; one that waits for a scheduled time stays until then
    if (result.ok && !result.scheduledId) {
      for (const att of uploads.attachments) {
        if (att.localPath) {
          await rm(att.localPath, { force: true }).catch(() => {})
          this.recordUploadRemoved(att.localPath)
        }
      }
    }
    this.bumpMailRevision(sent.accountId)
    this.broadcastDataUpdated()
    return { status: result.ok ? 200 : 500, body: { ...result } }
  }
}
