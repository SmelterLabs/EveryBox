import { getValidOAuthAccessToken } from './oauthClients'
import type { GmailNormalizedMessage } from './gmailRest'

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0/me'

export type GraphStandardFolderRole = GmailNormalizedMessage['folderRole']

export const GRAPH_STANDARD_FOLDERS: ReadonlyArray<{
  role: GraphStandardFolderRole
  wellKnownName: string
}> = [
  { role: 'inbox', wellKnownName: 'inbox' },
  { role: 'sent', wellKnownName: 'sentitems' },
  { role: 'drafts', wellKnownName: 'drafts' },
  { role: 'archive', wellKnownName: 'archive' },
  { role: 'trash', wellKnownName: 'deleteditems' },
  { role: 'junk', wellKnownName: 'junkemail' }
]

const GRAPH_WELL_KNOWN_NAMES = new Set([
  'inbox',
  'sent items',
  'sentitems',
  'drafts',
  'archive',
  'deleted items',
  'deleteditems',
  'junk email',
  'junkemail',
  'outbox',
  'clutter',
  'conversation history',
  'sync issues',
  'scheduled'
])

const GRAPH_SELECT_FIELDS =
  'id,conversationId,internetMessageId,subject,bodyPreview,body,from,toRecipients,ccRecipients,bccRecipients,receivedDateTime,isRead,flag,hasAttachments,inferenceClassification'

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

export interface MicrosoftMultiFolderSyncResult {
  deltaLinks: Partial<Record<GraphStandardFolderRole, string>>
  messages: GmailNormalizedMessage[]
  removedRemoteIds: string[]
  flagUpdates: GraphFlagUpdate[]
}

export interface MicrosoftCustomFolderInfo {
  remoteId: string
  name: string
  fullPath: string
  unreadCount: number
  totalCount: number
}

function normalizeGraphMessage(
  m: GraphMessage,
  accountEmail: string,
  folderRole: GraphStandardFolderRole,
  customFolderId?: string | null
): GmailNormalizedMessage {
  const fromEmail = (m.from?.emailAddress?.address || accountEmail).toLowerCase()
  const fromName = m.from?.emailAddress?.name || fromEmail.split('@')[0]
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

  return {
    remoteId: m.id,
    threadId: m.conversationId || m.id,
    folderRole,
    customFolderId: customFolderId ?? null,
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
    isReplied: folderRole === 'sent',
    isSelf: fromEmail === accountEmail.toLowerCase(),
    attachments: m.hasAttachments
      ? [{ filename: 'Attachment', contentType: 'application/octet-stream', size: 0 }]
      : []
  }
}

export async function syncMicrosoftAccount(opts: {
  accountId: string
  accountEmail: string
  deltaLink?: string | null
  maxMessages?: number
  folderRole?: GraphStandardFolderRole
  folderId?: string
}): Promise<MicrosoftSyncResult> {
  const maxMessages = opts.maxMessages ?? 40
  const folderRole: GraphStandardFolderRole = opts.folderRole ?? 'inbox'
  const wellKnown =
    opts.folderId ||
    GRAPH_STANDARD_FOLDERS.find((f) => f.role === folderRole)?.wellKnownName ||
    'inbox'
  let nextUrl: string | undefined =
    opts.deltaLink ||
    `/mailFolders/${encodeURIComponent(wellKnown)}/messages/delta?$top=${maxMessages}&$select=${GRAPH_SELECT_FIELDS}`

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
        if (folderRole === 'drafts' && (m.subject || m.bodyPreview || m.body?.content)) {
          messages.push(normalizeGraphMessage(m, opts.accountEmail, folderRole))
          continue
        }
        if (typeof m.isRead === 'boolean' || m.flag !== undefined) {
          flagUpdates.push({
            remoteId: m.id,
            ...(typeof m.isRead === 'boolean' ? { isRead: m.isRead } : {}),
            ...(m.flag !== undefined ? { isStarred: m.flag?.flagStatus === 'flagged' } : {})
          })
        }
        continue
      }

      messages.push(normalizeGraphMessage(m, opts.accountEmail, folderRole))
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

export async function syncMicrosoftStandardFolders(opts: {
  accountId: string
  accountEmail: string
  deltaLinks?: Partial<Record<GraphStandardFolderRole, string>>
  maxInboxMessages?: number
  maxSecondaryMessages?: number
}): Promise<MicrosoftMultiFolderSyncResult> {
  const maxInbox = opts.maxInboxMessages ?? 40
  const maxSecondary = opts.maxSecondaryMessages ?? 20
  const nextDeltaLinks: Partial<Record<GraphStandardFolderRole, string>> = {
    ...(opts.deltaLinks || {})
  }
  const allMessages: GmailNormalizedMessage[] = []
  const allRemoved: string[] = []
  const allFlagUpdates: GraphFlagUpdate[] = []

  for (const folder of GRAPH_STANDARD_FOLDERS) {
    const existingDelta = opts.deltaLinks?.[folder.role] ?? null
    const limit = folder.role === 'inbox' ? maxInbox : maxSecondary
    try {
      let res = await syncMicrosoftAccount({
        accountId: opts.accountId,
        accountEmail: opts.accountEmail,
        deltaLink: existingDelta,
        maxMessages: limit,
        folderRole: folder.role,
        folderId: folder.wellKnownName
      })
      if (res.deltaExpired) {
        res = await syncMicrosoftAccount({
          accountId: opts.accountId,
          accountEmail: opts.accountEmail,
          deltaLink: null,
          maxMessages: limit,
          folderRole: folder.role,
          folderId: folder.wellKnownName
        })
      }
      if (res.deltaLink) {
        nextDeltaLinks[folder.role] = res.deltaLink
      }
      allMessages.push(...res.messages)
      allRemoved.push(...res.removedRemoteIds)
      allFlagUpdates.push(...res.flagUpdates)
    } catch (err) {
      // Primary inbox errors abort sync; missing optional secondary folders (404) are skipped
      const status = (err as { status?: number })?.status
      if (folder.role === 'inbox' || status !== 404) {
        throw err
      }
    }
  }

  return {
    deltaLinks: nextDeltaLinks,
    messages: allMessages,
    removedRemoteIds: allRemoved,
    flagUpdates: allFlagUpdates
  }
}

export async function listMicrosoftCustomFolders(
  accountId: string
): Promise<MicrosoftCustomFolderInfo[]> {
  const res = await graphFetch<{
    value?: Array<{
      id?: string
      displayName?: string
      totalItemCount?: number
      unreadItemCount?: number
      isHidden?: boolean
    }>
  }>(
    accountId,
    '/mailFolders?$top=100&$select=id,displayName,totalItemCount,unreadItemCount,isHidden'
  )
  const out: MicrosoftCustomFolderInfo[] = []
  for (const f of res.value || []) {
    if (!f.id || !f.displayName || f.isHidden) continue
    const display = f.displayName.trim()
    if (!display || GRAPH_WELL_KNOWN_NAMES.has(display.toLowerCase())) continue
    out.push({
      remoteId: f.id,
      name: display,
      fullPath: display,
      unreadCount: Number(f.unreadItemCount ?? 0),
      totalCount: Number(f.totalItemCount ?? 0)
    })
  }
  return out
}

export async function fetchMicrosoftCustomFolderMessages(opts: {
  accountId: string
  accountEmail: string
  folderId: string
  maxMessages?: number
}): Promise<GmailNormalizedMessage[]> {
  const limit = opts.maxMessages ?? 30
  const res = await graphFetch<{ value?: GraphMessage[] }>(
    opts.accountId,
    `/mailFolders/${encodeURIComponent(opts.folderId)}/messages?$top=${limit}&$orderby=receivedDateTime desc&$select=${GRAPH_SELECT_FIELDS}`
  )
  const messages: GmailNormalizedMessage[] = []
  for (const m of res.value || []) {
    if (!m.id) continue
    messages.push(normalizeGraphMessage(m, opts.accountEmail, 'archive', opts.folderId))
  }
  return messages
}

export async function applyMicrosoftMutation(
  accountId: string,
  action: 'archive' | 'unarchive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar' | 'delete' | 'move',
  remoteId: string,
  destinationId?: string
): Promise<void> {
  const encoded = encodeURIComponent(remoteId)
  if (action === 'move') {
    if (!destinationId) throw new Error('Destination folder is required for move.')
    await graphFetch(accountId, `/messages/${encoded}/move`, {
      method: 'POST',
      body: JSON.stringify({ destinationId })
    })
    return
  }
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
          await graphFetch(accountId, `/messages/${encodeURIComponent(draft.id)}/send`, {
            method: 'POST'
          })
          return
        }
      }
    } catch {
      // Fall back to /sendMail if parent message was deleted or createReply is unavailable
    }
  }

  await graphFetch(accountId, '/sendMail', {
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
}
