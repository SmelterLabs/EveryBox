import { getValidOAuthAccessToken } from './oauthClients'
import type { GmailNormalizedMessage } from './gmailRest'

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0/me'

interface GraphMessage {
  id: string
  conversationId?: string
  internetMessageId?: string
  subject?: string
  bodyPreview?: string
  body?: { contentType?: string; content?: string }
  from?: { emailAddress?: { name?: string; address?: string } }
  toRecipients?: Array<{ emailAddress?: { name?: string; address?: string } }>
  receivedDateTime?: string
  isRead?: boolean
  flag?: { flagStatus?: string }
  hasAttachments?: boolean
  inferenceClassification?: 'focused' | 'other'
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
    throw new Error(`Graph API ${resp.status}: ${body.slice(0, 160)}`)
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
}): Promise<{
  deltaLink: string | null
  messages: GmailNormalizedMessage[]
}> {
  const maxMessages = opts.maxMessages ?? 40
  const initialUrl =
    opts.deltaLink ||
    `/mailFolders/inbox/messages/delta?$top=${maxMessages}&$select=id,conversationId,internetMessageId,subject,bodyPreview,body,from,toRecipients,receivedDateTime,isRead,flag,hasAttachments,inferenceClassification`

  const res = await graphFetch<{
    value?: GraphMessage[]
    '@odata.deltaLink'?: string
  }>(opts.accountId, initialUrl)

  const messages: GmailNormalizedMessage[] = []
  for (const m of res.value || []) {
    if (!m.id || !m.from?.emailAddress?.address) continue
    const fromEmail = m.from.emailAddress.address.toLowerCase()
    const fromName = m.from.emailAddress.name || fromEmail.split('@')[0]
    const toList = (m.toRecipients || [])
      .map((r) => r.emailAddress?.name || r.emailAddress?.address || '')
      .filter(Boolean)
    const isHtml = (m.body?.contentType || '').toLowerCase() === 'html'
    const fullHtml = isHtml ? m.body?.content || '' : ''
    // Very large HTML bodies are cut so one message cannot stall sync or the reader
    const bodyHtml =
      fullHtml.length > 2_000_000
        ? `${fullHtml.slice(0, 2_000_000)}<p>[This message was too large to show in full.]</p>`
        : fullHtml
    const bodyText = isHtml ? m.bodyPreview || '' : m.body?.content || m.bodyPreview || ''

    messages.push({
      remoteId: m.id,
      threadId: m.conversationId || m.id,
      folderRole: 'inbox',
      messageIdHeader: m.internetMessageId || m.id,
      fromName,
      fromEmail,
      toLabel: toList.length > 0 ? `to ${toList.join(', ')}` : 'to you',
      subject: m.subject || '(No subject)',
      snippet: m.bodyPreview || bodyText.slice(0, 160),
      bodyText,
      bodyHtml,
      sentAt: m.receivedDateTime ? Date.parse(m.receivedDateTime) : Date.now(),
      isRead: Boolean(m.isRead),
      isStarred: m.flag?.flagStatus === 'flagged',
      isReplied: false,
      isSelf: fromEmail === opts.accountEmail.toLowerCase(),
      attachments: m.hasAttachments
        ? [{ filename: 'Attachment', contentType: 'application/octet-stream', size: 0 }]
        : []
    })
  }

  return {
    deltaLink: res['@odata.deltaLink'] ?? opts.deltaLink ?? null,
    messages
  }
}

export async function applyMicrosoftMutation(
  accountId: string,
  action: 'archive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar' | 'delete',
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
  }
): Promise<void> {
  await graphFetch(accountId, '/sendMail', {
    method: 'POST',
    body: JSON.stringify({
      message: {
        subject: payload.subject,
        body: { contentType: 'Text', content: payload.bodyText },
        toRecipients: payload.to.map((address) => ({ emailAddress: { address } })),
        ccRecipients: (payload.cc || []).map((address) => ({ emailAddress: { address } })),
        bccRecipients: (payload.bcc || []).map((address) => ({ emailAddress: { address } }))
      },
      saveToSentItems: true
    })
  })
}
