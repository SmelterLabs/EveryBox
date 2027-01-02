import {
  MAX_INLINE_IMAGES_PER_MESSAGE,
  MAX_INLINE_IMAGE_BYTES,
  headerLines,
  isSafeInlineImageMime,
  judgeSender,
  normalizeContentId
} from '@everybox/shared'
import { getValidOAuthAccessToken, invalidateOAuthAccessToken } from './oauthClients'
import { mayHaveBeenSent } from '../data/composeLogic'
import { confirmSend, cutHtmlBody, cutTextBody, type GmailNormalizedMessage } from './gmailRest'

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0/me'

interface GraphRecipient {
  emailAddress?: { name?: string; address?: string }
}

interface GraphMessage {
  id: string
  conversationId?: string
  internetMessageId?: string
  internetMessageHeaders?: Array<{ name?: string; value?: string }>
  subject?: string
  bodyPreview?: string
  body?: { contentType?: string; content?: string }
  from?: GraphRecipient
  toRecipients?: GraphRecipient[]
  ccRecipients?: GraphRecipient[]
  bccRecipients?: GraphRecipient[]
  receivedDateTime?: string
  isRead?: boolean
  flag?: { flagStatus?: string }
  hasAttachments?: boolean
  inferenceClassification?: 'focused' | 'other'
  '@removed'?: { reason?: string }
}

export interface GraphFlagUpdate {
  remoteId: string
  isRead?: boolean
  isStarred?: boolean
}

export interface MicrosoftSyncResult {
  /** Where the next sync goes on: after everything read so far, whether or not that was everything there is */
  deltaLink: string | null
  /** False while a backlog is being worked through and the next sync has more to read */
  caughtUp: boolean
  deltaExpired: boolean
  messages: GmailNormalizedMessage[]
  removedRemoteIds: string[]
  flagUpdates: GraphFlagUpdate[]
}

function mapGraphRecipients(list?: GraphRecipient[]): Array<{ name?: string; email: string }> {
  const out: Array<{ name?: string; email: string }> = []
  for (const r of list || []) {
    const address = (r.emailAddress?.address || '').trim().toLowerCase()
    if (!address) continue
    const name = (r.emailAddress?.name || '').trim()
    out.push(name && name.toLowerCase() !== address ? { name, email: address } : { email: address })
  }
  return out
}

async function graphFetch<T>(
  accountId: string,
  urlOrPath: string,
  init?: RequestInit
): Promise<T> {
  // A path is joined to the Graph base. A full address (a stored delta link) is used only when it
  // is on Graph itself over https, so the token is never sent to any other host.
  const url = urlOrPath.startsWith('/') ? `${GRAPH_BASE}${urlOrPath}` : urlOrPath
  if (!url.startsWith('https://graph.microsoft.com/')) {
    throw new Error('Refused to send the Microsoft sign-in to an address outside Microsoft Graph')
  }
  const token = await getValidOAuthAccessToken('microsoft', accountId)
  const resp = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(init?.headers || {})
    }
  })
  if (!resp.ok) {
    if (resp.status === 401) {
      try {
        if (typeof invalidateOAuthAccessToken === 'function') {
          invalidateOAuthAccessToken('microsoft', accountId)
        }
      } catch {
        // Partial test mock
      }
    }
    const body = await resp.text().catch(() => '')
    const err = new Error(`Graph API ${resp.status}: ${body.slice(0, 160)}`) as Error & {
      status?: number
    }
    err.status = resp.status
    throw err
  }
  if (resp.status === 204 || resp.status === 202) {
    return {} as T
  }
  return (await resp.json()) as T
}

const MESSAGE_FIELDS =
  'id,conversationId,internetMessageId,internetMessageHeaders,subject,bodyPreview,body,from,toRecipients,ccRecipients,bccRecipients,receivedDateTime,isRead,flag,hasAttachments,inferenceClassification'

function toStoredMessage(
  m: GraphMessage & { id: string },
  from: { address: string; name?: string },
  folderRole: 'inbox' | 'junk'
): GmailNormalizedMessage {
  const fromEmail = from.address.toLowerCase()
  const fromName = from.name || fromEmail.split('@')[0]
  const toAddresses = mapGraphRecipients(m.toRecipients)
  const ccAddresses = mapGraphRecipients(m.ccRecipients)
  const bccAddresses = mapGraphRecipients(m.bccRecipients)
  const toList = toAddresses.map((r) => r.name || r.email)
  const isHtml = (m.body?.contentType || '').toLowerCase() === 'html'
  const bodyHtml = cutHtmlBody(isHtml ? m.body?.content || '' : '')
  const bodyText = isHtml ? m.bodyPreview || '' : cutTextBody(m.body?.content || '') || m.bodyPreview || ''

  return {
    remoteId: m.id,
    // Mail filed as junk joins no conversation, or it would carry filed mail into Junk with it
    threadId: folderRole === 'junk' ? `junk-${m.id}` : m.conversationId || m.id,
    folderRole,
    messageIdHeader: m.internetMessageId || '',
    fromName,
    fromEmail,
    toLabel: toList.length > 0 ? `to ${toList.join(', ')}` : 'to you',
    toAddresses,
    ccAddresses,
    bccAddresses,
    subject: m.subject || '(No subject)',
    snippet: m.bodyPreview || bodyText.slice(0, 160),
    bodyText,
    bodyHtml,
    inferenceClassification: m.inferenceClassification,
    sentAt: m.receivedDateTime ? Date.parse(m.receivedDateTime) : Date.now(),
    isRead: Boolean(m.isRead),
    isStarred: m.flag?.flagStatus === 'flagged',
    isReplied: false,
    // Only the Inbox and Junk are read here, and anyone can write the account's address into From
    isSelf: false,
    // Compute sender verification inline when internetMessageHeaders arrived in the delta page
    senderVerified: Array.isArray(m.internetMessageHeaders)
      ? judgeSender(headerLines(m.internetMessageHeaders), fromEmail, MICROSOFT_AUTH_SERVER).verified === true
      : undefined,
    attachments: m.hasAttachments
      ? [{ filename: 'Attachment', contentType: 'application/octet-stream', size: 0 }]
      : []
  }
}

// Microsoft's most for one answer is 1,000, and it empties Junk by itself
const JUNK_LISTED = 500
const JUNK_DOWNLOADED = 25

/**
 * Mail in Junk that is not stored yet, newest first and a part at a time, and the ids of all of it when that is no more
 * than is listed here.
 */
export async function fetchMicrosoftJunk(
  accountId: string,
  stored: ReadonlySet<string>
): Promise<{ messages: GmailNormalizedMessage[]; allIds: string[] | null }> {
  const list = await graphFetch<{ value?: Array<{ id?: string }> }>(
    accountId,
    `/mailFolders/junkemail/messages?$top=${JUNK_LISTED}&$orderby=receivedDateTime%20desc&$select=id`
  )
  const ids = (list.value || []).flatMap((m) => (m.id ? [m.id] : []))
  const messages: GmailNormalizedMessage[] = []
  for (const id of ids.filter((i) => !stored.has(i)).slice(0, JUNK_DOWNLOADED)) {
    const m = await graphFetch<GraphMessage>(accountId, `/messages/${encodeURIComponent(id)}?$select=${MESSAGE_FIELDS}`)
    if (m.id && m.from?.emailAddress?.address) {
      messages.push(toStoredMessage({ ...m, id: m.id }, { ...m.from.emailAddress, address: m.from.emailAddress.address }, 'junk'))
    }
  }
  return { messages, allIds: ids.length < JUNK_LISTED ? ids : null }
}

/** Files messages in Junk or the Inbox. With `report`, Microsoft's filter is told that the person said so. */
export async function moveMicrosoftMessages(
  accountId: string,
  remoteIds: string[],
  to: 'junk' | 'inbox',
  report: boolean
): Promise<void> {
  for (const id of remoteIds) {
    const path = `/messages/${encodeURIComponent(id)}`
    if (report) {
      // The move below is what the person asked for; a service that takes no report does not hold it up
      await graphFetch(accountId, `${path}/reportMessage`, {
        method: 'POST',
        body: JSON.stringify({ IsMessageMoveRequested: false, ReportAction: to === 'junk' ? 'junk' : 'notJunk' })
      }).catch((err) => console.warn('[EveryBox] Microsoft did not take the junk report:', err instanceof Error ? err.message : String(err)))
    }
    await graphFetch(accountId, `${path}/move`, {
      method: 'POST',
      body: JSON.stringify({ destinationId: to === 'junk' ? 'junkemail' : 'inbox' })
    }).catch((err) => {
      // A moved message has a new id, so after a try that stopped halfway this one is where it should be
      if ((err as { status?: number })?.status !== 404) throw err
    })
  }
}

export async function syncMicrosoftAccount(opts: {
  accountId: string
  accountEmail: string
  deltaLink?: string | null
  maxMessages?: number
}): Promise<MicrosoftSyncResult> {
  const maxMessages = opts.maxMessages ?? 200
  let nextUrl: string | undefined =
    opts.deltaLink ||
    `/mailFolders/inbox/messages/delta?$top=${maxMessages}&$select=${MESSAGE_FIELDS}`

  const messages: GmailNormalizedMessage[] = []
  const removedRemoteIds: string[] = []
  const flagUpdates: GraphFlagUpdate[] = []
  let finalDeltaLink: string | null = opts.deltaLink ?? null
  let caughtUp = true

  const MAX_DELTA_PAGES = 10
  for (let page = 0; page < MAX_DELTA_PAGES && nextUrl; page++) {
    let res: {
      value?: GraphMessage[]
      '@odata.nextLink'?: string
      '@odata.deltaLink'?: string
    }
    try {
      res = await graphFetch<{
        value?: GraphMessage[]
        '@odata.nextLink'?: string
        '@odata.deltaLink'?: string
      }>(opts.accountId, nextUrl, {
        headers: { Prefer: `odata.maxpagesize=${maxMessages}` }
      })
    } catch (err) {
      // 410: the saved place has run out. Servers also answer 400 or 404 to one they no longer know, and
      // asking there again would fail on every sync
      const status = (err as { status?: number })?.status
      if (status === 410 || (page === 0 && opts.deltaLink && (status === 400 || status === 404))) {
        return {
          deltaLink: null,
          caughtUp: false,
          deltaExpired: true,
          messages: [],
          removedRemoteIds: [],
          flagUpdates: []
        }
      }
      throw err
    }

    for (const m of res.value || []) {
      if (!m.id) continue
      if (m['@removed']) {
        removedRemoteIds.push(m.id)
        continue
      }
      if (!m.from?.emailAddress?.address) {
        if (typeof m.isRead === 'boolean' || m.flag !== undefined) {
          flagUpdates.push({
            remoteId: m.id,
            ...(typeof m.isRead === 'boolean' ? { isRead: m.isRead } : {}),
            ...(m.flag !== undefined ? { isStarred: m.flag?.flagStatus === 'flagged' } : {})
          })
        }
        continue
      }

      messages.push(toStoredMessage({ ...m, id: m.id }, { ...m.from.emailAddress, address: m.from.emailAddress.address }, 'inbox'))
    }

    if (res['@odata.deltaLink']) {
      finalDeltaLink = res['@odata.deltaLink']
      nextUrl = undefined
      break
    }
    nextUrl = res['@odata.nextLink']
    if (nextUrl) {
      // Kept even when this pass stops here, or a backlog longer than one pass would be read from its start for ever
      finalDeltaLink = nextUrl
      caughtUp = page + 1 < MAX_DELTA_PAGES
    }
  }

  return {
    deltaLink: finalDeltaLink,
    caughtUp,
    deltaExpired: false,
    messages,
    removedRemoteIds,
    flagUpdates
  }
}

/** Microsoft writes its check of a sender without naming the server */
export const MICROSOFT_AUTH_SERVER = ''

/** Microsoft Graph JSON batching allows up to 20 subrequests per POST. */
export const GRAPH_BATCH_LIMIT = 20
const GRAPH_MAX_DEP_RETRIES = 4
const GRAPH_THROTTLE_RETRY_MAX_MS = 5_000

function parseRetryAfterMs(headers?: Record<string, string>): number | undefined {
  if (!headers) return undefined
  const raw = headers['Retry-After'] ?? headers['retry-after']
  if (!raw) return undefined
  const sec = Number.parseInt(raw, 10)
  return Number.isFinite(sec) && sec > 0 ? sec * 1000 : undefined
}

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * What Microsoft says about the senders of messages, as `judgeSender` reads it; '' for one that is gone. Asked
 * for on its own: the inbox feed of an account keeps the fields it was started with.
 * Uses Microsoft Graph's documented all-serial `dependsOn` chain inside each 20-item `$batch` so a single
 * HTTP round-trip stays within Exchange Online's per-mailbox concurrency limit, and cleanly retries any
 * `424 Failed Dependency` or `429` subrequests.
 */
export async function fetchMicrosoftSenderHeaders(accountId: string, remoteIds: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>()

  const runChunk = async (ids: string[], retriesLeft: number): Promise<void> => {
    if (ids.length === 0) return
    const { responses } = await graphFetch<{
      responses?: Array<{
        id: string
        status: number
        headers?: Record<string, string>
        body?: { internetMessageHeaders?: Array<{ name?: string; value?: string }> }
      }>
    }>(accountId, 'https://graph.microsoft.com/v1.0/$batch', {
      method: 'POST',
      body: JSON.stringify({
        requests: ids.map((id, n) => ({
          id: String(n),
          method: 'GET',
          url: `/me/messages/${encodeURIComponent(id)}?$select=internetMessageHeaders`,
          ...(n > 0 ? { dependsOn: [String(n - 1)] } : {})
        }))
      })
    })
    const retryIds: string[] = []
    let maxRetryAfterMs = 0
    for (const r of responses || []) {
      const targetId = ids[Number(r.id)]
      if (!targetId) continue
      if (r.status === 200 || r.status === 404) {
        found.set(targetId, headerLines(r.body?.internetMessageHeaders))
      } else if (retriesLeft > 0 && (r.status === 429 || r.status === 424 || r.status === 503)) {
        retryIds.push(targetId)
        const wait = parseRetryAfterMs(r.headers) ?? (r.status === 429 ? 1_000 : 0)
        if (wait > maxRetryAfterMs) maxRetryAfterMs = wait
      }
    }
    if (retriesLeft > 0 && retryIds.length > 0 && (retryIds.length < ids.length || maxRetryAfterMs > 0)) {
      if (maxRetryAfterMs > 0) {
        await sleepMs(Math.min(GRAPH_THROTTLE_RETRY_MAX_MS, maxRetryAfterMs))
      }
      await runChunk(retryIds, retriesLeft - 1)
    }
  }

  for (let i = 0; i < remoteIds.length; i += GRAPH_BATCH_LIMIT) {
    await runChunk(remoteIds.slice(i, i + GRAPH_BATCH_LIMIT), GRAPH_MAX_DEP_RETRIES)
  }
  return found
}

export type MicrosoftMutationAction =
  | 'archive'
  | 'unarchive'
  | 'trash'
  | 'read'
  | 'unread'
  | 'star'
  | 'unstar'
  | 'delete'

export interface MicrosoftBatchMutationItem {
  key: string
  action: MicrosoftMutationAction
  remoteId: string
}

export interface MicrosoftBatchMutationOutcome {
  key: string
  status: number
  ok: boolean
  error?: string
  retryAfterMs?: number
}

function buildGraphMutationSubrequest(
  id: string,
  action: MicrosoftMutationAction,
  remoteId: string
): Record<string, unknown> {
  const encoded = encodeURIComponent(remoteId)
  if (action === 'read' || action === 'unread') {
    return {
      id,
      method: 'PATCH',
      url: `/me/messages/${encoded}`,
      headers: { 'Content-Type': 'application/json' },
      body: { isRead: action === 'read' }
    }
  }
  if (action === 'star' || action === 'unstar') {
    return {
      id,
      method: 'PATCH',
      url: `/me/messages/${encoded}`,
      headers: { 'Content-Type': 'application/json' },
      body: { flag: { flagStatus: action === 'star' ? 'flagged' : 'notFlagged' } }
    }
  }
  if (action === 'archive') {
    return {
      id,
      method: 'POST',
      url: `/me/messages/${encoded}/move`,
      headers: { 'Content-Type': 'application/json' },
      body: { destinationId: 'archive' }
    }
  }
  if (action === 'unarchive') {
    return {
      id,
      method: 'POST',
      url: `/me/messages/${encoded}/move`,
      headers: { 'Content-Type': 'application/json' },
      body: { destinationId: 'inbox' }
    }
  }
  if (action === 'trash') {
    return {
      id,
      method: 'POST',
      url: `/me/messages/${encoded}/move`,
      headers: { 'Content-Type': 'application/json' },
      body: { destinationId: 'deleteditems' }
    }
  }
  return {
    id,
    method: 'DELETE',
    url: `/me/messages/${encoded}`
  }
}

/**
 * Executes a wave of non-send Microsoft Graph mail mutations via `/v1.0/$batch` (up to 20 per POST),
 * using Microsoft Graph's documented all-serial `dependsOn` chain so a single round-trip stays
 * within Exchange Online's per-mailbox concurrency limit. Automatically re-runs any `424 Failed Dependency`
 * items caused by an earlier item's `404` and returns an individual status/outcome per item so
 * partial 404/429 responses (with `retryAfterMs`) are handled per item.
 */
export async function applyMicrosoftMutationsBatch(
  accountId: string,
  mutations: MicrosoftBatchMutationItem[]
): Promise<Map<string, MicrosoftBatchMutationOutcome>> {
  const outcomes = new Map<string, MicrosoftBatchMutationOutcome>()
  if (mutations.length === 0) return outcomes

  const executeChunk = async (chunk: MicrosoftBatchMutationItem[], depRetriesLeft: number): Promise<void> => {
    if (chunk.length === 0) return
    const requests = chunk.map((m, idx) => ({
      ...buildGraphMutationSubrequest(String(idx), m.action, m.remoteId),
      ...(idx > 0 ? { dependsOn: [String(idx - 1)] } : {})
    }))
    const res = await graphFetch<{
      responses?: Array<{
        id: string
        status: number
        headers?: Record<string, string>
        body?: { error?: { message?: string; code?: string } }
      }>
    }>(accountId, 'https://graph.microsoft.com/v1.0/$batch', {
      method: 'POST',
      body: JSON.stringify({ requests })
    })

    const byId = new Map<
      string,
      { status: number; headers?: Record<string, string>; body?: { error?: { message?: string; code?: string } } }
    >()
    for (const r of res.responses || []) {
      byId.set(String(r.id), r)
    }

    const depFailedItems: MicrosoftBatchMutationItem[] = []
    for (let idx = 0; idx < chunk.length; idx++) {
      const item = chunk[idx]
      const r = byId.get(String(idx))
      if (!r) {
        outcomes.set(item.key, {
          key: item.key,
          status: 500,
          ok: false,
          error: 'Graph batch response omitted this request.'
        })
        continue
      }
      if (depRetriesLeft > 0 && r.status === 424) {
        depFailedItems.push(item)
        continue
      }
      const ok = r.status >= 200 && r.status < 300
      const retryAfterMs = r.status === 429 || r.status === 503 ? parseRetryAfterMs(r.headers) : undefined
      outcomes.set(item.key, {
        key: item.key,
        status: r.status,
        ok,
        ...(ok
          ? {}
          : {
              error: `Graph API ${r.status}: ${r.body?.error?.message || r.body?.error?.code || 'Request failed'}`.slice(
                0,
                180
              ),
              ...(retryAfterMs !== undefined ? { retryAfterMs } : {})
            })
      })
    }

    if (depRetriesLeft > 0 && depFailedItems.length > 0 && depFailedItems.length < chunk.length) {
      await executeChunk(depFailedItems, depRetriesLeft - 1)
    } else if (depFailedItems.length > 0) {
      for (const item of depFailedItems) {
        outcomes.set(item.key, {
          key: item.key,
          status: 424,
          ok: false,
          error: 'Graph API 424: Failed Dependency'
        })
      }
    }
  }

  for (let offset = 0; offset < mutations.length; offset += GRAPH_BATCH_LIMIT) {
    await executeChunk(mutations.slice(offset, offset + GRAPH_BATCH_LIMIT), GRAPH_MAX_DEP_RETRIES)
  }

  return outcomes
}

export async function applyMicrosoftMutation(
  accountId: string,
  action: 'archive' | 'unarchive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar' | 'delete',
  remoteId: string
): Promise<void> {
  const encoded = encodeURIComponent(remoteId)
  if (action === 'read' || action === 'unread') {
    await graphFetch(accountId, `/messages/${encoded}`, {
      method: 'PATCH',
      body: JSON.stringify({ isRead: action === 'read' })
    })
    return
  }
  if (action === 'star' || action === 'unstar') {
    await graphFetch(accountId, `/messages/${encoded}`, {
      method: 'PATCH',
      body: JSON.stringify({
        flag: { flagStatus: action === 'star' ? 'flagged' : 'notFlagged' }
      })
    })
    return
  }
  if (action === 'archive') {
    await graphFetch(accountId, `/messages/${encoded}/move`, {
      method: 'POST',
      body: JSON.stringify({ destinationId: 'archive' })
    })
    return
  }
  if (action === 'unarchive') {
    await graphFetch(accountId, `/messages/${encoded}/move`, {
      method: 'POST',
      body: JSON.stringify({ destinationId: 'inbox' })
    })
    return
  }
  if (action === 'trash') {
    await graphFetch(accountId, `/messages/${encoded}/move`, {
      method: 'POST',
      body: JSON.stringify({ destinationId: 'deleteditems' })
    })
    return
  }
  if (action === 'delete') {
    await graphFetch(accountId, `/messages/${encoded}`, { method: 'DELETE' })
  }
}

export async function sendMicrosoftMessage(
  accountId: string,
  payload: {
    to: string[]
    cc?: string[]
    bcc?: string[]
    subject: string
    bodyText: string
    inReplyTo?: string
    references?: string
  }
): Promise<void> {
  const toRecipients = payload.to.map((address) => ({ emailAddress: { address } }))
  const ccRecipients = (payload.cc || []).map((address) => ({ emailAddress: { address } }))
  const bccRecipients = (payload.bcc || []).map((address) => ({ emailAddress: { address } }))

  await graphFetch(accountId, '/mailFolders/inbox?$select=id')

  // If replying to an existing message, locate it by internetMessageId and use Graph createReply -> PATCH -> send
  // so Exchange/Outlook preserves native thread conversationId and In-Reply-To headers.
  const cleanInReplyTo = (payload.inReplyTo || '').replace(/[\r\n\0]/g, '').trim()
  if (cleanInReplyTo) {
    try {
      const escaped = cleanInReplyTo.replace(/'/g, "''")
      const lookup = await graphFetch<{ value?: Array<{ id?: string }> }>(
        accountId,
        `/messages?$filter=${encodeURIComponent(`internetMessageId eq '${escaped}'`)}&$select=id&$top=1`
      )
      const parentId = lookup.value?.[0]?.id
      if (parentId) {
        const draft = await graphFetch<{ id?: string }>(
          accountId,
          `/messages/${encodeURIComponent(parentId)}/createReply`,
          { method: 'POST', body: JSON.stringify({}) }
        )
        if (draft.id) {
          await graphFetch(accountId, `/messages/${encodeURIComponent(draft.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({
              subject: payload.subject,
              body: { contentType: 'Text', content: payload.bodyText },
              toRecipients,
              ccRecipients,
              bccRecipients
            })
          })
          await confirmSend(graphFetch(accountId, `/messages/${encodeURIComponent(draft.id)}/send`, { method: 'POST' }))
          return
        }
      }
    } catch (err) {
      if (err instanceof Error && mayHaveBeenSent(err.message)) throw err
      // Fall back to /sendMail if parent message was deleted or createReply is unavailable
    }
  }

  await confirmSend(
    graphFetch(accountId, '/sendMail', {
      method: 'POST',
      body: JSON.stringify({
        message: {
          subject: payload.subject,
          body: { contentType: 'Text', content: payload.bodyText },
          toRecipients,
          ccRecipients,
          bccRecipients
        },
        saveToSentItems: true
      })
    })
  )
}

const MAX_INLINE_BASE64_CHARS = Math.ceil(MAX_INLINE_IMAGE_BYTES / 3) * 4 + 4

interface GraphInlineAttachment {
  id?: string
  contentId?: string
  contentType?: string
  size?: number
  isInline?: boolean
  contentBytes?: string
}

/**
 * Fetches safe raster inline `cid:` image attachments for a direct Microsoft Graph message,
 * returning normalized Content-ID -> `data:image/...;base64,...` entries.
 */
export async function fetchMicrosoftInlineImages(
  accountId: string,
  remoteMessageId: string,
  referencedCids: ReadonlySet<string>
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (!remoteMessageId.trim() || referencedCids.size === 0) return out
  const encodedMsgId = encodeURIComponent(remoteMessageId)
  const list = await graphFetch<{ value?: GraphInlineAttachment[] }>(
    accountId,
    `/messages/${encodedMsgId}/attachments?$select=id,contentType,size,isInline,microsoft.graph.fileAttachment/contentId`
  )
  for (const att of list.value || []) {
    if (out.size >= MAX_INLINE_IMAGES_PER_MESSAGE) break
    if (!att.id || !att.contentId) continue
    const normCid = normalizeContentId(att.contentId)
    if (!normCid || !referencedCids.has(normCid) || out.has(normCid)) continue
    const mime = (att.contentType || '').trim().split(';')[0].trim().toLowerCase()
    if (!isSafeInlineImageMime(mime)) continue
    if ((att.size ?? 0) > MAX_INLINE_IMAGE_BYTES) continue
    let base64 = att.contentBytes
    if (!base64) {
      const full = await graphFetch<GraphInlineAttachment>(
        accountId,
        `/messages/${encodedMsgId}/attachments/${encodeURIComponent(att.id)}`
      )
      base64 = full.contentBytes
    }
    if (!base64 || base64.length > MAX_INLINE_BASE64_CHARS) continue
    out.set(normCid, `data:${mime};base64,${base64}`)
  }
  return out
}
