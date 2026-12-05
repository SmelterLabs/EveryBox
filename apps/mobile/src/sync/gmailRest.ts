import { buildPlainTextMessage } from './mimeMessage'
import { getValidOAuthAccessToken } from './oauthClients'

export interface GmailNormalizedMessage {
  localId?: string
  remoteId: string
  threadId: string
  folderRole: 'inbox' | 'sent' | 'archive' | 'trash' | 'junk'
  messageIdHeader: string
  fromName: string
  fromEmail: string
  toLabel: string
  subject: string
  snippet: string
  bodyText: string
  bodyHtml: string
  bodyOmitted?: boolean
  listUnsubscribe?: string
  sentAt: number
  isRead: boolean
  isStarred: boolean
  isReplied: boolean
  isSelf: boolean
  attachments: Array<{ filename: string; contentType: string; size: number }>
}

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

function parseEmailHeader(raw: string): { name: string; email: string } {
  const trimmed = (raw || '').trim()
  const match = trimmed.match(/^(.*?)\s*<([^<>]+)>$/)
  if (match) {
    const name = match[1].replace(/^["']|["']$/g, '').trim()
    const email = match[2].trim().toLowerCase()
    return { name: name || email.split('@')[0], email }
  }
  return { name: trimmed.split('@')[0] || 'Unknown', email: trimmed.toLowerCase() }
}

interface GmailPart {
  mimeType?: string
  filename?: string
  body?: { data?: string; size?: number }
  parts?: GmailPart[]
}

function extractGmailParts(
  part: GmailPart | undefined,
  out: { text: string; html: string; attachments: Array<{ filename: string; contentType: string; size: number }> }
): void {
  if (!part) return
  if (part.filename && part.filename.trim().length > 0) {
    out.attachments.push({
      filename: part.filename,
      contentType: part.mimeType || 'application/octet-stream',
      size: part.body?.size ?? 0
    })
  }
  if (part.mimeType === 'text/plain' && part.body?.data && !out.text) {
    out.text = decodeBase64Url(part.body.data)
  } else if (part.mimeType === 'text/html' && part.body?.data && !out.html) {
    out.html = decodeBase64Url(part.body.data)
  }
  if (part.parts) {
    for (const child of part.parts) {
      extractGmailParts(child, out)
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
  if (resp.status === 429 || resp.status === 403) {
    const retrySec = Number.parseInt(resp.headers.get('Retry-After') || '60', 10)
    const err = new Error(`Gmail rate limited (${resp.status})`) as Error & { retryAfterMs?: number }
    err.retryAfterMs = (Number.isFinite(retrySec) ? retrySec : 60) * 1000
    throw err
  }
  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    throw new Error(`Gmail API ${resp.status}: ${body.slice(0, 160)}`)
  }
  const data = (await resp.json()) as T
  return { data }
}

export async function syncGmailAccount(opts: {
  accountId: string
  accountEmail: string
  historyId?: string | null
  maxMessages?: number
  reconcileInbox?: boolean
}): Promise<{
  historyId: string | null
  messages: GmailNormalizedMessage[]
  deletedRemoteIds: string[]
  inboxThreadIds: string[] | null
  inboxTruncated: boolean
}> {
  const maxMessages = opts.maxMessages ?? 35
  const messageIds = new Set<string>()
  const deletedRemoteIds = new Set<string>()
  let latestHistoryId: string | null = opts.historyId ?? null

  if (opts.historyId) {
    try {
      let pageToken: string | undefined
      for (let page = 0; page < 5; page++) {
        const tokenParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''
        const { data } = await gmailFetch<{
          historyId?: string
          nextPageToken?: string
          history?: Array<{
            messagesAdded?: Array<{ message?: { id?: string } }>
            messagesDeleted?: Array<{ message?: { id?: string } }>
            labelsAdded?: Array<{ message?: { id?: string } }>
            labelsRemoved?: Array<{ message?: { id?: string } }>
          }>
        }>(
          opts.accountId,
          `/history?startHistoryId=${encodeURIComponent(opts.historyId)}&historyTypes=messageAdded&historyTypes=messageDeleted&historyTypes=labelAdded&historyTypes=labelRemoved${tokenParam}`
        )
        if (data.historyId) latestHistoryId = data.historyId
        for (const h of data.history || []) {
          for (const added of h.messagesAdded || []) {
            if (added.message?.id) messageIds.add(added.message.id)
          }
          for (const labeled of h.labelsAdded || []) {
            if (labeled.message?.id) messageIds.add(labeled.message.id)
          }
          for (const unlabeled of h.labelsRemoved || []) {
            if (unlabeled.message?.id) messageIds.add(unlabeled.message.id)
          }
          for (const deleted of h.messagesDeleted || []) {
            if (deleted.message?.id) {
              deletedRemoteIds.add(deleted.message.id)
              messageIds.delete(deleted.message.id)
            }
          }
        }
        if (!data.nextPageToken) break
        pageToken = data.nextPageToken
      }
    } catch {
      // 404 history expired — fall back cleanly to windowed list
      latestHistoryId = null
      messageIds.clear()
      deletedRemoteIds.clear()
    }
  }

  if (!latestHistoryId) {
    const { data: profile } = await gmailFetch<{ historyId?: string }>(opts.accountId, '/profile')
    latestHistoryId = profile.historyId ?? null

    const { data: listRes } = await gmailFetch<{
      messages?: Array<{ id: string }>
    }>(opts.accountId, `/messages?maxResults=${maxMessages}&q=${encodeURIComponent('in:inbox OR in:sent')}`)
    for (const m of listRes.messages || []) {
      messageIds.add(m.id)
    }
  }

  // Lightweight Inbox thread-ID list (IDs only) to reconcile threads archived/trashed on other devices.
  // Skip on quiet incremental ticks that had zero history changes unless explicitly requested.
  let inboxThreadIds: string[] | null = null
  let inboxTruncated = false
  const shouldReconcile =
    opts.reconcileInbox !== false || !opts.historyId || messageIds.size > 0 || deletedRemoteIds.size > 0
  if (shouldReconcile) {
    try {
      const { data: inboxRes } = await gmailFetch<{
        threads?: Array<{ id: string }>
        nextPageToken?: string
      }>(opts.accountId, '/threads?labelIds=INBOX&maxResults=100')
      inboxThreadIds = (inboxRes.threads || []).map((t) => t.id)
      inboxTruncated = Boolean(inboxRes.nextPageToken)
    } catch {
      // Non-fatal: skip inbox reconciliation if this call fails
    }
  }

  const normalized: GmailNormalizedMessage[] = []
  const ids = Array.from(messageIds).slice(0, maxMessages)

  // Fetch messages in small parallel batches instead of strictly one-by-one
  const CONCURRENCY = 5
  for (let offset = 0; offset < ids.length; offset += CONCURRENCY) {
    const batch = ids.slice(offset, offset + CONCURRENCY)
    const results = await Promise.all(
      batch.map(async (id): Promise<GmailNormalizedMessage | null> => {
        try {
          const { data: msg } = await gmailFetch<{
            id: string
            threadId: string
            labelIds?: string[]
            snippet?: string
            internalDate?: string
            payload?: GmailPart & { headers?: Array<{ name: string; value: string }> }
          }>(opts.accountId, `/messages/${encodeURIComponent(id)}?format=full`)

          const headers = new Map<string, string>()
          for (const h of msg.payload?.headers || []) {
            headers.set(h.name.toLowerCase(), h.value)
          }

          const from = parseEmailHeader(headers.get('from') || '')
          const toRaw = headers.get('to') || ''
          const subject = headers.get('subject') || '(No subject)'
          const labels = new Set(msg.labelIds || [])
          const folderRole: GmailNormalizedMessage['folderRole'] = labels.has('TRASH')
            ? 'trash'
            : labels.has('SPAM')
              ? 'junk'
              : labels.has('INBOX')
                ? 'inbox'
                : labels.has('SENT')
                  ? 'sent'
                  : 'archive'

          const extracted = {
            text: '',
            html: '',
            attachments: [] as Array<{ filename: string; contentType: string; size: number }>
          }
          extractGmailParts(msg.payload, extracted)

          return {
            remoteId: msg.id,
            threadId: msg.threadId,
            folderRole,
            messageIdHeader: headers.get('message-id') || msg.id,
            fromName: from.name,
            fromEmail: from.email,
            toLabel: toRaw ? `to ${toRaw}` : 'to you',
            subject,
            snippet: msg.snippet || extracted.text.slice(0, 160),
            bodyText: extracted.text || msg.snippet || '',
            // Very large HTML bodies are cut so one message cannot stall sync or the reader
            bodyHtml:
              extracted.html.length > 2_000_000
                ? `${extracted.html.slice(0, 2_000_000)}<p>[This message was too large to show in full.]</p>`
                : extracted.html,
            listUnsubscribe: headers.get('list-unsubscribe'),
            sentAt: Number(msg.internalDate || Date.now()),
            isRead: !labels.has('UNREAD'),
            isStarred: labels.has('STARRED'),
            isReplied: labels.has('SENT'),
            isSelf: from.email === opts.accountEmail.toLowerCase(),
            attachments: extracted.attachments
          }
        } catch {
          // Skip single failed message fetch
          return null
        }
      })
    )
    for (const item of results) {
      if (item) normalized.push(item)
    }
  }

  return {
    historyId: latestHistoryId,
    messages: normalized,
    deletedRemoteIds: Array.from(deletedRemoteIds),
    inboxThreadIds,
    inboxTruncated
  }
}

export async function applyGmailThreadMutation(
  accountId: string,
  action: 'archive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar' | 'delete',
  gmailThreadId: string
): Promise<void> {
  if (action === 'trash') {
    await gmailFetch(accountId, `/threads/${encodeURIComponent(gmailThreadId)}/trash`, {
      method: 'POST'
    })
    return
  }
  if (action === 'delete') {
    await gmailFetch(accountId, `/threads/${encodeURIComponent(gmailThreadId)}`, {
      method: 'DELETE'
    })
    return
  }

  const addLabelIds: string[] = []
  const removeLabelIds: string[] = []
  if (action === 'archive') removeLabelIds.push('INBOX')
  if (action === 'read') removeLabelIds.push('UNREAD')
  if (action === 'unread') addLabelIds.push('UNREAD')
  if (action === 'star') addLabelIds.push('STARRED')
  if (action === 'unstar') removeLabelIds.push('STARRED')

  await gmailFetch(accountId, `/threads/${encodeURIComponent(gmailThreadId)}/modify`, {
    method: 'POST',
    body: JSON.stringify({ addLabelIds, removeLabelIds })
  })
}

export async function applyGmailMutation(
  accountId: string,
  action: 'archive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar' | 'delete',
  remoteId: string
): Promise<void> {
  if (action === 'trash') {
    await gmailFetch(accountId, `/messages/${encodeURIComponent(remoteId)}/trash`, {
      method: 'POST'
    })
    return
  }
  if (action === 'delete') {
    await gmailFetch(accountId, `/messages/${encodeURIComponent(remoteId)}`, {
      method: 'DELETE'
    })
    return
  }

  const addLabelIds: string[] = []
  const removeLabelIds: string[] = []
  if (action === 'archive') removeLabelIds.push('INBOX')
  if (action === 'read') removeLabelIds.push('UNREAD')
  if (action === 'unread') addLabelIds.push('UNREAD')
  if (action === 'star') addLabelIds.push('STARRED')
  if (action === 'unstar') removeLabelIds.push('STARRED')

  await gmailFetch(accountId, `/messages/${encodeURIComponent(remoteId)}/modify`, {
    method: 'POST',
    body: JSON.stringify({ addLabelIds, removeLabelIds })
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
    inReplyTo?: string
  }
): Promise<void> {
  const raw = encodeBase64Url(buildPlainTextMessage(payload))
  await gmailFetch(accountId, '/messages/send', {
    method: 'POST',
    body: JSON.stringify({ raw })
  })
}
