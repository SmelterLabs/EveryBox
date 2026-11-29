import { getSecret, setSecret } from '../../modules/everybox-mail-native/src'
import type { GmailNormalizedMessage } from './gmailRest'
import type { StoredCalendarEventRow } from '../db/mobileDatabase'

export interface CompanionDesktopAccount {
  id: string
  provider: string
  name: string
  email: string
  color: string
  icon: string
  calendarEnabled: boolean
}

export interface CompanionPairResponse {
  ok: boolean
  token: string
  hostName: string
  accounts: CompanionDesktopAccount[]
  error?: string
}

export function companionSecretKey(accountId: string): string {
  return `companion_token:${accountId}`
}

export function normalizeBridgeUrl(raw: string): string {
  let u = raw.trim().replace(/\/+$/, '')
  if (!u.startsWith('http://') && !u.startsWith('https://')) {
    u = `http://${u}`
  }
  return u
}

export async function pairWithDesktopBridge(
  rawUrl: string,
  code: string
): Promise<{ baseUrl: string; token: string; hostName: string; accounts: CompanionDesktopAccount[] }> {
  const baseUrl = normalizeBridgeUrl(rawUrl)
  const cleanCode = code.replace(/\s+/g, '').trim()
  const resp = await fetch(`${baseUrl}/api/companion/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: cleanCode })
  })
  const data = (await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }))) as CompanionPairResponse
  if (!resp.ok || !data.ok || !data.token) {
    throw new Error(data.error || `Pairing failed (${resp.status})`)
  }
  return {
    baseUrl,
    token: data.token,
    hostName: data.hostName || 'EveryBox Desktop',
    accounts: data.accounts || []
  }
}

export async function saveCompanionToken(accountId: string, token: string): Promise<void> {
  await setSecret(companionSecretKey(accountId), token)
}

export async function syncCompanionAccount(opts: {
  mobileAccountId: string
  accountEmail: string
  baseUrl: string
  desktopAccountId: string
  limit?: number
}): Promise<{
  messages: GmailNormalizedMessage[]
  calendarEvents: StoredCalendarEventRow[]
}> {
  const token = await getSecret(companionSecretKey(opts.mobileAccountId))
  if (!token) {
    throw new Error('Companion pairing token missing. Re-pair with EveryBox Desktop.')
  }
  const baseUrl = normalizeBridgeUrl(opts.baseUrl)
  const url = `${baseUrl}/api/companion/sync?accountId=${encodeURIComponent(opts.desktopAccountId)}&limit=${opts.limit ?? 40}`
  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` }
  })
  if (!resp.ok) {
    const txt = await resp.text().catch(() => '')
    throw new Error(`Desktop companion ${resp.status}: ${txt.slice(0, 140)}`)
  }
  const data = (await resp.json()) as {
    ok: boolean
    threads?: Array<{
      id: string
      subject: string
      snippet: string
      folderRole: string
      isRead: boolean
      isStarred: boolean
      isReplied: boolean
      messages: Array<{
        id: string
        remoteId: string
        messageIdHeader: string
        fromName: string
        fromEmail: string
        to: Array<{ name?: string; email: string }>
        subject: string
        snippet: string
        bodyText: string
        bodyHtml: string
        sentAt: number
        isRead: boolean
        isStarred: boolean
        isSelf: boolean
        attachments: Array<{ filename: string; contentType: string; size: number }>
      }>
    }>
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

  const messages: GmailNormalizedMessage[] = []
  for (const t of data.threads || []) {
    const folderRole: GmailNormalizedMessage['folderRole'] =
      t.folderRole === 'archive' || t.folderRole === 'trash' || t.folderRole === 'junk'
        ? t.folderRole
        : 'inbox'
    for (const m of t.messages || []) {
      const toLabel =
        m.to && m.to.length > 0
          ? `to ${m.to.map((addr) => addr.name || addr.email).join(', ')}`
          : 'to you'
      messages.push({
        remoteId: t.id, // store Desktop threadId so mutations relay directly to Desktop
        threadId: t.id,
        folderRole,
        messageIdHeader: m.messageIdHeader || m.id,
        fromName: m.fromName || m.fromEmail || 'Unknown',
        fromEmail: m.fromEmail || '',
        toLabel,
        subject: m.subject || t.subject || '(No subject)',
        snippet: m.snippet || t.snippet || '',
        bodyText: m.bodyText || m.snippet || '',
        bodyHtml: m.bodyHtml || '',
        sentAt: m.sentAt || Date.now(),
        isRead: t.isRead,
        isStarred: t.isStarred,
        isReplied: t.isReplied,
        isSelf: Boolean(m.isSelf) || m.fromEmail.toLowerCase() === opts.accountEmail.toLowerCase(),
        attachments: m.attachments || []
      })
    }
  }

  const calendarEvents: StoredCalendarEventRow[] = (data.calendarEvents || []).map((ev) => ({
    id: `comp|${opts.mobileAccountId}|${ev.id}`,
    accountId: opts.mobileAccountId,
    calendarId: ev.calendarId || 'companion',
    calendarName: ev.calendarName || 'Desktop Calendar',
    remoteId: ev.remoteId || ev.id,
    title: ev.title,
    description: ev.description || '',
    location: ev.location || '',
    startAt: ev.startAt,
    endAt: ev.endAt,
    allDay: Boolean(ev.allDay),
    meetingUrl: ev.meetingUrl,
    attendees: ev.attendees || [],
    source: 'local'
  }))

  return { messages, calendarEvents }
}

export async function applyCompanionMutation(opts: {
  mobileAccountId: string
  baseUrl: string
  desktopThreadId: string
  action: 'archive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar' | 'delete'
}): Promise<void> {
  const token = await getSecret(companionSecretKey(opts.mobileAccountId))
  if (!token) throw new Error('Companion pairing token missing.')
  const baseUrl = normalizeBridgeUrl(opts.baseUrl)
  const resp = await fetch(`${baseUrl}/api/companion/mutate`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ threadId: opts.desktopThreadId, action: opts.action })
  })
  if (!resp.ok) {
    throw new Error(`Desktop companion mutate failed (${resp.status})`)
  }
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
}): Promise<void> {
  const token = await getSecret(companionSecretKey(opts.mobileAccountId))
  if (!token) throw new Error('Companion pairing token missing.')
  const baseUrl = normalizeBridgeUrl(opts.baseUrl)
  const resp = await fetch(`${baseUrl}/api/companion/send`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      accountId: opts.desktopAccountId,
      to: opts.to,
      cc: opts.cc,
      bcc: opts.bcc,
      subject: opts.subject,
      bodyText: opts.bodyText,
      inReplyTo: opts.inReplyTo
    })
  })
  if (!resp.ok) {
    const txt = await resp.text().catch(() => '')
    throw new Error(`Desktop companion send failed (${resp.status}): ${txt.slice(0, 140)}`)
  }
}
