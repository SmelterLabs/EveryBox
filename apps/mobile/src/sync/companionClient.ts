import { getRandomBytes } from 'expo-crypto'
import { getSecret, setSecret } from '../../modules/everybox-mail-native/src'
import {
  COMPANION_MAX_KNOWN_MESSAGE_HASHES,
  hashCompanionMessageId,
  openCompanionReply,
  sealCompanionRequest
} from '@everybox/shared/companion'
import type {
  AssistantHistoryTurn,
  AssistantResponse,
  AutopilotRule,
  Reminder,
  SubscriptionGroup,
  Workspace
} from '@everybox/shared'
import type { GmailNormalizedMessage } from './gmailRest'
import type { StoredAccount, StoredCalendarEventRow } from '../db/mobileDatabase'
import type { MobileFolder, MobileFolderRole, MobileImplicitEvent, MobileInvite } from '../data/demoData'

export interface CompanionDesktopAccount {
  id: string
  provider: string
  name: string
  email: string
  color: string
  icon: string
  calendarEnabled: boolean
}

/** What a phone keeps per companion account: its device id and key, and which desktop issued them. */
export interface CompanionCredentials {
  deviceId: string
  key: string
  desktopId: string
}

export function companionSecretKey(accountId: string): string {
  return `companion_token:${accountId}`
}

const lastWorkingUrlByList = new Map<string, string>()

/**
 * Sends one sealed request to the paired desktop, trying each saved address in turn. An answer
 * that does not open under `secret` (another host on that address, an error page, plain JSON)
 * counts as an unreachable address: the next one is tried and the host is never remembered.
 */
async function callBridge(
  rawUrls: string,
  secret: string,
  deviceId: string | undefined,
  path: string,
  body: Record<string, unknown>,
  // For a request the desktop needs a while to answer, such as a question for its AI
  opts?: { slowAnswerMs?: number }
): Promise<Record<string, unknown>> {
  // Addresses were checked when the pairing link was read; only that list is ever stored
  const urls = rawUrls.split(',').filter(Boolean)
  if (urls.length === 0) {
    throw new Error('No Desktop Companion URL configured.')
  }
  const cacheKey = urls.join(',')
  const preferred = lastWorkingUrlByList.get(cacheKey)
  const ordered =
    preferred && urls.includes(preferred)
      ? [preferred, ...urls.filter((u) => u !== preferred)]
      : urls

  let lastErr: unknown = null
  for (let i = 0; i < ordered.length; i++) {
    const base = ordered[i]
    for (let attempt = 0; attempt < 2; attempt++) {
      const envelope = sealCompanionRequest(secret, deviceId, path, body, Date.now(), getRandomBytes)
      const controller = new AbortController()
      // The long wait is only given to the address that answered last time, or the last one left
      const patient = i === ordered.length - 1 || base === preferred
      const timer = setTimeout(
        () => controller.abort(),
        patient ? Math.max(15_000, opts?.slowAnswerMs ?? 0) : 2_500
      )
      const httpRes = await fetch(`${base}/api/companion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(envelope),
        signal: controller.signal
      })
        .then(async (resp) => ({ status: resp.status, json: await resp.json().catch(() => undefined) }))
        .catch((err: unknown) => {
          lastErr = err
          return null
        })
        .finally(() => clearTimeout(timer))
      const raw = httpRes ? httpRes.json : null
      const reply = openCompanionReply(secret, envelope.n, raw)
      if (!reply) {
        if (httpRes !== null) {
          if (httpRes.status === 429 || httpRes.status === 503) {
            const rawErr =
              raw && typeof raw === 'object' && typeof (raw as { error?: unknown }).error === 'string'
                ? (raw as { error: string }).error
                : httpRes.status === 429
                  ? 'Too many attempts. Try again in a minute.'
                  : 'EveryBox Desktop is temporarily unavailable. Retrying…'
            const retryErr = new Error(rawErr) as Error & { status?: number; retryable?: boolean }
            retryErr.status = httpRes.status
            retryErr.retryable = true
            lastErr = retryErr
          } else {
            lastErr = new Error('The computer at that address did not answer as your paired EveryBox Desktop. If you unpaired this phone, pair it again.')
          }
        }
        break
      }
      lastWorkingUrlByList.set(cacheKey, base)
      if (reply.status !== 200 || reply.body.ok === false) {
        const isRestartRetry =
          attempt === 0 &&
          (reply.body.code === 'bridge_restarted' || (reply.status === 503 && reply.body.retryable === true))
        if (isRestartRetry) {
          continue
        }
        const err = new Error(
          typeof reply.body.error === 'string' ? reply.body.error : `Desktop companion ${reply.status}`
        ) as Error & { status?: number; code?: string; retryable?: boolean }
        err.status = reply.status
        if (typeof reply.body.code === 'string') err.code = reply.body.code
        if (typeof reply.body.retryable === 'boolean') err.retryable = reply.body.retryable
        throw err
      }
      return reply.body
    }
  }
  if (lastErr instanceof Error && lastErr.name === 'AbortError') {
    throw new Error('Could not reach EveryBox Desktop. Make sure your PC is awake and on the same Wi-Fi (or VPN).')
  }
  if (lastErr instanceof Error) {
    throw lastErr
  }
  throw new Error('Could not reach EveryBox Desktop.')
}

async function loadCredentials(mobileAccountId: string): Promise<CompanionCredentials> {
  const raw = await getSecret(companionSecretKey(mobileAccountId))
  // Accounts paired before Phone Sync was encrypted hold a bare token: they must pair again
  if (!raw || !raw.startsWith('{')) {
    throw new Error('Companion pairing missing. Re-pair with EveryBox Desktop.')
  }
  return JSON.parse(raw) as CompanionCredentials
}

/**
 * Pairs with the desktop named by a pairing link that `parsePairingLink` accepted. The request is
 * sealed under the link's secret, so only the desktop that showed the QR code can answer it.
 */
export async function pairWithDesktopBridge(link: {
  urls: string[]
  secret: string
  deviceName?: string
}): Promise<{
  baseUrl: string
  credentials: CompanionCredentials
  hostName: string
  accounts: CompanionDesktopAccount[]
}> {
  let phoneId = await getSecret('companion_phone_id')
  if (!phoneId) {
    phoneId = Array.from(getRandomBytes(16), (b) => b.toString(16).padStart(2, '0')).join('')
    await setSecret('companion_phone_id', phoneId)
  }
  const baseUrl = link.urls.join(',')
  const pairBody: Record<string, unknown> = { phoneId }
  if (typeof link.deviceName === 'string' && link.deviceName.trim()) {
    pairBody.deviceName = link.deviceName.trim().slice(0, 80)
  }
  const data = await callBridge(baseUrl, link.secret, undefined, '/pair', pairBody)
  const accounts = (Array.isArray(data.accounts) ? data.accounts : []) as CompanionDesktopAccount[]
  const ids = new Set(accounts.map((a) => a.id))
  const emails = new Set(accounts.map((a) => String(a.email).trim().toLowerCase()))
  if (ids.size !== accounts.length || emails.size !== accounts.length) {
    throw new Error('EveryBox Desktop listed the same account twice. Pairing was stopped.')
  }
  return {
    baseUrl,
    credentials: { deviceId: String(data.deviceId), key: String(data.deviceKey), desktopId: String(data.desktopId) },
    hostName: typeof data.hostName === 'string' && data.hostName ? data.hostName : 'EveryBox Desktop',
    accounts
  }
}

export async function saveCompanionToken(accountId: string, credentials: CompanionCredentials): Promise<void> {
  await setSecret(companionSecretKey(accountId), JSON.stringify(credentials))
}

export interface CompanionAccountChoice {
  account: CompanionDesktopAccount
  /**
   * new: not on this phone yet; refresh: a companion account from this same desktop;
   * direct: already signed in directly on this phone; other-desktop: a companion account paired
   * with a different desktop, which is never overwritten (remove it first).
   */
  state: 'new' | 'refresh' | 'direct' | 'other-desktop'
  existing?: StoredAccount
}

/** Decides, per desktop account (one row per email), what pairing may do with this phone's accounts. */
export async function planCompanionAccounts(
  desktopAccounts: CompanionDesktopAccount[],
  desktopId: string,
  phoneAccounts: StoredAccount[]
): Promise<CompanionAccountChoice[]> {
  const byEmail = new Map(phoneAccounts.map((a) => [a.email.trim().toLowerCase(), a]))
  const seen = new Set<string>()
  const choices: CompanionAccountChoice[] = []
  for (const account of desktopAccounts) {
    const email = account.email.trim().toLowerCase()
    if (seen.has(email)) continue
    seen.add(email)
    const existing = byEmail.get(email)
    if (!existing) {
      choices.push({ account, state: 'new' })
    } else if (existing.provider !== 'companion') {
      choices.push({ account, state: 'direct', existing })
    } else {
      const raw = await getSecret(companionSecretKey(existing.id))
      let savedDesktopId: string | undefined
      if (raw && raw.startsWith('{')) {
        try {
          const parsed = JSON.parse(raw) as Partial<CompanionCredentials>
          if (typeof parsed.desktopId === 'string' && parsed.desktopId.trim().length > 0) {
            savedDesktopId = parsed.desktopId
          }
        } catch {
          // Legacy or malformed secret — treat as refreshable
        }
      }
      const sameDesktop = savedDesktopId === desktopId
      choices.push({ account, state: sameDesktop ? 'refresh' : 'other-desktop', existing })
    }
  }
  return choices
}

const VALID_COMPANION_ROLES = new Set<GmailNormalizedMessage['folderRole']>([
  'inbox',
  'sent',
  'drafts',
  'archive',
  'trash',
  'junk',
  'custom'
])

function normalizeCompanionRole(raw?: string): GmailNormalizedMessage['folderRole'] {
  const lower = (raw || '').toLowerCase() as GmailNormalizedMessage['folderRole']
  return VALID_COMPANION_ROLES.has(lower) ? lower : 'inbox'
}

/** One conversation as the desktop sends it, in `/sync` and in a folder's listing. */
interface CompanionWireThread {
  id: string
  subject: string
  snippet: string
  folderRole: string
  folderName?: string | null
  labels?: unknown
  category?: string
  signInCode?: string | null
  scamWarning?: string | null
  trackersBlocked?: number
  listUnsubscribe?: string | null
  isRead: boolean
  isStarred: boolean
  isReplied: boolean
  implicitEvent?: unknown
  messages: Array<{
    id: string
    remoteId: string
    calendarInvite?: unknown
    messageId?: string
    messageIdHeader?: string
    folderRole?: string
    folderName?: string | null
    labels?: unknown
    fromName: string
    fromEmail: string
    to?: Array<{ name?: string; email: string }>
    cc?: Array<{ name?: string; email: string }>
    bcc?: Array<{ name?: string; email: string }>
    subject: string
    snippet: string
    bodyText: string
    bodyHtml: string
    bodyOmitted?: boolean
    sentAt: number
    isRead?: boolean
    isStarred?: boolean
    isSelf: boolean
    listUnsubscribe?: string | null
    attachments?: Array<{
      id?: string
      filename: string
      contentType?: string
      mimeType?: string
      size: number
    }>
  }>
}

function text(raw: unknown, max: number): string {
  return typeof raw === 'string' ? raw.slice(0, max) : ''
}

/** A meeting invite as the desktop sends it; anything without an id, a title or valid times is dropped. */
export function parseCompanionInvite(raw: unknown): MobileInvite | null {
  if (!raw || typeof raw !== 'object') return null
  const v = raw as Record<string, unknown>
  const uid = text(v.uid, 1000)
  const startIso = text(v.startIso, 64)
  const endIso = text(v.endIso, 64)
  if (!uid || !Number.isFinite(Date.parse(startIso)) || !Number.isFinite(Date.parse(endIso))) return null
  const attendees: MobileInvite['attendees'] = []
  if (Array.isArray(v.attendees)) {
    for (const item of v.attendees.slice(0, 50)) {
      if (!item || typeof item !== 'object') continue
      const a = item as Record<string, unknown>
      const email = text(a.email, 320)
      if (!email) continue
      attendees.push({ name: text(a.name, 200) || undefined, email, status: text(a.status, 32) || undefined })
    }
  }
  return {
    uid,
    summary: text(v.summary, 500) || '(No title)',
    description: text(v.description, 2000),
    location: text(v.location, 500),
    meetingUrl: /^https:\/\//i.test(text(v.meetingUrl, 2000)) ? text(v.meetingUrl, 2000) : undefined,
    startIso,
    endIso,
    allDay: v.allDay === true,
    organizerEmail: text(v.organizerEmail, 320) || undefined,
    organizerName: text(v.organizerName, 200) || undefined,
    attendees,
    attendeeCount: typeof v.attendeeCount === 'number' ? v.attendeeCount : attendees.length,
    method: text(v.method, 32) || undefined,
    status: text(v.status, 32) || undefined,
    calendarEventId: text(v.calendarEventId, 1000) || undefined,
    calendarMismatch: v.calendarMismatch === true,
    canRsvp: v.canRsvp === true,
    canRemoveCancelled: v.canRemoveCancelled === true,
    canProposeNewTime: v.canProposeNewTime === true,
    canForward: v.canForward === true
  }
}

export function parseCompanionImplicitEvent(raw: unknown): MobileImplicitEvent | null {
  if (!raw || typeof raw !== 'object') return null
  const v = raw as Record<string, unknown>
  const title = text(v.title, 500)
  const startIso = text(v.startIso, 64)
  if (!title || !Number.isFinite(Date.parse(startIso))) return null
  const endIso = text(v.endIso, 64)
  return {
    title,
    startIso,
    endIso: Number.isFinite(Date.parse(endIso)) ? endIso : undefined,
    location: text(v.location, 500) || undefined,
    confidence: typeof v.confidence === 'number' ? v.confidence : 0,
    addedEventId: text(v.addedEventId, 1000) || undefined
  }
}

function cleanLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((l): l is string => typeof l === 'string' && l.length > 0).slice(0, 100)
}

/** The desktop's folder list for one account, keyed for this device; anything malformed is dropped. */
function parseCompanionFolders(mobileAccountId: string, raw: unknown): MobileFolder[] | null {
  if (!Array.isArray(raw)) return null
  const folders: MobileFolder[] = []
  for (const item of raw.slice(0, 500)) {
    if (!item || typeof item !== 'object') continue
    const f = item as Record<string, unknown>
    if (typeof f.id !== 'string' || !f.id || typeof f.name !== 'string' || !f.name.trim()) continue
    const role = normalizeCompanionRole(typeof f.role === 'string' ? f.role : 'custom')
    folders.push({
      id: `${mobileAccountId}|${f.id}`,
      accountId: mobileAccountId,
      remoteId: f.id,
      name: f.name,
      path: typeof f.path === 'string' && f.path ? f.path : f.name,
      role,
      parentPath: typeof f.parentPath === 'string' && f.parentPath ? f.parentPath : null,
      delimiter: typeof f.delimiter === 'string' && f.delimiter ? f.delimiter : '/',
      unreadCount: typeof f.unreadCount === 'number' ? f.unreadCount : 0,
      totalCount: typeof f.totalCount === 'number' ? f.totalCount : 0,
      color: typeof f.color === 'string' && f.color ? f.color : null,
      sortOrder: typeof f.sortOrder === 'number' ? f.sortOrder : 0,
      isPinned: f.isPinned === true
    })
  }
  return folders
}

function normalizeCompanionThreads(
  threads: CompanionWireThread[] | undefined,
  accountEmail: string
): GmailNormalizedMessage[] {
  const messages: GmailNormalizedMessage[] = []
  for (const t of threads || []) {
    const threadFolderRole = normalizeCompanionRole(t.folderRole)
    const threadFolderName =
      threadFolderRole === 'custom' && typeof t.folderName === 'string' ? t.folderName : undefined
    const threadLabels = cleanLabels(t.labels)
    const threadCategory: 'people' | 'updates' | undefined =
      t.category === 'updates' || t.category === 'people' ? t.category : undefined
    const threadSignInCode = t.signInCode ?? null
    const threadScamWarning = t.scamWarning ?? null
    const threadTrackersBlocked = typeof t.trackersBlocked === 'number' ? t.trackersBlocked : undefined
    const threadListUnsubscribe = t.listUnsubscribe ?? null
    // The desktop always says whether there is one, so "none" clears what was stored
    const threadImplicitEvent = parseCompanionImplicitEvent(t.implicitEvent)

    for (const m of t.messages || []) {
      const toAddresses = m.to || []
      const ccAddresses = m.cc || []
      const bccAddresses = m.bcc || []
      const toLabel =
        toAddresses.length > 0
          ? `to ${toAddresses.map((addr) => addr.name || addr.email).join(', ')}`
          : 'to you'
      const msgFolderRole = m.folderRole ? normalizeCompanionRole(m.folderRole) : threadFolderRole
      messages.push({
        localId: m.id,
        remoteId: t.id, // store Desktop threadId so mutations relay directly to Desktop
        threadId: t.id,
        folderRole: msgFolderRole,
        // Always set (empty when none) so a message taken out of a folder loses the name here too
        folderName:
          msgFolderRole === 'custom' ? (typeof m.folderName === 'string' ? m.folderName : threadFolderName) || '' : '',
        labels: cleanLabels(m.labels),
        messageIdHeader: m.messageIdHeader || m.messageId || '',
        fromName: m.fromName || m.fromEmail || 'Unknown',
        fromEmail: m.fromEmail || '',
        toLabel,
        toAddresses,
        ccAddresses,
        bccAddresses,
        subject: m.subject || t.subject || '(No subject)',
        snippet: m.snippet || t.snippet || '',
        bodyText: m.bodyOmitted ? '' : m.bodyText || m.snippet || '',
        bodyHtml: m.bodyOmitted ? '' : m.bodyHtml || '',
        bodyOmitted: Boolean(m.bodyOmitted),
        listUnsubscribe: m.listUnsubscribe || threadListUnsubscribe || undefined,
        sentAt: m.sentAt || Date.now(),
        isRead: typeof m.isRead === 'boolean' ? m.isRead : Boolean(t.isRead),
        isStarred: typeof m.isStarred === 'boolean' ? m.isStarred : Boolean(t.isStarred),
        isReplied: Boolean(t.isReplied),
        isSelf: Boolean(m.isSelf) || (m.fromEmail || '').toLowerCase() === accountEmail.toLowerCase(),
        attachments: (m.attachments || []).map((a) => ({
          id: a.id,
          filename: a.filename,
          contentType: a.contentType || a.mimeType || 'application/octet-stream',
          mimeType: a.mimeType || a.contentType || 'application/octet-stream',
          size: a.size || 0
        })),
        threadCategory,
        threadSignInCode,
        threadScamWarning,
        threadTrackersBlocked,
        threadListUnsubscribe,
        threadFolderRole,
        threadFolderName,
        threadLabels,
        threadIsRead: Boolean(t.isRead),
        threadIsStarred: Boolean(t.isStarred),
        threadIsReplied: Boolean(t.isReplied),
        calendarInvite: parseCompanionInvite(m.calendarInvite),
        threadImplicitEvent
      })
    }
  }
  return messages
}

/** Packs the ids of messages this device already holds, so the desktop sends their bodies only once. */
function addKnownMessages(reqBody: Record<string, unknown>, knownMessageIds?: string[]): void {
  if (!knownMessageIds || knownMessageIds.length === 0) return
  // Keep the first 1,000 raw IDs for compatibility with older desktops, and pack compact 64-bit
  // hashes for any additional cached messages so large mailboxes do not re-download full bodies.
  reqBody.knownMessageIds = knownMessageIds.slice(0, 1000)
  if (knownMessageIds.length > 1000) {
    const overflow = knownMessageIds.slice(1000, 1000 + COMPANION_MAX_KNOWN_MESSAGE_HASHES)
    let packed = ''
    for (const id of overflow) {
      if (id) packed += hashCompanionMessageId(id)
    }
    if (packed) reqBody.knownMessageHashes = packed
  }
}

export interface CompanionSyncResult {
  messages: GmailNormalizedMessage[]
  /** The account's folder list, or null when the reply carried none (unchanged mail, or an older desktop) */
  folders: MobileFolder[] | null
  calendarEvents: StoredCalendarEventRow[]
  mailSyncToken: string | null
  inboxThreadIds: string[] | null
  inboxTruncated: boolean
  calendarFingerprint: string | null
  calendarSynced: boolean
  unchanged: boolean
}

export async function syncCompanionAccount(opts: {
  mobileAccountId: string
  accountEmail: string
  baseUrl: string
  desktopAccountId: string
  limit?: number
  mailSyncToken?: string | null
  calendarFingerprint?: string | null
  knownMessageIds?: string[]
  includeCalendar?: boolean
  includeFolders?: boolean
}): Promise<CompanionSyncResult> {
  const creds = await loadCredentials(opts.mobileAccountId)
  const reqBody: Record<string, unknown> = {
    accountId: opts.desktopAccountId,
    limit: opts.limit ?? 120,
    includeCalendar: opts.includeCalendar !== false,
    includeFolders: opts.includeFolders !== false
  }
  if (opts.mailSyncToken) reqBody.mailSyncToken = opts.mailSyncToken
  if (opts.calendarFingerprint) reqBody.calendarFingerprint = opts.calendarFingerprint
  addKnownMessages(reqBody, opts.knownMessageIds)
  const data = (await callBridge(opts.baseUrl, creds.key, creds.deviceId, '/sync', reqBody)) as {
    ok: boolean
    unchanged?: boolean
    mailSyncToken?: string
    inboxThreadIds?: string[]
    inboxTruncated?: boolean
    calendarFingerprint?: string
    calendarSynced?: boolean
    threads?: CompanionWireThread[]
    folders?: unknown
    calendarEvents?: Array<{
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
      meetingUrl?: string
      attendees: Array<{ name?: string; email: string }>
    }>
  }

  const messages = normalizeCompanionThreads(data.threads, opts.accountEmail)

  const calendarEvents: StoredCalendarEventRow[] = (data.calendarEvents || []).map((ev) => ({
    id: `comp|${opts.mobileAccountId}|${ev.id}`,
    accountId: opts.mobileAccountId,
    calendarId: ev.calendarId || 'companion',
    calendarName: ev.calendarName || 'Desktop Calendar',
    remoteId: ev.id, // store Desktop eventId so /calendar/delete relays directly to Desktop
    title: ev.title,
    description: ev.description || '',
    location: ev.location || '',
    startAt: ev.startAt,
    endAt: ev.endAt,
    allDay: Boolean(ev.allDay),
    meetingUrl: ev.meetingUrl,
    attendees: ev.attendees || [],
    source: 'companion' as StoredCalendarEventRow['source']
  }))

  const inboxThreadIds = Array.isArray(data.inboxThreadIds)
    ? data.inboxThreadIds
    : data.threads
      ? data.threads.filter((t) => normalizeCompanionRole(t.folderRole) === 'inbox').map((t) => t.id)
      : null

  return {
    messages,
    folders: parseCompanionFolders(opts.mobileAccountId, data.folders),
    calendarEvents,
    mailSyncToken: typeof data.mailSyncToken === 'string' ? data.mailSyncToken : null,
    inboxThreadIds,
    inboxTruncated: Boolean(data.inboxTruncated),
    calendarFingerprint: typeof data.calendarFingerprint === 'string' ? data.calendarFingerprint : null,
    calendarSynced: Boolean(data.calendarSynced),
    unchanged: Boolean(data.unchanged)
  }
}

export async function applyCompanionMutation(opts: {
  mobileAccountId: string
  baseUrl: string
  desktopThreadId: string
  action: 'archive' | 'unarchive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar' | 'delete'
}): Promise<void> {
  const creds = await loadCredentials(opts.mobileAccountId)
  await callBridge(opts.baseUrl, creds.key, creds.deviceId, '/mutate', {
    threadId: opts.desktopThreadId,
    action: opts.action
  })
}

export const mutateCompanionThread = applyCompanionMutation

function companionTarget(account: StoredAccount): { baseUrl: string; desktopAccountId: string } {
  if (!account.imapHost || !account.username) {
    throw new Error('No Desktop Companion URL configured.')
  }
  return { baseUrl: account.imapHost, desktopAccountId: account.username }
}

/** The account's folders as the desktop lists them now. */
export async function listCompanionFolders(account: StoredAccount): Promise<MobileFolder[]> {
  const { baseUrl, desktopAccountId } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/folders', { accountId: desktopAccountId })
  return parseCompanionFolders(account.id, data.folders) ?? []
}

/** The conversations filed in one custom folder, newest first. */
export async function fetchCompanionFolderThreads(
  account: StoredAccount,
  folder: MobileFolder,
  opts?: { limit?: number; knownMessageIds?: string[] }
): Promise<{ messages: GmailNormalizedMessage[]; threadIds: string[]; truncated: boolean }> {
  const { baseUrl, desktopAccountId } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const reqBody: Record<string, unknown> = {
    accountId: desktopAccountId,
    folderId: folder.remoteId,
    limit: opts?.limit ?? 60
  }
  addKnownMessages(reqBody, opts?.knownMessageIds)
  const data = (await callBridge(baseUrl, creds.key, creds.deviceId, '/folders/threads', reqBody)) as {
    threads?: CompanionWireThread[]
    threadIds?: unknown
    truncated?: unknown
  }
  return {
    messages: normalizeCompanionThreads(data.threads, account.email),
    threadIds: Array.isArray(data.threadIds)
      ? data.threadIds.filter((id): id is string => typeof id === 'string')
      : (data.threads || []).map((t) => t.id),
    truncated: data.truncated === true
  }
}

export async function createCompanionFolder(
  account: StoredAccount,
  name: string,
  parent?: MobileFolder | null
): Promise<void> {
  const { baseUrl, desktopAccountId } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  await callBridge(baseUrl, creds.key, creds.deviceId, '/folders/create', {
    accountId: desktopAccountId,
    name,
    ...(parent ? { parentFolderId: parent.remoteId } : {})
  })
}

export async function renameCompanionFolder(
  account: StoredAccount,
  folder: MobileFolder,
  newName: string
): Promise<string | null> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/folders/rename', {
    folderId: folder.remoteId,
    newName
  })
  // The folder's full name after the rename, parents included
  const renamed = data.folder as { name?: unknown } | undefined
  return renamed && typeof renamed.name === 'string' && renamed.name ? renamed.name : null
}

/** Deletes one folder on the desktop and its server. The mail in it is kept (moved to Archive, or unlabelled). */
export async function deleteCompanionFolder(account: StoredAccount, folder: MobileFolder): Promise<void> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  await callBridge(baseUrl, creds.key, creds.deviceId, '/folders/delete', { folderId: folder.remoteId })
}

/**
 * Moves conversations to a folder. With `targetAccount` they are moved into that account, which
 * must be shared by the same desktop; `pending` means the desktop is still copying the mail across.
 */
export async function moveCompanionThreads(opts: {
  account: StoredAccount
  desktopThreadIds: string[]
  folderRole: Exclude<MobileFolderRole, 'sent' | 'drafts'>
  folderName?: string | null
  targetAccount?: StoredAccount | null
}): Promise<{ pending: boolean }> {
  const { baseUrl } = companionTarget(opts.account)
  const creds = await loadCredentials(opts.account.id)
  const body: Record<string, unknown> = {
    threadIds: opts.desktopThreadIds,
    folderRole: opts.folderRole
  }
  if (opts.folderRole === 'custom' && opts.folderName) body.folderName = opts.folderName
  if (opts.targetAccount) body.targetAccountId = companionTarget(opts.targetAccount).desktopAccountId
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/move', body)
  return { pending: data.pending === true }
}

export async function sendCompanionMessage(opts: {
  mobileAccountId: string
  baseUrl: string
  desktopAccountId: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  bodyText: string
  inReplyTo?: string
  references?: string
  threadId?: string
}): Promise<void> {
  const creds = await loadCredentials(opts.mobileAccountId)
  await callBridge(opts.baseUrl, creds.key, creds.deviceId, '/send', {
    accountId: opts.desktopAccountId,
    to: opts.to,
    cc: opts.cc,
    bcc: opts.bcc,
    subject: opts.subject,
    bodyText: opts.bodyText,
    inReplyTo: opts.inReplyTo,
    references: opts.references,
    threadId: opts.threadId
  })
}

export async function createCompanionCalendarEvent(
  account: StoredAccount,
  payload: {
    title: string
    startAt: number
    endAt: number
    allDay: boolean
    location?: string
    description?: string
    calendarId?: string
    attendees?: string[]
  }
): Promise<{ ok: boolean; id?: string; error?: string }> {
  if (!account.imapHost || !account.username) {
    throw new Error('No Desktop Companion URL configured.')
  }
  const creds = await loadCredentials(account.id)
  const data = await callBridge(account.imapHost, creds.key, creds.deviceId, '/calendar/create', {
    accountId: account.username,
    title: payload.title,
    startAt: payload.startAt,
    endAt: payload.endAt,
    allDay: payload.allDay,
    location: payload.location,
    description: payload.description,
    calendarId: payload.calendarId,
    attendees: payload.attendees
  })
  return {
    ok: data.ok !== false,
    id: typeof data.id === 'string' ? data.id : undefined,
    error: typeof data.error === 'string' ? data.error : undefined
  }
}

export async function deleteCompanionCalendarEvent(
  account: StoredAccount,
  eventId: string
): Promise<{ ok: boolean; error?: string }> {
  if (!account.imapHost || !account.username) {
    throw new Error('No Desktop Companion URL configured.')
  }
  const creds = await loadCredentials(account.id)
  const data = await callBridge(account.imapHost, creds.key, creds.deviceId, '/calendar/delete', {
    accountId: account.username,
    eventId
  })
  return {
    ok: data.ok !== false,
    error: typeof data.error === 'string' ? data.error : undefined
  }
}

export async function updateCompanionCalendarEvent(
  account: StoredAccount,
  desktopEventId: string,
  payload: { title: string; startAt: number; endAt: number; allDay: boolean; location?: string; description?: string }
): Promise<void> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  await callBridge(baseUrl, creds.key, creds.deviceId, '/calendar/update', {
    eventId: desktopEventId,
    title: payload.title,
    startAt: payload.startAt,
    endAt: payload.endAt,
    allDay: payload.allDay,
    location: payload.location ?? '',
    description: payload.description ?? ''
  })
}

/** Adds the meeting the desktop found in a conversation to that account's calendar; returns its id there. */
export async function createCompanionEventFromImplicit(
  account: StoredAccount,
  desktopThreadId: string
): Promise<string | null> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/calendar/create-from-implicit', {
    threadId: desktopThreadId
  })
  return typeof data.id === 'string' ? data.id : null
}

/** One invite on the desktop, named by its conversation and message there. */
export interface CompanionInviteRef {
  account: StoredAccount
  desktopThreadId: string
  desktopMessageId: string
}

async function callInvite(
  ref: CompanionInviteRef,
  path: string,
  extra: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const { baseUrl } = companionTarget(ref.account)
  const creds = await loadCredentials(ref.account.id)
  return callBridge(baseUrl, creds.key, creds.deviceId, path, {
    threadId: ref.desktopThreadId,
    messageId: ref.desktopMessageId,
    ...extra
  })
}

export async function respondCompanionInvite(
  ref: CompanionInviteRef,
  response: 'accepted' | 'tentative' | 'declined'
): Promise<{ eventId: string | null }> {
  const data = await callInvite(ref, '/invite/respond', { response })
  return { eventId: typeof data.eventId === 'string' ? data.eventId : null }
}

export interface CompanionInviteConflict {
  id: string
  title: string
  startAt: number
  endAt: number
  calendarName: string
}

/** The calendar entries, across every account the desktop shares, that overlap an invite. */
export async function fetchCompanionInviteConflicts(ref: CompanionInviteRef): Promise<CompanionInviteConflict[]> {
  const data = await callInvite(ref, '/invite/conflicts')
  if (!Array.isArray(data.conflicts)) return []
  const out: CompanionInviteConflict[] = []
  for (const item of data.conflicts.slice(0, 20)) {
    if (!item || typeof item !== 'object') continue
    const c = item as Record<string, unknown>
    if (typeof c.startAt !== 'number' || typeof c.endAt !== 'number') continue
    out.push({
      id: text(c.id, 1000),
      title: text(c.title, 500) || '(No title)',
      startAt: c.startAt,
      endAt: c.endAt,
      calendarName: text(c.calendarName, 200)
    })
  }
  return out
}

export async function removeCompanionCancelledInvite(ref: CompanionInviteRef): Promise<void> {
  await callInvite(ref, '/invite/remove-cancelled')
}

/** `counter`: sent as a calendar counter-proposal. `email`: sent as an email with the time attached. */
export async function proposeCompanionInviteTime(
  ref: CompanionInviteRef,
  proposal: { startAt: number; endAt: number; comment?: string }
): Promise<'counter' | 'email'> {
  const data = await callInvite(ref, '/invite/propose-time', {
    startAt: proposal.startAt,
    endAt: proposal.endAt,
    ...(proposal.comment ? { comment: proposal.comment } : {})
  })
  return data.delivery === 'email' ? 'email' : 'counter'
}

export async function forwardCompanionInvite(
  ref: CompanionInviteRef,
  payload: { to: string[]; note?: string }
): Promise<void> {
  await callInvite(ref, '/invite/forward', { to: payload.to, ...(payload.note ? { note: payload.note } : {}) })
}

// ---- Attachments, composing and search ------------------------------------------------------

/** Files cross the bridge in pieces this size, the same as the desktop reads and accepts. */
export const COMPANION_FILE_CHUNK_BYTES = 256 * 1024

export interface CompanionAttachmentChunk {
  filename: string
  mimeType: string
  size: number
  offset: number
  /** Standard base64 */
  data: string
  done: boolean
}

/** One piece of a received attachment, read from the mail server by the desktop. */
export async function fetchCompanionAttachmentChunk(
  account: StoredAccount,
  ref: { threadId: string; messageId: string; attachmentId: string },
  offset: number
): Promise<CompanionAttachmentChunk> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/attachment/fetch', { ...ref, offset })
  if (typeof data.data !== 'string' || typeof data.size !== 'number') {
    throw new Error('EveryBox Desktop sent an attachment this app could not read. Update EveryBox on your computer.')
  }
  return {
    filename: typeof data.filename === 'string' ? data.filename : 'attachment',
    mimeType: typeof data.mimeType === 'string' ? data.mimeType : 'application/octet-stream',
    size: data.size,
    offset: typeof data.offset === 'number' ? data.offset : offset,
    data: data.data,
    done: data.done === true
  }
}

/** Sends one piece of a file being attached; pieces go in order starting at 0. */
export async function uploadCompanionAttachmentChunk(
  account: StoredAccount,
  uploadId: string,
  offset: number,
  base64: string
): Promise<number> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/attachment/upload', {
    uploadId,
    offset,
    data: base64
  })
  return typeof data.received === 'number' ? data.received : -1
}

export async function discardCompanionUpload(account: StoredAccount, uploadId: string): Promise<void> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  await callBridge(baseUrl, creds.key, creds.deviceId, '/attachment/upload', { uploadId, discard: true })
}

/** Sends through the desktop, optionally with uploaded files, a synced draft to promote, and a later send time. */
export async function sendCompanionMessageWithExtras(
  account: StoredAccount,
  message: {
    to: string[]
    cc?: string[]
    bcc?: string[]
    subject: string
    bodyText: string
    inReplyTo?: string
    references?: string
    threadId?: string
    attachments?: Array<{ uploadId: string; filename: string; mimeType: string }>
    scheduleAt?: number
    draftThreadId?: string
    draftMessageId?: string
    preserveDraftHtml?: boolean
    keepDraftAttachmentIds?: string[]
  }
): Promise<{ scheduledId?: string }> {
  const { baseUrl, desktopAccountId } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/send', {
    accountId: desktopAccountId,
    to: message.to,
    cc: message.cc,
    bcc: message.bcc,
    subject: message.subject,
    bodyText: message.bodyText,
    inReplyTo: message.inReplyTo,
    references: message.references,
    threadId: message.threadId,
    ...(message.attachments?.length ? { attachments: message.attachments } : {}),
    ...(message.scheduleAt ? { scheduleAt: message.scheduleAt } : {}),
    ...(message.draftThreadId ? { draftThreadId: message.draftThreadId } : {}),
    ...(message.draftMessageId ? { draftMessageId: message.draftMessageId } : {}),
    ...(message.preserveDraftHtml ? { preserveDraftHtml: true } : {}),
    ...(message.keepDraftAttachmentIds ? { keepDraftAttachmentIds: message.keepDraftAttachmentIds } : {})
  })
  return { scheduledId: typeof data.scheduledId === 'string' ? data.scheduledId : undefined }
}

export async function searchCompanionContacts(
  account: StoredAccount,
  query: string,
  limit = 8
): Promise<Array<{ email: string; name: string }>> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/contacts/search', { query, limit })
  if (!Array.isArray(data.contacts)) return []
  const out: Array<{ email: string; name: string }> = []
  for (const raw of data.contacts) {
    const c = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    if (typeof c.email === 'string' && c.email.includes('@')) {
      out.push({ email: c.email, name: typeof c.name === 'string' ? c.name : '' })
    }
  }
  return out
}

export interface CompanionScheduledMessage {
  id: string
  /** The phone's id of the account it goes out from */
  accountId: string
  to: string[]
  subject: string
  preview: string
  sendAt: number
  status: 'pending' | 'failed'
  error?: string
  attachmentCount: number
}

/** Messages the desktop is holding to send later, for the accounts this phone was shown. */
export async function listCompanionScheduled(
  account: StoredAccount,
  companionAccounts: StoredAccount[]
): Promise<CompanionScheduledMessage[]> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/scheduled/list', {})
  if (!Array.isArray(data.scheduled)) return []
  const byDesktopId = new Map(companionAccounts.map((a) => [a.username, a.id]))
  const out: CompanionScheduledMessage[] = []
  for (const raw of data.scheduled) {
    const s = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const mobileAccountId = typeof s.accountId === 'string' ? byDesktopId.get(s.accountId) : undefined
    if (typeof s.id !== 'string' || typeof s.sendAt !== 'number' || !mobileAccountId) continue
    out.push({
      id: s.id,
      accountId: mobileAccountId,
      to: Array.isArray(s.to) ? s.to.filter((t): t is string => typeof t === 'string') : [],
      subject: typeof s.subject === 'string' ? s.subject : '',
      preview: typeof s.preview === 'string' ? s.preview : '',
      sendAt: s.sendAt,
      status: s.status === 'failed' ? 'failed' : 'pending',
      error: typeof s.error === 'string' ? s.error : undefined,
      attachmentCount: typeof s.attachmentCount === 'number' ? s.attachmentCount : 0
    })
  }
  return out.sort((a, b) => a.sendAt - b.sendAt)
}

export async function cancelCompanionScheduled(account: StoredAccount, id: string): Promise<void> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  await callBridge(baseUrl, creds.key, creds.deviceId, '/scheduled/cancel', { id })
}

/** Snippets as the desktop keeps them; each change answers with the full list. */
export async function companionSnippets(
  account: StoredAccount,
  change?: { save: { id: string; title: string; shortcut: string; body: string } } | { deleteId: string }
): Promise<unknown> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = !change
    ? await callBridge(baseUrl, creds.key, creds.deviceId, '/snippets/list', {})
    : 'save' in change
      ? await callBridge(baseUrl, creds.key, creds.deviceId, '/snippets/save', { snippet: change.save })
      : await callBridge(baseUrl, creds.key, creds.deviceId, '/snippets/delete', { id: change.deleteId })
  return data.snippets
}

export interface CompanionImageSettings {
  senders: string[]
  blockRemoteImages?: boolean
}

/** Reads or updates the desktop's trusted image senders and remote-image blocking policy. */
export async function companionImageSettings(
  account: StoredAccount,
  change?: { add: string } | { remove: string } | { blockRemoteImages: boolean }
): Promise<CompanionImageSettings> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = !change
    ? await callBridge(baseUrl, creds.key, creds.deviceId, '/image-trust/list', {})
    : 'blockRemoteImages' in change
      ? await callBridge(baseUrl, creds.key, creds.deviceId, '/image-trust/policy', {
          blockRemoteImages: change.blockRemoteImages
        })
      : 'add' in change
        ? await callBridge(baseUrl, creds.key, creds.deviceId, '/image-trust/add', { sender: change.add })
        : await callBridge(baseUrl, creds.key, creds.deviceId, '/image-trust/remove', { sender: change.remove })
  return {
    senders: Array.isArray(data.senders) ? data.senders.filter((s): s is string => typeof s === 'string') : [],
    blockRemoteImages: typeof data.blockRemoteImages === 'boolean' ? data.blockRemoteImages : undefined
  }
}

/** The senders whose pictures the desktop loads without asking; a change answers with the new list. */
export async function companionTrustedSenders(
  account: StoredAccount,
  change?: { add: string } | { remove: string }
): Promise<string[]> {
  const res = await companionImageSettings(account, change)
  return res.senders
}

/** Asks Desktop to resolve inline `cid:` images for a thread and return the updated HTML per message. */
export async function companionResolveInlineImages(
  account: StoredAccount,
  desktopThreadId: string
): Promise<Array<{ id: string; bodyHtml: string }>> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = (await callBridge(baseUrl, creds.key, creds.deviceId, '/thread/inline-images', {
    threadId: desktopThreadId
  })) as { messages?: unknown }
  if (!Array.isArray(data.messages)) return []
  return data.messages
    .filter(
      (m): m is { id: string; bodyHtml: string } =>
        Boolean(m) && typeof (m as { id?: unknown }).id === 'string' && typeof (m as { bodyHtml?: unknown }).bodyHtml === 'string'
    )
    .map((m) => ({ id: m.id, bodyHtml: m.bodyHtml }))
}

/** Searches all the mail the desktop holds for this account, not only what this phone has synced. */
export async function searchCompanionMail(
  account: StoredAccount,
  query: string,
  filters: Record<string, unknown>,
  opts?: { knownMessageIds?: string[]; includeTrashAndJunk?: boolean }
): Promise<{ messages: GmailNormalizedMessage[]; threadIds: string[]; truncated: boolean }> {
  const { baseUrl, desktopAccountId } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const reqBody: Record<string, unknown> = {
    query,
    filters,
    accountIds: [desktopAccountId],
    includeTrashAndJunk: opts?.includeTrashAndJunk === true
  }
  addKnownMessages(reqBody, opts?.knownMessageIds)
  const data = (await callBridge(baseUrl, creds.key, creds.deviceId, '/search', reqBody)) as {
    threads?: CompanionWireThread[]
    threadIds?: unknown
    truncated?: unknown
  }
  return {
    messages: normalizeCompanionThreads(data.threads, account.email),
    threadIds: Array.isArray(data.threadIds) ? data.threadIds.filter((id): id is string => typeof id === 'string') : [],
    truncated: data.truncated === true
  }
}

// ---- Workflow tools kept by the desktop: snooze, reminders, workspaces, subscriptions, AI, rules ----

async function bridgeCall(
  account: StoredAccount,
  path: string,
  body: Record<string, unknown> = {},
  opts?: { slowAnswerMs?: number }
): Promise<Record<string, unknown>> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  return callBridge(baseUrl, creds.key, creds.deviceId, path, body, opts)
}

/** The desktop's id of the account a paired account stands for. */
export function companionDesktopAccountId(account: StoredAccount): string {
  return companionTarget(account).desktopAccountId
}

/** Which conversations the desktop has snoozed, and its open reminders. */
export async function companionWorkflowState(
  account: StoredAccount
): Promise<{ snoozed: Array<{ threadId: string; accountId: string; until: number }>; reminders: Reminder[] }> {
  const data = await bridgeCall(account, '/workflow/state')
  const snoozed = Array.isArray(data.snoozed)
    ? (data.snoozed as Array<Record<string, unknown>>)
        .filter((s) => s && typeof s.threadId === 'string' && typeof s.accountId === 'string' && typeof s.until === 'number')
        .map((s) => ({ threadId: String(s.threadId), accountId: String(s.accountId), until: Number(s.until) }))
    : []
  return { snoozed, reminders: Array.isArray(data.reminders) ? (data.reminders as Reminder[]) : [] }
}

/** Snoozes conversations on the desktop until a time, or wakes them when the time is null. */
export async function snoozeCompanionThreads(
  account: StoredAccount,
  desktopThreadIds: string[],
  until: number | null
): Promise<void> {
  await bridgeCall(account, '/snooze', { threadIds: desktopThreadIds, until })
}

export async function createCompanionReminder(
  account: StoredAccount,
  input: { desktopThreadId?: string; title?: string; dueAt: number; onlyIfNoReply?: boolean }
): Promise<Reminder> {
  const data = await bridgeCall(account, '/reminders/create', {
    threadId: input.desktopThreadId,
    title: input.title,
    dueAt: input.dueAt,
    onlyIfNoReply: input.onlyIfNoReply === true
  })
  return data.reminder as Reminder
}

/** Completes, moves or deletes a reminder on the desktop; answers with the reminders left. */
export async function changeCompanionReminder(
  account: StoredAccount,
  change: { complete: string } | { delete: string } | { snooze: string; dueAt: number }
): Promise<Reminder[]> {
  const data =
    'complete' in change
      ? await bridgeCall(account, '/reminders/complete', { id: change.complete })
      : 'delete' in change
        ? await bridgeCall(account, '/reminders/delete', { id: change.delete })
        : await bridgeCall(account, '/reminders/snooze', { id: change.snooze, dueAt: change.dueAt })
  return Array.isArray(data.reminders) ? (data.reminders as Reminder[]) : []
}

/** Saved workspaces as the desktop keeps them; each change answers with the full list. */
export async function companionWorkspaces(
  account: StoredAccount,
  change?: { save: { id?: string; name: string; accountIds: string[]; color: string } } | { deleteId: string }
): Promise<Workspace[]> {
  const data = !change
    ? await bridgeCall(account, '/workspaces/list')
    : 'save' in change
      ? await bridgeCall(account, '/workspaces/save', change.save)
      : await bridgeCall(account, '/workspaces/delete', { id: change.deleteId })
  return Array.isArray(data.workspaces) ? (data.workspaces as Workspace[]) : []
}

export async function listCompanionSubscriptions(account: StoredAccount): Promise<SubscriptionGroup[]> {
  const data = await bridgeCall(account, '/subscriptions/list')
  return Array.isArray(data.subscriptions) ? (data.subscriptions as SubscriptionGroup[]) : []
}

/** Archives all Inbox mail from a mailing list, and for an unsubscribe also answers with its link. */
export async function actOnCompanionSubscription(
  account: StoredAccount,
  input: { kind: 'archive-all' | 'unsubscribe'; desktopAccountId: string; senderEmail: string; archive?: boolean }
): Promise<{ archived: number; unsubscribeUrl?: string; unsubscribeMailto?: string }> {
  const data = await bridgeCall(account, `/subscriptions/${input.kind}`, {
    accountId: input.desktopAccountId,
    senderEmail: input.senderEmail,
    archive: input.archive === true
  })
  return {
    archived: Number(data.archived) || 0,
    unsubscribeUrl: typeof data.unsubscribeUrl === 'string' ? data.unsubscribeUrl : undefined,
    unsubscribeMailto: typeof data.unsubscribeMailto === 'string' ? data.unsubscribeMailto : undefined
  }
}

/** How long the phone waits for the desktop's AI before giving up on an answer. */
export const COMPANION_ASSISTANT_WAIT_MS = 120_000

/** Asks the desktop's Inbox Assistant, which answers with its own private AI. */
export async function askCompanionAssistant(
  account: StoredAccount,
  input: {
    question: string
    history: AssistantHistoryTurn[]
    desktopAccountIds: string[]
    about?: { subject: string; text: string }
  }
): Promise<AssistantResponse> {
  const data = await bridgeCall(
    account,
    '/assistant/ask',
    { question: input.question, history: input.history, accountIds: input.desktopAccountIds, about: input.about },
    { slowAnswerMs: COMPANION_ASSISTANT_WAIT_MS }
  )
  return data.answer as AssistantResponse
}

/** Autopilot rules as the desktop keeps them; a change answers with the full list. */
export async function companionAutopilotRules(
  account: StoredAccount,
  change?: { save: Record<string, unknown> } | { toggle: string; enabled: boolean } | { deleteId: string }
): Promise<AutopilotRule[]> {
  const data = !change
    ? await bridgeCall(account, '/autopilot/list')
    : 'save' in change
      ? await bridgeCall(account, '/autopilot/save', { rule: change.save })
      : 'toggle' in change
        ? await bridgeCall(account, '/autopilot/toggle', { id: change.toggle, enabled: change.enabled })
        : await bridgeCall(account, '/autopilot/delete', { id: change.deleteId })
  return Array.isArray(data.rules) ? (data.rules as AutopilotRule[]) : []
}

/** Has the desktop turn a plain-language description into a rule to review; nothing is saved. */
export async function compileCompanionRule(
  account: StoredAccount,
  prompt: string
): Promise<{ rule: Record<string, unknown>; usedAI: boolean }> {
  const data = await bridgeCall(account, '/autopilot/compile', { prompt }, { slowAnswerMs: 60_000 })
  return { rule: (data.rule || {}) as Record<string, unknown>, usedAI: data.usedAI === true }
}
