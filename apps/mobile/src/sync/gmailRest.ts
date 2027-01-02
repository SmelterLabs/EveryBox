import { buildMessageWithAttachments, type MimeAttachment } from './mimeMessage'
import {
  MAX_INLINE_IMAGES_PER_MESSAGE,
  MAX_INLINE_IMAGE_BYTES,
  headerLines,
  isSafeInlineImageMime,
  judgeSender,
  normalizeContentId
} from '@everybox/shared'
import { getValidOAuthAccessToken, invalidateOAuthAccessToken } from './oauthClients'
import type { MobileImplicitEvent, MobileInvite } from '../data/demoData'

export interface GmailNormalizedMessage {
  localId?: string
  remoteId: string
  threadId: string
  folderRole: 'inbox' | 'sent' | 'drafts' | 'archive' | 'trash' | 'junk' | 'custom'
  /** The custom folder's name when `folderRole` is `custom` (set by sources that sync folders) */
  folderName?: string
  /** Label names on this message (set by sources that sync them) */
  labels?: string[]
  messageIdHeader: string
  fromName: string
  fromEmail: string
  toLabel: string
  toAddresses?: Array<{ name?: string; email: string }>
  ccAddresses?: Array<{ name?: string; email: string }>
  bccAddresses?: Array<{ name?: string; email: string }>
  subject: string
  snippet: string
  bodyText: string
  bodyHtml: string
  bodyOmitted?: boolean
  listUnsubscribe?: string
  isAutoSubmitted?: boolean
  inferenceClassification?: 'focused' | 'other'
  sentAt: number
  isRead: boolean
  isStarred: boolean
  isReplied: boolean
  isSelf: boolean
  /** Whether the receiving mail server vouched for the sender's domain; undefined when it is not known */
  senderVerified?: boolean
  attachments: Array<{ id?: string; filename: string; contentType: string; mimeType?: string; size: number }>
  // Optional desktop-computed thread metadata preserved across Companion sync
  threadCategory?: 'people' | 'updates'
  threadSignInCode?: string | null
  threadScamWarning?: string | null
  threadTrackersBlocked?: number
  threadListUnsubscribe?: string | null
  threadFolderRole?: 'inbox' | 'sent' | 'drafts' | 'archive' | 'trash' | 'junk' | 'custom'
  threadFolderName?: string
  threadLabels?: string[]
  threadIsRead?: boolean
  threadIsStarred?: boolean
  threadIsReplied?: boolean
  /** The message's meeting invite; null when the source knows there is none, undefined when it cannot tell. */
  calendarInvite?: MobileInvite | null
  /** A meeting found in the conversation's text; null and undefined as for `calendarInvite`. */
  threadImplicitEvent?: MobileImplicitEvent | null
}

/** The name Gmail signs its check of a sender with */
export const GMAIL_AUTH_SERVER = 'google.com'

const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me'

function decodeBase64Url(input: string): string {
  try {
    const normalized = input.replace(/-/g, '+').replace(/_/g, '/')
    const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4))
    const bin = atob(normalized + pad)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i)
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  } catch {
    return ''
  }
}

function encodeBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i])
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// The last <...> is looked up, not matched by a pattern: one that allows for spaces before it takes
// quadratic time on a long run of them
function parseEmailHeader(raw: string): { name: string; email: string } {
  const trimmed = (raw || '').trim()
  const open = trimmed.lastIndexOf('<')
  const address = open >= 0 && trimmed.endsWith('>') ? trimmed.slice(open + 1, -1) : ''
  if (address && !address.includes('>')) {
    const name = trimmed.slice(0, open).trim().replace(/^["']|["']$/g, '').trim()
    const email = address.trim().toLowerCase()
    return { name: name || email.split('@')[0], email }
  }
  return { name: trimmed.split('@')[0] || 'Unknown', email: trimmed.toLowerCase() }
}

function parseAddressList(raw: string): Array<{ name?: string; email: string }> {
  const trimmed = (raw || '').trim()
  if (!trimmed) return []
  const parts: string[] = []
  let current = ''
  let inQuotes = false
  let angleDepth = 0
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (ch === '"' && trimmed[i - 1] !== '\\') {
      inQuotes = !inQuotes
      current += ch
    } else if (!inQuotes && ch === '<') {
      angleDepth += 1
      current += ch
    } else if (!inQuotes && ch === '>') {
      angleDepth = Math.max(0, angleDepth - 1)
      current += ch
    } else if (!inQuotes && angleDepth === 0 && ch === ',') {
      if (current.trim()) parts.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  if (current.trim()) parts.push(current.trim())

  const out: Array<{ name?: string; email: string }> = []
  for (const part of parts) {
    const parsed = parseEmailHeader(part)
    if (!parsed.email || !parsed.email.includes('@')) continue
    const cleanName = parsed.name && parsed.name.toLowerCase() !== parsed.email ? parsed.name : undefined
    out.push(cleanName ? { name: cleanName, email: parsed.email } : { email: parsed.email })
  }
  return out
}

interface GmailPart {
  mimeType?: string
  filename?: string
  headers?: Array<{ name?: string; value?: string }>
  body?: { data?: string; size?: number; attachmentId?: string }
  parts?: GmailPart[]
}

// Very large bodies are cut, and say so, so one message cannot stall sync or the reader
const MAX_HTML_BODY = 2_000_000
const MAX_TEXT_BODY = 100_000
const CUT_NOTE = '[This message was too large to show in full.]'

export function cutHtmlBody(html: string): string {
  return html.length > MAX_HTML_BODY ? `${html.slice(0, MAX_HTML_BODY)}<p>${CUT_NOTE}</p>` : html
}

export function cutTextBody(text: string): string {
  return text.length > MAX_TEXT_BODY ? `${text.slice(0, MAX_TEXT_BODY)}\n\n${CUT_NOTE}` : text
}

// A sender decides how many parts a message has and how deep they nest; the first of this many are read
const MAX_PARTS = 1000

/** A message's parts in the order they appear in it. */
function listParts(root: GmailPart | undefined): GmailPart[] {
  const out: GmailPart[] = []
  const waiting = root ? [root] : []
  while (waiting.length > 0 && out.length < MAX_PARTS) {
    const part = waiting.pop()!
    out.push(part)
    for (let i = (part.parts?.length ?? 0) - 1; i >= 0; i--) waiting.push(part.parts![i])
  }
  return out
}

function extractGmailParts(
  root: GmailPart | undefined,
  out: { text: string; html: string; attachments: GmailNormalizedMessage['attachments'] }
): void {
  for (const part of listParts(root)) {
    if (part.filename && part.filename.trim().length > 0) {
      out.attachments.push({
        filename: part.filename,
        contentType: part.mimeType || 'application/octet-stream',
        mimeType: part.mimeType,
        size: part.body?.size ?? 0
      })
    }
    // Four base64 characters hold at least one character of text, so nothing that would be kept is left out
    if (part.mimeType === 'text/plain' && part.body?.data && !out.text) {
      out.text = decodeBase64Url(part.body.data.slice(0, 4 * (MAX_TEXT_BODY + 1)))
    } else if (part.mimeType === 'text/html' && part.body?.data && !out.html) {
      out.html = decodeBase64Url(part.body.data.slice(0, 4 * (MAX_HTML_BODY + 1)))
    }
  }
}

async function gmailFetch<T>(
  accountId: string,
  path: string,
  init?: RequestInit
): Promise<{ data: T; retryAfterMs?: number }> {
  const token = await getValidOAuthAccessToken('gmail', accountId)
  const resp = await fetch(`${GMAIL_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(init?.headers || {})
    }
  })
  const body = resp.ok ? '' : await resp.text().catch(() => '')
  // Google answers 403 both to too many requests and to what the sign-in does not allow
  if (resp.status === 429 || (resp.status === 403 && /rateLimitExceeded|quotaExceeded|dailyLimitExceeded/i.test(body))) {
    const retrySec = Number.parseInt(resp.headers.get('Retry-After') || '60', 10)
    const err = new Error(`Gmail rate limited (${resp.status})`) as Error & {
      status?: number
      retryAfterMs?: number
    }
    err.status = resp.status
    err.retryAfterMs = (Number.isFinite(retrySec) ? retrySec : 60) * 1000
    throw err
  }
  if (!resp.ok) {
    if (resp.status === 401) {
      try {
        if (typeof invalidateOAuthAccessToken === 'function') {
          invalidateOAuthAccessToken('gmail', accountId)
        }
      } catch {
        // Partial test mock
      }
    }
    const err = new Error(`Gmail API ${resp.status}: ${body.slice(0, 160)}`) as Error & {
      status?: number
    }
    err.status = resp.status
    throw err
  }
  const data = (await resp.json()) as T
  return { data }
}

// A message that could not be fetched in this many passes is shown without its body, or it would hold back all
// later mail for ever.
const MAX_FETCH_PASSES = 5

export interface LocalGmailMessageState {
  isRead: boolean
  isStarred: boolean
  folderRole: GmailNormalizedMessage['folderRole']
}

export interface GmailLabelUpdate {
  remoteId: string
  isRead?: boolean
  isStarred?: boolean
  folderRole?: GmailNormalizedMessage['folderRole']
}

function folderRoleFromGmailLabels(labels: ReadonlySet<string>): GmailNormalizedMessage['folderRole'] {
  if (labels.has('TRASH')) return 'trash'
  if (labels.has('SPAM')) return 'junk'
  if (labels.has('DRAFT')) return 'drafts'
  if (labels.has('INBOX')) return 'inbox'
  if (labels.has('SENT')) return 'sent'
  return 'archive'
}

export async function syncGmailAccount(opts: {
  accountId: string
  accountEmail: string
  historyId?: string | null
  maxMessages?: number
  reconcileInbox?: boolean
  // From the previous pass: in how many passes each message could not be fetched
  failedFetches?: Record<string, number>
  /** Looks up locally stored messages by remoteId so label-only deltas skip format=full fetches. */
  lookupLocalMessages?: (remoteIds: string[]) => Map<string, LocalGmailMessageState>
}): Promise<{
  historyId: string | null
  messages: GmailNormalizedMessage[]
  deletedRemoteIds: string[]
  labelUpdates: GmailLabelUpdate[]
  inboxThreadIds: string[] | null
  inboxTruncated: boolean
  failedFetches: Record<string, number>
}> {
  const maxMessages = opts.maxMessages ?? 35
  const messageIds = new Set<string>()
  const deletedRemoteIds = new Set<string>()
  const pendingLabelUpdates = new Map<string, GmailLabelUpdate>()
  const localStateCache = new Map<string, LocalGmailMessageState | null>()
  let hasFolderLabelChange = false
  let latestHistoryId: string | null = opts.historyId ?? null
  let usedHistorySync = false
  let historyIncomplete = false
  // Set when this pass stops before the end of the history: the last change it took in. The next pass
  // starts after it, so a backlog of any size is worked through instead of read from the start again.
  let stoppedAfter: string | null = null

  const primeLocalStates = (candidateIds: Iterable<string>): void => {
    if (!opts.lookupLocalMessages) return
    const missing: string[] = []
    for (const id of candidateIds) {
      if (id && !localStateCache.has(id)) missing.push(id)
    }
    if (missing.length === 0) return
    const found = opts.lookupLocalMessages(missing)
    for (const id of missing) {
      localStateCache.set(id, found.get(id) ?? null)
    }
  }

  if (opts.historyId) {
    try {
      usedHistorySync = true
      let pageToken: string | undefined
      let lastTaken = opts.historyId
      const MAX_HISTORY_PAGES = 5
      for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
        const tokenParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''
        const { data } = await gmailFetch<{
          historyId?: string
          nextPageToken?: string
          history?: Array<{
            id?: string
            messagesAdded?: Array<{ message?: { id?: string; labelIds?: string[] } }>
            messagesDeleted?: Array<{ message?: { id?: string } }>
            labelsAdded?: Array<{ message?: { id?: string; labelIds?: string[] }; labelIds?: string[] }>
            labelsRemoved?: Array<{ message?: { id?: string; labelIds?: string[] }; labelIds?: string[] }>
          }>
        }>(
          opts.accountId,
          `/history?startHistoryId=${encodeURIComponent(opts.historyId)}&historyTypes=messageAdded&historyTypes=messageDeleted&historyTypes=labelAdded&historyTypes=labelRemoved${tokenParam}`
        )
        if (data.historyId) latestHistoryId = data.historyId
        const historyEntries = data.history || []

        // Batch-check which label-changed messages already exist in local SQLite
        if (opts.lookupLocalMessages) {
          const labelCandidateIds = new Set<string>()
          for (const h of historyEntries) {
            for (const item of h.labelsAdded || []) {
              if (item.message?.id) labelCandidateIds.add(item.message.id)
            }
            for (const item of h.labelsRemoved || []) {
              if (item.message?.id) labelCandidateIds.add(item.message.id)
            }
          }
          primeLocalStates(labelCandidateIds)
        }

        let full = false
        for (const h of historyEntries) {
          const mustFetch: string[] = []
          for (const added of h.messagesAdded || []) {
            if (added.message?.id) mustFetch.push(added.message.id)
          }

          type LabelOp = {
            id: string
            kind: 'add' | 'remove'
            deltaLabels: string[]
            fullLabels?: string[]
          }
          const labelOps: LabelOp[] = []
          for (const item of h.labelsAdded || []) {
            const id = item.message?.id
            if (!id) continue
            labelOps.push({
              id,
              kind: 'add',
              deltaLabels: item.labelIds || [],
              fullLabels: Array.isArray(item.message?.labelIds) ? item.message.labelIds : undefined
            })
          }
          for (const item of h.labelsRemoved || []) {
            const id = item.message?.id
            if (!id) continue
            labelOps.push({
              id,
              kind: 'remove',
              deltaLabels: item.labelIds || [],
              fullLabels: Array.isArray(item.message?.labelIds) ? item.message.labelIds : undefined
            })
          }

          // Decide per label op whether it can be applied directly locally or requires a format=full fetch
          const mustFetchSet = new Set(mustFetch)
          for (const op of labelOps) {
            if (mustFetchSet.has(op.id) || messageIds.has(op.id)) {
              mustFetchSet.add(op.id)
              continue
            }
            const localState = localStateCache.get(op.id) ?? null
            if (!localState) {
              // Unknown locally: must fetch full message
              mustFetchSet.add(op.id)
              continue
            }
            // If Gmail omitted full message.labelIds and removed TRASH/SPAM/DRAFT, we cannot tell
            // whether the message belongs in INBOX, SENT, or archive without fetching it.
            if (
              !op.fullLabels &&
              op.kind === 'remove' &&
              op.deltaLabels.some((l) => l === 'TRASH' || l === 'SPAM' || l === 'DRAFT')
            ) {
              mustFetchSet.add(op.id)
            }
          }

          // A change is taken in whole, and the first one always, so every pass gets further
          full = messageIds.size > 0 && new Set([...messageIds, ...mustFetchSet]).size > maxMessages
          if (full) break

          for (const id of mustFetchSet) {
            messageIds.add(id)
            pendingLabelUpdates.delete(id)
          }

          for (const op of labelOps) {
            if (mustFetchSet.has(op.id) || messageIds.has(op.id)) continue
            const current = localStateCache.get(op.id)
            if (!current) continue
            const nextState: LocalGmailMessageState = { ...current }
            if (op.fullLabels) {
              const labelSet = new Set(op.fullLabels)
              nextState.isRead = !labelSet.has('UNREAD')
              nextState.isStarred = labelSet.has('STARRED')
              nextState.folderRole = folderRoleFromGmailLabels(labelSet)
            } else {
              for (const label of op.deltaLabels) {
                if (label === 'UNREAD') nextState.isRead = op.kind === 'remove'
                else if (label === 'STARRED') nextState.isStarred = op.kind === 'add'
                else if (label === 'TRASH' && op.kind === 'add') nextState.folderRole = 'trash'
                else if (label === 'SPAM' && op.kind === 'add') nextState.folderRole = 'junk'
                else if (label === 'INBOX') {
                  if (op.kind === 'add' && nextState.folderRole !== 'trash' && nextState.folderRole !== 'junk' && nextState.folderRole !== 'drafts') {
                    nextState.folderRole = 'inbox'
                  } else if (op.kind === 'remove' && nextState.folderRole === 'inbox') {
                    nextState.folderRole = 'archive'
                  }
                }
              }
            }
            if (nextState.folderRole !== current.folderRole) {
              hasFolderLabelChange = true
            }
            localStateCache.set(op.id, nextState)
            pendingLabelUpdates.set(op.id, {
              remoteId: op.id,
              isRead: nextState.isRead,
              isStarred: nextState.isStarred,
              folderRole: nextState.folderRole
            })
          }

          lastTaken = h.id ?? lastTaken
          for (const deleted of h.messagesDeleted || []) {
            if (deleted.message?.id) {
              deletedRemoteIds.add(deleted.message.id)
              messageIds.delete(deleted.message.id)
              pendingLabelUpdates.delete(deleted.message.id)
            }
          }
        }
        if (full || (data.nextPageToken && page === MAX_HISTORY_PAGES - 1)) {
          stoppedAfter = lastTaken
          break
        }
        if (!data.nextPageToken) break
        pageToken = data.nextPageToken
      }
    } catch (err) {
      const status = (err as { status?: number })?.status
      if (status === 404) {
        // 404 history expired — fall back cleanly to windowed list
        usedHistorySync = false
        stoppedAfter = null
        latestHistoryId = null
        messageIds.clear()
        deletedRemoteIds.clear()
        pendingLabelUpdates.clear()
        hasFolderLabelChange = false
      } else {
        // Propagate 429/403/5xx/network errors without resetting historyId
        throw err
      }
    }
  }

  if (!latestHistoryId) {
    const { data: profile } = await gmailFetch<{ historyId?: string }>(opts.accountId, '/profile')
    latestHistoryId = profile.historyId ?? null

    const { data: listRes } = await gmailFetch<{
      messages?: Array<{ id: string }>
    }>(opts.accountId, `/messages?maxResults=${maxMessages}&q=${encodeURIComponent('in:inbox OR in:sent')}`)
    // Junk is read along, for the Junk folder and for senders the person allowed
    const { data: junkRes } = await gmailFetch<{
      messages?: Array<{ id: string }>
    }>(opts.accountId, '/messages?maxResults=15&labelIds=SPAM&includeSpamTrash=true')
    for (const m of [...(listRes.messages || []), ...(junkRes.messages || [])]) {
      messageIds.add(m.id)
    }
  }

  // Lightweight Inbox thread-ID list (IDs only) to reconcile threads archived/trashed on other devices.
  // Skip on quiet incremental ticks that had zero folder/message changes unless explicitly requested.
  let inboxThreadIds: string[] | null = null
  let inboxTruncated = false
  const shouldReconcile =
    opts.reconcileInbox !== false ||
    !opts.historyId ||
    messageIds.size > 0 ||
    deletedRemoteIds.size > 0 ||
    hasFolderLabelChange
  if (shouldReconcile) {
    try {
      const { data: inboxRes } = await gmailFetch<{
        threads?: Array<{ id: string }>
        nextPageToken?: string
      }>(opts.accountId, '/threads?labelIds=INBOX&maxResults=250')
      inboxThreadIds = (inboxRes.threads || []).map((t) => t.id)
      inboxTruncated = Boolean(inboxRes.nextPageToken)
    } catch {
      // Non-fatal: skip inbox reconciliation if this call fails
    }
  }

  const normalized: GmailNormalizedMessage[] = []
  const ids = Array.from(messageIds)
  const unfetched: string[] = []
  const failedBefore = new Map(Object.entries(opts.failedFetches ?? {}))
  const failedFetches: Record<string, number> = {}

  // Fetch messages in small parallel batches instead of strictly one-by-one
  const CONCURRENCY = 5
  for (let offset = 0; offset < ids.length; offset += CONCURRENCY) {
    const batch = ids.slice(offset, offset + CONCURRENCY)
    const results = await Promise.all(
      batch.map(async (id): Promise<GmailNormalizedMessage | null> => {
        const format = (failedBefore.get(id) ?? 0) >= MAX_FETCH_PASSES - 1 ? 'metadata' : 'full'
        try {
          const { data: msg } = await gmailFetch<{
            id: string
            threadId: string
            labelIds?: string[]
            snippet?: string
            internalDate?: string
            payload?: GmailPart & { headers?: Array<{ name: string; value: string }> }
          }>(opts.accountId, `/messages/${encodeURIComponent(id)}?format=${format}`)

          const headers = new Map<string, string>()
          for (const h of msg.payload?.headers || []) {
            if (h.name) headers.set(h.name.toLowerCase(), h.value || '')
          }

          const from = parseEmailHeader(headers.get('from') || '')
          const toRaw = headers.get('to') || ''
          const ccRaw = headers.get('cc') || ''
          const bccRaw = headers.get('bcc') || ''
          const toAddresses = parseAddressList(toRaw)
          const ccAddresses = parseAddressList(ccRaw)
          const bccAddresses = parseAddressList(bccRaw)
          const autoSubmittedRaw = (headers.get('auto-submitted') || '').trim().toLowerCase()
          const isAutoSubmitted = Boolean(autoSubmittedRaw && autoSubmittedRaw !== 'no')
          const subject = headers.get('subject') || '(No subject)'
          const labels = new Set(msg.labelIds || [])
          const folderRole = folderRoleFromGmailLabels(labels)

          const extracted = {
            text: '',
            html: '',
            attachments: [] as GmailNormalizedMessage['attachments']
          }
          try {
            extractGmailParts(msg.payload, extracted)
          } catch {
            // Shown by its preview: counted as not fetched, it would hold back all later mail
          }

          return {
            remoteId: msg.id,
            threadId: msg.threadId,
            folderRole,
            messageIdHeader: headers.get('message-id') || '',
            fromName: from.name,
            fromEmail: from.email,
            toLabel: toRaw ? `to ${toRaw}` : 'to you',
            toAddresses,
            ccAddresses,
            bccAddresses,
            subject,
            snippet: msg.snippet || extracted.text.slice(0, 160),
            bodyText: cutTextBody(extracted.text) || msg.snippet || (format === 'metadata' ? 'This message could not be loaded.' : ''),
            bodyOmitted: format === 'metadata',
            bodyHtml: cutHtmlBody(extracted.html),
            listUnsubscribe: headers.get('list-unsubscribe'),
            isAutoSubmitted,
            sentAt: Number(msg.internalDate || Date.now()),
            isRead: !labels.has('UNREAD'),
            isStarred: labels.has('STARRED'),
            isReplied: labels.has('SENT'),
            // The person's own only where Gmail filed it as sent or as a draft: anyone can write their address
            // into From. Mail in the Inbox from someone else can carry the SENT label too (shared senders)
            isSelf:
              labels.has('DRAFT') ||
              (labels.has('SENT') && (from.email === opts.accountEmail.toLowerCase() || !labels.has('INBOX'))),
            senderVerified: judgeSender(headerLines(msg.payload?.headers), from.email, GMAIL_AUTH_SERVER).verified === true,
            attachments: extracted.attachments
          }
        } catch (err) {
          // A 404 means the message was deleted between history listing and fetch; any other error is incomplete
          const status = (err as { status?: number })?.status
          if (usedHistorySync && status !== 404) {
            // Refused for the whole account, not for this message: wait as long as it takes
            if (status === 401 || status === 403 || status === 429) historyIncomplete = true
            else unfetched.push(id)
          }
          return null
        }
      })
    )
    for (const item of results) {
      if (item) normalized.push(item)
    }
  }
  for (const id of unfetched) {
    // Counted only while other mail does arrive, so an outage never makes a message be given up
    const passes = (failedBefore.get(id) ?? 0) + (normalized.length > 0 ? 1 : 0)
    if (passes < MAX_FETCH_PASSES) {
      failedFetches[id] = passes
      historyIncomplete = true
    }
  }

  return {
    historyId: usedHistorySync && historyIncomplete ? (opts.historyId ?? null) : (stoppedAfter ?? latestHistoryId),
    messages: normalized,
    deletedRemoteIds: Array.from(deletedRemoteIds),
    labelUpdates: Array.from(pendingLabelUpdates.values()),
    inboxThreadIds,
    inboxTruncated,
    failedFetches
  }
}

/** What Gmail says about the senders of stored messages, as `judgeSender` reads it; '' for one that is gone. */
export async function fetchGmailSenderHeaders(accountId: string, remoteIds: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  for (let i = 0; i < remoteIds.length; i += 5) {
    await Promise.all(
      remoteIds.slice(i, i + 5).map(async (id) => {
        try {
          const { data } = await gmailFetch<{ payload?: { headers?: Array<{ name?: string; value?: string }> } }>(
            accountId,
            `/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=Authentication-Results&metadataHeaders=Received`
          )
          found.set(id, headerLines(data.payload?.headers))
        } catch (err) {
          if ((err as { status?: number })?.status !== 404) throw err
          found.set(id, '')
        }
      })
    )
  }
  return found
}

export async function applyGmailThreadMutation(
  accountId: string,
  action: 'archive' | 'unarchive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar',
  gmailThreadId: string
): Promise<void> {
  if (action === 'trash') {
    await gmailFetch(accountId, `/threads/${encodeURIComponent(gmailThreadId)}/trash`, {
      method: 'POST'
    })
    return
  }

  const addLabelIds: string[] = []
  const removeLabelIds: string[] = []
  if (action === 'archive') removeLabelIds.push('INBOX')
  if (action === 'unarchive') addLabelIds.push('INBOX')
  if (action === 'read') removeLabelIds.push('UNREAD')
  if (action === 'unread') addLabelIds.push('UNREAD')
  if (action === 'star') addLabelIds.push('STARRED')
  if (action === 'unstar') removeLabelIds.push('STARRED')

  await gmailFetch(accountId, `/threads/${encodeURIComponent(gmailThreadId)}/modify`, {
    method: 'POST',
    body: JSON.stringify({ addLabelIds, removeLabelIds })
  })
}

/**
 * Files messages as spam, or takes them out of Spam. Not the whole conversation: it can hold the person's own replies,
 * and mail that is not stored here.
 */
export async function moveGmailMessages(accountId: string, remoteIds: string[], to: 'junk' | 'inbox'): Promise<void> {
  const body = JSON.stringify(
    to === 'junk' ? { addLabelIds: ['SPAM'], removeLabelIds: ['INBOX'] } : { addLabelIds: ['INBOX'], removeLabelIds: ['SPAM'] }
  )
  for (const id of remoteIds) {
    await gmailFetch(accountId, `/messages/${encodeURIComponent(id)}/modify`, { method: 'POST', body }).catch((err) => {
      // Gone already
      if ((err as { status?: number })?.status !== 404) throw err
    })
  }
}

export async function applyGmailMutation(
  accountId: string,
  action: 'archive' | 'unarchive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar',
  remoteId: string
): Promise<void> {
  if (action === 'trash') {
    await gmailFetch(accountId, `/messages/${encodeURIComponent(remoteId)}/trash`, {
      method: 'POST'
    })
    return
  }

  const addLabelIds: string[] = []
  const removeLabelIds: string[] = []
  if (action === 'archive') removeLabelIds.push('INBOX')
  if (action === 'unarchive') addLabelIds.push('INBOX')
  if (action === 'read') removeLabelIds.push('UNREAD')
  if (action === 'unread') addLabelIds.push('UNREAD')
  if (action === 'star') addLabelIds.push('STARRED')
  if (action === 'unstar') removeLabelIds.push('STARRED')

  await gmailFetch(accountId, `/messages/${encodeURIComponent(remoteId)}/modify`, {
    method: 'POST',
    body: JSON.stringify({ addLabelIds, removeLabelIds })
  })
}

/**
 * Waits for the answer to a request that sends a message. Without one, or with a server error, nobody knows whether
 * it went out: the error then says so, by which `mayHaveBeenSent` knows it. Call it only right after another request
 * got through, so being offline is not taken for a send that broke off.
 */
export async function confirmSend(request: Promise<unknown>): Promise<void> {
  await request.catch((err) => {
    const status = (err as { status?: number })?.status
    // 503: turned away before anything was done
    if (status !== undefined && (status < 500 || status === 503)) throw err
    throw new Error(`The connection broke before the mail service confirmed this message (${status ?? 'no answer'}), so it may have been sent.`)
  })
}

export async function sendGmailMessage(
  accountId: string,
  payload: {
    fromEmail: string
    to: string[]
    cc?: string[]
    bcc?: string[]
    subject: string
    bodyText: string
    bodyHtml?: string
    inReplyTo?: string
    references?: string
    threadId?: string
    attachments?: MimeAttachment[]
  }
): Promise<void> {
  const mime = buildMessageWithAttachments(
    payload,
    payload.attachments ?? [],
    `everybox-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`,
    payload.bodyHtml
  )
  const raw = encodeBase64Url(mime)
  const body: { raw: string; threadId?: string } = { raw }
  if (payload.threadId && payload.threadId.trim()) {
    body.threadId = payload.threadId.trim()
  }
  await gmailFetch(accountId, '/profile')
  await confirmSend(gmailFetch(accountId, '/messages/send', { method: 'POST', body: JSON.stringify(body) }))
}

/** Removes a synced Gmail draft by its message ID after it has been sent. */
export async function deleteGmailDraftMessage(accountId: string, gmailMessageId: string): Promise<void> {
  const id = gmailMessageId.trim()
  if (!id) return
  try {
    const { data } = await gmailFetch<{ drafts?: Array<{ id?: string; message?: { id?: string } }> }>(
      accountId,
      '/drafts?maxResults=100'
    )
    const hit = (data.drafts || []).find((d) => d.message?.id === id)
    if (hit?.id) {
      await gmailFetch(accountId, `/drafts/${encodeURIComponent(hit.id)}`, { method: 'DELETE' })
      return
    }
  } catch {
    // Fall back to trashing the draft message directly
  }
  await gmailFetch(accountId, `/messages/${encodeURIComponent(id)}/trash`, { method: 'POST' })
}

const hasFilename = (part: GmailPart): boolean => Boolean(part.filename && part.filename.trim().length > 0)

/** A part's bytes as standard base64, or undefined when Gmail gives none. */
async function fetchPartBase64(accountId: string, gmailMessageId: string, part: GmailPart): Promise<string | undefined> {
  let data = part.body?.data
  if (!data && part.body?.attachmentId) {
    const res = await gmailFetch<{ data?: string }>(
      accountId,
      `/messages/${encodeURIComponent(gmailMessageId)}/attachments/${encodeURIComponent(part.body.attachmentId)}`
    )
    data = res.data.data
  }
  if (!data) return undefined
  const std = data.replace(/-/g, '+').replace(/_/g, '/')
  return std + '='.repeat((4 - (std.length % 4)) % 4)
}

/**
 * What a saved draft adds to the message sent from it, read from the draft itself: its HTML with the pictures
 * inside it when `preserveHtml` is set, and the files that were kept. Fails rather than leave any of it out.
 */
export async function fetchGmailDraftContent(
  accountId: string,
  gmailMessageId: string,
  draft: { preserveHtml?: boolean; keepAttachments: Array<{ index: number; filename: string }> }
): Promise<{ bodyHtml?: string; attachments: MimeAttachment[] }> {
  // Status 404: trying again cannot help
  const notSent = (why: string) =>
    Object.assign(new Error(`${why} The message was not sent and the draft was not deleted.`), { status: 404 })
  const changed = 'This draft was changed or removed on another device. Sync, then open it again.'
  const orChanged = (err: unknown): never => {
    throw (err as { status?: number })?.status === 404 ? notSent(changed) : err
  }

  const { data: msg } = await gmailFetch<{ payload?: GmailPart }>(
    accountId,
    `/messages/${encodeURIComponent(gmailMessageId)}?format=full`
  ).catch(orChanged)
  const parts = listParts(msg.payload)
  const named = parts.filter(hasFilename)
  const kept = draft.keepAttachments.map(({ index, filename }) => {
    if (named[index]?.filename !== filename) throw notSent(changed)
    return named[index]
  })

  let bodyHtml: string | undefined
  const contentIds = new Map<GmailPart, string>()
  if (draft.preserveHtml) {
    const htmlPart = parts.find((p) => p.mimeType === 'text/html' && !hasFilename(p))
    const html = htmlPart && (await fetchPartBase64(accountId, gmailMessageId, htmlPart).catch(orChanged))
    if (!html) throw notSent('Gmail did not give the formatting of this draft.')
    const idsIn = (text: string) => [...text.matchAll(/\bcid:([^"'\s<>)]+)/gi)].map((m) => m[1].replace(/&amp;/gi, '&'))
    const shown = new Set(idsIn(decodeBase64Url(html)))
    for (const part of parts) {
      const id = part.headers?.find((h) => h.name?.toLowerCase() === 'content-id')?.value?.replace(/[<>\s]/g, '')
      if (id && (shown.has(id) || shown.has(encodeURIComponent(id)))) contentIds.set(part, id)
    }
    // A picture without a name is in no list the person could take it out of, so it always goes along
    kept.push(...[...contentIds.keys()].filter((p) => !hasFilename(p)))
    const removed = new Set(
      [...contentIds].filter(([part]) => !kept.includes(part)).flatMap(([, id]) => [id, encodeURIComponent(id)])
    )
    bodyHtml = decodeBase64Url(html).replace(/<img\b[^<>]*>/gi, (tag) => (idsIn(tag).some((id) => removed.has(id)) ? '' : tag))
  }

  const attachments: MimeAttachment[] = []
  // One after the other, so they are not all held in memory twice
  for (const part of kept) {
    const isEmptyFile = part.body?.size === 0 && !part.parts?.length
    const base64 = isEmptyFile ? '' : await fetchPartBase64(accountId, gmailMessageId, part).catch(orChanged)
    if (base64 === undefined) throw notSent('Gmail did not give one of the files on this draft.')
    attachments.push({
      filename: part.filename || 'image',
      mimeType: part.mimeType || 'application/octet-stream',
      base64,
      contentId: contentIds.get(part)
    })
  }
  return { bodyHtml, attachments }
}

/**
 * One attachment of a Gmail message as standard base64. The part is found again by its place among
 * the message's attachments, checked against the file name, because Gmail's part ids do not last.
 */
export async function fetchGmailAttachmentBase64(
  accountId: string,
  gmailMessageId: string,
  filename: string,
  index: number
): Promise<string> {
  const { data: msg } = await gmailFetch<{ payload?: GmailPart }>(
    accountId,
    `/messages/${encodeURIComponent(gmailMessageId)}?format=full`
  )
  const parts = listParts(msg.payload).filter(hasFilename)
  const part = parts[index]?.filename === filename ? parts[index] : parts.find((p) => p.filename === filename)
  if (!part) throw new Error('That attachment is no longer on the message.')
  const base64 = await fetchPartBase64(accountId, gmailMessageId, part)
  if (!base64) throw new Error('Gmail did not give this attachment.')
  return base64
}

const MAX_INLINE_BASE64_CHARS = Math.ceil(MAX_INLINE_IMAGE_BYTES / 3) * 4 + 4

/**
 * Fetches safe raster inline `cid:` image parts for a direct Gmail message,
 * returning normalized Content-ID -> `data:image/...;base64,...` entries.
 */
export async function fetchGmailInlineImages(
  accountId: string,
  gmailMessageId: string,
  referencedCids: ReadonlySet<string>
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (!gmailMessageId.trim() || referencedCids.size === 0) return out
  const { data: msg } = await gmailFetch<{ payload?: GmailPart }>(
    accountId,
    `/messages/${encodeURIComponent(gmailMessageId)}?format=full`
  )
  for (const part of listParts(msg.payload)) {
    if (out.size >= MAX_INLINE_IMAGES_PER_MESSAGE) break
    const rawCid = part.headers?.find((h) => h.name?.toLowerCase() === 'content-id')?.value
    if (!rawCid) continue
    const normCid = normalizeContentId(rawCid)
    if (!normCid || !referencedCids.has(normCid) || out.has(normCid)) continue
    const mime = (part.mimeType || '').trim().split(';')[0].trim().toLowerCase()
    if (!isSafeInlineImageMime(mime)) continue
    if ((part.body?.size ?? 0) > MAX_INLINE_IMAGE_BYTES) continue
    const base64 = await fetchPartBase64(accountId, gmailMessageId, part)
    if (!base64 || base64.length > MAX_INLINE_BASE64_CHARS) continue
    out.set(normCid, `data:${mime};base64,${base64}`)
  }
  return out
}
