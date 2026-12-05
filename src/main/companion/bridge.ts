import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import { networkInterfaces, hostname } from 'os'
import { createHash, randomBytes } from 'crypto'
import type { GlassmailDB } from '../db/database'
import type { SecretStore } from '../security/secrets'
import type { SyncManager } from '../mail/sync-manager'
import type { Folder } from '../../shared/types'
import { parseSendEmailPayload } from '../security/ipc-input'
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
const MAX_BODY_BYTES = 1_048_576 // 1 MiB
// Requests that do not open (wrong key, replayed, garbage) allowed per source address per minute.
// Failures never cancel the active pairing secret, so a stranger cannot stop a phone pairing.
const MAX_FAILED_PER_MINUTE = 10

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
  // Shown only inside the pairing QR code / link; never sent over the network
  private pairingSecret: string | null = null
  private pairingExpiresAt: number | null = null
  // Nonces of requests already answered, with their arrival time, so a recording cannot be replayed
  private seenNonces = new Map<string, number>()
  private failures = new Map<string, { count: number; since: number }>()
  // Nonces are remembered in memory only, so a request sealed before this bridge started (before an
  // app restart) is refused outright: the phone's next request carries a fresh timestamp
  private readonly startedAt = Date.now()

  constructor(
    private db: GlassmailDB,
    private secrets: SecretStore,
    private syncManager: SyncManager,
    private broadcastDataUpdated: () => void
  ) {}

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
    const srv = createServer((req, res) => {
      void this.handleRequest(req, res)
    })
    srv.on('error', (err) => {
      console.error('[CompanionBridge] Server error:', err.message)
    })
    srv.listen(this.port, '0.0.0.0', () => {
      console.log(`[CompanionBridge] Listening on port ${this.port}`)
    })
    this.server = srv
  }

  stop(): void {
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
      const limit = Math.min(80, Math.max(10, Number(body.limit) || 40))
      const includeCalendar = body.includeCalendar !== false
      const clientMailSyncToken = typeof body.mailSyncToken === 'string' ? body.mailSyncToken : ''
      const knownIds = new Set<string>(
        Array.isArray(body.knownMessageIds)
          ? body.knownMessageIds.slice(0, 1000).filter((v): v is string => typeof v === 'string' && v.length > 0)
          : []
      )
      if (!accountId || !this.isSharedAccount(accountId)) {
        return { status: 400, body: { ok: false, error: 'Unknown account' } }
      }
      const threads = this.db.listThreads({
        accountIds: [accountId],
        mailbox: 'inbox',
        limit
      })
      const now = Date.now()
      const inboxThreadIds = threads.map((t) => t.id)
      const mailSyncToken = createHash('sha256')
        .update(
          threads
            .map(
              (t) =>
                `${t.id}|${t.folderRole}|${t.isRead ? 1 : 0}|${t.isStarred ? 1 : 0}|${t.messageCount}|${t.lastMessageAt}`
            )
            .join('\n')
        )
        .digest('hex')
        .slice(0, 24)

      if (clientMailSyncToken && clientMailSyncToken === mailSyncToken && !includeCalendar) {
        return {
          status: 200,
          body: {
            ok: true,
            syncedAt: now,
            unchanged: true,
            mailSyncToken,
            inboxThreadIds,
            threads: [],
            calendarEvents: []
          }
        }
      }

      const mailUnchanged = Boolean(clientMailSyncToken && clientMailSyncToken === mailSyncToken)
      const hydratedThreads = mailUnchanged
        ? []
        : threads.map((t) => {
            const detail = this.db.getThreadDetail(t.id)
            return {
              id: t.id,
              subject: t.subject,
              snippet: t.snippet,
              latestFrom: t.latestFrom,
              lastMessageAt: t.lastMessageAt,
              messageCount: t.messageCount,
              isRead: t.isRead,
              isStarred: t.isStarred,
              isReplied: (detail?.messages || []).some((m) => m.isSent),
              hasAttachments: t.hasAttachments,
              category: t.category,
              folderRole: t.folderRole,
              signInCode: t.signInCode,
              messages: (detail?.messages || []).map((m) => {
                const msgHeaderId = m.messageIdHeader || m.id
                const bodyOmitted = knownIds.size > 0 && (knownIds.has(m.id) || knownIds.has(msgHeaderId))
                return {
                  id: m.id,
                  remoteId: m.remoteId,
                  messageIdHeader: msgHeaderId,
                  fromName: m.from?.name || m.from?.email || 'Unknown',
                  fromEmail: m.from?.email || '',
                  to: m.to || [],
                  subject: m.subject,
                  snippet: m.snippet,
                  bodyText: bodyOmitted ? '' : m.bodyText || '',
                  bodyHtml: bodyOmitted ? '' : m.bodyHtml || '',
                  bodyOmitted,
                  sentAt: m.date,
                  isRead: m.isRead,
                  isStarred: m.isStarred,
                  isSelf: m.isSent,
                  attachments: (m.attachments || []).map((a) => ({
                    filename: a.filename,
                    contentType: a.mimeType || 'application/octet-stream',
                    size: a.size || 0
                  }))
                }
              })
            }
          })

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
              attendees: ev.attendees || []
            }))
        : []

      return {
        status: 200,
        body: {
          ok: true,
          syncedAt: now,
          unchanged: mailUnchanged && events.length === 0,
          mailSyncToken,
          inboxThreadIds,
          threads: hydratedThreads,
          calendarEvents: events
        }
      }
    }

    if (path === '/mutate') {
      const action = body.action as 'read' | 'unread' | 'star' | 'unstar' | 'archive' | 'trash' | 'delete' | undefined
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
      } else if (action === 'archive' || action === 'trash') {
        const role: Folder['role'] = action === 'archive' ? 'archive' : 'trash'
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
        this.db.moveThreads([tid], role)
        void this.syncManager.syncThreadMutationToRemote([tid], 'move', role, snapshots)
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

    if (path === '/send') {
      // Checked like a message from the desktop window: every field must be plain text
      const sent = parseSendEmailPayload(body)
      if (sent.to.length === 0 || !this.isSharedAccount(sent.accountId)) {
        return { status: 400, body: { ok: false, error: 'Missing recipients or unknown account' } }
      }
      const escapedText = sent.bodyText.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      const payload = {
        accountId: sent.accountId,
        to: sent.to,
        cc: sent.cc || [],
        bcc: sent.bcc || [],
        subject: sent.subject || '(No subject)',
        bodyHtml: `<p>${escapedText.replace(/\n/g, '<br/>')}</p>`,
        bodyText: sent.bodyText
      }
      const result = await this.syncManager.sendEmail(payload)
      this.broadcastDataUpdated()
      return { status: result.ok ? 200 : 500, body: { ...result } }
    }

    return { status: 404, body: { ok: false, error: 'Not found' } }
  }
}
