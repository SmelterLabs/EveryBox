import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import { networkInterfaces, hostname } from 'os'
import { createHash, randomBytes } from 'crypto'
import type { GlassmailDB } from '../db/database'
import type { SecretStore } from '../security/secrets'
import type { SyncManager } from '../mail/sync-manager'
import type { CalendarManager } from '../calendar/calendar-manager'
import type { CreateCalendarEventPayload, Folder, SendEmailPayload } from '../../shared/types'
import { extractMeetingUrl, normalizeEventDescription } from '../calendar/calendar-utils'
import { parseSendEmailPayload } from '../security/ipc-input'
import {
  COMPANION_CLOCK_SLACK_MS,
  COMPANION_MAX_KNOWN_MESSAGE_HASHES,
  COMPANION_MAX_KNOWN_MESSAGE_IDS,
  buildPairingLink,
  hashCompanionMessageId,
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
// Persistent outbox for in-flight /mutate handoffs so a desktop crash mid-mutation replays on restart
const COMPANION_MUTATION_OUTBOX_KV = 'companion_mutation_outbox'
// Non-secret per-device lastSeenAt timestamps persisted in kv_settings (avoids DPAPI re-encryption on bursts)
const COMPANION_DEVICE_LAST_SEEN_KV = 'companion_device_last_seen'
const MAX_BODY_BYTES = 1_048_576 // 1 MiB
// Requests that do not open (wrong key, replayed, garbage) allowed per source address per minute.
// Failures never cancel the active pairing secret, so a stranger cannot stop a phone pairing.
const MAX_FAILED_PER_MINUTE = 10
const SYNC_DEFAULT_LIMIT = 120
const SYNC_MAX_LIMIT = 250
const SYNC_INBOX_ID_LIMIT = 500
const SYNC_EXTRA_FOLDER_LIMIT = 40
const SYNC_HYDRATE_BATCH_SIZE = 16
const DEVICE_LAST_SEEN_PERSIST_INTERVAL_MS = 60_000
const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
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
  deviceName?: string
  pairedAt: number
  lastSeenAt?: number
}

export interface CompanionPairedDeviceSummary {
  id: string
  deviceName: string
  pairedAt: number
  lastSeenAt: number | null
}

interface PendingCompanionMutation {
  id: string
  threadId: string
  action: 'read' | 'unread' | 'star' | 'unstar' | 'move' | 'delete'
  targetRole?: Folder['role']
  targetFolderName?: string
  snapshots?: Array<{
    threadId: string
    accountId: string
    folderRole: Folder['role']
    folderName?: string
    messageRemoteIds: string[]
    messageFolders: Array<{
      id: string
      remoteId: string
      messageIdHeader?: string
      folderRole: Folder['role']
      folderName?: string
    }>
  }>
  createdAt: number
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
  devices: CompanionPairedDeviceSummary[]
  pairingLink: string | null
  pairingExpiresAt: number | null
  bindError: string | null
  bindErrorCode: string | null
  bindRetrying: boolean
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
  private bindError: string | null = null
  private bindErrorCode: string | null = null
  private bindRetrying = false
  // Shown only inside the pairing QR code / link; never sent over the network
  private pairingSecret: string | null = null
  private pairingExpiresAt: number | null = null
  // Nonces of requests already answered, with their arrival time, persisted across restarts in kv_settings
  // so a recording cannot be replayed even within COMPANION_CLOCK_SLACK_MS of a restart.
  private seenNonces = new Map<string, number>()
  private failures = new Map<string, { count: number; since: number }>()
  private lastSeenByDeviceId = new Map<string, number>()
  private lastSeenPersistedAt = new Map<string, number>()
  private lastSeenPersistTimer: ReturnType<typeof setTimeout> | null = null
  private lastSeenDirty = false
  private inFlightMutationIds = new Set<string>()

  constructor(
    private db: GlassmailDB,
    private secrets: SecretStore,
    private syncManager: SyncManager,
    private broadcastDataUpdated: () => void,
    private calendarManager?: CalendarManager
  ) {
    this.loadSeenNonces()
    this.loadDeviceLastSeen()
  }

  private loadDeviceLastSeen(): void {
    try {
      const raw = this.db.getRawKv?.(COMPANION_DEVICE_LAST_SEEN_KV)
      if (!raw) return
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [id, ts] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof id === 'string' && typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
          this.lastSeenByDeviceId.set(id, ts)
          this.lastSeenPersistedAt.set(id, ts)
        }
      }
    } catch {
      // Ignore malformed persisted lastSeen cache
    }
  }

  private persistDeviceLastSeenNow(): void {
    if (this.lastSeenPersistTimer) {
      clearTimeout(this.lastSeenPersistTimer)
      this.lastSeenPersistTimer = null
    }
    this.lastSeenDirty = false
    try {
      if (!this.db.setRawKv) return
      const obj: Record<string, number> = {}
      for (const [id, ts] of this.lastSeenByDeviceId) {
        obj[id] = ts
      }
      this.db.setRawKv(COMPANION_DEVICE_LAST_SEEN_KV, JSON.stringify(obj))
    } catch {
      // Non-fatal; in-memory map still reflects latest lastSeenAt
    }
  }

  private schedulePersistDeviceLastSeen(): void {
    this.lastSeenDirty = true
    if (this.lastSeenPersistTimer) return
    this.lastSeenPersistTimer = setTimeout(() => {
      this.lastSeenPersistTimer = null
      this.persistDeviceLastSeenNow()
    }, 0)
    this.lastSeenPersistTimer.unref?.()
  }

  private loadSeenNonces(): void {
    try {
      const raw = this.db.getRawKv?.('companion_seen_nonces')
      if (!raw) return
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed)) return
      const cutoff = Date.now() - 2 * COMPANION_CLOCK_SLACK_MS
      for (const entry of parsed) {
        if (
          Array.isArray(entry) &&
          typeof entry[0] === 'string' &&
          typeof entry[1] === 'number' &&
          entry[1] >= cutoff
        ) {
          this.seenNonces.set(entry[0], entry[1])
        }
      }
    } catch {
      // Ignore malformed persisted nonce cache
    }
  }

  private persistSeenNonces(now: number): void {
    try {
      if (!this.db.setRawKv) return
      const cutoff = now - 2 * COMPANION_CLOCK_SLACK_MS
      const entries: Array<[string, number]> = []
      for (const [nonce, seenAt] of this.seenNonces) {
        if (seenAt >= cutoff) entries.push([nonce, seenAt])
        else this.seenNonces.delete(nonce)
      }
      const bounded = entries.length > 2000 ? entries.slice(entries.length - 2000) : entries
      this.db.setRawKv('companion_seen_nonces', JSON.stringify(bounded))
    } catch {
      // Non-fatal; in-memory replay map still guards this process
    }
  }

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
    const devices = this.listPairedDevices()
    return {
      enabled,
      running: Boolean(this.server?.listening),
      port: this.port,
      hostName: hostname(),
      urls: addresses.map((a) => a.url),
      addresses,
      hasPairedToken: devices.length > 0,
      devices,
      pairingLink: this.pairingSecret
        ? buildPairingLink(
            addresses.map((a) => a.url),
            this.pairingSecret
          )
        : null,
      pairingExpiresAt: this.pairingExpiresAt,
      bindError: this.bindError,
      bindErrorCode: this.bindErrorCode,
      bindRetrying: this.bindRetrying
    }
  }

  startIfEnabled(): void {
    if (this.isEnabled()) {
      this.start()
    }
  }

  /** Restarts the bridge listener after system wake/network change if enabled but no longer listening. */
  ensureHealthy(): boolean {
    if (!this.isEnabled()) return false
    if (this.server?.listening) return true
    this.start()
    return Boolean(this.server?.listening)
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

  listPairedDevices(): CompanionPairedDeviceSummary[] {
    return this.loadDevices().map((d) => ({
      id: d.id,
      deviceName: d.deviceName?.trim() || 'Mobile Device',
      pairedAt: d.pairedAt,
      lastSeenAt: this.lastSeenByDeviceId.get(d.id) ?? d.lastSeenAt ?? null
    }))
  }

  revokeDevice(deviceId: string): CompanionBridgeStatus {
    const id = typeof deviceId === 'string' ? deviceId.trim() : ''
    if (!id) return this.getStatus()
    const remaining = this.loadDevices().filter((d) => d.id !== id)
    this.lastSeenByDeviceId.delete(id)
    this.lastSeenPersistedAt.delete(id)
    this.persistDeviceLastSeenNow()
    if (remaining.length === 0) {
      this.secrets.delete(COMPANION_DEVICES_SECRET_KEY)
    } else {
      this.secrets.set(COMPANION_DEVICES_SECRET_KEY, JSON.stringify(remaining))
    }
    return this.getStatus()
  }

  revokeTokens(): CompanionBridgeStatus {
    this.secrets.delete(COMPANION_DEVICES_SECRET_KEY)
    this.lastSeenByDeviceId.clear()
    this.lastSeenPersistedAt.clear()
    this.persistDeviceLastSeenNow()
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
      this.bindErrorCode = err.code || 'LISTEN_ERROR'
      if (err.code === 'EADDRINUSE' && this.isEnabled()) {
        this.scheduleListenRetry()
      } else {
        this.bindRetrying = false
        this.bindError = err.message || `Could not start Phone Sync on port ${this.port}.`
      }
    })
    srv.listen(this.port, '0.0.0.0', () => {
      this.listenRetryAttempt = 0
      this.bindError = null
      this.bindErrorCode = null
      this.bindRetrying = false
      this.clearListenRetry()
      console.log(`[CompanionBridge] Listening on port ${this.port}`)
      void this.flushMutationOutbox()
    })
    this.server = srv
  }

  private scheduleListenRetry(): void {
    this.clearListenRetry()
    if (this.listenRetryAttempt >= LISTEN_RETRY_DELAYS_MS.length) {
      this.bindRetrying = false
      this.bindErrorCode = 'EADDRINUSE'
      this.bindError = `Port ${this.port} is already in use by another app or EveryBox instance. Close the conflicting app or restart EveryBox to enable Phone Sync.`
      console.error(
        `[CompanionBridge] Port ${this.port} still in use after ${this.listenRetryAttempt} retries; giving up.`
      )
      return
    }
    const delayMs = LISTEN_RETRY_DELAYS_MS[this.listenRetryAttempt++]
    this.bindRetrying = true
    this.bindErrorCode = 'EADDRINUSE'
    this.bindError = `Port ${this.port} is currently in use (retrying ${this.listenRetryAttempt}/${LISTEN_RETRY_DELAYS_MS.length})…`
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
    if (this.lastSeenDirty || this.lastSeenPersistTimer) {
      this.persistDeviceLastSeenNow()
    }
    this.listenRetryAttempt = 0
    this.bindError = null
    this.bindErrorCode = null
    this.bindRetrying = false
    if (this.server) {
      try {
        this.server.close()
      } catch {
        // ignore
      }
      this.server = null
    }
  }

  private loadMutationOutbox(): PendingCompanionMutation[] {
    try {
      const raw = this.db.getRawKv?.(COMPANION_MUTATION_OUTBOX_KV)
      if (!raw) return []
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? (parsed as PendingCompanionMutation[]) : []
    } catch {
      return []
    }
  }

  private saveMutationOutbox(entries: PendingCompanionMutation[]): void {
    try {
      this.db.setRawKv?.(COMPANION_MUTATION_OUTBOX_KV, JSON.stringify(entries))
    } catch {
      // ignore storage errors on minimal test mocks
    }
  }

  private enqueueMutationOutbox(entry: PendingCompanionMutation): void {
    const existing = this.loadMutationOutbox()
    existing.push(entry)
    this.saveMutationOutbox(existing)
  }

  private removeMutationOutbox(entryId: string): void {
    const existing = this.loadMutationOutbox()
    const next = existing.filter((e) => e.id !== entryId)
    if (next.length !== existing.length) {
      this.saveMutationOutbox(next)
    }
  }

  private async flushMutationOutbox(): Promise<void> {
    const pending = this.loadMutationOutbox()
    for (const entry of pending) {
      if (this.inFlightMutationIds.has(entry.id)) continue
      this.inFlightMutationIds.add(entry.id)
      try {
        await this.syncManager.syncThreadMutationToRemote(
          [entry.threadId],
          entry.action,
          entry.targetRole,
          entry.snapshots,
          entry.targetFolderName
        )
        this.removeMutationOutbox(entry.id)
      } catch {
        // Leave in outbox for the next restart/flush
      } finally {
        this.inFlightMutationIds.delete(entry.id)
      }
    }
  }

  private touchDeviceLastSeen(deviceId: string, now: number): void {
    this.lastSeenByDeviceId.set(deviceId, now)
    const prevPersisted = this.lastSeenPersistedAt.get(deviceId) ?? 0
    if (now - prevPersisted >= DEVICE_LAST_SEEN_PERSIST_INTERVAL_MS) {
      this.lastSeenPersistedAt.set(deviceId, now)
      this.schedulePersistDeviceLastSeen()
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
    if (!request || this.seenNonces.has(request.nonce)) {
      // One answer whether or not a pairing is active; a failure never cancels the pairing secret
      this.failures.set(source, failed && now - failed.since < 60_000 ? { count: failed.count + 1, since: failed.since } : { count: 1, since: now })
      sendJson(res, 401, { ok: false, error: 'This phone is not paired with this computer. Pair it again from Settings › Phone Sync.' })
      return
    }
    this.seenNonces.set(request.nonce, now)
    this.persistSeenNonces(now)
    if (request.deviceId !== undefined) {
      this.touchDeviceLastSeen(request.deviceId, now)
    }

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
    const rawDeviceName = typeof body.deviceName === 'string' ? body.deviceName.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80) : ''
    const deviceName = rawDeviceName || 'Mobile Device'
    const device: CompanionDevice = {
      id: randomBytes(16).toString('base64url'),
      key: randomBytes(32).toString('base64url'),
      phoneId,
      deviceName,
      pairedAt: now,
      lastSeenAt: now
    }
    this.lastSeenByDeviceId.set(device.id, now)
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
          ? body.knownMessageIds
              .slice(0, COMPANION_MAX_KNOWN_MESSAGE_IDS)
              .filter((v): v is string => typeof v === 'string' && v.length > 0)
          : []
      )
      const knownHashes = new Set<string>()
      if (typeof body.knownMessageHashes === 'string' && body.knownMessageHashes.length >= 16) {
        const maxLen = Math.min(body.knownMessageHashes.length, COMPANION_MAX_KNOWN_MESSAGE_HASHES * 16)
        for (let idx = 0; idx + 16 <= maxLen; idx += 16) {
          knownHashes.add(body.knownMessageHashes.slice(idx, idx + 16))
        }
      } else if (Array.isArray(body.knownMessageHashes)) {
        for (const h of body.knownMessageHashes.slice(0, COMPANION_MAX_KNOWN_MESSAGE_HASHES)) {
          if (typeof h === 'string' && h.length === 16) knownHashes.add(h)
        }
      }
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

      const hydratedThreads: Array<{
        id: string
        subject: string
        snippet: string
        latestFrom: { name?: string; email: string }
        lastMessageAt: number
        messageCount: number
        isRead: boolean
        isStarred: boolean
        isReplied: boolean
        hasAttachments: boolean
        category: string
        folderRole: string
        signInCode?: string
        scamWarning?: string
        trackersBlocked: number
        listUnsubscribe?: string
        messages: Array<{
          id: string
          remoteId: string
          messageId?: string
          messageIdHeader: string
          fromName: string
          fromEmail: string
          to: Array<{ name: string; email: string }>
          cc: Array<{ name: string; email: string }>
          bcc: Array<{ name: string; email: string }>
          subject: string
          snippet: string
          bodyText: string
          bodyHtml: string
          bodyOmitted: boolean
          sentAt: number
          folderRole: string
          isRead: boolean
          isStarred: boolean
          isSelf: boolean
          listUnsubscribe?: string
          attachments: Array<{
            id: string
            filename: string
            mimeType: string
            contentType: string
            size: number
          }>
        }>
      }> = []

      if (!mailUnchanged) {
        const useMetadataLookup = typeof this.db.getThreadMetadata === 'function'
        const useBatchBodyLookup = typeof this.db.getMessageBodies === 'function'
        for (let batchStart = 0; batchStart < combinedThreads.length; batchStart += SYNC_HYDRATE_BATCH_SIZE) {
          // Yield to the event loop between batches so large /sync responses never freeze Electron's main thread
          if (batchStart > 0) {
            await yieldToEventLoop()
          }
          const batch = combinedThreads.slice(batchStart, batchStart + SYNC_HYDRATE_BATCH_SIZE)
          const batchDetails = batch.map((t) => ({
            thread: t,
            detail: useMetadataLookup
              ? this.db.getThreadMetadata(t.id, { includeAttachments: true })
              : this.db.getThreadDetail(t.id)
          }))

          const neededBodyIds: string[] = []
          const omittedByMsgId = new Map<string, boolean>()
          for (const { detail } of batchDetails) {
            for (const m of detail?.messages || []) {
              const msgHeaderId = m.messageIdHeader || m.id
              const bodyOmitted =
                (knownIds.size > 0 && (knownIds.has(m.id) || knownIds.has(msgHeaderId))) ||
                (knownHashes.size > 0 &&
                  (knownHashes.has(hashCompanionMessageId(m.id)) ||
                    knownHashes.has(hashCompanionMessageId(msgHeaderId))))
              omittedByMsgId.set(m.id, bodyOmitted)
              if (!bodyOmitted && useMetadataLookup && useBatchBodyLookup) {
                neededBodyIds.push(m.id)
              }
            }
          }

          const bodiesById =
            neededBodyIds.length > 0 && useBatchBodyLookup ? this.db.getMessageBodies(neededBodyIds) : null

          for (const { thread: t, detail } of batchDetails) {
            const detailMessages = detail?.messages || []
            const threadUnsubUrl = t.unsubscribeUrl || detailMessages.find((m) => m.unsubscribeUrl)?.unsubscribeUrl
            const threadUnsubMailto = detailMessages.find((m) => m.unsubscribeMailto)?.unsubscribeMailto
            hydratedThreads.push({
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
                const bodyOmitted = omittedByMsgId.get(m.id) ?? false
                const fetchedBody = !bodyOmitted && bodiesById ? bodiesById.get(m.id) : undefined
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
                  bodyText: bodyOmitted ? '' : fetchedBody ? fetchedBody.bodyText : m.bodyText || '',
                  bodyHtml: bodyOmitted ? '' : fetchedBody ? fetchedBody.bodyHtml : m.bodyHtml || '',
                  bodyOmitted,
                  sentAt: m.date,
                  folderRole: m.folderRole || t.folderRole,
                  isRead: m.isRead,
                  isStarred: m.isStarred,
                  isSelf: m.isSent,
                  listUnsubscribe: formatListUnsubscribe(m.unsubscribeUrl, m.unsubscribeMailto),
                  attachments: (m.attachments || []).map((a) => ({
                    id: a.id,
                    filename: a.filename,
                    mimeType: a.mimeType || 'application/octet-stream',
                    contentType: a.mimeType || 'application/octet-stream',
                    size: a.size || 0
                  }))
                }
              })
            })
          }
        }
      }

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
      const thread =
        typeof body.threadId === 'string'
          ? typeof this.db.getThreadMetadata === 'function'
            ? this.db.getThreadMetadata(body.threadId, { includeDuplicates: true })
            : this.db.getThreadDetail(body.threadId)
          : null
      if (!thread || !action || !this.isSharedAccount(thread.accountId)) {
        return { status: 400, body: { ok: false, error: 'Unknown thread or action' } }
      }
      // Mail can only be deleted for good from Trash, as on the desktop
      if (action === 'delete' && thread.folderRole !== 'trash') {
        return { status: 400, body: { ok: false, error: 'Move the conversation to Trash first.' } }
      }
      const tid = thread.id
      let remoteAction: PendingCompanionMutation['action']
      let remoteTargetRole: Folder['role'] | undefined
      let remoteTargetFolderName: string | undefined
      let remoteSnapshots: PendingCompanionMutation['snapshots']

      if (action === 'read' || action === 'unread') {
        this.db.setThreadRead([tid], action === 'read')
        remoteAction = action
      } else if (action === 'star' || action === 'unstar') {
        this.db.setThreadStarred([tid], action === 'star')
        remoteAction = action
      } else if (action === 'archive' || action === 'unarchive' || action === 'trash') {
        const role: Folder['role'] =
          action === 'archive' ? 'archive' : action === 'trash' ? 'trash' : 'inbox'
        const targetFolderName = action === 'unarchive' ? 'Inbox' : undefined
        const snapshots = [
          {
            threadId: thread.id,
            accountId: thread.accountId,
            folderRole: thread.folderRole,
            folderName: thread.folderName,
            messageRemoteIds: thread.messages.map((m) => m.remoteId),
            messageFolders: thread.messages.map((m) => ({
              id: m.id,
              remoteId: m.remoteId,
              messageIdHeader: m.messageIdHeader,
              folderRole: m.folderRole,
              folderName: m.folderName
            }))
          }
        ]
        this.db.moveThreads([tid], role, targetFolderName)
        remoteAction = 'move'
        remoteTargetRole = role
        remoteTargetFolderName = targetFolderName
        remoteSnapshots = snapshots
      } else {
        const snapshots = [
          {
            threadId: thread.id,
            accountId: thread.accountId,
            folderRole: thread.folderRole,
            messageRemoteIds: thread.messages.map((m) => m.remoteId),
            messageFolders: thread.messages.map((m) => ({
              id: m.id,
              remoteId: m.remoteId,
              messageIdHeader: m.messageIdHeader,
              folderRole: m.folderRole,
              folderName: m.folderName
            }))
          }
        ]
        this.db.deleteThreadsPermanently([tid])
        remoteAction = 'delete'
        remoteSnapshots = snapshots
      }

      // Durably record in the persistent mutation outbox before handing off to SyncManager's
      // SQLite remote_mutation_outbox, then reply immediately so slow IMAP/Gmail servers never
      // exceed the mobile client's per-URL timeout and trigger duplicate retries across LAN/VPN.
      const outboxEntry: PendingCompanionMutation = {
        id: `${Date.now()}-${randomBytes(6).toString('hex')}`,
        threadId: tid,
        action: remoteAction,
        targetRole: remoteTargetRole,
        targetFolderName: remoteTargetFolderName,
        snapshots: remoteSnapshots,
        createdAt: Date.now()
      }
      this.enqueueMutationOutbox(outboxEntry)
      this.inFlightMutationIds.add(outboxEntry.id)
      this.broadcastDataUpdated()
      void Promise.resolve()
        .then(() =>
          this.syncManager.syncThreadMutationToRemote(
            [tid],
            remoteAction,
            remoteTargetRole,
            remoteSnapshots,
            remoteTargetFolderName
          )
        )
        .then(() => {
          this.removeMutationOutbox(outboxEntry.id)
        })
        .catch(() => {
          // Leave in companion_mutation_outbox for next startup/flush if SyncManager handoff threw
        })
        .finally(() => {
          this.inFlightMutationIds.delete(outboxEntry.id)
        })
      return { status: 200, body: { ok: true, durable: true } }
    }

    if (path === '/send') {
      // Checked like a message from the desktop window: every field must be plain text
      const sent = parseSendEmailPayload(body)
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
      const replyThread = sent.threadId
        ? typeof this.db.getThreadMetadata === 'function'
          ? this.db.getThreadMetadata(sent.threadId)
          : this.db.getThreadDetail(sent.threadId)
        : null
      const threadId = sent.threadId && replyThread?.accountId === sent.accountId ? sent.threadId : undefined

      const escapedText = sent.bodyText.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      const payload: SendEmailPayload & { inReplyTo?: string; references?: string } = {
        accountId: sent.accountId,
        to: sent.to,
        cc: sent.cc || [],
        bcc: sent.bcc || [],
        subject: sent.subject || '(No subject)',
        bodyHtml: `<p>${escapedText.replace(/\n/g, '<br/>')}</p>`,
        bodyText: sent.bodyText,
        ...(replyToMessageId ? { replyToMessageId } : {}),
        ...(inReplyTo ? { inReplyTo } : {}),
        ...(references ? { references } : {}),
        ...(threadId ? { threadId } : {})
      }
      const result = await this.syncManager.sendEmail(payload)
      this.broadcastDataUpdated()
      return { status: result.ok ? 200 : 500, body: { ...result } }
    }

    return { status: 404, body: { ok: false, error: 'Not found' } }
  }
}
