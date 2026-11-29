import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import { networkInterfaces, hostname } from 'os'
import { randomBytes, randomInt, timingSafeEqual } from 'crypto'
import type { GlassmailDB } from '../db/database'
import type { SecretStore } from '../security/secrets'
import type { SyncManager } from '../mail/sync-manager'
import type { Folder } from '../../shared/types'
import { parseSendEmailPayload } from '../security/ipc-input'

export const COMPANION_DEFAULT_PORT = 47832
const COMPANION_TOKEN_SECRET_KEY = 'companion:bearer_token'
const COMPANION_ENABLED_KV = 'companion_bridge_enabled'
const MAX_BODY_BYTES = 1_048_576 // 1 MiB
// Wrong guesses allowed before a pairing code stops working. Without a limit a device on the
// same network could try all the six-digit codes inside the five-minute window.
const MAX_PAIRING_ATTEMPTS = 5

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
  pairingCode: string | null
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

function readJsonBody<T>(req: IncomingMessage): Promise<T> {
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
        resolve((raw ? JSON.parse(raw) : {}) as T)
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
  private pairingCode: string | null = null
  private pairingExpiresAt: number | null = null
  private pairingAttemptsLeft = 0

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
      this.pairingCode = null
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
      hasPairedToken: Boolean(this.secrets.get(COMPANION_TOKEN_SECRET_KEY)),
      pairingCode: this.pairingCode,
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

  generatePairingCode(): { code: string; expiresAt: number; urls: string[] } {
    if (!this.isEnabled()) {
      this.setEnabled(true)
    } else if (!this.server?.listening) {
      this.start()
    }
    const raw = String(randomInt(100_000, 999_999))
    this.pairingCode = raw
    this.pairingExpiresAt = Date.now() + 5 * 60_000
    this.pairingAttemptsLeft = MAX_PAIRING_ATTEMPTS
    return {
      code: raw,
      expiresAt: this.pairingExpiresAt,
      urls: listReachableUrls(this.port)
    }
  }

  revokeTokens(): CompanionBridgeStatus {
    this.secrets.delete(COMPANION_TOKEN_SECRET_KEY)
    this.pairingCode = null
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

  private getOrCreateToken(): string {
    const existing = this.secrets.get(COMPANION_TOKEN_SECRET_KEY)
    if (existing) return existing
    const fresh = randomBytes(32).toString('base64url')
    this.secrets.set(COMPANION_TOKEN_SECRET_KEY, fresh)
    return fresh
  }

  // The accounts a paired phone is shown, and the only ones it may read, change or send from
  private isSharedAccount(accountId: string): boolean {
    const account = this.db.getAccount(accountId)
    return Boolean(account && !account.isDemo && account.isEnabled)
  }

  private isAuthorized(req: IncomingMessage): boolean {
    const stored = this.secrets.get(COMPANION_TOKEN_SECRET_KEY)
    if (!stored) return false
    const header = req.headers.authorization || ''
    if (!header.startsWith('Bearer ')) return false
    const provided = header.slice('Bearer '.length).trim()
    const a = Buffer.from(provided, 'utf-8')
    const b = Buffer.from(stored, 'utf-8')
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      // The phone app is not a web page: it sends no Origin header and names this computer
      // directly. Anything else is a browser being used to reach this port.
      if (req.headers.origin || !isDirectBridgeHost(req.headers.host, hostname())) {
        sendJson(res, 403, { ok: false, error: 'This address only accepts the EveryBox phone app.' })
        return
      }
      const url = new URL(req.url || '/', `http://127.0.0.1:${this.port}`)
      const path = url.pathname

      if (req.method === 'GET' && path === '/api/companion/health') {
        sendJson(res, 200, { ok: true, app: 'EveryBox Desktop', hostName: hostname() })
        return
      }

      if (req.method === 'POST' && path === '/api/companion/pair') {
        const body = await readJsonBody<{ code?: unknown }>(req)
        const submitted = (typeof body.code === 'string' ? body.code : '').replace(/\s+/g, '')
        const now = Date.now()
        if (
          !this.pairingCode ||
          !this.pairingExpiresAt ||
          this.pairingExpiresAt < now ||
          submitted.length !== 6
        ) {
          sendJson(res, 401, { ok: false, error: 'Invalid or expired pairing code.' })
          return
        }
        const a = Buffer.from(submitted, 'utf-8')
        const b = Buffer.from(this.pairingCode, 'utf-8')
        if (a.length !== b.length || !timingSafeEqual(a, b)) {
          this.pairingAttemptsLeft -= 1
          if (this.pairingAttemptsLeft <= 0) {
            this.pairingCode = null
            this.pairingExpiresAt = null
          }
          sendJson(res, 401, { ok: false, error: 'Incorrect pairing code.' })
          return
        }
        // Consume single-use code
        this.pairingCode = null
        this.pairingExpiresAt = null
        const token = this.getOrCreateToken()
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
        sendJson(res, 200, {
          ok: true,
          token,
          hostName: hostname(),
          accounts
        })
        return
      }

      // All remaining routes require Bearer token authentication
      if (!this.isAuthorized(req)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized companion token.' })
        return
      }

      if (req.method === 'GET' && path === '/api/companion/accounts') {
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
        sendJson(res, 200, { ok: true, accounts })
        return
      }

      if (req.method === 'GET' && path === '/api/companion/sync') {
        const accountId = url.searchParams.get('accountId')?.trim()
        const limit = Math.min(80, Math.max(10, Number(url.searchParams.get('limit')) || 40))
        if (!accountId || !this.isSharedAccount(accountId)) {
          sendJson(res, 400, { ok: false, error: 'Unknown account' })
          return
        }

        const threads = this.db.listThreads({
          accountIds: [accountId],
          mailbox: 'inbox',
          limit
        })

        const hydratedThreads = threads.map((t) => {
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
            messages: (detail?.messages || []).map((m) => ({
              id: m.id,
              remoteId: m.remoteId,
              messageIdHeader: m.messageIdHeader || m.id,
              fromName: m.from?.name || m.from?.email || 'Unknown',
              fromEmail: m.from?.email || '',
              to: m.to || [],
              subject: m.subject,
              snippet: m.snippet,
              bodyText: m.bodyText || '',
              bodyHtml: m.bodyHtml || '',
              sentAt: m.date,
              isRead: m.isRead,
              isStarred: m.isStarred,
              isSelf: m.isSent,
              attachments: (m.attachments || []).map((a) => ({
                filename: a.filename,
                contentType: a.mimeType || 'application/octet-stream',
                size: a.size || 0
              }))
            }))
          }
        })

        const now = Date.now()
        const events = this.db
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

        sendJson(res, 200, {
          ok: true,
          syncedAt: now,
          threads: hydratedThreads,
          calendarEvents: events
        })
        return
      }

      if (req.method === 'POST' && path === '/api/companion/mutate') {
        const body = await readJsonBody<{
          threadId?: string
          action?: 'read' | 'unread' | 'star' | 'unstar' | 'archive' | 'trash' | 'delete'
        }>(req)
        const thread = typeof body.threadId === 'string' ? this.db.getThreadDetail(body.threadId) : null
        if (!thread || !body.action || !this.isSharedAccount(thread.accountId)) {
          sendJson(res, 400, { ok: false, error: 'Unknown thread or action' })
          return
        }
        // Mail can only be deleted for good from Trash, as on the desktop
        if (body.action === 'delete' && thread.folderRole !== 'trash') {
          sendJson(res, 400, { ok: false, error: 'Move the conversation to Trash first.' })
          return
        }
        const tid = thread.id
        if (body.action === 'read' || body.action === 'unread') {
          this.db.setThreadRead([tid], body.action === 'read')
          void this.syncManager.syncThreadMutationToRemote([tid], body.action)
        } else if (body.action === 'star' || body.action === 'unstar') {
          this.db.setThreadStarred([tid], body.action === 'star')
          void this.syncManager.syncThreadMutationToRemote([tid], body.action)
        } else if (body.action === 'archive' || body.action === 'trash') {
          const role: Folder['role'] = body.action === 'archive' ? 'archive' : 'trash'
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
        } else if (body.action === 'delete') {
          const detail = this.db.getThreadDetail(tid)
          const snapshots = detail
            ? [
                {
                  threadId: detail.id,
                  accountId: detail.accountId,
                  folderRole: detail.folderRole,
                  messageRemoteIds: detail.messages.map((m) => m.remoteId),
                  messageFolders: detail.messages.map((m) => ({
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
        sendJson(res, 200, { ok: true })
        return
      }

      if (req.method === 'POST' && path === '/api/companion/send') {
        // Checked like a message from the desktop window: every field must be plain text
        const sent = parseSendEmailPayload(await readJsonBody<Record<string, unknown>>(req))
        if (sent.to.length === 0 || !this.isSharedAccount(sent.accountId)) {
          sendJson(res, 400, { ok: false, error: 'Missing recipients or unknown account' })
          return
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
        sendJson(res, result.ok ? 200 : 500, result)
        return
      }

      sendJson(res, 404, { ok: false, error: 'Not found' })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      sendJson(res, 500, { ok: false, error: msg })
    }
  }
}
