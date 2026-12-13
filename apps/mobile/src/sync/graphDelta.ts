import { getValidOAuthAccessToken } from './oauthClients'
import type { GmailNormalizedMessage } from './gmailRest'

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0/me'
export const GRAPH_LARGE_ATTACHMENT_THRESHOLD_BYTES = 3 * 1024 * 1024 // 3 MB
const GRAPH_UPLOAD_CHUNK_BYTES = 327_680 * 10 // 3.2 MiB (multiple of 320 KiB required by Graph)

interface GraphAttachmentMeta {
  id?: string
  name?: string
  contentType?: string
  size?: number
  isInline?: boolean
  contentBytes?: string
}

export interface GraphOutboundAttachment {
  filename: string
  mimeType: string
  size?: number
  contentBase64: string
}

interface GraphRecipient {
  emailAddress?: { name?: string; address?: string }
}

interface GraphMessage {
  id: string
  conversationId?: string
  internetMessageId?: string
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
  deltaLink: string | null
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

export async function syncMicrosoftAccount(opts: {
  accountId: string
  accountEmail: string
  deltaLink?: string | null
  maxMessages?: number
}): Promise<MicrosoftSyncResult> {
  const maxMessages = opts.maxMessages ?? 40
  let nextUrl: string | undefined =
    opts.deltaLink ||
    `/mailFolders/inbox/messages/delta?$top=${maxMessages}&$select=id,conversationId,internetMessageId,subject,bodyPreview,body,from,toRecipients,ccRecipients,bccRecipients,receivedDateTime,isRead,flag,hasAttachments,inferenceClassification`

  const messages: GmailNormalizedMessage[] = []
  const removedRemoteIds: string[] = []
  const flagUpdates: GraphFlagUpdate[] = []
  let finalDeltaLink: string | null = opts.deltaLink ?? null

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
      }>(opts.accountId, nextUrl)
    } catch (err) {
      if ((err as { status?: number })?.status === 410) {
        return {
          deltaLink: null,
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

      const fromEmail = m.from.emailAddress.address.toLowerCase()
      const fromName = m.from.emailAddress.name || fromEmail.split('@')[0]
      const toAddresses = mapGraphRecipients(m.toRecipients)
      const ccAddresses = mapGraphRecipients(m.ccRecipients)
      const bccAddresses = mapGraphRecipients(m.bccRecipients)
      const toList = toAddresses.map((r) => r.name || r.email)
      const isHtml = (m.body?.contentType || '').toLowerCase() === 'html'
      const fullHtml = isHtml ? m.body?.content || '' : ''
      // Very large HTML bodies are cut so one message cannot stall sync or the reader
      const bodyHtml =
        fullHtml.length > 2_000_000
          ? `${fullHtml.slice(0, 2_000_000)}<p>[This message was too large to show in full.]</p>`
          : fullHtml
      const bodyText = isHtml ? m.bodyPreview || '' : m.body?.content || m.bodyPreview || ''

      let attachments: GmailNormalizedMessage['attachments'] = []
      if (m.hasAttachments) {
        try {
          attachments = await fetchMicrosoftMessageAttachments(opts.accountId, m.id)
        } catch {
          // Non-fatal: do not stall delta sync if a single attachment list call fails
          attachments = []
        }
      }

      messages.push({
        remoteId: m.id,
        threadId: m.conversationId || m.id,
        folderRole: 'inbox',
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
        isSelf: fromEmail === opts.accountEmail.toLowerCase(),
        attachments
      })
    }

    if (res['@odata.deltaLink']) {
      finalDeltaLink = res['@odata.deltaLink']
      nextUrl = undefined
      break
    }
    nextUrl = res['@odata.nextLink']
  }

  return {
    deltaLink: finalDeltaLink,
    deltaExpired: false,
    messages,
    removedRemoteIds,
    flagUpdates
  }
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

export async function fetchMicrosoftMessageAttachments(
  accountId: string,
  remoteMessageId: string
): Promise<GmailNormalizedMessage['attachments']> {
  const res = await graphFetch<{ value?: GraphAttachmentMeta[] }>(
    accountId,
    `/messages/${encodeURIComponent(remoteMessageId)}/attachments?$select=id,name,contentType,size,isInline`
  )
  const items = (res.value || []).filter((a) => Boolean(a && a.id && a.name))
  const nonInline = items.filter((a) => !a.isInline)
  const selected = nonInline.length > 0 ? nonInline : items
  return selected.map((a) => {
    const mime = (a.contentType || 'application/octet-stream').trim()
    return {
      id: a.id!,
      remoteAttachmentId: a.id!,
      filename: a.name!,
      contentType: mime,
      mimeType: mime,
      size: typeof a.size === 'number' && Number.isFinite(a.size) ? a.size : 0
    }
  })
}

export async function downloadMicrosoftAttachment(
  accountId: string,
  remoteMessageId: string,
  attachmentId: string
): Promise<{ contentBase64: string; size: number; contentType?: string; filename?: string }> {
  const res = await graphFetch<GraphAttachmentMeta>(
    accountId,
    `/messages/${encodeURIComponent(remoteMessageId)}/attachments/${encodeURIComponent(attachmentId)}`
  )
  if (!res?.contentBytes) {
    throw new Error('Microsoft Graph returned an attachment without downloadable file bytes.')
  }
  const cleanBase64 = res.contentBytes.replace(/\s+/g, '')
  const estimatedSize = Math.floor((cleanBase64.replace(/=+$/, '').length * 3) / 4)
  return {
    contentBase64: cleanBase64,
    size: typeof res.size === 'number' && res.size > 0 ? res.size : estimatedSize,
    contentType: res.contentType,
    filename: res.name
  }
}

function base64ToUint8Array(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '')
  const bin = atob(clean)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i)
  }
  return out
}

function isAllowedGraphUploadUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return (
      host === 'graph.microsoft.com' ||
      host.endsWith('.outlook.com') ||
      host.endsWith('.office365.com') ||
      host.endsWith('.office.com') ||
      host.endsWith('.live.com') ||
      host.endsWith('.microsoft.com')
    )
  } catch {
    return false
  }
}

async function uploadLargeGraphAttachment(
  accountId: string,
  draftId: string,
  att: GraphOutboundAttachment
): Promise<void> {
  const bytes = base64ToUint8Array(att.contentBase64)
  const session = await graphFetch<{ uploadUrl?: string }>(
    accountId,
    `/messages/${encodeURIComponent(draftId)}/attachments/createUploadSession`,
    {
      method: 'POST',
      body: JSON.stringify({
        AttachmentItem: {
          attachmentType: 'file',
          name: att.filename,
          size: bytes.length,
          contentType: att.mimeType || 'application/octet-stream'
        }
      })
    }
  )
  if (!session.uploadUrl || !isAllowedGraphUploadUrl(session.uploadUrl)) {
    throw new Error('Microsoft Graph returned an invalid attachment upload session URL.')
  }

  for (let offset = 0; offset < bytes.length; offset += GRAPH_UPLOAD_CHUNK_BYTES) {
    const end = Math.min(offset + GRAPH_UPLOAD_CHUNK_BYTES, bytes.length)
    const chunk = bytes.subarray(offset, end)
    const resp = await fetch(session.uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(chunk.length),
        'Content-Range': `bytes ${offset}-${end - 1}/${bytes.length}`
      },
      body: chunk
    })
    if (!resp.ok && resp.status !== 200 && resp.status !== 201 && resp.status !== 202) {
      const text = await resp.text().catch(() => '')
      throw new Error(`Graph attachment upload chunk failed (${resp.status}): ${text.slice(0, 140)}`)
    }
  }
}

async function attachAllToGraphDraft(
  accountId: string,
  draftId: string,
  attachments: GraphOutboundAttachment[]
): Promise<void> {
  for (const att of attachments) {
    const cleanB64 = att.contentBase64.replace(/\s+/g, '')
    const byteSize =
      typeof att.size === 'number' && att.size > 0
        ? att.size
        : Math.floor((cleanB64.replace(/=+$/, '').length * 3) / 4)
    if (byteSize > GRAPH_LARGE_ATTACHMENT_THRESHOLD_BYTES) {
      await uploadLargeGraphAttachment(accountId, draftId, { ...att, contentBase64: cleanB64 })
    } else {
      await graphFetch(accountId, `/messages/${encodeURIComponent(draftId)}/attachments`, {
        method: 'POST',
        body: JSON.stringify({
          '@odata.type': '#microsoft.graph.fileAttachment',
          name: att.filename,
          contentType: att.mimeType || 'application/octet-stream',
          contentBytes: cleanB64
        })
      })
    }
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
    attachments?: GraphOutboundAttachment[]
  }
): Promise<void> {
  const toRecipients = payload.to.map((address) => ({ emailAddress: { address } }))
  const ccRecipients = (payload.cc || []).map((address) => ({ emailAddress: { address } }))
  const bccRecipients = (payload.bcc || []).map((address) => ({ emailAddress: { address } }))
  const attachments = (payload.attachments || []).filter((a) => Boolean(a && a.contentBase64))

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
          if (attachments.length > 0) {
            await attachAllToGraphDraft(accountId, draft.id, attachments)
          }
          await graphFetch(accountId, `/messages/${encodeURIComponent(draft.id)}/send`, {
            method: 'POST'
          })
          return
        }
      }
    } catch {
      // Fall back to /sendMail or draft-send if parent message was deleted or createReply is unavailable
    }
  }

  const hasLargeAttachment = attachments.some((att) => {
    const cleanB64 = att.contentBase64.replace(/\s+/g, '')
    const byteSize =
      typeof att.size === 'number' && att.size > 0
        ? att.size
        : Math.floor((cleanB64.replace(/=+$/, '').length * 3) / 4)
    return byteSize > GRAPH_LARGE_ATTACHMENT_THRESHOLD_BYTES
  })

  if (hasLargeAttachment) {
    const draft = await graphFetch<{ id?: string }>(accountId, '/messages', {
      method: 'POST',
      body: JSON.stringify({
        subject: payload.subject,
        body: { contentType: 'Text', content: payload.bodyText },
        toRecipients,
        ccRecipients,
        bccRecipients
      })
    })
    if (!draft.id) {
      throw new Error('Microsoft Graph failed to create draft message for large attachment upload.')
    }
    await attachAllToGraphDraft(accountId, draft.id, attachments)
    await graphFetch(accountId, `/messages/${encodeURIComponent(draft.id)}/send`, {
      method: 'POST'
    })
    return
  }

  await graphFetch(accountId, '/sendMail', {
    method: 'POST',
    body: JSON.stringify({
      message: {
        subject: payload.subject,
        body: { contentType: 'Text', content: payload.bodyText },
        toRecipients,
        ccRecipients,
        bccRecipients,
        ...(attachments.length > 0
          ? {
              attachments: attachments.map((att) => ({
                '@odata.type': '#microsoft.graph.fileAttachment',
                name: att.filename,
                contentType: att.mimeType || 'application/octet-stream',
                contentBytes: att.contentBase64.replace(/\s+/g, '')
              }))
            }
          : {})
      },
      saveToSentItems: true
    })
  })
}
