import { buildPlainTextMessage } from './mimeMessage'
import { getValidOAuthAccessToken } from './oauthClients'

export interface GmailNormalizedMessage {
  localId?: string
  remoteId: string
  threadId: string
  folderRole: 'inbox' | 'sent' | 'drafts' | 'archive' | 'trash' | 'junk'
  customFolderId?: string | null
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
  attachments: Array<{ id?: string; filename: string; contentType: string; mimeType?: string; size: number }>
  // Optional desktop-computed thread metadata preserved across Companion sync
  threadCategory?: 'people' | 'updates'
  threadSignInCode?: string | null
  threadScamWarning?: string | null
  threadTrackersBlocked?: number
  threadListUnsubscribe?: string | null
  threadFolderRole?: 'inbox' | 'sent' | 'drafts' | 'archive' | 'trash' | 'junk'
  threadIsRead?: boolean
  threadIsStarred?: boolean
  threadIsReplied?: boolean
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
    const err = new Error(`Gmail rate limited (${resp.status})`) as Error & {
      status?: number
      retryAfterMs?: number
    }
    err.status = resp.status
    err.retryAfterMs = (Number.isFinite(retrySec) ? retrySec : 60) * 1000
    throw err
  }
  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    const err = new Error(`Gmail API ${resp.status}: ${body.slice(0, 160)}`) as Error & {
      status?: number
    }
    err.status = resp.status
    throw err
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
  let usedHistorySync = false
  let historyIncomplete = false

  if (opts.historyId) {
    try {
      usedHistorySync = true
      let pageToken: string | undefined
      const MAX_HISTORY_PAGES = 5
      for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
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
        if (page === MAX_HISTORY_PAGES - 1) {
          // Hit page cap while more history pages remain; do not advance historyId
          historyIncomplete = true
          break
        }
        pageToken = data.nextPageToken
      }
    } catch (err) {
      const status = (err as { status?: number })?.status
      if (status === 404) {
        // 404 history expired — fall back cleanly to windowed list
        usedHistorySync = false
        historyIncomplete = false
        latestHistoryId = null
        messageIds.clear()
        deletedRemoteIds.clear()
      } else {
        // Propagate 429/403/5xx/network errors without resetting historyId
        throw err
      }
    }
  }

  if (!latestHistoryId) {
    const { data: profile } = await gmailFetch<{ historyId?: string }>(opts.accountId, '/profile')
    latestHistoryId = profile.historyId ?? null

    // Initial sync: fetch bounded recent slices for all standard folders so Sent, Drafts,
    // Archive, Spam (Junk), and Trash are populated alongside Inbox right away.
    const secondaryLimit = Math.min(maxMessages, 15)
    const initialSlices: Array<{ query: string; limit: number; includeSpamTrash?: boolean }> = [
      { query: 'in:inbox', limit: maxMessages },
      { query: 'in:sent', limit: Math.min(maxMessages, 20) },
      { query: 'in:drafts', limit: secondaryLimit },
      { query: '-in:inbox -in:sent -in:drafts -in:spam -in:trash', limit: secondaryLimit },
      { query: 'in:spam', limit: secondaryLimit, includeSpamTrash: true },
      { query: 'in:trash', limit: secondaryLimit, includeSpamTrash: true }
    ]

    const sliceResults = await Promise.all(
      initialSlices.map(async (slice) => {
        try {
          const spamParam = slice.includeSpamTrash ? '&includeSpamTrash=true' : ''
          const { data: listRes } = await gmailFetch<{
            messages?: Array<{ id: string }>
          }>(
            opts.accountId,
            `/messages?maxResults=${slice.limit}${spamParam}&q=${encodeURIComponent(slice.query)}`
          )
          return listRes.messages || []
        } catch (err) {
          // Propagate errors on the primary inbox slice; tolerate non-fatal errors on secondary slices
          if (slice.query === 'in:inbox') throw err
          return []
        }
      })
    )
    for (const msgs of sliceResults) {
      for (const m of msgs) {
        if (m.id) messageIds.add(m.id)
      }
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
      }>(opts.accountId, '/threads?labelIds=INBOX&maxResults=250')
      inboxThreadIds = (inboxRes.threads || []).map((t) => t.id)
      inboxTruncated = Boolean(inboxRes.nextPageToken)
    } catch {
      // Non-fatal: skip inbox reconciliation if this call fails
    }
  }

  const normalized: GmailNormalizedMessage[] = []
  const allIds = Array.from(messageIds)
  if (usedHistorySync && allIds.length > maxMessages) {
    // Modified messages exceed per-tick cap; do not advance historyId so remaining changes are not skipped
    historyIncomplete = true
  }
  const ids = usedHistorySync ? allIds.slice(0, maxMessages) : allIds.slice(0, Math.max(maxMessages, 120))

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
          const ccRaw = headers.get('cc') || ''
          const bccRaw = headers.get('bcc') || ''
          const toAddresses = parseAddressList(toRaw)
          const ccAddresses = parseAddressList(ccRaw)
          const bccAddresses = parseAddressList(bccRaw)
          const autoSubmittedRaw = (headers.get('auto-submitted') || '').trim().toLowerCase()
          const isAutoSubmitted = Boolean(autoSubmittedRaw && autoSubmittedRaw !== 'no')
          const subject = headers.get('subject') || '(No subject)'
          const labels = new Set(msg.labelIds || [])
          const folderRole: GmailNormalizedMessage['folderRole'] = labels.has('TRASH')
            ? 'trash'
            : labels.has('SPAM')
              ? 'junk'
              : labels.has('DRAFT')
                ? 'drafts'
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
            messageIdHeader: headers.get('message-id') || '',
            fromName: from.name,
            fromEmail: from.email,
            toLabel: toRaw ? `to ${toRaw}` : 'to you',
            toAddresses,
            ccAddresses,
            bccAddresses,
            subject,
            snippet: msg.snippet || extracted.text.slice(0, 160),
            bodyText: extracted.text || msg.snippet || '',
            // Very large HTML bodies are cut so one message cannot stall sync or the reader
            bodyHtml:
              extracted.html.length > 2_000_000
                ? `${extracted.html.slice(0, 2_000_000)}<p>[This message was too large to show in full.]</p>`
                : extracted.html,
            listUnsubscribe: headers.get('list-unsubscribe'),
            isAutoSubmitted,
            sentAt: Number(msg.internalDate || Date.now()),
            isRead: !labels.has('UNREAD'),
            isStarred: labels.has('STARRED'),
            isReplied: labels.has('SENT'),
            isSelf: from.email === opts.accountEmail.toLowerCase(),
            attachments: extracted.attachments
          }
        } catch (err) {
          // A 404 means the message was deleted between history listing and fetch; any other error is incomplete
          if (usedHistorySync && (err as { status?: number })?.status !== 404) {
            historyIncomplete = true
          }
          return null
        }
      })
    )
    for (const item of results) {
      if (item) normalized.push(item)
    }
  }

  return {
    historyId: usedHistorySync && historyIncomplete ? (opts.historyId ?? null) : latestHistoryId,
    messages: normalized,
    deletedRemoteIds: Array.from(deletedRemoteIds),
    inboxThreadIds,
    inboxTruncated
  }
}

export async function applyGmailThreadMutation(
  accountId: string,
  action: 'archive' | 'unarchive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar' | 'delete',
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

export async function applyGmailMutation(
  accountId: string,
  action: 'archive' | 'unarchive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar' | 'delete',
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

function sanitizeReferencesHeader(raw?: string): string {
  if (!raw) return ''
  const tokens = raw
    .replace(/[\r\n\0]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((tok) => /^<[^<>\s]+>$/.test(tok))
  return tokens.join(' ')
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
    references?: string
    threadId?: string
  }
): Promise<void> {
  let mime = buildPlainTextMessage(payload)
  const cleanRefs = sanitizeReferencesHeader(payload.references)
  if (cleanRefs) {
    const splitIdx = mime.indexOf('\r\n\r\n')
    if (splitIdx > 0) {
      const head = mime.slice(0, splitIdx)
      const tail = mime.slice(splitIdx)
      const updatedHead = /^References:/im.test(head)
        ? head.replace(/^References:[^\r\n]*/im, `References: ${cleanRefs}`)
        : `${head}\r\nReferences: ${cleanRefs}`
      mime = `${updatedHead}${tail}`
    }
  }
  const raw = encodeBase64Url(mime)
  const body: { raw: string; threadId?: string } = { raw }
  if (payload.threadId && payload.threadId.trim()) {
    body.threadId = payload.threadId.trim()
  }
  await gmailFetch(accountId, '/messages/send', {
    method: 'POST',
    body: JSON.stringify(body)
  })
}

export interface GmailCustomFolderInfo {
  remoteId: string
  name: string
  fullPath: string
  unreadCount: number
  totalCount: number
}

export async function listGmailCustomFolders(accountId: string): Promise<GmailCustomFolderInfo[]> {
  const { data } = await gmailFetch<{
    labels?: Array<{
      id?: string
      name?: string
      type?: string
      messagesUnread?: number
      messagesTotal?: number
    }>
  }>(accountId, '/labels')
  const out: GmailCustomFolderInfo[] = []
  for (const label of data.labels || []) {
    if (label.type !== 'user' || !label.id || !label.name) continue
    const fullPath = label.name.trim()
    if (!fullPath) continue
    const parts = fullPath.split('/')
    out.push({
      remoteId: label.id,
      name: parts[parts.length - 1] || fullPath,
      fullPath,
      unreadCount: Number(label.messagesUnread ?? 0),
      totalCount: Number(label.messagesTotal ?? 0)
    })
  }
  return out
}

export async function fetchGmailCustomFolderMessages(opts: {
  accountId: string
  accountEmail: string
  labelId: string
  maxMessages?: number
}): Promise<GmailNormalizedMessage[]> {
  const limit = opts.maxMessages ?? 30
  const { data: listRes } = await gmailFetch<{ messages?: Array<{ id: string }> }>(
    opts.accountId,
    `/messages?labelIds=${encodeURIComponent(opts.labelId)}&maxResults=${limit}`
  )
  const ids = (listRes.messages || []).map((m) => m.id).filter(Boolean)
  const normalized: GmailNormalizedMessage[] = []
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
          const ccRaw = headers.get('cc') || ''
          const bccRaw = headers.get('bcc') || ''
          const toAddresses = parseAddressList(toRaw)
          const ccAddresses = parseAddressList(ccRaw)
          const bccAddresses = parseAddressList(bccRaw)
          const autoSubmittedRaw = (headers.get('auto-submitted') || '').trim().toLowerCase()
          const isAutoSubmitted = Boolean(autoSubmittedRaw && autoSubmittedRaw !== 'no')
          const subject = headers.get('subject') || '(No subject)'
          const labels = new Set(msg.labelIds || [])
          const folderRole: GmailNormalizedMessage['folderRole'] = labels.has('TRASH')
            ? 'trash'
            : labels.has('SPAM')
              ? 'junk'
              : labels.has('DRAFT')
                ? 'drafts'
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
            customFolderId: opts.labelId,
            messageIdHeader: headers.get('message-id') || '',
            fromName: from.name,
            fromEmail: from.email,
            toLabel: toRaw ? `to ${toRaw}` : 'to you',
            toAddresses,
            ccAddresses,
            bccAddresses,
            subject,
            snippet: msg.snippet || extracted.text.slice(0, 160),
            bodyText: extracted.text || msg.snippet || '',
            bodyHtml:
              extracted.html.length > 2_000_000
                ? `${extracted.html.slice(0, 2_000_000)}<p>[This message was too large to show in full.]</p>`
                : extracted.html,
            listUnsubscribe: headers.get('list-unsubscribe'),
            isAutoSubmitted,
            sentAt: Number(msg.internalDate || Date.now()),
            isRead: !labels.has('UNREAD'),
            isStarred: labels.has('STARRED'),
            isReplied: labels.has('SENT'),
            isSelf: from.email === opts.accountEmail.toLowerCase(),
            attachments: extracted.attachments
          }
        } catch {
          return null
        }
      })
    )
    for (const item of results) {
      if (item) normalized.push(item)
    }
  }
  return normalized
}

export async function applyGmailThreadMove(
  accountId: string,
  gmailThreadId: string,
  target: {
    targetFolderRole: GmailNormalizedMessage['folderRole']
    targetCustomFolderId?: string | null
    previousCustomFolderId?: string | null
  }
): Promise<void> {
  if (target.targetFolderRole === 'trash' && !target.targetCustomFolderId) {
    await gmailFetch(accountId, `/threads/${encodeURIComponent(gmailThreadId)}/trash`, {
      method: 'POST'
    })
    return
  }
  const addLabelIds: string[] = []
  const removeLabelIds: string[] = []
  if (target.targetCustomFolderId) {
    addLabelIds.push(target.targetCustomFolderId)
    removeLabelIds.push('INBOX')
  } else if (target.targetFolderRole === 'inbox') {
    addLabelIds.push('INBOX')
    removeLabelIds.push('SPAM', 'TRASH')
  } else if (target.targetFolderRole === 'archive') {
    removeLabelIds.push('INBOX')
  } else if (target.targetFolderRole === 'junk') {
    addLabelIds.push('SPAM')
    removeLabelIds.push('INBOX')
  }
  if (
    target.previousCustomFolderId &&
    target.previousCustomFolderId !== target.targetCustomFolderId
  ) {
    removeLabelIds.push(target.previousCustomFolderId)
  }
  await gmailFetch(accountId, `/threads/${encodeURIComponent(gmailThreadId)}/modify`, {
    method: 'POST',
    body: JSON.stringify({ addLabelIds, removeLabelIds })
  })
}
