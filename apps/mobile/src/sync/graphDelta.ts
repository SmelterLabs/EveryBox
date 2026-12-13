import { getValidOAuthAccessToken } from './oauthClients'
import type { GmailNormalizedMessage } from './gmailRest'
import { GRAPH_UPLOAD_SESSION_THRESHOLD_BYTES } from '../attachments/composeAttachments'

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0/me'

interface GraphAttachmentMeta {
  id?: string
  name?: string
  contentType?: string
  size?: number
  isInline?: boolean
  contentBytes?: string
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '')
  const bin = atob(clean)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i)
  }
  return bytes
}

async function fetchGraphMessageAttachments(
  accountId: string,
  remoteMessageId: string
): Promise<GmailNormalizedMessage['attachments']> {
  try {
    const res = await graphFetch<{ value?: GraphAttachmentMeta[] }>(
      accountId,
      `/messages/${encodeURIComponent(remoteMessageId)}/attachments?$select=id,name,contentType,size,isInline`
    )
    const out: GmailNormalizedMessage['attachments'] = []
    for (const att of res.value || []) {
      if (!att.id) continue
      const filename = (att.name || '').trim() || 'attachment'
      const mimeType = (att.contentType || '').trim() || 'application/octet-stream'
      const size = Math.max(0, Number(att.size || 0))
      out.push({
        id: att.id,
        remoteAttachmentId: att.id,
        filename,
        contentType: mimeType,
        mimeType,
        size
      })
    }
    return out
  } catch {
    return []
  }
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

      const attachments = m.hasAttachments
        ? await fetchGraphMessageAttachments(opts.accountId, m.id)
        : []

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

export async function downloadMicrosoftAttachment(
  accountId: string,
  remoteMessageId: string,
  remoteAttachmentId: string
): Promise<{ bytes: Uint8Array; filename?: string; mimeType?: string }> {
  const att = await graphFetch<GraphAttachmentMeta>(
    accountId,
    `/messages/${encodeURIComponent(remoteMessageId)}/attachments/${encodeURIComponent(remoteAttachmentId)}`
  )
  if (!att.contentBytes) {
    throw new Error('Microsoft Graph attachment returned empty content.')
  }
  return {
    bytes: decodeBase64ToBytes(att.contentBytes),
    filename: att.name,
    mimeType: att.contentType
  }
}

export interface GraphOutboundAttachment {
  filename: string
  mimeType: string
  sizeBytes: number
  contentBase64: string
}

async function uploadLargeGraphAttachment(
  accountId: string,
  draftId: string,
  att: GraphOutboundAttachment
): Promise<void> {
  const bytes = decodeBase64ToBytes(att.contentBase64)
  const totalSize = bytes.byteLength
  const session = await graphFetch<{ uploadUrl?: string }>(
    accountId,
    `/messages/${encodeURIComponent(draftId)}/attachments/createUploadSession`,
    {
      method: 'POST',
      body: JSON.stringify({
        AttachmentItem: {
          attachmentType: 'file',
          name: att.filename,
          size: totalSize,
          contentType: att.mimeType || 'application/octet-stream'
        }
      })
    }
  )
  const uploadUrl = session.uploadUrl
  if (!uploadUrl || !uploadUrl.startsWith('https://')) {
    throw new Error('Microsoft Graph did not return a valid attachment upload session URL.')
  }

  const CHUNK_SIZE = 3 * 1024 * 1024 // 3 MiB chunks
  for (let start = 0; start < totalSize; start += CHUNK_SIZE) {
    const end = Math.min(start + CHUNK_SIZE, totalSize) - 1
    const slice = bytes.subarray(start, end + 1)
    const resp = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': String(slice.byteLength)
      },
      body: slice as unknown as BodyInit
    })
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '')
      throw new Error(`Graph upload session PUT ${resp.status}: ${errText.slice(0, 160)}`)
    }
  }
}

async function attachFilesToGraphDraft(
  accountId: string,
  draftId: string,
  attachments: GraphOutboundAttachment[]
): Promise<void> {
  for (const att of attachments) {
    const rawSize = att.sizeBytes > 0 ? att.sizeBytes : decodeBase64ToBytes(att.contentBase64).byteLength
    if (rawSize > GRAPH_UPLOAD_SESSION_THRESHOLD_BYTES) {
      await uploadLargeGraphAttachment(accountId, draftId, att)
    } else {
      await graphFetch(accountId, `/messages/${encodeURIComponent(draftId)}/attachments`, {
        method: 'POST',
        body: JSON.stringify({
          '@odata.type': '#microsoft.graph.fileAttachment',
          name: att.filename,
          contentType: att.mimeType || 'application/octet-stream',
          contentBytes: att.contentBase64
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
  const attachments = payload.attachments || []
  const hasLargeAttachment = attachments.some((a) => a.sizeBytes > GRAPH_UPLOAD_SESSION_THRESHOLD_BYTES)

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
            await attachFilesToGraphDraft(accountId, draft.id, attachments)
          }
          await graphFetch(accountId, `/messages/${encodeURIComponent(draft.id)}/send`, {
            method: 'POST'
          })
          return
        }
      }
    } catch {
      // Fall back to draft/sendMail if parent message was deleted or createReply is unavailable
    }
  }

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
      throw new Error('Microsoft Graph failed to create draft for large attachment send.')
    }
    await attachFilesToGraphDraft(accountId, draft.id, attachments)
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
                contentBytes: att.contentBase64
              }))
            }
          : {})
      },
      saveToSentItems: true
    })
  })
}
