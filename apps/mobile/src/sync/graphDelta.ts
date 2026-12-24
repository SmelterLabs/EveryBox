import { headerLines } from '@everybox/shared'
import { getValidOAuthAccessToken } from './oauthClients'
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
      }>(opts.accountId, nextUrl)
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

      const fromEmail = m.from.emailAddress.address.toLowerCase()
      const fromName = m.from.emailAddress.name || fromEmail.split('@')[0]
      const toAddresses = mapGraphRecipients(m.toRecipients)
      const ccAddresses = mapGraphRecipients(m.ccRecipients)
      const bccAddresses = mapGraphRecipients(m.bccRecipients)
      const toList = toAddresses.map((r) => r.name || r.email)
      const isHtml = (m.body?.contentType || '').toLowerCase() === 'html'
      const bodyHtml = cutHtmlBody(isHtml ? m.body?.content || '' : '')
      const bodyText = isHtml ? m.bodyPreview || '' : cutTextBody(m.body?.content || '') || m.bodyPreview || ''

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
        // Only the Inbox is read here, and anyone can write the account's address into From
        isSelf: false,
        attachments: m.hasAttachments
          ? [{ filename: 'Attachment', contentType: 'application/octet-stream', size: 0 }]
          : []
      })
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

/**
 * What Microsoft says about the senders of messages, as `judgeSender` reads it; '' for one that is gone. Asked
 * for on its own: the inbox feed of an account keeps the fields it was started with.
 */
export async function fetchMicrosoftSenderHeaders(accountId: string, remoteIds: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  // One mailbox answers four requests at a time
  for (let i = 0; i < remoteIds.length; i += 4) {
    const ids = remoteIds.slice(i, i + 4)
    const { responses } = await graphFetch<{
      responses?: Array<{ id: string; status: number; body?: { internetMessageHeaders?: Array<{ name?: string; value?: string }> } }>
    }>(accountId, 'https://graph.microsoft.com/v1.0/$batch', {
      method: 'POST',
      body: JSON.stringify({
        requests: ids.map((id, n) => ({ id: String(n), method: 'GET', url: `/me/messages/${encodeURIComponent(id)}?$select=internetMessageHeaders` }))
      })
    })
    for (const r of responses || []) {
      if (r.status === 200 || r.status === 404) found.set(ids[Number(r.id)], headerLines(r.body?.internetMessageHeaders))
    }
  }
  return found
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
