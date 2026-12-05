import { getRandomBytes } from 'expo-crypto'
import { getSecret, setSecret } from '../../modules/everybox-mail-native/src'
import { openCompanionReply, sealCompanionRequest } from '@everybox/shared/companion'
import type { GmailNormalizedMessage } from './gmailRest'
import type { StoredAccount, StoredCalendarEventRow } from '../db/mobileDatabase'

export interface CompanionDesktopAccount {
  id: string
  provider: string
  name: string
  email: string
  color: string
  icon: string
  calendarEnabled: boolean
}

/** What a phone keeps per companion account: its device id and key, and which desktop issued them. */
export interface CompanionCredentials {
  deviceId: string
  key: string
  desktopId: string
}

export function companionSecretKey(accountId: string): string {
  return `companion_token:${accountId}`
}

const lastWorkingUrlByList = new Map<string, string>()

/**
 * Sends one sealed request to the paired desktop, trying each saved address in turn. An answer
 * that does not open under `secret` (another host on that address, an error page, plain JSON)
 * counts as an unreachable address: the next one is tried and the host is never remembered.
 */
async function callBridge(
  rawUrls: string,
  secret: string,
  deviceId: string | undefined,
  path: string,
  body: Record<string, unknown>
): Promise<Record<string, unknown>> {
  // Addresses were checked when the pairing link was read; only that list is ever stored
  const urls = rawUrls.split(',').filter(Boolean)
  if (urls.length === 0) {
    throw new Error('No Desktop Companion URL configured.')
  }
  const cacheKey = urls.join(',')
  const preferred = lastWorkingUrlByList.get(cacheKey)
  const ordered =
    preferred && urls.includes(preferred)
      ? [preferred, ...urls.filter((u) => u !== preferred)]
      : urls

  let lastErr: unknown = null
  for (let i = 0; i < ordered.length; i++) {
    const base = ordered[i]
    const envelope = sealCompanionRequest(secret, deviceId, path, body, Date.now(), getRandomBytes)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), i === ordered.length - 1 ? 15_000 : 2_500)
    const raw = await fetch(`${base}/api/companion`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(envelope),
      signal: controller.signal
    })
      .then((resp) => resp.json().catch(() => undefined))
      .catch((err: unknown) => {
        lastErr = err
        return null
      })
      .finally(() => clearTimeout(timer))
    const reply = openCompanionReply(secret, envelope.n, raw)
    if (!reply) {
      if (raw !== null) {
        lastErr = new Error('The computer at that address did not answer as your paired EveryBox Desktop. If you unpaired this phone, pair it again.')
      }
      continue
    }
    lastWorkingUrlByList.set(cacheKey, base)
    if (reply.status !== 200 || reply.body.ok === false) {
      throw new Error(typeof reply.body.error === 'string' ? reply.body.error : `Desktop companion ${reply.status}`)
    }
    return reply.body
  }
  const msg =
    lastErr instanceof Error && lastErr.name === 'AbortError'
      ? 'Could not reach EveryBox Desktop. Make sure your PC is awake and on the same Wi-Fi (or VPN).'
      : lastErr instanceof Error
        ? lastErr.message
        : 'Could not reach EveryBox Desktop.'
  throw new Error(msg)
}

async function loadCredentials(mobileAccountId: string): Promise<CompanionCredentials> {
  const raw = await getSecret(companionSecretKey(mobileAccountId))
  // Accounts paired before Phone Sync was encrypted hold a bare token: they must pair again
  if (!raw || !raw.startsWith('{')) {
    throw new Error('Companion pairing missing. Re-pair with EveryBox Desktop.')
  }
  return JSON.parse(raw) as CompanionCredentials
}

/**
 * Pairs with the desktop named by a pairing link that `parsePairingLink` accepted. The request is
 * sealed under the link's secret, so only the desktop that showed the QR code can answer it.
 */
export async function pairWithDesktopBridge(link: { urls: string[]; secret: string }): Promise<{
  baseUrl: string
  credentials: CompanionCredentials
  hostName: string
  accounts: CompanionDesktopAccount[]
}> {
  let phoneId = await getSecret('companion_phone_id')
  if (!phoneId) {
    phoneId = Array.from(getRandomBytes(16), (b) => b.toString(16).padStart(2, '0')).join('')
    await setSecret('companion_phone_id', phoneId)
  }
  const baseUrl = link.urls.join(',')
  const data = await callBridge(baseUrl, link.secret, undefined, '/pair', { phoneId })
  const accounts = (Array.isArray(data.accounts) ? data.accounts : []) as CompanionDesktopAccount[]
  const ids = new Set(accounts.map((a) => a.id))
  const emails = new Set(accounts.map((a) => String(a.email).trim().toLowerCase()))
  if (ids.size !== accounts.length || emails.size !== accounts.length) {
    throw new Error('EveryBox Desktop listed the same account twice. Pairing was stopped.')
  }
  return {
    baseUrl,
    credentials: { deviceId: String(data.deviceId), key: String(data.deviceKey), desktopId: String(data.desktopId) },
    hostName: typeof data.hostName === 'string' && data.hostName ? data.hostName : 'EveryBox Desktop',
    accounts
  }
}

export async function saveCompanionToken(accountId: string, credentials: CompanionCredentials): Promise<void> {
  await setSecret(companionSecretKey(accountId), JSON.stringify(credentials))
}

export interface CompanionAccountChoice {
  account: CompanionDesktopAccount
  /**
   * new: not on this phone yet; refresh: a companion account from this same desktop;
   * direct: already signed in directly on this phone; other-desktop: a companion account paired
   * with a different desktop, which is never overwritten (remove it first).
   */
  state: 'new' | 'refresh' | 'direct' | 'other-desktop'
  existing?: StoredAccount
}

/** Decides, per desktop account (one row per email), what pairing may do with this phone's accounts. */
export async function planCompanionAccounts(
  desktopAccounts: CompanionDesktopAccount[],
  desktopId: string,
  phoneAccounts: StoredAccount[]
): Promise<CompanionAccountChoice[]> {
  const byEmail = new Map(phoneAccounts.map((a) => [a.email.trim().toLowerCase(), a]))
  const seen = new Set<string>()
  const choices: CompanionAccountChoice[] = []
  for (const account of desktopAccounts) {
    const email = account.email.trim().toLowerCase()
    if (seen.has(email)) continue
    seen.add(email)
    const existing = byEmail.get(email)
    if (!existing) {
      choices.push({ account, state: 'new' })
    } else if (existing.provider !== 'companion') {
      choices.push({ account, state: 'direct', existing })
    } else {
      const raw = await getSecret(companionSecretKey(existing.id))
      const sameDesktop = Boolean(raw?.startsWith('{') && (JSON.parse(raw) as CompanionCredentials).desktopId === desktopId)
      choices.push({ account, state: sameDesktop ? 'refresh' : 'other-desktop', existing })
    }
  }
  return choices
}

export async function syncCompanionAccount(opts: {
  mobileAccountId: string
  accountEmail: string
  baseUrl: string
  desktopAccountId: string
  limit?: number
  mailSyncToken?: string | null
  knownMessageIds?: string[]
  includeCalendar?: boolean
}): Promise<{
  messages: GmailNormalizedMessage[]
  calendarEvents: StoredCalendarEventRow[]
  mailSyncToken: string | null
  inboxThreadIds: string[] | null
  unchanged: boolean
}> {
  const creds = await loadCredentials(opts.mobileAccountId)
  const reqBody: Record<string, unknown> = {
    accountId: opts.desktopAccountId,
    limit: opts.limit ?? 40,
    includeCalendar: opts.includeCalendar !== false
  }
  if (opts.mailSyncToken) reqBody.mailSyncToken = opts.mailSyncToken
  if (opts.knownMessageIds && opts.knownMessageIds.length > 0) {
    reqBody.knownMessageIds = opts.knownMessageIds.slice(0, 1000)
  }
  const data = (await callBridge(opts.baseUrl, creds.key, creds.deviceId, '/sync', reqBody)) as {
    ok: boolean
    unchanged?: boolean
    mailSyncToken?: string
    inboxThreadIds?: string[]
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
        bodyOmitted?: boolean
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
        localId: m.id,
        remoteId: t.id, // store Desktop threadId so mutations relay directly to Desktop
        threadId: t.id,
        folderRole,
        messageIdHeader: m.messageIdHeader || m.id,
        fromName: m.fromName || m.fromEmail || 'Unknown',
        fromEmail: m.fromEmail || '',
        toLabel,
        subject: m.subject || t.subject || '(No subject)',
        snippet: m.snippet || t.snippet || '',
        bodyText: m.bodyOmitted ? '' : m.bodyText || m.snippet || '',
        bodyHtml: m.bodyOmitted ? '' : m.bodyHtml || '',
        bodyOmitted: Boolean(m.bodyOmitted),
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

  const inboxThreadIds = Array.isArray(data.inboxThreadIds)
    ? data.inboxThreadIds
    : data.threads
      ? data.threads.filter((t) => t.folderRole !== 'archive' && t.folderRole !== 'trash' && t.folderRole !== 'junk').map((t) => t.id)
      : null

  return {
    messages,
    calendarEvents,
    mailSyncToken: typeof data.mailSyncToken === 'string' ? data.mailSyncToken : null,
    inboxThreadIds,
    unchanged: Boolean(data.unchanged)
  }
}

export async function applyCompanionMutation(opts: {
  mobileAccountId: string
  baseUrl: string
  desktopThreadId: string
  action: 'archive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar' | 'delete'
}): Promise<void> {
  const creds = await loadCredentials(opts.mobileAccountId)
  await callBridge(opts.baseUrl, creds.key, creds.deviceId, '/mutate', {
    threadId: opts.desktopThreadId,
    action: opts.action
  })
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
  const creds = await loadCredentials(opts.mobileAccountId)
  await callBridge(opts.baseUrl, creds.key, creds.deviceId, '/send', {
    accountId: opts.desktopAccountId,
    to: opts.to,
    cc: opts.cc,
    bcc: opts.bcc,
    subject: opts.subject,
    bodyText: opts.bodyText,
    inReplyTo: opts.inReplyTo
  })
}
