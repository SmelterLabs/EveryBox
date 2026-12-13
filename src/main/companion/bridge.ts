import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import { networkInterfaces, hostname, tmpdir } from 'os'
import { createHash, randomBytes, randomUUID } from 'crypto'
import { mkdir, readFile, rm, stat, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import type { GlassmailDB } from '../db/database'
import type { SecretStore } from '../security/secrets'
import { getGoogleOAuthClientSecret } from '../security/secrets'
import type { SyncManager } from '../mail/sync-manager'
import type { CalendarManager } from '../calendar/calendar-manager'
import type { ComposerAttachment, CreateCalendarEventPayload, Folder, SendEmailPayload } from '../../shared/types'
import { extractMeetingUrl, normalizeEventDescription } from '../calendar/calendar-utils'
import { parseSendEmailPayload } from '../security/ipc-input'
import { ATTACHMENT_CACHE_DIR, attachmentCacheKey, sanitizeAttachmentFilename } from '../security/attachments'
import { getAuthorizedGoogleClient } from '../mail/gmail-oauth'
import { fetchGmailAttachment } from '../mail/gmail-sync'
import { fetchImapAttachment } from '../mail/imap-sync'
import { saveOutlookComAttachment } from '../mail/outlook-com-sync'
import {
  COMPANION_CLOCK_SLACK_MS,
  buildPairingLink,
  openCompanionRequest,
  sealCompanionReply,
  type CompanionReply
} from '../../../packages/shared/src/companion'

export const COMPANION_DEFAULT_PORT = 47832
// Paired phones, each with its own id and key: JSON array of CompanionDevice in the secret store
const COMPANION_DEVICES_SECRET_KEY = 'companion:devices'
const COMPANION_ENABLED_KV = 'companion_bridge_enabled'
// Generated once; a phone remembers it so a different desktop cannot take over its accounts
const COMPANION_DESKTOP_ID_KV = 'companion_desktop_id'
const MAX_BODY_BYTES = 45 * 1024 * 1024 // 45 MiB (accommodates 25 MB attachments + base64 + AEAD overhead)
const MAX_COMPANION_ATTACHMENT_BYTES = 25 * 1024 * 1024 // 25 MB limit
// Requests that do not open (wrong key, replayed, garbage) allowed per source address per minute.
// Failures never cancel the active pairing secret, so a stranger cannot stop a phone pairing.
const MAX_FAILED_PER_MINUTE = 10
const SYNC_DEFAULT_LIMIT = 120
const SYNC_MAX_LIMIT = 250
const SYNC_INBOX_ID_LIMIT = 500
const SYNC_EXTRA_FOLDER_LIMIT = 40
const EXTRA_SYNC_FOLDERS: ReadonlyArray<'sent' | 'drafts' | 'archive' | 'trash' | 'junk'> = [
  'sent',
  'drafts',
  'archive',
  'trash',
  'junk'
]
const ALLOWED_MUTATE_ACTIONS = new Set([
  'read',
  'unread',
  'star',
  'unstar',
  'archive',
  'unarchive',
  'trash',
  'delete'
])
const LISTEN_RETRY_DELAYS_MS = [3_000, 6_000, 10_000, 15_000, 20_000]

function formatListUnsubscribe(url?: string, mailto?: string): string | undefined {
  const parts: string[] = []
  if (url) parts.push(`<${url}>`)
  if (mailto) parts.push(`<${mailto}>`)
  return parts.length > 0 ? parts.join(', ') : undefined
}

function normalizeAddrList(list?: Array<{ name?: string; email?: string }>): Array<{ name: string; email: string }> {
  return (list || []).map((addr) => ({
    name: addr.name || '',
    email: addr.email || ''
  }))
}

function cleanHeaderValue(value?: string | null): string | undefined {
  if (!value) return undefined
  const cleaned = value.replace(/[\r\n]+/g, ' ').trim()
  return cleaned || undefined
}

interface CompanionDevice {
  id: string
  key: string
  // Random id the phone keeps across pairings, so re-pairing the same phone replaces its entry
  phoneId: string
  pairedAt: number
}

// True when a request names this computer the way a phone app does: by IP address, by
// `localhost`, or by this computer's own name. A web page that has been pointed at this port
// through a look-alike domain name (DNS rebinding) arrives under that other name and is refused.
export function isDirectBridgeHost(hostHeader: string | undefined, computerName: string): boolean {
  const host = (hostHeader || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
  const name = computerName.toLowerCase()
  return (
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) ||
    host.includes(':') ||
    host === 'localhost' ||
    (name !== '' && (host === name || host === `${name}.local`))
  )
}

export interface CompanionBridgeAddress {
  url: string
  label: string
  kind: 'lan' | 'vpn'
  interfaceName: string
}

export interface CompanionBridgeStatus {
  enabled: boolean
  running: boolean
  port: number
  hostName: string
  urls: string[]
  addresses: CompanionBridgeAddress[]
  hasPairedToken: boolean
  pairingLink: string | null
  pairingExpiresAt: number | null
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  res.end(payload)
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf-8')
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        reject(new Error('Invalid JSON payload'))
      }
    })
    req.on('error', reject)
  })
}

const VIRTUAL_IFACE_RE =
  /vethernet|default switch|hyper-v|wsl|docker|vmware|vmnet|virtualbox|vbox|bluetooth|npcap|loopback|isatap|teredo|virbr|^br-/i
const VPN_IFACE_RE = /tailscale|wireguard|zerotier|^wg\d*|^tun\d*|^tap\d*|nordlynx|mullvad|openvpn|vpn/i

function isTailscaleCgnat(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127
}

export function classifyReachableAddresses(
  ifaces: ReturnType<typeof networkInterfaces>,
  port: number
): CompanionBridgeAddress[] {
  const seen = new Set<string>()
  const lan: CompanionBridgeAddress[] = []
  const vpn: CompanionBridgeAddress[] = []

  for (const [ifaceName, entries] of Object.entries(ifaces)) {
    if (VIRTUAL_IFACE_RE.test(ifaceName)) continue
    for (const info of entries || []) {
      if (info.family !== 'IPv4' || info.internal) continue
      if (info.address.startsWith('169.254.') || info.address.startsWith('127.')) continue
      if (seen.has(info.address)) continue
      seen.add(info.address)

      const url = `http://${info.address}:${port}`
      if (isTailscaleCgnat(info.address) || VPN_IFACE_RE.test(ifaceName)) {
        vpn.push({
          url,
          label: 'VPN (works away from home)',
          kind: 'vpn',
          interfaceName: ifaceName
        })
      } else {
        lan.push({
          url,
          label: 'Wi-Fi / Local Network',
          kind: 'lan',
          interfaceName: ifaceName
        })
      }
    }
  }

  // LAN first (fast direct home/office Wi-Fi for every user), VPN second (automatic away-from-home fallback)
  return [...lan, ...vpn]
}

function listReachableAddresses(port: number): CompanionBridgeAddress[] {
  return classifyReachableAddresses(networkInterfaces(), port)
}

function listReachableUrls(port: number): string[] {
  return listReachableAddresses(port).map((a) => a.url)
}

export class CompanionBridge {
  private server: Server | null = null
  private port = COMPANION_DEFAULT_PORT
  private listenRetryTimer: ReturnType<typeof setTimeout> | null = null
  private listenRetryAttempt = 0
  // Shown only inside the pairing QR code / link; never sent over the network
  private pairingSecret: string | null = null
  private pairingExpiresAt: number | null = null
  // Nonces of requests already answered, with their arrival time, so a recording cannot be replayed
  private seenNonces = new Map<string, number>()
  private failures = new Map<string, { count: number; since: number }>()
  // Nonces are remembered in memory only, so a request sealed well before this bridge started
  // (before an app restart) is refused: the phone's next request carries a fresh timestamp
  private readonly startedAt = Date.now()

  constructor(
    private db: GlassmailDB,
    private secrets: SecretStore,
    private syncManager: SyncManager,
    private broadcastDataUpdated: () => void,
    private calendarManager?: CalendarManager
  ) {}

  setCalendarManager(calendarManager: CalendarManager): void {
    this.calendarManager = calendarManager
  }

  isEnabled(): boolean {
    try {
      const row = this.db.getRawKv?.(COMPANION_ENABLED_KV)
      return row === '1'
    } catch {
      return false
    }
  }

  getStatus(): CompanionBridgeStatus {
    const enabled = this.isEnabled()
    const now = Date.now()
    if (this.pairingExpiresAt && this.pairingExpiresAt < now) {
      this.pairingSecret = null
      this.pairingExpiresAt = null
    }
    const addresses = listReachableAddresses(this.port)
    return {
      enabled,
      running: Boolean(this.server?.listening),
      port: this.port,
      hostName: hostname(),
      urls: addresses.map((a) => a.url),
      addresses,
      hasPairedToken: this.loadDevices().length > 0,
      pairingLink: this.pairingSecret
        ? buildPairingLink(
            addresses.map((a) => a.url),
            this.pairingSecret
          )
        : null,
      pairingExpiresAt: this.pairingExpiresAt
    }
  }

  startIfEnabled(): void {
    if (this.isEnabled()) {
      this.start()
    }
  }

  setEnabled(enabled: boolean): CompanionBridgeStatus {
    this.db.setRawKv?.(COMPANION_ENABLED_KV, enabled ? '1' : '0')
    if (enabled) {
      this.start()
    } else {
      this.stop()
    }
    return this.getStatus()
  }

  generatePairingCode(): { link: string; expiresAt: number; urls: string[] } {
    if (!this.isEnabled()) {
      this.setEnabled(true)
    } else if (!this.server?.listening) {
      this.start()
    }
    // 256 random bits per attempt, single use, valid five minutes
    this.pairingSecret = randomBytes(32).toString('base64url')
    this.pairingExpiresAt = Date.now() + 5 * 60_000
    const urls = listReachableUrls(this.port)
    return {
      link: buildPairingLink(urls, this.pairingSecret),
      expiresAt: this.pairingExpiresAt,
      urls
    }
  }

  revokeTokens(): CompanionBridgeStatus {
    this.secrets.delete(COMPANION_DEVICES_SECRET_KEY)
    this.pairingSecret = null
    this.pairingExpiresAt = null
    return this.getStatus()
  }

  start(): void {
    if (this.server?.listening) return
    this.clearListenRetry()
    if (this.server) {
      try {
        this.server.close()
      } catch {
        // ignore
      }
      this.server = null
    }
    const srv = createServer((req, res) => {
      void this.handleRequest(req, res)
    })
    srv.on('error', (err: NodeJS.ErrnoException) => {
      console.error('[CompanionBridge] Server error:', err.message)
      if (this.server === srv) {
        this.server = null
      }
      try {
        srv.close()
      } catch {
        // ignore
      }
      if (err.code === 'EADDRINUSE' && this.isEnabled()) {
        this.scheduleListenRetry()
      }
    })
    srv.listen(this.port, '0.0.0.0', () => {
      this.listenRetryAttempt = 0
      this.clearListenRetry()
      console.log(`[CompanionBridge] Listening on port ${this.port}`)
    })
    this.server = srv
  }

  private scheduleListenRetry(): void {
    this.clearListenRetry()
    if (this.listenRetryAttempt >= LISTEN_RETRY_DELAYS_MS.length) {
      console.error(
        `[CompanionBridge] Port ${this.port} still in use after ${this.listenRetryAttempt} retries; giving up.`
      )
      return
    }
    const delayMs = LISTEN_RETRY_DELAYS_MS[this.listenRetryAttempt++]
    console.warn(
      `[CompanionBridge] Port ${this.port} in use (EADDRINUSE); retrying in ${Math.round(delayMs / 1000)}s (attempt ${this.listenRetryAttempt}/${LISTEN_RETRY_DELAYS_MS.length})`
    )
    this.listenRetryTimer = setTimeout(() => {
      this.listenRetryTimer = null
      if (!this.server?.listening && this.isEnabled()) {
        this.start()
      }
    }, delayMs)
    this.listenRetryTimer.unref?.()
  }

  private clearListenRetry(): void {
    if (this.listenRetryTimer) {
      clearTimeout(this.listenRetryTimer)
      this.listenRetryTimer = null
    }
  }

  stop(): void {
    this.clearListenRetry()
    this.listenRetryAttempt = 0
    if (this.server) {
      try {
        this.server.close()
      } catch {
        // ignore
      }
      this.server = null
    }
  }

  private loadDevices(): CompanionDevice[] {
    return JSON.parse(this.secrets.get(COMPANION_DEVICES_SECRET_KEY) || '[]') as CompanionDevice[]
  }

  private desktopId(): string {
    const existing = this.db.getRawKv?.(COMPANION_DESKTOP_ID_KV)
    if (existing) return existing
    const fresh = randomBytes(16).toString('base64url')
    this.db.setRawKv?.(COMPANION_DESKTOP_ID_KV, fresh)
    return fresh
  }

  // The accounts a paired phone is shown, and the only ones it may read, change or send from
  private isSharedAccount(accountId: string): boolean {
    const account = this.db.getAccount(accountId)
    return Boolean(account && !account.isDemo && account.isEnabled)
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The phone app is not a web page: it sends no Origin header and names this computer
    // directly. Anything else is a browser being used to reach this port.
    if (req.headers.origin || !isDirectBridgeHost(req.headers.host, hostname())) {
      sendJson(res, 403, { ok: false, error: 'This address only accepts the EveryBox phone app.' })
      return
    }
    if (req.method !== 'POST' || new URL(req.url || '/', 'http://127.0.0.1').pathname !== '/api/companion') {
      sendJson(res, 404, { ok: false, error: 'Not found' })
      return
    }

    const now = Date.now()
    const source = req.socket.remoteAddress || ''
    const failed = this.failures.get(source)
    if (failed && now - failed.since < 60_000 && failed.count >= MAX_FAILED_PER_MINUTE) {
      sendJson(res, 429, { ok: false, error: 'Too many attempts. Try again in a minute.' })
      return
    }
    for (const [nonce, seenAt] of this.seenNonces) {
      if (now - seenAt > 2 * COMPANION_CLOCK_SLACK_MS) this.seenNonces.delete(nonce)
    }

    // Every request is sealed: a pairing request under the secret shown in the QR code, every
    // other request under the key of the device id it names in the clear.
    const devices = this.loadDevices()
    const pairingSecret = this.pairingSecret && this.pairingExpiresAt && this.pairingExpiresAt >= now ? this.pairingSecret : null
    const request = openCompanionRequest(
      await readJsonBody(req).catch(() => null),
      (deviceId) => (deviceId === undefined ? pairingSecret : devices.find((d) => d.id === deviceId)?.key),
      now
    )
    if (!request || request.ts < this.startedAt || this.seenNonces.has(request.nonce)) {
      // One answer whether or not a pairing is active; a failure never cancels the pairing secret
      this.failures.set(source, failed && now - failed.since < 60_000 ? { count: failed.count + 1, since: failed.since } : { count: 1, since: now })
      sendJson(res, 401, { ok: false, error: 'This phone is not paired with this computer. Pair it again from Settings › Phone Sync.' })
      return
    }
    this.seenNonces.set(request.nonce, now)

    const reply = await (request.deviceId === undefined
      ? Promise.resolve(this.pair(request.path, request.body, devices, now))
      : this.route(request.path, request.body)
    ).catch((err: unknown) => ({
      status: 500,
      body: { ok: false, error: err instanceof Error ? err.message : String(err) }
    }))
    sendJson(res, 200, sealCompanionReply(request.secret, request.nonce, reply, (n) => randomBytes(n)))
  }

  private pair(path: string, body: Record<string, unknown>, devices: CompanionDevice[], now: number): CompanionReply {
    if (path !== '/pair') return { status: 404, body: { ok: false, error: 'Not found' } }
    // Single use
    this.pairingSecret = null
    this.pairingExpiresAt = null
    const phoneId = typeof body.phoneId === 'string' ? body.phoneId.slice(0, 64) : ''
    const device: CompanionDevice = {
      id: randomBytes(16).toString('base64url'),
      key: randomBytes(32).toString('base64url'),
      phoneId,
      pairedAt: now
    }
    this.secrets.set(
      COMPANION_DEVICES_SECRET_KEY,
      JSON.stringify([...devices.filter((d) => !phoneId || d.phoneId !== phoneId), device])
    )
    const accounts = this.db
      .listAccounts()
      .filter((acc) => !acc.isDemo && acc.isEnabled)
      .map((acc) => ({
        id: acc.id,
        provider: acc.provider,
        name: acc.name,
        email: acc.email,
        color: acc.color,
        icon: acc.icon,
        calendarEnabled: acc.calendarEnabled !== false
      }))
    return {
      status: 200,
      body: {
        ok: true,
        deviceId: device.id,
        deviceKey: device.key,
        desktopId: this.desktopId(),
        hostName: hostname(),
        accounts
      }
    }
  }

  // What an authenticated, paired phone may do
  private async route(path: string, body: Record<string, unknown>): Promise<CompanionReply> {
    if (path === '/accounts') {
      const accounts = this.db
        .listAccounts()
        .filter((acc) => !acc.isDemo && acc.isEnabled)
        .map((acc) => ({
          id: acc.id,
          provider: acc.provider,
          name: acc.name,
          email: acc.email,
          color: acc.color,
          icon: acc.icon,
          calendarEnabled: acc.calendarEnabled !== false
        }))
      return { status: 200, body: { ok: true, accounts } }
    }

    if (path === '/sync') {
      const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
      const limit = Math.min(SYNC_MAX_LIMIT, Math.max(10, Number(body.limit) || SYNC_DEFAULT_LIMIT))
      const includeCalendar = body.includeCalendar !== false
      const includeFolders = body.includeFolders !== false
      const clientMailSyncToken = typeof body.mailSyncToken === 'string' ? body.mailSyncToken : ''
      const clientCalendarFingerprint =
        typeof body.calendarFingerprint === 'string' ? body.calendarFingerprint : ''
      const knownIds = new Set<string>(
        Array.isArray(body.knownMessageIds)
          ? body.knownMessageIds.slice(0, 1000).filter((v): v is string => typeof v === 'string' && v.length > 0)
          : []
      )
      if (!accountId || !this.isSharedAccount(accountId)) {
        return { status: 400, body: { ok: false, error: 'Unknown account' } }
      }

      const inboxAll = this.db.listThreads({
        accountIds: [accountId],
        mailbox: 'inbox',
        limit: SYNC_INBOX_ID_LIMIT
      })
      const inboxThreadIds = inboxAll.map((t) => t.id)
      const inboxTruncated = inboxThreadIds.length >= SYNC_INBOX_ID_LIMIT

      const inboxThreads = inboxAll.slice(0, limit)
      const seenThreadIds = new Set<string>(inboxThreads.map((t) => t.id))
      const combinedThreads = [...inboxThreads]
      if (includeFolders) {
        for (const mailbox of EXTRA_SYNC_FOLDERS) {
          const folderThreads = this.db.listThreads({
            accountIds: [accountId],
            mailbox,
            limit: SYNC_EXTRA_FOLDER_LIMIT
          })
          for (const t of folderThreads) {
            if (seenThreadIds.has(t.id)) continue
            seenThreadIds.add(t.id)
            combinedThreads.push(t)
          }
        }
      }

      const now = Date.now()
      const mailSyncToken = createHash('sha256')
        .update(
          [
            includeFolders ? 'folders:1' : 'folders:0',
            `inbox:${inboxThreadIds.join(',')}`,
            ...combinedThreads.map(
              (t) =>
                `${t.id}|${t.folderRole}|${t.category}|${t.isRead ? 1 : 0}|${t.isStarred ? 1 : 0}|${t.messageCount}|${t.lastMessageAt}`
            )
          ].join('\n')
        )
        .digest('hex')
        .slice(0, 24)

      const mailUnchanged = Boolean(clientMailSyncToken && clientMailSyncToken === mailSyncToken)

      const events = includeCalendar
        ? this.db
            .listCalendarEvents(now - 7 * 86_400_000, now + 35 * 86_400_000, [accountId])
            .map((ev) => ({
              id: ev.id,
              calendarId: ev.calendarId,
              calendarName: ev.calendarName,
              remoteId: ev.remoteId,
              title: ev.title,
              description: ev.description || '',
              location: ev.location || '',
              startAt: ev.startAt,
              endAt: ev.endAt,
              allDay: ev.allDay,
              meetingUrl: ev.meetingUrl,
              attendees: ev.attendees || [],
              readOnly: Boolean(ev.readOnly)
            }))
        : []

      const calendarFingerprint = includeCalendar
        ? createHash('sha256')
            .update(
              [...events]
                .sort((a, b) => a.id.localeCompare(b.id))
                .map(
                  (ev) =>
                    `${ev.id}|${ev.calendarId}|${ev.title}|${ev.location}|${ev.description}|${ev.startAt}|${ev.endAt}|${ev.allDay ? 1 : 0}|${ev.meetingUrl || ''}|${ev.attendees.length}`
                )
                .join('\n')
            )
            .digest('hex')
            .slice(0, 24)
        : undefined

      const calendarUnchanged =
        !includeCalendar ||
        Boolean(clientCalendarFingerprint && calendarFingerprint && clientCalendarFingerprint === calendarFingerprint)

      const unchanged = mailUnchanged && calendarUnchanged

      if (unchanged) {
        return {
          status: 200,
          body: {
            ok: true,
            syncedAt: now,
            unchanged: true,
            mailSyncToken,
            inboxThreadIds,
            inboxTruncated,
            threads: [],
            calendarEvents: [],
            ...(calendarFingerprint ? { calendarFingerprint } : {}),
            calendarSynced: false
          }
        }
      }

      const hydratedThreads = mailUnchanged
        ? []
        : combinedThreads.map((t) => {
            const detail = this.db.getThreadDetail(t.id)
            const detailMessages = detail?.messages || []
            const threadUnsubUrl = t.unsubscribeUrl || detailMessages.find((m) => m.unsubscribeUrl)?.unsubscribeUrl
            const threadUnsubMailto = detailMessages.find((m) => m.unsubscribeMailto)?.unsubscribeMailto
            return {
              id: t.id,
              subject: t.subject,
              snippet: t.snippet,
              latestFrom: t.latestFrom,
              lastMessageAt: t.lastMessageAt,
              messageCount: t.messageCount,
              isRead: t.isRead,
              isStarred: t.isStarred,
              isReplied: detailMessages.some((m) => m.isSent),
              hasAttachments: t.hasAttachments,
              category: t.category,
              folderRole: t.folderRole,
              signInCode: t.signInCode,
              scamWarning: t.scamWarning,
              trackersBlocked: t.trackersBlocked ?? 0,
              listUnsubscribe: formatListUnsubscribe(threadUnsubUrl, threadUnsubMailto),
              messages: detailMessages.map((m) => {
                const msgHeaderId = m.messageIdHeader || m.id
                const bodyOmitted = knownIds.size > 0 && (knownIds.has(m.id) || knownIds.has(msgHeaderId))
                return {
                  id: m.id,
                  remoteId: m.remoteId,
                  messageId: m.messageIdHeader || undefined,
                  messageIdHeader: msgHeaderId,
                  fromName: m.from?.name || m.from?.email || 'Unknown',
                  fromEmail: m.from?.email || '',
                  to: normalizeAddrList(m.to),
                  cc: normalizeAddrList(m.cc),
                  bcc: normalizeAddrList(m.bcc),
                  subject: m.subject,
                  snippet: m.snippet,
                  bodyText: bodyOmitted ? '' : m.bodyText || '',
                  bodyHtml: bodyOmitted ? '' : m.bodyHtml || '',
                  bodyOmitted,
                  sentAt: m.date,
                  folderRole: m.folderRole || t.folderRole,
                  isRead: m.isRead,
                  isStarred: m.isStarred,
                  isSelf: m.isSent,
                  listUnsubscribe: formatListUnsubscribe(m.unsubscribeUrl, m.unsubscribeMailto),
                  attachments: (m.attachments || []).map((a) => ({
                    id: a.id,
                    remoteAttachmentId: a.remoteAttachmentId,
                    filename: a.filename,
                    mimeType: a.mimeType || 'application/octet-stream',
                    contentType: a.mimeType || 'application/octet-stream',
                    size: a.size || 0
                  }))
                }
              })
            }
          })

      return {
        status: 200,
        body: {
          ok: true,
          syncedAt: now,
          unchanged: false,
          mailSyncToken,
          inboxThreadIds,
          inboxTruncated,
          threads: hydratedThreads,
          calendarEvents: events,
          ...(calendarFingerprint ? { calendarFingerprint } : {}),
          calendarSynced: includeCalendar
        }
      }
    }

    if (path === '/calendar/create') {
      const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
      if (!accountId || !this.isSharedAccount(accountId)) {
        return { status: 400, body: { ok: false, error: 'Unknown account' } }
      }
      const title = typeof body.title === 'string' ? body.title.trim().slice(0, 500) : ''
      if (!title) {
        return { status: 400, body: { ok: false, error: 'Event title is required' } }
      }
      const startAt = body.startAt
      const endAt = body.endAt
      if (
        typeof startAt !== 'number' ||
        !Number.isFinite(startAt) ||
        typeof endAt !== 'number' ||
        !Number.isFinite(endAt) ||
        endAt < startAt
      ) {
        return { status: 400, body: { ok: false, error: 'Invalid start or end time' } }
      }
      if (body.description !== undefined && body.description !== null && typeof body.description !== 'string') {
        return { status: 400, body: { ok: false, error: 'Invalid event description' } }
      }
      if (body.location !== undefined && body.location !== null && typeof body.location !== 'string') {
        return { status: 400, body: { ok: false, error: 'Invalid event location' } }
      }
      if (body.calendarId !== undefined && body.calendarId !== null && typeof body.calendarId !== 'string') {
        return { status: 400, body: { ok: false, error: 'Invalid calendarId' } }
      }
      if (
        body.attendees !== undefined &&
        body.attendees !== null &&
        (!Array.isArray(body.attendees) || !body.attendees.every((a) => typeof a === 'string'))
      ) {
        return { status: 400, body: { ok: false, error: 'Invalid attendees list' } }
      }

      const payload: CreateCalendarEventPayload = {
        accountId,
        calendarId: typeof body.calendarId === 'string' && body.calendarId.trim() ? body.calendarId.trim() : undefined,
        title,
        description: typeof body.description === 'string' ? body.description : undefined,
        location: typeof body.location === 'string' ? body.location : undefined,
        startAt,
        endAt,
        allDay: Boolean(body.allDay),
        attendees: Array.isArray(body.attendees) ? (body.attendees as string[]) : undefined
      }

      let result: { ok: boolean; id?: string; error?: string }
      if (this.calendarManager) {
        result = await this.calendarManager.createEvent(payload)
      } else {
        const account = this.db.getAccount(accountId)
        if (!account) return { status: 400, body: { ok: false, error: 'Unknown account' } }
        const id = `${account.id}|local|primary|${Date.now()}-${randomBytes(4).toString('hex')}`
        const { description, descriptionHtml } = normalizeEventDescription(payload.description || '')
        const meetingUrl = extractMeetingUrl(`${payload.location || ''}\n${description}`, descriptionHtml)
        this.db.upsertCalendarEvent({
          id,
          accountId: account.id,
          calendarId: payload.calendarId || 'primary',
          calendarName: account.name,
          remoteId: id,
          title: payload.title,
          description,
          descriptionHtml,
          location: payload.location || '',
          meetingUrl,
          organizer: { name: account.name || undefined, email: account.email },
          startAt: payload.startAt,
          endAt: payload.endAt,
          allDay: payload.allDay,
          attendees: (payload.attendees || []).map((email) => ({ email })),
          status: 'confirmed',
          source: 'local',
          readOnly: false
        })
        result = { ok: true, id }
      }

      if (result.ok) {
        this.broadcastDataUpdated()
      }
      return { status: result.ok ? 200 : 500, body: { ...result } }
    }

    if (path === '/calendar/delete') {
      const eventId = typeof body.eventId === 'string' ? body.eventId.trim() : ''
      if (!eventId) {
        return { status: 400, body: { ok: false, error: 'Missing eventId' } }
      }
      if (body.accountId !== undefined && body.accountId !== null && typeof body.accountId !== 'string') {
        return { status: 400, body: { ok: false, error: 'Invalid accountId' } }
      }
      const requestedAccountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
      const ev = this.db.getCalendarEventById(eventId)
      if (!ev) {
        return { status: 404, body: { ok: false, error: 'Event not found' } }
      }
      if (requestedAccountId && ev.accountId !== requestedAccountId) {
        return { status: 403, body: { ok: false, error: 'Event does not belong to this account' } }
      }
      if (!this.isSharedAccount(ev.accountId)) {
        return { status: 400, body: { ok: false, error: 'Unknown account' } }
      }
      if (ev.readOnly) {
        return { status: 403, body: { ok: false, error: 'Read-only calendar events cannot be deleted' } }
      }

      let result: { ok: boolean; error?: string }
      if (this.calendarManager) {
        result = await this.calendarManager.deleteEvent(eventId)
      } else {
        this.db.deleteCalendarEvent(eventId)
        result = { ok: true }
      }

      if (result.ok) {
        this.broadcastDataUpdated()
      }
      return { status: result.ok ? 200 : 500, body: { ...result } }
    }

    if (path === '/mutate') {
      const rawAction = typeof body.action === 'string' ? body.action : ''
      const action = ALLOWED_MUTATE_ACTIONS.has(rawAction)
        ? (rawAction as 'read' | 'unread' | 'star' | 'unstar' | 'archive' | 'unarchive' | 'trash' | 'delete')
        : undefined
      const thread = typeof body.threadId === 'string' ? this.db.getThreadDetail(body.threadId) : null
      if (!thread || !action || !this.isSharedAccount(thread.accountId)) {
        return { status: 400, body: { ok: false, error: 'Unknown thread or action' } }
      }
      // Mail can only be deleted for good from Trash, as on the desktop
      if (action === 'delete' && thread.folderRole !== 'trash') {
        return { status: 400, body: { ok: false, error: 'Move the conversation to Trash first.' } }
      }
      const tid = thread.id
      if (action === 'read' || action === 'unread') {
        this.db.setThreadRead([tid], action === 'read')
        void this.syncManager.syncThreadMutationToRemote([tid], action)
      } else if (action === 'star' || action === 'unstar') {
        this.db.setThreadStarred([tid], action === 'star')
        void this.syncManager.syncThreadMutationToRemote([tid], action)
      } else if (action === 'archive' || action === 'unarchive' || action === 'trash') {
        const role: Folder['role'] =
          action === 'archive' ? 'archive' : action === 'trash' ? 'trash' : 'inbox'
        const targetFolderName = action === 'unarchive' ? 'Inbox' : undefined
        const detail = this.db.getThreadDetail(tid)
        const snapshots = detail
          ? [
              {
                threadId: detail.id,
                accountId: detail.accountId,
                folderRole: detail.folderRole,
                folderName: detail.folderName,
                messageRemoteIds: detail.messages.map((m) => m.remoteId),
                messageFolders: detail.messages.map((m) => ({
                  id: m.id,
                  remoteId: m.remoteId,
                  messageIdHeader: m.messageIdHeader,
                  folderRole: m.folderRole,
                  folderName: m.folderName
                }))
              }
            ]
          : []
        this.db.moveThreads([tid], role, targetFolderName)
        void this.syncManager.syncThreadMutationToRemote([tid], 'move', role, snapshots, targetFolderName)
      } else if (action === 'delete') {
        const detail = this.db.getThreadDetail(tid)
        const snapshots = detail
          ? [
              {
                threadId: detail.id,
                accountId: detail.accountId,
                folderRole: detail.folderRole,
                messageRemoteIds: detail.messages.map((m) => m.remoteId),
                messageFolders: detail.messages.map((m) => ({
                  id: m.id,
                  remoteId: m.remoteId,
                  messageIdHeader: m.messageIdHeader,
                  folderRole: m.folderRole,
                  folderName: m.folderName
                }))
              }
            ]
          : []
        this.db.deleteThreadsPermanently([tid])
        void this.syncManager.syncThreadMutationToRemote([tid], 'delete', undefined, snapshots)
      }
      this.broadcastDataUpdated()
      return { status: 200, body: { ok: true } }
    }

    if (path === '/attachment') {
      const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
      const threadId = typeof body.threadId === 'string' ? body.threadId.trim() : ''
      const messageId = typeof body.messageId === 'string' ? body.messageId.trim() : ''
      const attachmentId = typeof body.attachmentId === 'string' ? body.attachmentId.trim() : ''
      const remoteAttachmentId =
        typeof body.remoteAttachmentId === 'string' ? body.remoteAttachmentId.trim() : ''
      const filename = typeof body.filename === 'string' ? body.filename.trim() : ''

      if (!accountId || !this.isSharedAccount(accountId)) {
        return { status: 400, body: { ok: false, error: 'Unknown account' } }
      }
      const account = this.db.getAccount(accountId)
      if (!account) {
        return { status: 400, body: { ok: false, error: 'Unknown account' } }
      }
      if (!threadId) {
        return { status: 400, body: { ok: false, error: 'Missing threadId' } }
      }
      const detail = this.db.getThreadDetail(threadId, { includeDuplicates: true })
      if (!detail || detail.accountId !== accountId) {
        return { status: 404, body: { ok: false, error: 'Thread not found' } }
      }

      const msg =
        (messageId
          ? detail.messages.find((m) => m.id === messageId || m.remoteId === messageId)
          : undefined) ||
        detail.messages.find((m) =>
          (m.attachments || []).some(
            (a) =>
              (attachmentId && a.id === attachmentId) ||
              (remoteAttachmentId && a.remoteAttachmentId === remoteAttachmentId) ||
              (filename && a.filename === filename)
          )
        )
      if (!msg) {
        return { status: 404, body: { ok: false, error: 'Message not found' } }
      }

      const att = (msg.attachments || []).find(
        (a) =>
          (attachmentId && a.id === attachmentId) ||
          (remoteAttachmentId && a.remoteAttachmentId === remoteAttachmentId) ||
          (filename && a.filename === filename)
      )
      if (!att) {
        return { status: 404, body: { ok: false, error: 'Attachment not found' } }
      }

      const safeName = sanitizeAttachmentFilename(att.filename)
      const cacheKey = attachmentCacheKey({
        accountId: account.id,
        remoteMessageId: msg.remoteId,
        remoteAttachmentId: att.remoteAttachmentId || att.id,
        folderRole: msg.folderRole,
        folderName: msg.folderName,
        filename: safeName
      })
      // The folder is a hex digest and the sanitized name has no separators, so neither leaves the cache
      const cacheDest = join(ATTACHMENT_CACHE_DIR, cacheKey, safeName) // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal

      let buf: Buffer | null = null
      const cachedOk = await stat(cacheDest).then(
        (info) => info.size > 0,
        () => false
      )
      if (cachedOk) {
        buf = await readFile(cacheDest)
      } else {
        await mkdir(dirname(cacheDest), { recursive: true })
        if (account.provider === 'gmail' && msg.remoteId && (att.remoteAttachmentId || remoteAttachmentId)) {
          const settings = this.db.getSettings()
          const auth = getAuthorizedGoogleClient(
            account.id,
            settings.googleOAuthClientId || '',
            getGoogleOAuthClientSecret(settings, this.secrets),
            this.secrets
          )
          if (!auth) {
            return { status: 500, body: { ok: false, error: 'Gmail authorization missing on desktop.' } }
          }
          buf = await fetchGmailAttachment(auth, msg.remoteId, att.remoteAttachmentId || remoteAttachmentId)
          if (buf.length > 0) await writeFile(cacheDest, buf)
        } else if (account.provider === 'imap' && msg.remoteId) {
          const uid = Number(msg.remoteId)
          buf = await fetchImapAttachment(account, this.secrets, {
            uid,
            folderRole: msg.folderRole || 'inbox',
            folderName: msg.folderName,
            filename: att.filename
          })
          if (buf && buf.length > 0) await writeFile(cacheDest, buf)
        } else if (account.provider === 'outlook-local' && msg.remoteId) {
          const res = await saveOutlookComAttachment(msg.remoteId, att.filename, cacheDest)
          if (!res.ok) {
            return { status: 500, body: { ok: false, error: res.error || 'Could not export attachment from Outlook.' } }
          }
          buf = await readFile(cacheDest)
        } else {
          return { status: 400, body: { ok: false, error: 'Attachment could not be resolved for this account.' } }
        }
      }

      if (!buf || buf.length === 0) {
        return { status: 404, body: { ok: false, error: 'Attachment content is empty.' } }
      }
      if (buf.length > MAX_COMPANION_ATTACHMENT_BYTES) {
        return { status: 413, body: { ok: false, error: 'Attachment exceeds 25 MB companion transfer limit.' } }
      }

      return {
        status: 200,
        body: {
          ok: true,
          filename: att.filename,
          mimeType: att.mimeType || 'application/octet-stream',
          size: buf.length,
          contentBase64: buf.toString('base64')
        }
      }
    }

    if (path === '/send') {
      // Checked like a message from the desktop window: every field must be plain text.
      // Companion attachments carry base64 bytes and are validated and staged into a temp dir below.
      const rawAttachments = Array.isArray(body.attachments) ? body.attachments : []
      const sent = parseSendEmailPayload({ ...body, attachments: undefined })
      if (sent.to.length === 0 || !this.isSharedAccount(sent.accountId)) {
        return { status: 400, body: { ok: false, error: 'Missing recipients or unknown account' } }
      }
      if (body.inReplyTo !== undefined && body.inReplyTo !== null && typeof body.inReplyTo !== 'string') {
        throw new TypeError('inReplyTo must be text.')
      }
      if (body.references !== undefined && body.references !== null && typeof body.references !== 'string') {
        throw new TypeError('references must be text.')
      }
      const inReplyTo = cleanHeaderValue(body.inReplyTo)
      const references = cleanHeaderValue(body.references)
      const replyToMessageId = cleanHeaderValue(sent.replyToMessageId) || inReplyTo
      const threadId =
        sent.threadId && this.db.getThreadDetail(sent.threadId)?.accountId === sent.accountId
          ? sent.threadId
          : undefined

      let tempDir: string | null = null
      const stagedAttachments: ComposerAttachment[] = []
      try {
        if (rawAttachments.length > 0) {
          tempDir = join(tmpdir(), 'everybox-companion-send', randomUUID())
          await mkdir(tempDir, { recursive: true })
          let totalBytes = 0
          for (let i = 0; i < rawAttachments.length; i++) {
            const item = rawAttachments[i]
            if (typeof item !== 'object' || item === null) {
              return { status: 400, body: { ok: false, error: 'Invalid attachment payload.' } }
            }
            const rec = item as Record<string, unknown>
            const contentBase64 = typeof rec.contentBase64 === 'string' ? rec.contentBase64.trim() : ''
            if (!contentBase64) {
              return { status: 400, body: { ok: false, error: 'Attachment is missing file bytes.' } }
            }
            const buf = Buffer.from(contentBase64, 'base64')
            totalBytes += buf.length
            if (totalBytes > MAX_COMPANION_ATTACHMENT_BYTES) {
              return { status: 400, body: { ok: false, error: 'Attachments exceed 25 MB limit.' } }
            }
            const safeName = sanitizeAttachmentFilename(typeof rec.filename === 'string' ? rec.filename : 'attachment')
            const mimeType =
              typeof rec.mimeType === 'string' && rec.mimeType.trim()
                ? rec.mimeType.trim()
                : 'application/octet-stream'
            const fileDir = join(tempDir, String(i))
            await mkdir(fileDir, { recursive: true })
            const filePath = join(fileDir, safeName)
            await writeFile(filePath, buf)
            stagedAttachments.push({
              id: `companion-att-${i}`,
              filename: safeName,
              mimeType,
              size: buf.length,
              localPath: filePath
            })
          }
        }

        const escapedText = sent.bodyText.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        const payload: SendEmailPayload & { inReplyTo?: string; references?: string } = {
          accountId: sent.accountId,
          to: sent.to,
          cc: sent.cc || [],
          bcc: sent.bcc || [],
          subject: sent.subject || '(No subject)',
          bodyHtml: `<p>${escapedText.replace(/\n/g, '<br/>')}</p>`,
          bodyText: sent.bodyText,
          ...(stagedAttachments.length > 0 ? { attachments: stagedAttachments } : {}),
          ...(replyToMessageId ? { replyToMessageId } : {}),
          ...(inReplyTo ? { inReplyTo } : {}),
          ...(references ? { references } : {}),
          ...(threadId ? { threadId } : {})
        }
        const result = await this.syncManager.sendEmail(payload)
        this.broadcastDataUpdated()
        return { status: result.ok ? 200 : 500, body: { ...result } }
      } finally {
        if (tempDir) {
          await rm(tempDir, { recursive: true, force: true }).catch(() => {})
        }
      }
    }

    return { status: 404, body: { ok: false, error: 'Not found' } }
  }
}
