import { createHash, randomUUID } from 'crypto'
import { lookup } from 'dns/promises'
import type ICAL from 'ical.js'
import type { createDAVClient as CreateDAVClientFn } from 'tsdav'
import { getIcal, withinRecurLimits } from './ical-loader'

let cachedCreateDAVClient: typeof CreateDAVClientFn | null = null
async function getCreateDAVClient(): Promise<typeof CreateDAVClientFn> {
  if (!cachedCreateDAVClient) {
    const mod = await import('tsdav')
    cachedCreateDAVClient = mod.createDAVClient
  }
  return cachedCreateDAVClient
}

import type { GlassmailDB } from '../db/database'
import { createSmtpTransport, smtpPassword } from '../mail/smtp'
import type { SecretStore } from '../security/secrets'
import type {
  Account,
  AccountCheckResult,
  CalendarEvent,
  CalendarInvite,
  CalendarRsvpResult,
  CalendarRsvpStatus,
  CreateCalendarEventPayload,
  UpdateCalendarEventPayload
} from '../../shared/types'
import { clockIn, isSeries, repeatOf, zoneLines } from './repeat'
import { extractIcsVEventDetails, extractMeetingUrl, normalizeAttendeeStatus, normalizeEventDescription, storedUid } from './calendar-utils'

export { extractMeetingUrl }

const MAX_ICS_BYTES = 5 * 1024 * 1024
const MAX_VEVENTS_PER_INGEST = 2000
const MAX_OCCURRENCES_PER_INGEST = 5000
// Stored of one series: this many to come, and this many of the latest past ones
const MAX_OCCURRENCES_PER_SERIES = 250
// Text written to the database by one ingest (rows times their text), on top of the row cap
const MAX_STORED_CHARS_PER_INGEST = 32 * 1024 * 1024
// Time all the events of one calendar may take together to work out their dates
const MAX_RECUR_MS_PER_INGEST = 1500
// Reading one calendar stops here whatever it is spending its time on
const MAX_INGEST_MS = 4000
// What all the calendars of one server may take together: rows, text, time on repeating dates and time in all
const MAX_ROWS_PER_SERVER = 20_000
const MAX_CHARS_PER_SERVER = 64 * 1024 * 1024
const MAX_RECUR_MS_PER_SERVER = 6000
const MAX_INGEST_MS_PER_SERVER = 15_000
const MAX_CALENDARS_PER_SERVER = 100
// One answer of a CalDAV server, and all of one sync
const MAX_DAV_BYTES = 50 * 1024 * 1024
const DAV_REQUEST_TIMEOUT_MS = 60_000
const DAV_SYNC_TIMEOUT_MS = 5 * 60_000
// Extra and excluded dates one repeating event may list (over 13 years of a daily one)
const MAX_LISTED_DATES = 5000
const MAX_EXPORT_EVENTS = 20_000
const MAX_EXPORT_CHARS = 32 * 1024 * 1024
const ICS_FETCH_TIMEOUT_MS = 15_000
const MAX_REDIRECTS = 5
const DAY_MS = 24 * 3600 * 1000
const RRULE_FAST_FORWARD_TRIGGER_MS = 21 * DAY_MS
const RRULE_FAST_FORWARD_BUFFER_MS = 14 * DAY_MS
const RRULE_PRECHECK_MARGIN_MS = 2 * DAY_MS
// Every CalDAV calendar and ICS feed still gets a full refresh at least every 6 hours so the moving window stays current.
export const CALDAV_FULL_REFRESH_MS = 6 * 60 * 60 * 1000
export const ICS_FULL_REFRESH_MS = 6 * 60 * 60 * 1000

export interface CalDavCalendarSyncStateEntry {
  ctag: string
  lastFullSyncAt: number
}

export interface IcsFeedSyncState {
  feedUrl: string
  sha256: string
  etag?: string
  lastModified?: string
  lastFullSyncAt: number
}

export interface SyncImapCalendarsOptions {
  /** When true, bypasses ctag/checksum/304 caches and performs a full sync. */
  forceFull?: boolean
  /** Optional current-time override for deterministic tests. */
  nowMs?: number
  /** Optional host-resolution override for deterministic tests. */
  lookupHost?: (host: string) => Promise<HostLookupState>
}

function caldavSyncStateKey(accountId: string): string {
  return `caldav_sync_state:${accountId}`
}

function icsSyncStateKey(accountId: string): string {
  return `ics_sync_state:${accountId}`
}

function readCalDavSyncStateMap(db: GlassmailDB, accountId: string): Record<string, CalDavCalendarSyncStateEntry> {
  if (typeof db.getRawKv !== 'function') return {}
  const raw = db.getRawKv(caldavSyncStateKey(accountId))
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as Record<string, CalDavCalendarSyncStateEntry>
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeCalDavSyncStateMap(
  db: GlassmailDB,
  accountId: string,
  map: Record<string, CalDavCalendarSyncStateEntry>
): void {
  if (typeof db.setRawKv !== 'function') return
  db.setRawKv(caldavSyncStateKey(accountId), JSON.stringify(map))
}

function readIcsSyncState(db: GlassmailDB, accountId: string): IcsFeedSyncState | null {
  if (typeof db.getRawKv !== 'function') return null
  const raw = db.getRawKv(icsSyncStateKey(accountId))
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as IcsFeedSyncState
    return parsed && typeof parsed === 'object' && typeof parsed.sha256 === 'string' ? parsed : null
  } catch {
    return null
  }
}

function writeIcsSyncState(db: GlassmailDB, accountId: string, state: IcsFeedSyncState): void {
  if (typeof db.setRawKv !== 'function') return
  db.setRawKv(icsSyncStateKey(accountId), JSON.stringify(state))
}

function clearIcsSyncState(db: GlassmailDB, accountId: string): void {
  if (typeof db.setRawKv !== 'function') return
  db.setRawKv(icsSyncStateKey(accountId), '')
}

/**
 * Accepts a bare server name or address without https:// (e.g. "caldav.example.com" or "caldav.example.com/dav")
 * and adds https:// so callers can validate and connect under the normal CalDAV address rules.
 * Addresses that already specify a scheme (http://, https://, ftp://, javascript:, etc.) are returned trimmed
 * so the address rules decide whether they are allowed.
 */
export function normalizeCalDavUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed
  // Keep explicit non-host:port schemes (e.g. javascript:, data:, mailto:) untouched so validation rejects them
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[^/\s:@]+:\d{1,5}(?:\/.*)?$/i.test(trimmed)) {
    return trimmed
  }
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed) || /^[/\\?#]/.test(trimmed)) return trimmed
  const authority = trimmed.split(/[/?#]/, 1)[0]
  if (!authority || authority.includes('@')) return trimmed
  const candidate = `https://${trimmed}`
  return URL.canParse(candidate) ? candidate : trimmed
}

/**
 * Accepts a bare calendar feed address without https:// (e.g. "calendar.example.com/team.ics") while keeping
 * explicit schemes (https://, webcal://, http://) intact so public-HTTPS rules still reject cleartext http://.
 */
export function normalizeIcsFeedUrl(raw: string | undefined): string | undefined {
  return normalizeCalDavUrl(raw)
}

function isAllowedCalDavUrl(raw: string): boolean {
  const normalized = normalizeCalDavUrl(raw)
  if (!normalized) return false
  try {
    const parsed = new URL(normalized)
    if (parsed.protocol === 'https:') return true
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')
    ) {
      return true
    }
  } catch {
    // invalid URL
  }
  return false
}

// Follows redirects by hand so the first address and every redirect target pass `allowed`
// before anything is sent to them. A caller that asks for `redirect: 'manual'` gets the 3xx back.
async function fetchChecked(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  allowed: (url: URL) => boolean | Promise<boolean>
): Promise<Response> {
  let url = new URL(input instanceof Request ? input.url : input)
  for (let hop = 0; ; hop += 1) {
    if (!(await allowed(url))) throw new Error(`Calendar request to ${url.origin} refused`)
    const res = await fetch(url.href, { ...init, redirect: 'manual' })
    const location = res.headers.get('location')
    if (init?.redirect === 'manual' || res.status < 300 || res.status > 399 || !location) return res
    if (hop === MAX_REDIRECTS) throw new Error('Calendar server redirected too many times')
    url = new URL(location, url)
  }
}

// The whole body, or null when it is longer than the cap: reading stops there, whatever Content-Length says
async function readCapped(res: Response, maxBytes: number): Promise<Buffer | null> {
  if (!res.body) return Buffer.alloc(0)
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    size += part.value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      return null
    }
    chunks.push(part.value)
  }
  return Buffer.concat(chunks)
}

// False for an address of this computer, the local network, a VPN or a cloud's own services. An IPv6
// address that carries an IPv4 one (mapped, NAT64 or 6to4) is judged by the address it carries.
function isPublicAddress(raw: string): boolean {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(raw)) {
    const [a, b] = raw.split('.').map(Number)
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    )
  }
  // The URL parser writes every IPv6 address one way, in hexadecimal groups
  const zoneless = raw.replace(/%.*$/, '')
  if (!URL.canParse(`https://[${zoneless}]/`)) return false
  const [head, tail] = new URL(`https://[${zoneless}]/`).hostname.slice(1, -1).split('::')
  const groupsOf = (part?: string): number[] => (part ? part.split(':').map((g) => parseInt(g, 16)) : [])
  const start = groupsOf(head)
  const end = groupsOf(tail)
  const g = [...start, ...Array<number>(8 - start.length - end.length).fill(0), ...end]
  const ipv4 = (hi: number, lo: number): boolean => isPublicAddress([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'))
  if (g.slice(0, 5).every((n) => n === 0) && (g[5] === 0 || g[5] === 0xffff)) return ipv4(g[6], g[7])
  if (g[0] === 0x64 && g[1] === 0xff9b) return ipv4(g[6], g[7])
  if (g[0] === 0x2002) return ipv4(g[1], g[2])
  // fc00::/7 private, fe80::/10 link-local, fec0::/10 site-local, ff00::/8 multicast
  return !((g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xff80) === 0xfe80 || g[0] >= 0xff00)
}

function isPublicHttps(url: URL): boolean {
  if (url.protocol !== 'https:') return false
  const host = url.hostname.toLowerCase().replace(/\.+$/, '')
  if (host.startsWith('[')) return isPublicAddress(host.slice(1, -1))
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return isPublicAddress(host)
  return !(host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal')
}

// A name that does not resolve is left to the request itself, which reports it
async function resolvesPublicly(host: string): Promise<boolean> {
  const addresses = await lookup(host, { all: true }).catch(() => [])
  return addresses.every((a) => isPublicAddress(a.address))
}

// Second-level labels under which country registries sell names (com.pk, co.tz, or.at). Under any
// two-letter domain these count as part of the suffix, whether or not the list below names them.
const REGISTRY_LABELS = new Set(['ac', 'co', 'com', 'edu', 'go', 'gob', 'gouv', 'gov', 'mil', 'ne', 'net', 'nom', 'or', 'org', 'sch'])

// Hosting names whose customers sit at different depths: every host below them stands alone
const SHARED_HOSTING = ['amazonaws.com', 'appspot.com', 'azure.com', 'cloudfront.net', 'railway.app', 'run.app', 'ts.net']

// Well-known multi-label public suffixes (ccTLD second-level registries & shared hosting roots)
// so distinct tenants under e.g. *.co.uk or *.com.au are never treated as the same domain.
const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  // UK
  'ac.uk', 'co.uk', 'gov.uk', 'ltd.uk', 'me.uk', 'net.uk', 'nhs.uk', 'org.uk', 'plc.uk', 'police.uk', 'sch.uk',
  // Australia & New Zealand
  'asn.au', 'com.au', 'edu.au', 'gov.au', 'id.au', 'net.au', 'org.au',
  'ac.nz', 'co.nz', 'gen.nz', 'geek.nz', 'govt.nz', 'iwi.nz', 'kiwi.nz', 'maori.nz', 'mil.nz', 'net.nz', 'org.nz', 'school.nz',
  // Japan & Korea
  'ac.jp', 'ad.jp', 'co.jp', 'ed.jp', 'go.jp', 'gr.jp', 'lg.jp', 'ne.jp', 'or.jp',
  'ac.kr', 'co.kr', 'go.kr', 'hs.kr', 'kg.kr', 'mil.kr', 'ms.kr', 'ne.kr', 'or.kr', 'pe.kr', 're.kr', 'sc.kr',
  // Americas
  'agr.br', 'art.br', 'blog.br', 'com.br', 'edu.br', 'emp.br', 'eng.br', 'esp.br', 'etc.br', 'gov.br', 'ind.br', 'inf.br', 'mil.br', 'net.br', 'org.br', 'rec.br', 'srv.br', 'tmp.br', 'tur.br', 'tv.br', 'vlog.br', 'wiki.br',
  'com.ar', 'edu.ar', 'gob.ar', 'gov.ar', 'int.ar', 'mil.ar', 'net.ar', 'org.ar', 'tur.ar',
  'com.mx', 'edu.mx', 'gob.mx', 'net.mx', 'org.mx',
  'com.co', 'edu.co', 'gov.co', 'mil.co', 'net.co', 'nom.co', 'org.co',
  'com.pe', 'edu.pe', 'gob.pe', 'mil.pe', 'net.pe', 'nom.pe', 'org.pe',
  'co.ve', 'com.ve', 'edu.ve', 'gob.ve', 'info.ve', 'net.ve', 'org.ve', 'web.ve',
  'ab.ca', 'bc.ca', 'mb.ca', 'nb.ca', 'nf.ca', 'nl.ca', 'ns.ca', 'nt.ca', 'nu.ca', 'on.ca', 'pe.ca', 'qc.ca', 'sk.ca', 'yk.ca',
  // Asia
  'ac.cn', 'com.cn', 'edu.cn', 'gov.cn', 'mil.cn', 'net.cn', 'org.cn',
  'com.hk', 'edu.hk', 'gov.hk', 'idv.hk', 'net.hk', 'org.hk',
  'club.tw', 'com.tw', 'ebiz.tw', 'edu.tw', 'game.tw', 'gov.tw', 'idv.tw', 'mil.tw', 'net.tw', 'org.tw',
  'com.sg', 'edu.sg', 'gov.sg', 'net.sg', 'org.sg', 'per.sg',
  'ac.in', 'co.in', 'edu.in', 'firm.in', 'gen.in', 'gov.in', 'ind.in', 'mil.in', 'net.in', 'nic.in', 'org.in', 'res.in',
  'ac.id', 'biz.id', 'co.id', 'desa.id', 'go.id', 'mil.id', 'my.id', 'net.id', 'or.id', 'ponpes.id', 'sch.id', 'web.id',
  'com.my', 'edu.my', 'gov.my', 'mil.my', 'name.my', 'net.my', 'org.my',
  'com.ph', 'edu.ph', 'gov.ph', 'i.ph', 'mil.ph', 'net.ph', 'ngo.ph', 'org.ph',
  'ac.th', 'co.th', 'go.th', 'in.th', 'mi.th', 'net.th', 'or.th',
  'ac.vn', 'biz.vn', 'com.vn', 'edu.vn', 'gov.vn', 'health.vn', 'info.vn', 'int.vn', 'name.vn', 'net.vn', 'org.vn', 'pro.vn',
  // Europe, Middle East, Africa
  'ac.at', 'co.at', 'gv.at', 'or.at',
  'com.pl', 'edu.pl', 'gov.pl', 'info.pl', 'net.pl', 'org.pl',
  'com.tr', 'edu.tr', 'gen.tr', 'gov.tr', 'k12.tr', 'mil.tr', 'net.tr', 'org.tr', 'web.tr',
  'com.ua', 'edu.ua', 'gov.ua', 'in.ua', 'net.ua', 'org.ua',
  'ac.il', 'co.il', 'gov.il', 'idf.il', 'k12.il', 'muni.il', 'net.il', 'org.il',
  'ac.za', 'co.za', 'edu.za', 'gov.za', 'law.za', 'mil.za', 'net.za', 'nom.za', 'org.za', 'web.za',
  'com.eg', 'edu.eg', 'eun.eg', 'gov.eg', 'mil.eg', 'name.eg', 'net.eg', 'org.eg', 'sci.eg',
  'com.sa', 'edu.sa', 'gov.sa', 'med.sa', 'net.sa', 'org.sa', 'pub.sa', 'sch.sa',
  'com.ng', 'edu.ng', 'gov.ng', 'i.ng', 'mil.ng', 'mobi.ng', 'name.ng', 'net.ng', 'org.ng', 'sch.ng',
  'ac.ke', 'co.ke', 'go.ke', 'info.ke', 'me.ke', 'mobi.ke', 'ne.ke', 'or.ke', 'sc.ke',
  // Common multi-tenant hosting suffixes
  'azurewebsites.net', 'github.io', 'gitlab.io', 'herokuapp.com', 'netlify.app', 'pages.dev', 'vercel.app', 'workers.dev',
  'firebaseapp.com', 'fly.dev', 'onrender.com', 'web.app', 'your-storageshare.de', 'ngrok.app', 'ngrok.io', 'ngrok-free.app',
  // Names handed out for home servers
  'ddns.net', 'diskstation.me', 'dscloud.me', 'duckdns.org', 'dynu.net', 'dynv6.net', 'freeddns.org', 'hopto.org', 'i234.me',
  'myds.me', 'myfritz.net', 'myqnapcloud.com', 'mywire.org', 'no-ip.org', 'selfhost.eu', 'spdns.de', 'synology.me', 'sytes.net', 'zapto.org',
  // Names sold below a company's own domain
  'br.com', 'cn.com', 'co.com', 'com.de', 'de.com', 'eu.com', 'gb.net', 'jpn.com', 'ru.com', 'sa.com', 'se.net', 'uk.com', 'uk.net', 'us.com', 'za.com'
])

/**
 * Returns the public-suffix-aware registrable domain (eTLD+1) for a hostname,
 * or the normalized IP literal / single-label host (e.g. localhost).
 * Returns null if the input is empty or is itself a bare public suffix (e.g. "co.uk").
 */
export function registrableDomain(rawHost: string): string | null {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host) return null
  // IPv4 or IPv6 literal
  if (/^\d+(?:\.\d+){3}$/.test(host) || host.includes(':')) return host
  const labels = host.split('.').filter(Boolean)
  if (labels.length === 0) return null
  if (labels.length === 1) return labels[0]
  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`
  if (SHARED_HOSTING.some((s) => host.endsWith(`.${s}`))) return host
  const [secondLevel, topLevel] = labels.slice(-2)
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo) || (topLevel.length === 2 && REGISTRY_LABELS.has(secondLevel))) {
    if (labels.length < 3) return null
    return `${labels[labels.length - 3]}.${lastTwo}`
  }
  return lastTwo
}

export function isSameRegistrableDomain(hostA: string, hostB: string): boolean {
  const a = registrableDomain(hostA)
  const b = registrableDomain(hostB)
  return Boolean(a && b && a === b)
}

// Mail and calendar hosts on one provider's domain where no extra prompt is needed
const KNOWN_CALENDAR_HOSTS: Readonly<Record<string, string>> = {
  'imap.fastmail.com': 'caldav.fastmail.com'
}

// Pinned cross-domain mail/calendar pair of one provider (Apple iCloud); still requires native
// confirmation through mailPasswordCalendarHost before reusing the mail password.
const CROSS_DOMAIN_PROVIDER_CALENDAR_HOSTS: Readonly<Record<string, string>> = {
  'imap.mail.me.com': 'caldav.icloud.com'
}

/**
 * The calendar server that would be sent an account's mail password, when it is not the mail server
 * itself: the person is asked before such an address is saved. Null when the password goes nowhere new.
 */
export function mailPasswordCalendarHost(imapHost: string | undefined, caldavUrl: string | undefined): string | null {
  const normalized = normalizeCalDavUrl(caldavUrl)
  if (!imapHost || !normalized || !isAllowedCalDavUrl(normalized)) return null
  const mail = imapHost.trim().toLowerCase()
  const calendar = new URL(normalized).hostname
  if (calendar === mail || KNOWN_CALENDAR_HOSTS[mail] === calendar) return null
  return isSameRegistrableDomain(mail, calendar) || CROSS_DOMAIN_PROVIDER_CALENDAR_HOSTS[mail] === calendar
    ? calendar
    : null
}

interface ResolvedCalDavAccess {
  normalizedUrl: string
  server: URL
  host: string
  mailHost: string | undefined
  canReuseMailPassword: boolean
  password: string | null
}

// Single source of truth for whether a CalDAV URL is allowed, whether the mail password may
// be reused for it, and which stored password (if any) will be used.
function resolveCalDavAccess(account: Account, secrets: SecretStore): ResolvedCalDavAccess | null {
  const normalizedUrl = normalizeCalDavUrl(account.caldavUrl)
  if (!normalizedUrl || !isAllowedCalDavUrl(normalizedUrl)) return null
  const server = new URL(normalizedUrl)
  const host = server.hostname
  // The mail password is reused only for a calendar server in the mail server's registrable domain
  // (public-suffix-aware, so distinct tenants under e.g. *.co.uk never share credentials), or for the
  // pinned Apple iCloud pair (which requires explicit native confirmation via mailPasswordCalendarHost).
  const mailHost = account.imapHost?.trim().toLowerCase()
  const canReuseMailPassword = Boolean(
    mailHost &&
      (isSameRegistrableDomain(mailHost, host) ||
        CROSS_DOMAIN_PROVIDER_CALENDAR_HOSTS[mailHost] === host)
  )
  const password =
    secrets.get(`caldav_pass:${account.id}`) ||
    (canReuseMailPassword ? secrets.get(`imap_pass:${account.id}`) : null)
  return { normalizedUrl, server, host, mailHost, canReuseMailPassword, password }
}

// Only hosts in the configured server's registrable domain are ever contacted, over the configured scheme
// (providers send clients on to per-user hosts such as p12-caldav.example.com), so discovery and
// collection URLs the server hands back cannot point the credentials anywhere else.
async function openCalDavClient(
  account: Account,
  secrets: SecretStore,
  untilSignal?: AbortSignal,
  onStatus?: (status: number) => void
) {
  const access = resolveCalDavAccess(account, secrets)
  if (!access || !access.password) return null
  const { server, password } = access
  const createDAVClient = await getCreateDAVClient()
  return createDAVClient({
    serverUrl: server.href,
    credentials: { username: account.caldavUsername || account.email, password },
    authMethod: 'Basic',
    defaultAccountType: 'caldav',
    // The library reads every answer whole, so it is handed one that has already arrived within limits
    fetch: async (input, init) => {
      const timeout = AbortSignal.timeout(DAV_REQUEST_TIMEOUT_MS)
      const res = await fetchChecked(
        input,
        { ...init, signal: untilSignal ? AbortSignal.any([timeout, untilSignal]) : timeout },
        (url) => url.protocol === server.protocol && isSameRegistrableDomain(url.hostname, server.hostname)
      )
      onStatus?.(res.status)
      const body = await readCapped(res, MAX_DAV_BYTES)
      if (!body) throw new Error('The calendar server sent too much data at once.')
      const { status, statusText, headers } = res
      const whole = new Response(body.length > 0 ? new Uint8Array(body) : null, { status, statusText, headers })
      Object.defineProperty(whole, 'url', { value: res.url })
      return whole
    }
  })
}

const CALDAV_TEST_TIMEOUT_MS = 20_000

export type CalDavTestResult =
  | { ok: true; calendarCount: number; calendarNames: string[]; normalizedUrl?: string }
  | { ok: false; error: string }

export type IcsFeedTestResult =
  | { ok: true; calendarName?: string; eventCount: number; normalizedUrl?: string }
  | { ok: false; error: string }

function calDavErrorMessage(err: unknown, observedAuthStatus: number, observedHttpStatus: number, host?: string): string {
  const raw = err instanceof Error ? err.message : String(err)
  const cause =
    err instanceof Error && err.cause instanceof Error
      ? err.cause.message
      : err instanceof Error && err.cause
        ? String(err.cause)
        : ''
  const combined = `${raw} ${cause}`
  const serverLabel = host ? `The calendar server ${host}` : 'The calendar server'
  if (observedAuthStatus === 401 || observedAuthStatus === 403 || /401|403|unauthori|auth|credential/i.test(combined)) {
    return 'The calendar username or password was not accepted. Check your calendar password or app password.'
  }
  if (/timed? ?out|abort/i.test(combined)) {
    return `${serverLabel} did not answer in time. Check the address and try again.`
  }
  if (/certificate|self[- ]signed|\btls\b|\bssl\b|UNABLE_TO_VERIFY|CERT_/i.test(combined)) {
    return host
      ? `The security certificate of ${host} is not trusted.`
      : 'The calendar server’s security certificate is not trusted.'
  }
  if (/ENOTFOUND|EAI_AGAIN|EAI_NONAME/i.test(combined)) {
    return `${serverLabel} could not be found. Check the spelling of the calendar address.`
  }
  if (/ECONNREFUSED/i.test(combined)) {
    return `${serverLabel} refused the connection. Check the calendar address and try again.`
  }
  if (/refused|redirect/i.test(combined)) {
    return 'This calendar address redirected somewhere not allowed. Use the secure https:// address from your mail provider.'
  }
  if (/principalUrl|homeUrl/i.test(combined) || observedHttpStatus === 404 || observedHttpStatus === 405) {
    return 'No calendar service was found at this address. Check the calendar address (CalDAV) from your mail provider.'
  }
  return 'Could not connect to the calendar server. Check the calendar address and password.'
}

export type HostLookupState = 'found' | 'not-found' | 'unknown'

async function lookupCalendarHost(host: string, timeoutMs: number): Promise<HostLookupState> {
  const clean = host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!clean) return 'not-found'
  if (clean === 'localhost' || /^\d+(?:\.\d+){3}$/.test(clean) || clean.includes(':')) {
    return 'found'
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      lookup(clean),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('ETIMEDOUT')), Math.min(timeoutMs, 8_000))
      })
    ])
    return 'found'
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code || ''
    const msg = err instanceof Error ? err.message : String(err)
    if (/ENOTFOUND|EAI_NONAME|ENOENT/i.test(`${code} ${msg}`)) {
      return 'not-found'
    }
    return 'unknown'
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function checkCalDavPreconditions(
  account: Account,
  secrets: SecretStore,
  timeoutMs: number,
  lookupHost?: (host: string) => Promise<HostLookupState>
): Promise<{ ok: true; normalizedUrl: string; host: string } | { ok: false; error: string }> {
  const access = resolveCalDavAccess(account, secrets)
  if (!access) {
    return { ok: false, error: 'Calendar address must be a secure web address (https://) or server name.' }
  }
  const { normalizedUrl, host, mailHost, canReuseMailPassword, password } = access
  const doLookup = (target: string): Promise<HostLookupState> =>
    lookupHost ? lookupHost(target) : lookupCalendarHost(target, timeoutMs)

  // Always check whether the server name exists BEFORE asking for a separate calendar password
  // (never sends any password or HTTP request during this DNS check).
  // When the computer is offline, Windows reports ENOTFOUND for every host, so confirm the mail
  // server still resolves before blaming the spelling of the calendar address.
  if (!password || lookupHost) {
    const dnsState = await doLookup(host)
    if (dnsState === 'not-found') {
      const mailDnsState = mailHost && mailHost !== host ? await doLookup(mailHost) : 'found'
      if (mailDnsState === 'found') {
        return {
          ok: false,
          error: `The calendar server ${host} could not be found. Check the spelling of the calendar address.`
        }
      }
    }
  }

  if (!password) {
    if (!canReuseMailPassword && mailHost) {
      return {
        ok: false,
        error: `The calendar server ${host} belongs to a different provider than your mail server (${mailHost}). Enter a calendar password for ${host} to connect — EveryBox will not send your mail password there.`
      }
    }
    return {
      ok: false,
      error: `Enter a password to connect to the calendar server ${host}.`
    }
  }

  return { ok: true, normalizedUrl, host }
}

/** Tests a CalDAV server address and credentials without modifying saved calendar events. */
export async function testCalDavConnection(
  account: Account,
  secrets: SecretStore,
  opts?: { timeoutMs?: number; lookupHost?: (host: string) => Promise<HostLookupState> }
): Promise<CalDavTestResult> {
  if (!account.caldavUrl?.trim()) return { ok: true, calendarCount: 0, calendarNames: [] }
  const timeoutMs = opts?.timeoutMs ?? CALDAV_TEST_TIMEOUT_MS
  const pre = await checkCalDavPreconditions(account, secrets, timeoutMs, opts?.lookupHost)
  if (!pre.ok) return pre
  const { normalizedUrl, host } = pre

  let observedAuthStatus = 0
  let observedHttpStatus = 0
  try {
    const client = await openCalDavClient(
      { ...account, caldavUrl: normalizedUrl },
      secrets,
      AbortSignal.timeout(timeoutMs),
      (status) => {
        observedHttpStatus = status
        if (status === 401 || status === 403) observedAuthStatus = status
      }
    )
    if (!client) {
      return {
        ok: false,
        error: `Enter a password to connect to the calendar server ${host}.`
      }
    }
    const allCalendars = await client.fetchCalendars()
    const eventCalendars = allCalendars.filter(holdsEvents)
    const calendarNames = eventCalendars
      .map((c) => (typeof c.displayName === 'string' ? c.displayName.trim() : ''))
      .filter(Boolean)
    return {
      ok: true,
      calendarCount: eventCalendars.length,
      calendarNames,
      normalizedUrl
    }
  } catch (err) {
    return { ok: false, error: calDavErrorMessage(err, observedAuthStatus, observedHttpStatus, host) }
  }
}

interface IcsFeedFetchOutcome {
  feedUrl: string
  status: number
  ok: boolean
  headers: Headers
  body: Buffer | null
  emptyBody: boolean
  tooLarge: boolean
}

// Shared ICS feed loader used by both calendar sync and setup/edit verification.
async function fetchIcsFeedResource(
  rawFeedUrl: string,
  opts?: { timeoutMs?: number; headers?: Record<string, string> }
): Promise<IcsFeedFetchOutcome> {
  const normalized = normalizeIcsFeedUrl(rawFeedUrl)
  if (!normalized) throw new Error('Calendar feed address is empty.')
  const feedUrl = normalized.replace(/^webcal:/i, 'https:')
  const feedHost = new URL(feedUrl).hostname
  const res = await fetchChecked(
    feedUrl,
    {
      signal: AbortSignal.timeout(opts?.timeoutMs ?? ICS_FETCH_TIMEOUT_MS),
      ...(opts?.headers && Object.keys(opts.headers).length > 0 ? { headers: opts.headers } : {})
    },
    async (url) => isPublicHttps(url) && (url.hostname === feedHost || (await resolvesPublicly(url.hostname)))
  )
  if (res.status === 304 || !res.ok) {
    return { feedUrl, status: res.status, ok: res.ok, headers: res.headers, body: null, emptyBody: false, tooLarge: false }
  }
  if (!res.body) {
    return { feedUrl, status: res.status, ok: res.ok, headers: res.headers, body: null, emptyBody: true, tooLarge: false }
  }
  const body = await readCapped(res, MAX_ICS_BYTES)
  return {
    feedUrl,
    status: res.status,
    ok: res.ok,
    headers: res.headers,
    body,
    emptyBody: false,
    tooLarge: body === null
  }
}

/** Tests a read-only ICS calendar feed URL using the same loader and parser as sync. */
export async function testIcsFeedConnection(
  rawFeedUrl: string,
  opts?: { timeoutMs?: number }
): Promise<IcsFeedTestResult> {
  const trimmed = rawFeedUrl.trim()
  if (!trimmed) return { ok: true, eventCount: 0 }
  const normalizedUrl = normalizeIcsFeedUrl(trimmed)
  if (!normalizedUrl) {
    return { ok: false, error: 'Calendar feed address is not a valid web address.' }
  }
  const feedUrl = normalizedUrl.replace(/^webcal:/i, 'https:')
  if (!/^https:\/\//i.test(feedUrl) || !URL.canParse(feedUrl)) {
    return { ok: false, error: 'Calendar feed address must use https:// or webcal://.' }
  }
  try {
    const fetched = await fetchIcsFeedResource(normalizedUrl, { timeoutMs: opts?.timeoutMs })
    if (!fetched.ok) {
      if (fetched.status === 401 || fetched.status === 403) {
        return { ok: false, error: 'The calendar feed requires sign-in or a private link. Check the link from your calendar provider.' }
      }
      if (fetched.status === 404) {
        return { ok: false, error: 'No calendar feed was found at this web address. Check the link and try again.' }
      }
      return { ok: false, error: `Calendar feed returned HTTP ${fetched.status}. Check the link and try again.` }
    }
    if (fetched.emptyBody) {
      return { ok: false, error: 'The calendar feed returned an empty reply.' }
    }
    if (fetched.tooLarge || !fetched.body) {
      return { ok: false, error: 'The calendar feed is too large to read.' }
    }
    const text = fetched.body.toString('utf8')
    if (!/^\s*BEGIN:VCALENDAR/i.test(text.slice(0, 1024))) {
      return { ok: false, error: 'This web address did not return a calendar (.ics) file.' }
    }
    const ical = getIcal()
    const comp = new ical.Component(ical.parse(text))
    const calNameRaw = comp.getFirstPropertyValue('x-wr-calname')
    const calendarName = typeof calNameRaw === 'string' ? calNameRaw.trim() || undefined : undefined
    const eventCount = comp.getAllSubcomponents('vevent').length
    return { ok: true, calendarName, eventCount, normalizedUrl }
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err)
    const cause =
      err instanceof Error && err.cause instanceof Error
        ? err.cause.message
        : err instanceof Error && err.cause
          ? String(err.cause)
          : ''
    const combined = `${raw} ${cause}`
    if (/timed? ?out|abort/i.test(combined)) {
      return { ok: false, error: 'The calendar feed did not answer in time. Try again or check the link.' }
    }
    if (/refused|redirect/i.test(combined)) {
      return { ok: false, error: 'This calendar feed address is not allowed. Use a public https:// or webcal:// link.' }
    }
    if (/certificate|self[- ]signed|\btls\b|\bssl\b|UNABLE_TO_VERIFY|CERT_/i.test(combined)) {
      return { ok: false, error: 'The calendar feed server’s security certificate is not trusted.' }
    }
    if (/ENOTFOUND|EAI_AGAIN/i.test(combined)) {
      const feedHost = new URL(feedUrl).hostname
      return { ok: false, error: `The calendar feed server ${feedHost} could not be found. Check the link.` }
    }
    if (/invalid|parse|unexpected|ical/i.test(combined)) {
      return { ok: false, error: 'This web address did not return a valid calendar (.ics) file.' }
    }
    return { ok: false, error: 'Could not read the calendar feed. Check the web address and try again.' }
  }
}

function formatCalendarNames(names: string[]): string {
  if (names.length === 0) return ''
  if (names.length <= 3) return ` (${names.join(', ')})`
  return ` (${names.slice(0, 3).join(', ')}, and ${names.length - 3} more)`
}

/**
 * Checks an account's configured CalDAV address and/or ICS feed in parallel and formats a plain-English result.
 * An account with neither address reports that its calendar is kept on this computer.
 */
export async function checkAccountCalendar(
  account: Account,
  secrets: SecretStore,
  opts?: {
    checkCalDav?: boolean
    checkIcs?: boolean
    timeoutMs?: number
    testCalDav?: typeof testCalDavConnection
    testIcs?: typeof testIcsFeedConnection
  }
): Promise<AccountCheckResult> {
  const hasCalDav = Boolean(account.caldavUrl?.trim())
  const hasIcs = Boolean(account.icsFeedUrl?.trim())
  if (!hasCalDav && !hasIcs) {
    return { part: 'calendar', status: 'local', summary: 'Calendar is kept on this computer' }
  }

  const runCalDav = hasCalDav && opts?.checkCalDav !== false
  const runIcs = hasIcs && opts?.checkIcs !== false
  const calDavFn = opts?.testCalDav ?? testCalDavConnection
  const icsFn = opts?.testIcs ?? testIcsFeedConnection

  const [calRes, icsRes] = await Promise.all([
    runCalDav ? calDavFn(account, secrets, { timeoutMs: opts?.timeoutMs }) : Promise.resolve(null),
    runIcs && account.icsFeedUrl ? icsFn(account.icsFeedUrl, { timeoutMs: opts?.timeoutMs }) : Promise.resolve(null)
  ])

  const failures: string[] = []
  if (calRes && !calRes.ok) failures.push(calRes.error)
  if (icsRes && !icsRes.ok) failures.push(icsRes.error)
  if (failures.length > 0) {
    return {
      part: 'calendar',
      status: 'error',
      summary: failures.join(' ')
    }
  }

  if (calRes && calRes.ok) {
    const names = calRes.calendarNames
    const icsSuffix = icsRes && icsRes.ok
      ? icsRes.calendarName
        ? ` and feed (${icsRes.calendarName})`
        : ' and 1 calendar feed'
      : ''
    if (calRes.calendarCount === 0) {
      return {
        part: 'calendar',
        status: 'ok',
        summary: `Calendar connected: no calendars yet (EveryBox will create one when you add an event)${icsSuffix}`,
        calendars: []
      }
    }
    const noun = calRes.calendarCount === 1 ? 'calendar' : 'calendars'
    return {
      part: 'calendar',
      status: 'ok',
      summary: `Calendar connected: ${calRes.calendarCount} ${noun}${formatCalendarNames(names)}${icsSuffix}`,
      calendars: names
    }
  }

  if (icsRes && icsRes.ok) {
    const label = icsRes.calendarName ? ` (${icsRes.calendarName})` : ''
    return {
      part: 'calendar',
      status: 'ok',
      summary: `Calendar connected: 1 calendar feed${label}`,
      calendars: icsRes.calendarName ? [icsRes.calendarName] : []
    }
  }

  return { part: 'calendar', status: 'local', summary: 'Calendar is kept on this computer' }
}

type CalendarRow = Omit<CalendarEvent, 'accountColor' | 'accountEmail'>

// What the objects of one server still have between them
interface IngestBudget {
  rowsLeft: number
  charsLeft: number
  recurMsLeft: number
  msLeft: number
  /** Ids of events that were not read to the end; what is stored of them stays */
  unread: Set<string>
  /** Ids to read before the others: those the last reading did not get to */
  readFirst?: Set<string>
  /** Ids of events that were begun and not read to the end. They wait their turn, so none of them keeps the rest out */
  begun: Set<string>
  /** Set when a calendar had more than one reading may take */
  cutShort?: boolean
  /** Set when the text was not a whole calendar file */
  unreadable?: boolean
}

const newServerBudget = (): IngestBudget => ({
  rowsLeft: MAX_ROWS_PER_SERVER,
  charsLeft: MAX_CHARS_PER_SERVER,
  recurMsLeft: MAX_RECUR_MS_PER_SERVER,
  msLeft: MAX_INGEST_MS_PER_SERVER,
  unread: new Set(),
  begun: new Set()
})
const isSpent = (b: IngestBudget): boolean => b.rowsLeft <= 0 || b.charsLeft <= 0 || b.recurMsLeft <= 0 || b.msLeft <= 0

// Per account, the calendars and events the last sync had no room for: the next one starts with them, so
// over a few syncs everything is read, and what comes first in the list cannot keep the rest out
const leftForNextSync = new Map<string, Set<string>>()

// What was left comes first and in the order it was left, as in a queue. In the calendar's own order, what was
// read at the sync before could go ahead of what has never been read, again and again.
function leftFirst<T>(list: T[], left: Set<string> | undefined, keyOf: (item: T) => string): T[] {
  if (!left?.size) return list
  const place = new Map([...left].map((key, i) => [key, i]))
  const waiting = list.filter((item) => place.has(keyOf(item)))
  return [...waiting.sort((a, b) => place.get(keyOf(a))! - place.get(keyOf(b))!), ...list.filter((item) => !place.has(keyOf(item)))]
}

export function ingestIcsText(
  icsText: string,
  account: Account,
  calendarId: string,
  calendarName: string,
  source: 'caldav' | 'ics' | 'local',
  readOnly: boolean,
  db: GlassmailDB,
  caldavMeta?: { objectUrl?: string; etag?: string }
): number {
  const rows = readIcsRows(icsText, account, calendarId, calendarName, source, readOnly, newServerBudget(), caldavMeta)
  storeCalendarRows(db, rows)
  return rows.length
}

function storeCalendarRows(db: GlassmailDB, rows: CalendarRow[]): void {
  if (rows.length === 0) return
  if (typeof db.upsertCalendarEventsBatch === 'function') {
    db.upsertCalendarEventsBatch(rows)
  } else {
    for (const ev of rows) db.upsertCalendarEvent(ev)
  }
}

/**
 * Computes a phase-aligned `ICAL.Time` start point ~14 days before `effectiveWindowStartMs`
 * for unbounded historical `DAILY`/`WEEKLY` RRULEs whose `DTSTART` predates `effectiveWindowStartMs - 21d`.
 * Returns `undefined` when the series must walk from its original `DTSTART` (e.g., `COUNT`, `RDATE`,
 * multiple `RRULE`s, `BYSETPOS`/`BYYEARDAY`/`BYWEEKNO`, or non-DAILY/WEEKLY frequencies).
 */
export function computeFastForwardIterStart(
  vevent: ICAL.Component,
  startDate: ICAL.Time | null | undefined,
  startAtMs: number,
  effectiveWindowStartMs: number
): ICAL.Time | undefined {
  if (!startDate || !Number.isFinite(startAtMs)) return undefined
  if (startAtMs >= effectiveWindowStartMs - RRULE_FAST_FORWARD_TRIGGER_MS) return undefined
  if (vevent.hasProperty('rdate')) return undefined

  const rruleProps = vevent.getAllProperties('rrule')
  if (rruleProps.length !== 1) return undefined

  const rrule = rruleProps[0].getFirstValue() as ICAL.Recur | null
  if (!rrule || rrule.count) return undefined

  const freq = rrule.freq
  if (freq !== 'DAILY' && freq !== 'WEEKLY') return undefined

  const parts = rrule.parts
  if (parts && ('BYSETPOS' in parts || 'BYYEARDAY' in parts || 'BYWEEKNO' in parts)) {
    return undefined
  }

  const interval =
    typeof rrule.interval === 'number' && Number.isInteger(rrule.interval) && rrule.interval >= 1
      ? rrule.interval
      : 1
  const stepDays = freq === 'WEEKLY' ? interval * 7 : interval
  const stepMs = stepDays * DAY_MS
  const targetStartMs = effectiveWindowStartMs - RRULE_FAST_FORWARD_BUFFER_MS
  const deltaMs = targetStartMs - startAtMs
  if (deltaMs < stepMs) return undefined

  const steps = Math.floor(deltaMs / stepMs)
  if (steps <= 0) return undefined

  const iterStart = startDate.clone()
  iterStart.adjust(steps * stepDays, 0, 0, 0)
  return iterStart
}

function readIcsRows(
  icsText: string,
  account: Account,
  calendarId: string,
  calendarName: string,
  source: 'caldav' | 'ics' | 'local',
  readOnly: boolean,
  budget: IngestBudget,
  caldavMeta?: { objectUrl?: string; etag?: string }
): CalendarRow[] {
  if (!icsText || icsText.length > MAX_ICS_BYTES) return []
  const eventsToUpsert: CalendarRow[] = []
  let count = 0
  let storedChars = 0
  const maxRows = Math.min(MAX_OCCURRENCES_PER_INGEST, budget.rowsLeft)
  const maxChars = Math.min(MAX_STORED_CHARS_PER_INGEST, budget.charsLeft)
  const recurMs = Math.min(MAX_RECUR_MS_PER_INGEST, budget.recurMsLeft)
  const allowance = { msLeft: recurMs }
  const startedAt = Date.now()
  try {
    const ical = getIcal()
    const jcal = ical.parse(icsText)
    const comp = new ical.Component(jcal)
    const vevents = comp.getAllSubcomponents('vevent').slice(0, MAX_VEVENTS_PER_INGEST)
    const now = Date.now()
    const windowStart = now - 180 * 24 * 3600 * 1000
    const windowEnd = now + 365 * 24 * 3600 * 1000

    // Single events first, so the time a large calendar's series take is never at their expense
    const isSeries = (v: ICAL.Component): boolean =>
      !v.hasProperty('recurrence-id') && (v.hasProperty('rrule') || v.hasProperty('rdate'))
    const uidOf = (v: ICAL.Component): string => String(v.getFirstPropertyValue('uid') ?? '')
    const inOrder = [...vevents.filter((v) => !isSeries(v)), ...leftFirst(vevents.filter(isSeries), budget.readFirst, uidOf)]
    // Changed occurrences are stored last, so they replace the ones their series gives
    const changed: CalendarRow[] = []
    // Past occurrences of the series, stored after what is coming up in all of them
    const history: (() => void)[] = []
    const stopAt = startedAt + Math.min(MAX_INGEST_MS, budget.msLeft)
    const isOver = (): boolean => count >= maxRows || storedChars > maxChars || Date.now() > stopAt
    const markUnread = (v: ICAL.Component): unknown => budget.unread.add(uidOf(v))

    for (const vevent of inOrder) {
      if (isOver()) {
        budget.cutShort = true
        markUnread(vevent)
        continue
      }
      if (allowance.msLeft > 0) budget.begun.add(uidOf(vevent))
      // An event ical.js cannot read, or whose dates take too long, is skipped (occurrences
      // already found are kept); the rest of the calendar is still stored
      try {
        const details = extractIcsVEventDetails(vevent, allowance)
        if (!details) continue
        // Every row of this event carries the same text, so its size is counted once per row
        const rowChars =
          details.title.length +
          details.description.length +
          (details.descriptionHtml?.length ?? 0) +
          details.location.length +
          JSON.stringify(details.attendees).length +
          JSON.stringify(details.attachments).length +
          2 * details.uid.length +
          (details.meetingUrl?.length ?? 0) +
          (details.htmlLink?.length ?? 0) +
          (caldavMeta?.objectUrl?.length ?? 0) +
          (caldavMeta?.etag?.length ?? 0)

        if (details.isRecurring && details.recurrenceIdMs === undefined) {
          // These lists are sorted by inserting one date at a time
          const listed = ['exdate', 'rdate'].flatMap((name) => vevent.getAllProperties(name))
          if (listed.reduce((n, p) => n + p.toJSON().length - 3, 0) > MAX_LISTED_DATES) continue
          const durationMs = Math.max(details.endAt - details.startAt, 15 * 60_000)
          const store = (startAt: number): void => {
            if (count >= maxRows || storedChars > maxChars) return
            eventsToUpsert.push({
              id: `${account.id}|${source}|${calendarId}|${details.uid}|${startAt}`,
              accountId: account.id,
              calendarId,
              calendarName,
              remoteId: details.uid,
              title: details.title,
              description: details.description,
              descriptionHtml: details.descriptionHtml,
              location: details.location,
              meetingUrl: details.meetingUrl,
              htmlLink: details.htmlLink,
              organizer: details.organizer,
              startAt,
              endAt: startAt + durationMs,
              allDay: details.allDay,
              attendees: details.attendees,
              attachments: details.attachments,
              status: details.status,
              source,
              readOnly,
              caldavObjectUrl: caldavMeta?.objectUrl,
              caldavEtag: caldavMeta?.etag
            })
            count += 1
            storedChars += rowChars
          }
          const past: number[] = []
          history.push(() => past.forEach(store))
          withinRecurLimits(() => {
            const icalEv = new ical.Event(vevent, { exceptions: [] })
            const effectiveWindowStart = Math.min(windowStart, now - durationMs)
            const iterStart = computeFastForwardIterStart(
              vevent,
              icalEv.startDate,
              details.startAt,
              effectiveWindowStart
            )
            const iter = icalEv.iterator(iterStart)
            const preCheckDate = new Date(effectiveWindowStart - RRULE_PRECHECK_MARGIN_MS)
            const preCheckYear = preCheckDate.getUTCFullYear()
            const preCheckMonth = preCheckDate.getUTCMonth() + 1
            let upcoming = 0
            for (
              let next = iter.next();
              next && upcoming < MAX_OCCURRENCES_PER_SERIES && count < maxRows && storedChars <= maxChars;
              next = iter.next()
            ) {
              if (
                next.year < preCheckYear ||
                (next.year === preCheckYear && next.month < preCheckMonth)
              ) {
                continue
              }
              const occStart = next.toJSDate().getTime()
              if (occStart > windowEnd) break
              if (occStart + durationMs >= now) {
                store(occStart)
                upcoming += 1
              } else if (occStart >= windowStart) {
                past.push(occStart)
                if (past.length > MAX_OCCURRENCES_PER_SERIES) past.shift()
              }
            }
          }, allowance)
        } else {
          const idSuffix =
            details.recurrenceIdMs !== undefined ? `|${details.recurrenceIdMs}` : ''
          const rows = details.recurrenceIdMs !== undefined ? changed : eventsToUpsert
          rows.push({
            id: `${account.id}|${source}|${calendarId}|${details.uid}${idSuffix}`,
            accountId: account.id,
            calendarId,
            calendarName,
            remoteId: details.uid,
            title: details.title,
            description: details.description,
            descriptionHtml: details.descriptionHtml,
            location: details.location,
            meetingUrl: details.meetingUrl,
            htmlLink: details.htmlLink,
            organizer: details.organizer,
            startAt: details.startAt,
            endAt: details.endAt,
            allDay: details.allDay,
            attendees: details.attendees,
            attachments: details.attachments,
            status: details.status,
            source,
            readOnly,
            caldavObjectUrl: caldavMeta?.objectUrl,
            caldavEtag: caldavMeta?.etag
          })
          count += 1
          storedChars += rowChars
        }
        if (isOver()) markUnread(vevent)
      } catch {
        markUnread(vevent)
      }
    }
    // Events whose times need no working out are still read after that time is used up
    if (allowance.msLeft <= 0) budget.cutShort = true
    for (const storePast of history) storePast()
    for (const row of changed) eventsToUpsert.push(row)
  } catch {
    budget.unreadable = true
  }
  budget.rowsLeft -= count
  budget.charsLeft -= storedChars
  budget.recurMsLeft -= recurMs - allowance.msLeft
  budget.msLeft -= Date.now() - startedAt
  return eventsToUpsert
}

function escapeIcsText(val: string): string {
  return val
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n')
}

function sanitizeIcsSingleLine(val: string): string {
  return val.replace(/[\r\n\u0000-\u001F\u007F]/g, '').trim()
}

function sanitizeIcsUrl(raw: string): string | null {
  const cleaned = sanitizeIcsSingleLine(raw)
  try {
    const parsed = new URL(cleaned)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString()
    }
  } catch {
    // invalid URL
  }
  return null
}

function quoteIcsParamValue(val: string): string {
  const cleaned = sanitizeIcsSingleLine(val).replace(/"/g, '')
  return `"${cleaned}"`
}

const VALID_ICS_STATUS = new Set(['CONFIRMED', 'TENTATIVE', 'CANCELLED'])

// Writes at most MAX_EXPORT_EVENTS events and about MAX_EXPORT_CHARS of text; count is how many went in
export function exportEventsToIcs(events: CalendarEvent[]): { ics: string; count: number } {
  const fmtUtc = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//EveryBox//Calendar Export//EN',
    'CALSCALE:GREGORIAN'
  ]

  let chars = 0
  let count = 0
  for (const ev of events) {
    if (count >= MAX_EXPORT_EVENTS || chars > MAX_EXPORT_CHARS) break
    if (Number.isNaN(new Date(ev.startAt).getTime()) || Number.isNaN(new Date(ev.endAt).getTime())) continue
    const first = lines.length
    lines.push('BEGIN:VEVENT')
    lines.push(`UID:${sanitizeIcsSingleLine(ev.remoteId || ev.id)}`)
    lines.push(`DTSTAMP:${fmtUtc(Date.now())}`)
    if (ev.allDay) {
      lines.push(`DTSTART;VALUE=DATE:${formatLocalIcsDate(ev.startAt)}`)
      lines.push(`DTEND;VALUE=DATE:${formatLocalAllDayEndIcsDate(ev.startAt, ev.endAt)}`)
    } else {
      lines.push(`DTSTART:${fmtUtc(ev.startAt)}`)
      lines.push(`DTEND:${fmtUtc(ev.endAt)}`)
    }
    lines.push(`SUMMARY:${escapeIcsText(ev.title || '(No title)')}`)
    if (ev.location) lines.push(`LOCATION:${escapeIcsText(ev.location)}`)
    if (ev.description) lines.push(`DESCRIPTION:${escapeIcsText(ev.description)}`)
    const safeUrl = sanitizeIcsUrl(ev.meetingUrl || ev.htmlLink || '')
    if (safeUrl) lines.push(`URL:${safeUrl}`)
    if (ev.organizer?.email) {
      const safeEmail = sanitizeIcsSingleLine(ev.organizer.email)
      if (safeEmail) {
        const cn = ev.organizer.name ? `;CN=${quoteIcsParamValue(ev.organizer.name)}` : ''
        lines.push(`ORGANIZER${cn}:mailto:${safeEmail}`)
      }
    }
    const upperStatus = (ev.status || '').toUpperCase()
    if (VALID_ICS_STATUS.has(upperStatus)) lines.push(`STATUS:${upperStatus}`)
    lines.push('END:VEVENT')
    for (let i = first; i < lines.length; i += 1) chars += lines[i].length + 2
    count += 1
  }

  lines.push('END:VCALENDAR')
  return { ics: lines.join('\r\n') + '\r\n', count }
}

export async function syncImapAccountCalendars(
  account: Account,
  secrets: SecretStore,
  db: GlassmailDB,
  options?: SyncImapCalendarsOptions
): Promise<{ synced: number; changed: boolean; errors: Array<{ source: 'caldav' | 'ics'; error: string }> }> {
  let synced = 0
  let caldavChanged = false
  let icsChanged = false
  const now = options?.nowMs ?? Date.now()
  const forceFull = Boolean(options?.forceFull)
  const errors: Array<{ source: 'caldav' | 'ics'; error: string; rawError?: unknown }> = []

  // 1. Optional Two-Way CalDAV (require HTTPS unless loopback)
  if (account.caldavUrl) {
    try {
      const pre = await checkCalDavPreconditions(account, secrets, DAV_SYNC_TIMEOUT_MS, options?.lookupHost)
      const client = pre.ok
        ? await openCalDavClient(
            { ...account, caldavUrl: pre.normalizedUrl },
            secrets,
            AbortSignal.timeout(DAV_SYNC_TIMEOUT_MS)
          )
        : null
      if (!pre.ok) {
        errors.push({ source: 'caldav', error: pre.error })
      } else if (!client) {
        errors.push({
          source: 'caldav',
          error: `Could not connect to the calendar server ${pre.host}. Check the calendar address and password.`
        })
      } else {
        const calendars = await client.fetchCalendars()
        const timeRange = {
          start: new Date(now - 30 * 24 * 3600 * 1000).toISOString(),
          end: new Date(now + 90 * 24 * 3600 * 1000).toISOString()
        }
        const budget = newServerBudget()
        const leftBefore = leftForNextSync.get(account.id)
        const leftNow = new Set<string>()
        const prevStateMap = readCalDavSyncStateMap(db, account.id)
        const nextStateMap: Record<string, CalDavCalendarSyncStateEntry> = { ...prevStateMap }
        const liveCalendarUrls = new Set<string>()
        const urlOf = (item: { url?: string }): string => String(item.url)
        for (const [i, cal] of leftFirst(calendars, leftBefore, urlOf).entries()) {
          const calUrl = cal.url
          if (!calUrl) continue
          liveCalendarUrls.add(calUrl)
          const ctag = typeof cal.ctag === 'string' ? cal.ctag.trim() : ''
          const prev = prevStateMap[calUrl]
          const hadLeftover = Boolean(leftBefore?.has(calUrl))
          const canSkip =
            !forceFull &&
            !hadLeftover &&
            ctag.length > 0 &&
            Boolean(prev?.ctag) &&
            prev.ctag === ctag &&
            Number.isFinite(prev.lastFullSyncAt) &&
            now >= prev.lastFullSyncAt &&
            now - prev.lastFullSyncAt < CALDAV_FULL_REFRESH_MS
          if (canSkip) {
            nextStateMap[calUrl] = prev
            continue
          }
          // With nothing left, a calendar keeps what is stored of it
          if (isSpent(budget) || i >= MAX_CALENDARS_PER_SERVER) {
            leftNow.add(calUrl)
            delete nextStateMap[calUrl]
            continue
          }
          const unreadBefore = budget.unread.size
          const leftBeforeCal = leftNow.size
          const cutShortBefore = Boolean(budget.cutShort)
          const objects = await client.fetchCalendarObjects({ calendar: cal, timeRange })
          const rows: CalendarRow[] = []
          let busySince = Date.now()
          for (const obj of leftFirst(objects, leftBefore, urlOf)) {
            if (typeof obj.data === 'string' && !isSpent(budget)) {
              const name = String(cal.displayName || 'CalDAV')
              const read = readIcsRows(obj.data, account, calUrl, name, 'caldav', false, budget, {
                objectUrl: obj.url ? String(obj.url) : undefined,
                etag: obj.etag ? String(obj.etag) : undefined
              })
              for (const row of read) rows.push(row)
            }
            // Not read, or perhaps not to its end
            if (isSpent(budget)) leftNow.add(String(obj.url))
            if (Date.now() - busySince > 30) {
              await new Promise((resolve) => setImmediate(resolve))
              busySince = Date.now()
            }
          }
          // The server's answer for the range replaces what is stored for it (older rows are kept), but never
          // what is stored of an event that was not read
          db.replaceCalendarEvents(account.id, calUrl, Date.parse(timeRange.start), () => storeCalendarRows(db, rows), {
            remoteIds: [...budget.unread],
            objectUrls: [...leftNow]
          })
          synced += rows.length
          caldavChanged = true
          const calTruncated =
            isSpent(budget) ||
            budget.unread.size > unreadBefore ||
            leftNow.size > leftBeforeCal ||
            (Boolean(budget.cutShort) && !cutShortBefore)
          if (!calTruncated && ctag.length > 0) {
            nextStateMap[calUrl] = { ctag, lastFullSyncAt: now }
          } else {
            delete nextStateMap[calUrl]
          }
        }
        if (!isSpent(budget) && calendars.length <= MAX_CALENDARS_PER_SERVER) {
          for (const storedUrl of Object.keys(nextStateMap)) {
            if (!liveCalendarUrls.has(storedUrl)) delete nextStateMap[storedUrl]
          }
        }
        if (JSON.stringify(nextStateMap) !== JSON.stringify(prevStateMap)) {
          writeCalDavSyncStateMap(db, account.id, nextStateMap)
        }
        leftForNextSync.set(account.id, leftNow)
        if (isSpent(budget) || calendars.length > MAX_CALENDARS_PER_SERVER) {
          errors.push({ source: 'caldav', error: 'This calendar server has more events than EveryBox can read at once. Some were left out.' })
        }
      }
    } catch (err) {
      errors.push({
        source: 'caldav',
        error: err instanceof Error ? err.message : String(err),
        rawError: err
      })
    }
  }

  // 2. Optional Read-Only ICS Feed URL: https only (webcal means https), never a private, loopback,
  // link-local or metadata address. The server the person named may be on their own network under a
  // name; it cannot send the request on to another name there.
  if (account.icsFeedUrl) {
    try {
      const normalizedFeed = normalizeIcsFeedUrl(account.icsFeedUrl) || account.icsFeedUrl.trim()
      const feedUrl = normalizedFeed.replace(/^webcal:/i, 'https:')
      const feedKey = `${account.id}|ics-feed`
      const prevIcs = readIcsSyncState(db, account.id)
      const hasFreshCache =
        !forceFull &&
        Boolean(prevIcs) &&
        prevIcs!.feedUrl === feedUrl &&
        Boolean(prevIcs!.sha256) &&
        Number.isFinite(prevIcs!.lastFullSyncAt) &&
        now >= prevIcs!.lastFullSyncAt &&
        now - prevIcs!.lastFullSyncAt < ICS_FULL_REFRESH_MS &&
        !leftForNextSync.get(feedKey)?.size

      const condHeaders: Record<string, string> = {}
      if (hasFreshCache) {
        if (prevIcs?.etag) condHeaders['If-None-Match'] = prevIcs.etag
        if (prevIcs?.lastModified) condHeaders['If-Modified-Since'] = prevIcs.lastModified
      }

      const fetched = await fetchIcsFeedResource(normalizedFeed, { headers: condHeaders })
      if (fetched.status === 304 && hasFreshCache) {
        const nextEtag = fetched.headers?.get('etag') || prevIcs!.etag
        const nextLastMod = fetched.headers?.get('last-modified') || prevIcs!.lastModified
        if (nextEtag !== prevIcs!.etag || nextLastMod !== prevIcs!.lastModified) {
          writeIcsSyncState(db, account.id, {
            ...prevIcs!,
            etag: nextEtag,
            lastModified: nextLastMod
          })
        }
      } else if (!fetched.ok) {
        errors.push({
          source: 'ics',
          error: `ICS feed request failed (HTTP ${fetched.status})`
        })
      } else if (fetched.emptyBody) {
        errors.push({
          source: 'ics',
          error: 'ICS feed returned an empty response.'
        })
      } else if (fetched.tooLarge || !fetched.body) {
        errors.push({
          source: 'ics',
          error: 'ICS feed exceeds the 5 MB size limit.'
        })
      } else {
        const body = fetched.body
        const sha256 = createHash('sha256').update(body).digest('hex')
        if (hasFreshCache && sha256 === prevIcs!.sha256) {
          const nextEtag = fetched.headers?.get('etag') || prevIcs!.etag
          const nextLastMod = fetched.headers?.get('last-modified') || prevIcs!.lastModified
          if (nextEtag !== prevIcs!.etag || nextLastMod !== prevIcs!.lastModified) {
            writeIcsSyncState(db, account.id, {
              ...prevIcs!,
              etag: nextEtag,
              lastModified: nextLastMod
            })
          }
        } else {
          const text = body.toString('utf8')
          const budget = { ...newServerBudget(), readFirst: leftForNextSync.get(feedKey) }
          const rows = readIcsRows(text, account, 'ics-feed', `${account.name} Feed`, 'ics', true, budget)
          // The feed is the whole calendar, so each fetch replaces every stored row of it. An answer that is no
          // calendar (a sign-in page on hotel Wi-Fi) or only part of one leaves the stored copy alone.
          if (/^\s*BEGIN:VCALENDAR/i.test(text.slice(0, 1024)) && !budget.unreadable) {
            db.replaceCalendarEvents(account.id, 'ics-feed', 0, () => storeCalendarRows(db, rows), { remoteIds: [...budget.unread] })
            leftForNextSync.set(feedKey, new Set([...budget.unread].filter((uid) => !budget.begun.has(uid))))
            synced += rows.length
            icsChanged = true
            if (budget.cutShort || budget.unread.size > 0) {
              clearIcsSyncState(db, account.id)
              if (budget.cutShort) {
                errors.push({ source: 'ics', error: 'This calendar feed has more events than EveryBox can read at once. Some were left out.' })
              }
            } else {
              writeIcsSyncState(db, account.id, {
                feedUrl,
                sha256,
                etag: fetched.headers?.get('etag') || undefined,
                lastModified: fetched.headers?.get('last-modified') || undefined,
                lastFullSyncAt: now
              })
            }
          } else {
            errors.push({
              source: 'ics',
              error: 'ICS feed did not return a valid iCalendar file.'
            })
          }
        }
      }
    } catch (err) {
      errors.push({
        source: 'ics',
        error: err instanceof Error ? err.message : String(err),
        rawError: err
      })
    }
  }

  if (synced === 0 && errors.length === 1 && errors[0].rawError instanceof Error) {
    throw errors[0].rawError
  }

  return {
    synced,
    changed: caldavChanged || icsChanged,
    errors: errors.map(({ source, error }) => ({ source, error }))
  }
}

function formatLocalIcsDate(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}${m}${day}`
}

function formatLocalYmdDash(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function formatLocalAllDayEndIcsDate(startAt: number, endAt: number): string {
  const startStr = formatLocalIcsDate(startAt)
  const endStr = formatLocalIcsDate(endAt)
  if (endStr > startStr) return endStr
  const d = new Date(startAt)
  const nextDay = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)
  return formatLocalIcsDate(nextDay.getTime())
}

function formatLocalAllDayEndYmdDash(startAt: number, endAt: number): string {
  const startStr = formatLocalYmdDash(startAt)
  const endStr = formatLocalYmdDash(endAt)
  if (endStr > startStr) return endStr
  const d = new Date(startAt)
  const nextDay = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)
  return formatLocalYmdDash(nextDay.getTime())
}

function buildCalDavVEventIcs(
  uid: string,
  payload: {
    title: string
    description?: string
    location?: string
    startAt: number
    endAt: number
    allDay: boolean
    attendees?: string[]
    recurrence?: string
    timeZone?: string
  },
  // The meeting this is the person's copy of. SCHEDULE-AGENT keeps the server from mailing the organizer itself
  meeting?: { organizerEmail: string; organizerName?: string; own: string; partstat: string; isListed: boolean }
): string {
  const repeat = repeatOf(payload)
  const inZone = (ms: number): string => clockIn(ms, repeat!.timeZone).replace(/[-:]/g, '')
  const fmtUtc = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
  const dateLines = payload.allDay
    ? [
        `DTSTART;VALUE=DATE:${formatLocalIcsDate(payload.startAt)}`,
        `DTEND;VALUE=DATE:${formatLocalIcsDate(Math.max(payload.endAt, payload.startAt + 86_400_000))}`
      ]
    : repeat
      ? [
          `DTSTART;TZID=${repeat.timeZone}:${inZone(payload.startAt)}`,
          `DTEND;TZID=${repeat.timeZone}:${inZone(payload.endAt)}`
        ]
      : [`DTSTART:${fmtUtc(payload.startAt)}`, `DTEND:${fmtUtc(payload.endAt)}`]

  const attendeeLines: string[] = meeting
    ? [
        `ORGANIZER;SCHEDULE-AGENT=CLIENT${meeting.organizerName ? `;CN="${sanitizeIcsSingleLine(meeting.organizerName).replace(/"/g, '')}"` : ''}:mailto:${sanitizeIcsSingleLine(meeting.organizerEmail)}`,
        ...(meeting.isListed ? [`ATTENDEE;PARTSTAT=${meeting.partstat}:mailto:${sanitizeIcsSingleLine(meeting.own)}`] : [])
      ]
    : []
  const seen = new Set<string>()
  for (const raw of payload.attendees || []) {
    const email = sanitizeIcsSingleLine(raw)
    if (!email) continue
    const key = email.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    attendeeLines.push(`ATTENDEE:mailto:${email}`)
  }

  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//EveryBox//Calendar//EN',
    ...(repeat && !payload.allDay ? zoneLines(payload.startAt, repeat.timeZone) : []),
    'BEGIN:VEVENT',
    `UID:${sanitizeIcsSingleLine(uid)}`,
    `DTSTAMP:${fmtUtc(Date.now())}`,
    ...dateLines,
    ...(repeat ? [`RRULE:FREQ=${repeat.freq}`] : []),
    `SUMMARY:${escapeIcsText(payload.title)}`,
    ...(payload.location ? [`LOCATION:${escapeIcsText(payload.location)}`] : []),
    ...(payload.description ? [`DESCRIPTION:${escapeIcsText(payload.description)}`] : []),
    ...attendeeLines,
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n')
}

function mergeCalDavAttendees(
  existing: CalendarEvent['attendees'],
  nextEmails?: string[]
): CalendarEvent['attendees'] {
  if (nextEmails === undefined) return existing
  const byEmail = new Map(existing.map((a) => [a.email.trim().toLowerCase(), a]))
  const seen = new Set<string>()
  const merged: CalendarEvent['attendees'] = []
  for (const raw of nextEmails) {
    const email = raw.trim()
    if (!email) continue
    const key = email.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const prev = byEmail.get(key)
    merged.push(prev ? { ...prev, email } : { email })
  }
  return merged
}

/**
 * The person's own copy of a meeting, made from the organizer's calendar file so that repeats, skipped dates and
 * time zones stay as they were sent. Other guests are left out: the server would invite them again.
 * SCHEDULE-AGENT keeps the server from answering the organizer a second time.
 */
export function ownCopyOfInvite(invite: CalendarInvite, own: string): string | null {
  const comp = ownEntriesOfInvite(invite, own)
  return comp?.getAllSubcomponents('vevent').some((v) => !v.hasProperty('recurrence-id')) ? comp.toString() : null
}

function ownEntriesOfInvite(invite: CalendarInvite, own: string): ICAL.Component | null {
  const ical = getIcal()
  try {
    const comp = new ical.Component(ical.parse(invite.rawIcs))
    comp.removeAllProperties('method')
    for (const sub of comp.getAllSubcomponents()) {
      if (sub.name === 'vtimezone') continue
      if (sub.name !== 'vevent' || uidOf(sub) !== storedUid(invite.uid)) {
        comp.removeSubcomponent(sub)
        continue
      }
      sub.removeAllSubcomponents('valarm')
      for (const guest of sub.getAllProperties('attendee')) {
        const isOwn = stripMailtoPrefix(String(guest.getFirstValue() || '')).toLowerCase() === own.trim().toLowerCase()
        if (isOwn) guest.setParameter('partstat', invite.status || 'NEEDS-ACTION')
        else sub.removeProperty(guest)
      }
      const organizer = sub.getFirstProperty('organizer')
      if (organizer && invite.organizerEmail) organizer.setParameter('schedule-agent', 'CLIENT')
      else sub.removeAllProperties('organizer')
    }
    return comp
  } catch {
    return null
  }
}

/** The date of a series an invitation or cancellation is about, when it is about one date only. */
export function inviteDateOf(rawIcs: string | undefined): number | undefined {
  const ical = getIcal()
  try {
    const vevents = new ical.Component(ical.parse(rawIcs || '')).getAllSubcomponents('vevent')
    return vevents.every((v) => v.hasProperty('recurrence-id')) && vevents.length > 0 ? recurrenceDateOf(vevents[0]) : undefined
  } catch {
    return undefined
  }
}

const TIME_FIELDS = ['dtstart', 'dtend', 'duration', 'rrule', 'rdate', 'exrule']
const ORGANIZER_FIELDS = [...TIME_FIELDS, 'exdate', 'location', 'organizer', 'sequence']
const fieldsText = (v: ICAL.Component, names: string[]): string =>
  names.flatMap((name) => v.getAllProperties(name).map((p) => p.toICALString())).join('\n')
const copyOf = (comp: ICAL.Component): ICAL.Component => new (getIcal().Component)(structuredClone(comp.toJSON()))

/**
 * Brings the organizer's changes into the stored meeting: times, repeats and place. The person's title, notes and
 * reminders stay. An older invitation than the stored one changes nothing. Returns null when nothing changed.
 */
function applyOrganizerUpdate(storedIcs: string, update: ICAL.Component, uid: string): string | null {
  const ical = getIcal()
  const stored = new ical.Component(ical.parse(storedIcs))
  const before = stored.toString()
  const zones = new Set(stored.getAllSubcomponents('vtimezone').map((z) => String(z.getFirstPropertyValue('tzid'))))
  for (const zone of update.getAllSubcomponents('vtimezone')) {
    if (!zones.has(String(zone.getFirstPropertyValue('tzid')))) stored.addSubcomponent(copyOf(zone))
  }
  for (const entry of update.getAllSubcomponents('vevent')) {
    const date = recurrenceDateOf(entry)
    const target = date === undefined ? entriesOf(stored, uid).find((v) => !v.hasProperty('recurrence-id')) : entryForSeriesDate(stored, uid, date)
    if (!target) {
      stored.addSubcomponent(copyOf(entry))
      continue
    }
    if (Number(entry.getFirstPropertyValue('sequence') ?? 0) < Number(target.getFirstPropertyValue('sequence') ?? 0)) continue
    const sameTimes = fieldsText(entry, TIME_FIELDS) === fieldsText(target, TIME_FIELDS)
    // Dates the person took out stay out, as long as the series still has them
    const skipped = sameTimes ? target.getAllProperties('exdate') : []
    for (const name of ORGANIZER_FIELDS) {
      target.removeAllProperties(name)
      for (const prop of entry.getAllProperties(name)) target.addProperty(new ical.Property(structuredClone(prop.toJSON())))
    }
    const listed = new Set(target.getAllProperties('exdate').map((p) => p.toICALString()))
    for (const prop of skipped) if (!listed.has(prop.toICALString())) target.addProperty(prop)
    if (date !== undefined || sameTimes) continue
    for (const changed of entriesOf(stored, uid)) {
      const changedDate = recurrenceDateOf(changed)
      if (changedDate !== undefined && !hasSeriesDate(target, changedDate)) stored.removeSubcomponent(changed)
    }
  }
  const after = stored.toString()
  return after === before ? null : after
}

/** Gives the stored copy of a meeting, or of one date of it, what the organizer's newer invitation says. */
export async function updateCalDavMeeting(
  account: Account,
  secrets: SecretStore,
  existing: CalendarEvent,
  invite: CalendarInvite,
  db: GlassmailDB
): Promise<{ ok: boolean; error?: string }> {
  const update = ownEntriesOfInvite(invite, account.email)
  const client = update ? await openCalDavClient(account, secrets) : null
  if (!update || !client) return { ok: false, error: 'The calendar could not be reached.' }
  const calendars = await client.fetchCalendars()
  const target = calendars.find((c) => c.url === existing.calendarId)
  const match = target && (await fetchTargetCalDavObject(client, target, invite.uid, existing.caldavObjectUrl))
  if (typeof match?.data !== 'string') return { ok: false, error: 'The meeting was not found on the calendar.' }
  const data = applyOrganizerUpdate(match.data, update, storedUid(invite.uid))
  if (!data) return { ok: true }
  const res = await client.updateCalendarObject({ calendarObject: { ...match, data } })
  if (res?.ok === false) return { ok: false, error: `The calendar refused the new time (HTTP ${res.status}).` }
  // The dates of a series are read from the calendar again
  if (seriesDateOf(existing) === undefined && !isSeries(data)) {
    db.upsertCalendarEvent({
      ...existing,
      location: invite.location ?? existing.location,
      startAt: Date.parse(invite.startIso),
      endAt: Date.parse(invite.endIso)
    })
  }
  return { ok: true }
}

// A server also lists collections for tasks and notes
function holdsEvents(c: { components?: string[] }): boolean {
  return !c.components?.length || c.components.includes('VEVENT')
}

export async function createCalDavEvent(
  account: Account,
  secrets: SecretStore,
  payload: CreateCalendarEventPayload,
  db: GlassmailDB,
  // The meeting this is a copy of. Its id is kept, so a server that files invites itself does not end up with two
  invite?: CalendarInvite
): Promise<{ ok: boolean; id?: string; error?: string }> {
  const client = await openCalDavClient(account, secrets)
  if (!client) return { ok: false, error: 'CalDAV credentials or server URL missing.' }

  let calendars = (await client.fetchCalendars()).filter(holdsEvents)
  // A new account at some providers has a calendar address but no calendar in it yet
  const home =
    calendars.length === 0
      ? (await client.createAccount({ account: { serverUrl: normalizeCalDavUrl(account.caldavUrl) || account.caldavUrl!.trim(), accountType: 'caldav' } })).homeUrl
      : undefined
  if (home) {
    await client.makeCalendar({ url: new URL('calendar/', home.endsWith('/') ? home : `${home}/`).href, props: { displayname: 'Calendar' } })
    calendars = (await client.fetchCalendars()).filter(holdsEvents)
  }
  const target = calendars.find((c) => c.url === payload.calendarId) || calendars[0]
  if (!target?.url) {
    return { ok: false, error: 'EveryBox found no calendar at the calendar address of this account, and could not create one there.' }
  }

  const uid = invite?.uid || `everybox-${Date.now()}@local`
  const meeting = invite?.organizerEmail
    ? {
        organizerEmail: invite.organizerEmail,
        organizerName: invite.organizerName,
        own: account.email,
        partstat: invite.status || 'NEEDS-ACTION',
        // Someone invited through a group address is not on the list; added to it, they would later seem taken off it
        isListed: Boolean(invite.attendees?.some((a) => a.email.trim().toLowerCase() === account.email.trim().toLowerCase()))
      }
    : undefined
  const filename = `${invite?.uid ? createHash('sha256').update(uid).digest('hex').slice(0, 40) : uid}.ics`
  const ownCopy = invite ? ownCopyOfInvite(invite, account.email) : null
  const iCalString = ownCopy || buildCalDavVEventIcs(uid, payload, meeting)

  const createRes = await client.createCalendarObject({
    calendar: target,
    filename,
    iCalString
  })
  if (createRes && !createRes.ok) {
    // Many servers file an invitation themselves; then only the answer is missing
    const there =
      invite && [409, 412].includes(createRes.status) ? await fetchTargetCalDavObject(client, target, uid, undefined) : null
    if (typeof there?.data !== 'string') return { ok: false, error: `CalDAV create failed (HTTP ${createRes.status})` }
    if (meeting?.isListed && (invite!.status === 'ACCEPTED' || invite!.status === 'TENTATIVE')) {
      const answer = invite!.status === 'ACCEPTED' ? 'accepted' : 'tentative'
      const data = patchCalDavAttendeePartstat(there.data, uid, account.email, account.name || undefined, answer, inviteDateOf(invite!.rawIcs))
      const answered = await client.updateCalendarObject({ calendarObject: { ...there, data } })
      if (answered?.ok === false) return { ok: false, error: `the calendar has the meeting but refused your answer (HTTP ${answered.status}).` }
    }
    return { ok: true }
  }
  // The dates of a series are worked out when the calendar is read, which the next sync does
  if (repeatOf(payload) || (ownCopy && isSeries(ownCopy))) return { ok: true }

  const baseCollectionUrl = target.url.endsWith('/') ? target.url : `${target.url}/`
  const caldavObjectUrl =
    createRes?.url && createRes.url.trim() ? createRes.url.trim() : new URL(`./${filename}`, baseCollectionUrl).href
  const caldavEtag = createRes?.headers?.get('etag') || undefined

  const id = `${account.id}|caldav|${target.url}|${uid}`
  const { description, descriptionHtml } = normalizeEventDescription(payload.description || '')
  const meetingUrl = invite?.meetingUrl || extractMeetingUrl(`${payload.location || ''}\n${description}`, descriptionHtml)
  db.upsertCalendarEvent({
    id,
    accountId: account.id,
    calendarId: target.url,
    calendarName: String(target.displayName || 'CalDAV'),
    remoteId: uid,
    title: payload.title,
    description,
    descriptionHtml,
    location: payload.location || '',
    meetingUrl,
    organizer: meeting
      ? { name: meeting.organizerName, email: meeting.organizerEmail }
      : invite
        ? undefined
        : { name: account.name || undefined, email: account.email },
    startAt: payload.startAt,
    endAt: payload.endAt,
    allDay: payload.allDay,
    attendees: meeting?.isListed
      ? [{ email: meeting.own, status: normalizeAttendeeStatus(meeting.partstat) }]
      : (payload.attendees || []).map((email) => ({ email })),
    status: 'confirmed',
    source: 'caldav',
    readOnly: false,
    caldavObjectUrl,
    caldavEtag
  })
  return { ok: true, id }
}

function matchesCalDavUid(obj: { url?: string; data?: unknown }, uid: string): boolean {
  if (typeof obj.data === 'string') {
    // A long id goes on over several lines
    const ids = obj.data.replace(/\r?\n[ \t]/g, '').matchAll(/^UID:([^\r\n]+)/gm)
    for (const [, id] of ids) if (storedUid(id.trim()) === storedUid(uid)) return true
  }
  if (typeof obj.url === 'string' && obj.url.endsWith(`/${uid}.ics`)) {
    return true
  }
  return false
}

function rsvpStatusToPartstat(response: CalendarRsvpStatus): 'ACCEPTED' | 'TENTATIVE' | 'DECLINED' {
  if (response === 'accepted') return 'ACCEPTED'
  if (response === 'tentative') return 'TENTATIVE'
  return 'DECLINED'
}

function stripMailtoPrefix(val: string): string {
  return val.replace(/^mailto:/i, '').trim()
}

const uidOf = (v: ICAL.Component): string => storedUid(String(v.getFirstPropertyValue('uid') || '').trim())

function findMatchingVEvent(comp: ICAL.Component, uid: string): ICAL.Component | null {
  const vevents = comp.getAllSubcomponents('vevent')
  if (vevents.length === 0) return null
  const byUid = vevents.filter((v) => uidOf(v) === storedUid(uid.trim()))
  if (byUid.length > 0) {
    return byUid.find((v) => !v.getFirstProperty('recurrence-id')) || byUid[0]
  }
  return vevents.find((v) => !v.getFirstProperty('recurrence-id')) || vevents[0]
}

type StoredEventKey = Pick<CalendarEvent, 'accountId' | 'source' | 'calendarId' | 'remoteId'>

/** The id under which one date of a series is stored. */
export const seriesDateId = (event: StoredEventKey, date: number | ''): string =>
  `${event.accountId}|${event.source}|${event.calendarId}|${event.remoteId}|${date}`

/** The date of a series a stored event stands for, as the series gives it. Undefined for an event that is not in one. */
export function seriesDateOf(event: CalendarEvent): number | undefined {
  const prefix = seriesDateId(event, '')
  const date = event.id.startsWith(prefix) && event.id !== prefix ? Number(event.id.slice(prefix.length)) : NaN
  return Number.isFinite(date) ? date : undefined
}

const recurrenceDateOf = (v: ICAL.Component): number | undefined =>
  (v.getFirstPropertyValue('recurrence-id') as ICAL.Time | null)?.toJSDate().getTime()

/** The entries of one meeting: its series and the dates that were changed. */
const entriesOf = (comp: ICAL.Component, uid: string): ICAL.Component[] =>
  comp.getAllSubcomponents('vevent').filter((v) => uidOf(v) === storedUid(uid))

/** Whether the series, as it is now, still has this date. */
function hasSeriesDate(master: ICAL.Component, dateMs: number): boolean {
  if (!master.hasProperty('rrule') && !master.hasProperty('rdate')) return false
  return withinRecurLimits(() => {
    const event = new (getIcal().Event)(master, { exceptions: [] })
    const startAt = event.startDate.toJSDate().getTime()
    const dates = event.iterator(computeFastForwardIterStart(master, event.startDate, startAt, dateMs))
    for (let next = dates.next(); next; next = dates.next()) {
      const at = next.toJSDate().getTime()
      if (at >= dateMs) return at === dateMs
    }
    return false
  })
}

const DATE_GONE = 'This date is no longer in the series. Sync calendars and try again.'

/** One date of a series: its own entry if it was changed before, and the series if that still has the date. */
function findSeriesDate(comp: ICAL.Component, uid: string, dateMs: number): { master?: ICAL.Component; changed?: ICAL.Component } {
  const entries = entriesOf(comp, uid)
  const master = entries.find((v) => !v.hasProperty('recurrence-id'))
  const changed = entries.find((v) => recurrenceDateOf(v) === dateMs)
  return { master: master && (changed || hasSeriesDate(master, dateMs)) ? master : undefined, changed }
}

// Names a date of a series the way its start is written: servers and other apps match the two
function seriesDateProperty(name: 'recurrence-id' | 'exdate' | 'dtstart', master: ICAL.Component, dateMs: number): ICAL.Property {
  const ical = getIcal()
  const start = new ical.Event(master, { exceptions: [] }).startDate
  const prop = new ical.Property(name)
  if (start.isDate) {
    prop.setValue(ical.Time.fromDateString(formatLocalYmdDash(dateMs)))
    return prop
  }
  const isFloating = start.zone === ical.Timezone.localTimezone
  const time = ical.Time.fromJSDate(new Date(dateMs), !isFloating)
  prop.setValue(isFloating ? time : time.convertToZone(start.zone))
  const tzid = master.getFirstProperty('dtstart')?.getParameter('tzid')
  if (tzid) prop.setParameter('tzid', tzid)
  return prop
}

/** The entry for one date of a series, made from the series when that date was never changed before. */
function entryForSeriesDate(comp: ICAL.Component, uid: string, dateMs: number): ICAL.Component | null {
  const { master, changed } = findSeriesDate(comp, uid, dateMs)
  if (changed || !master) return changed ?? null
  const entry = copyOf(master)
  for (const name of ['rrule', 'rdate', 'exdate', 'exrule']) entry.removeAllProperties(name)
  entry.addProperty(seriesDateProperty('recurrence-id', master, dateMs))
  // The copy starts where the series does; it belongs on its own date, for as long as the others last
  const start = seriesDateProperty('dtstart', master, dateMs)
  entry.removeAllProperties('dtstart')
  entry.addProperty(start)
  if (entry.hasProperty('dtend')) {
    const end = seriesDateProperty('dtstart', master, dateMs).getFirstValue() as ICAL.Time
    end.addDuration(new (getIcal().Event)(master, { exceptions: [] }).duration)
    const endProp = new (getIcal().Property)('dtend')
    endProp.setValue(end)
    const tzid = start.getParameter('tzid')
    if (tzid) endProp.setParameter('tzid', tzid)
    entry.removeAllProperties('dtend')
    entry.addProperty(endProp)
  }
  comp.addSubcomponent(entry)
  return entry
}

/** The series without one of its dates, or null when nothing is left of it. */
export function removeSeriesDate(rawIcs: string, uid: string, dateMs: number): string | null {
  const ical = getIcal()
  const comp = new ical.Component(ical.parse(rawIcs))
  const { master, changed } = findSeriesDate(comp, uid, dateMs)
  if (!master && !changed) throw new Error(DATE_GONE)
  if (changed) comp.removeSubcomponent(changed)
  if (master) master.addProperty(seriesDateProperty('exdate', master, dateMs))
  return comp.getFirstSubcomponent('vevent') ? comp.toString() : null
}

/**
 * Patches an existing VCALENDAR/VEVENT in-place using ical.js so RRULE, EXDATE, VALARM,
 * ORGANIZER, ATTENDEE PARTSTAT/CN/ROLE, ATTACH, CONFERENCE, VTIMEZONE, and custom X-properties
 * are preserved instead of being overwritten with a bare VEVENT.
 */
export function patchCalDavVEventIcs(
  rawIcs: string,
  uid: string,
  payload: {
    title: string
    description?: string
    location?: string
    startAt: number
    endAt: number
    allDay: boolean
    attendees?: string[]
  },
  /** `seriesDate` changes only that date of a series; `own` is the address of the person making the change */
  { seriesDate, own }: { seriesDate?: number; own?: string } = {}
): string {
  const ical = getIcal()
  const jcal = ical.parse(rawIcs)
  const comp = new ical.Component(jcal)
  const vevent = seriesDate === undefined ? findMatchingVEvent(comp, uid) : entryForSeriesDate(comp, uid, seriesDate)
  if (!vevent) {
    if (seriesDate !== undefined) throw new Error(DATE_GONE)
    return buildCalDavVEventIcs(uid, payload)
  }

  // Update DTSTAMP
  vevent.removeAllProperties('dtstamp')
  const dtstampProp = new ical.Property('dtstamp')
  dtstampProp.setValue(ical.Time.fromJSDate(new Date(), true))
  vevent.addProperty(dtstampProp)

  // Update DTSTART / DTEND (remove DURATION to stay RFC 5545 valid)
  vevent.removeAllProperties('dtstart')
  vevent.removeAllProperties('dtend')
  vevent.removeAllProperties('duration')

  if (payload.allDay) {
    const startProp = new ical.Property('dtstart')
    startProp.setValue(ical.Time.fromDateString(formatLocalYmdDash(payload.startAt)))
    vevent.addProperty(startProp)

    const endProp = new ical.Property('dtend')
    endProp.setValue(ical.Time.fromDateString(formatLocalAllDayEndYmdDash(payload.startAt, payload.endAt)))
    vevent.addProperty(endProp)
  } else {
    const startProp = new ical.Property('dtstart')
    startProp.setValue(ical.Time.fromJSDate(new Date(payload.startAt), true))
    vevent.addProperty(startProp)

    const endProp = new ical.Property('dtend')
    endProp.setValue(ical.Time.fromJSDate(new Date(payload.endAt), true))
    vevent.addProperty(endProp)
  }

  // Update SUMMARY, LOCATION, DESCRIPTION
  vevent.updatePropertyWithValue('summary', payload.title)
  if (payload.location) {
    vevent.updatePropertyWithValue('location', payload.location)
  } else {
    vevent.removeAllProperties('location')
  }
  if (payload.description) {
    vevent.updatePropertyWithValue('description', payload.description)
  } else {
    vevent.removeAllProperties('description')
  }

  // Update ATTENDEE only when explicitly supplied; preserve existing ATTENDEE properties
  // (including PARTSTAT, CN, ROLE, RSVP, CUTYPE) for retained attendees.
  if (payload.attendees !== undefined) {
    const existingProps = vevent.getAllProperties('attendee')
    const byEmail = new Map<string, ICAL.Property>()
    for (const prop of existingProps) {
      const email = stripMailtoPrefix(String(prop.getFirstValue() || '')).toLowerCase()
      if (email && !byEmail.has(email)) byEmail.set(email, prop)
    }
    vevent.removeAllProperties('attendee')
    const seen = new Set<string>()
    for (const raw of payload.attendees) {
      const email = sanitizeIcsSingleLine(raw)
      if (!email) continue
      const key = email.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      const existingProp = byEmail.get(key)
      if (existingProp) {
        vevent.addProperty(existingProp)
      } else {
        const prop = new ical.Property('attendee')
        prop.setValue(`mailto:${email}`)
        vevent.addProperty(prop)
      }
    }
  }

  // Bump SEQUENCE if present. It counts the organizer's changes: raised by a guest, their next one would look old
  const organizer = stripMailtoPrefix(String(vevent.getFirstPropertyValue('organizer') || '')).toLowerCase()
  const isOrganizer = !own || !organizer || organizer === own.trim().toLowerCase()
  const seqVal = vevent.getFirstPropertyValue('sequence')
  if (isOrganizer && seqVal !== null && seqVal !== undefined) {
    const nextSeq = Number(seqVal)
    if (Number.isFinite(nextSeq)) {
      vevent.updatePropertyWithValue('sequence', nextSeq + 1)
    }
  }

  return comp.toString()
}

export function patchCalDavAttendeePartstat(
  rawIcs: string,
  uid: string,
  attendeeEmail: string,
  attendeeName: string | undefined,
  response: CalendarRsvpStatus,
  /** Answers for this date of a series only */
  seriesDate?: number
): string {
  const ical = getIcal()
  const jcal = ical.parse(rawIcs)
  const comp = new ical.Component(jcal)
  const whole = findMatchingVEvent(comp, uid)
  // The calendar may hold just that date, as a meeting of its own
  const isOneOfSeries = seriesDate !== undefined && whole && (whole.hasProperty('rrule') || whole.hasProperty('rdate') || whole.hasProperty('recurrence-id'))
  const vevent = isOneOfSeries ? entryForSeriesDate(comp, uid, seriesDate) : whole
  if (!vevent) {
    if (isOneOfSeries) throw new Error(DATE_GONE)
    return rawIcs
  }

  const partstat = rsvpStatusToPartstat(response)
  const targetEmail = sanitizeIcsSingleLine(attendeeEmail).toLowerCase()
  const ownEntries = (v: ICAL.Component): ICAL.Property[] =>
    v.getAllProperties('attendee').filter((p) => stripMailtoPrefix(String(p.getFirstValue() || '')).toLowerCase() === targetEmail)
  const answerIn = (v: ICAL.Component): string => String(ownEntries(v)[0]?.getParameter('partstat') || '')

  // An answer for the series also counts for its changed dates, except those answered differently
  const sameAnswer = vevent === whole ? entriesOf(comp, uid).filter((v) => v !== whole && ownEntries(v).length > 0 && answerIn(v) === answerIn(whole)) : []
  for (const v of [vevent, ...sameAnswer]) for (const prop of ownEntries(v)) prop.setParameter('partstat', partstat)
  const updated = ownEntries(vevent).length > 0

  if (!updated && targetEmail) {
    const prop = new ical.Property('attendee')
    prop.setParameter('partstat', partstat)
    if (attendeeName?.trim()) {
      prop.setParameter('cn', sanitizeIcsSingleLine(attendeeName))
    }
    prop.setValue(`mailto:${sanitizeIcsSingleLine(attendeeEmail)}`)
    vevent.addProperty(prop)
  }

  vevent.removeAllProperties('dtstamp')
  const dtstampProp = new ical.Property('dtstamp')
  dtstampProp.setValue(ical.Time.fromJSDate(new Date(), true))
  vevent.addProperty(dtstampProp)

  return comp.toString()
}

export function buildItipReplyIcs(input: {
  uid: string
  summary: string
  startAt: number
  endAt: number
  allDay: boolean
  organizerEmail: string
  organizerName?: string
  attendeeEmail: string
  attendeeName?: string
  response: CalendarRsvpStatus
  /** The date of the series this answers; without it the answer is for the whole meeting */
  seriesDate?: number
}): string {
  const fmtUtc = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
  const dateLines = input.allDay
    ? [
        `DTSTART;VALUE=DATE:${formatLocalIcsDate(input.startAt)}`,
        `DTEND;VALUE=DATE:${formatLocalAllDayEndIcsDate(input.startAt, input.endAt)}`
      ]
    : [`DTSTART:${fmtUtc(input.startAt)}`, `DTEND:${fmtUtc(input.endAt)}`]

  const orgEmail = sanitizeIcsSingleLine(input.organizerEmail)
  const orgCn = input.organizerName ? `;CN=${quoteIcsParamValue(input.organizerName)}` : ''
  const attEmail = sanitizeIcsSingleLine(input.attendeeEmail)
  const attCn = input.attendeeName ? `;CN=${quoteIcsParamValue(input.attendeeName)}` : ''
  const partstat = rsvpStatusToPartstat(input.response)

  return (
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//EveryBox//Calendar//EN',
      'METHOD:REPLY',
      'BEGIN:VEVENT',
      `UID:${sanitizeIcsSingleLine(input.uid)}`,
      ...(input.seriesDate === undefined
        ? []
        : [input.allDay ? `RECURRENCE-ID;VALUE=DATE:${formatLocalIcsDate(input.seriesDate)}` : `RECURRENCE-ID:${fmtUtc(input.seriesDate)}`]),
      `DTSTAMP:${fmtUtc(Date.now())}`,
      ...dateLines,
      `SUMMARY:${escapeIcsText(input.summary || '(No title)')}`,
      ...(orgEmail ? [`ORGANIZER${orgCn}:mailto:${orgEmail}`] : []),
      `ATTENDEE;PARTSTAT=${partstat}${attCn}:mailto:${attEmail}`,
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n') + '\r\n'
  )
}

/**
 * An iTIP counter-proposal (RFC 5546 METHOD:COUNTER): the invited person keeps the meeting's UID and
 * organizer and offers another start and end. The organizer's calendar can accept or decline it.
 */
export function buildItipCounterIcs(input: {
  uid: string
  summary: string
  proposedStartAt: number
  proposedEndAt: number
  allDay: boolean
  organizerEmail: string
  organizerName?: string
  attendeeEmail: string
  attendeeName?: string
  location?: string
  comment?: string
}): string {
  const fmtUtc = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
  const dateLines = input.allDay
    ? [
        `DTSTART;VALUE=DATE:${formatLocalIcsDate(input.proposedStartAt)}`,
        `DTEND;VALUE=DATE:${formatLocalAllDayEndIcsDate(input.proposedStartAt, input.proposedEndAt)}`
      ]
    : [`DTSTART:${fmtUtc(input.proposedStartAt)}`, `DTEND:${fmtUtc(input.proposedEndAt)}`]

  const orgEmail = sanitizeIcsSingleLine(input.organizerEmail)
  const orgCn = input.organizerName ? `;CN=${quoteIcsParamValue(input.organizerName)}` : ''
  const attEmail = sanitizeIcsSingleLine(input.attendeeEmail)
  const attCn = input.attendeeName ? `;CN=${quoteIcsParamValue(input.attendeeName)}` : ''
  const location = input.location?.trim()
  const comment = input.comment?.trim()

  return (
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//EveryBox//Calendar//EN',
      'METHOD:COUNTER',
      'BEGIN:VEVENT',
      `UID:${sanitizeIcsSingleLine(input.uid)}`,
      `DTSTAMP:${fmtUtc(Date.now())}`,
      ...dateLines,
      `SUMMARY:${escapeIcsText(input.summary || '(No title)')}`,
      ...(location ? [`LOCATION:${escapeIcsText(location)}`] : []),
      ...(orgEmail ? [`ORGANIZER${orgCn}:mailto:${orgEmail}`] : []),
      `ATTENDEE;PARTSTAT=TENTATIVE${attCn}:mailto:${attEmail}`,
      ...(comment ? [`COMMENT:${escapeIcsText(comment)}`] : []),
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n') + '\r\n'
  )
}

/**
 * The calendar text of a received invite, made ready to send on to someone else: it must be one
 * calendar holding an event, and it goes out as a request (the organizer and UID stay the
 * original's, so the recipient's reply reaches the organizer). Returns null for anything else.
 */
export function prepareForwardIcs(rawIcs: string): string | null {
  const text = (rawIcs || '').replace(/\r\n|\r|\n/g, '\r\n').trim()
  if (!text || text.length > 1_000_000) return null
  if (!/^BEGIN:VCALENDAR\r\n/i.test(text) || !/\r\nEND:VCALENDAR$/i.test(text)) return null
  if (!/\r\nBEGIN:VEVENT\r\n/i.test(text)) return null
  if ((text.match(/\r\nBEGIN:VCALENDAR\r\n/gi) || []).length > 0) return null
  const lines = text.split('\r\n')
  const methodIdx = lines.findIndex((l) => /^METHOD:/i.test(l))
  if (methodIdx >= 0) {
    lines[methodIdx] = 'METHOD:REQUEST'
  } else {
    lines.splice(1, 0, 'METHOD:REQUEST')
  }
  return lines.join('\r\n') + '\r\n'
}

// One plain address: no display name, no list, nothing that could add a recipient or a header
export const PLAIN_ADDRESS_RE = /^[^\s<>(),;:"@]+@[^\s<>(),;:"@]+\.[^\s<>(),;:"@]+$/

export async function sendItipReplyEmail(
  account: Account,
  secrets: SecretStore,
  input: {
    toEmail: string
    summary: string
    response: CalendarRsvpStatus
    icsContent: string
  }
): Promise<{ ok: boolean; error?: string }> {
  const pass = smtpPassword(account, secrets)
  if (!pass || !account.smtpHost) {
    return { ok: false, error: 'Missing SMTP credentials or host.' }
  }
  const toEmail = sanitizeIcsSingleLine(input.toEmail)
  if (!PLAIN_ADDRESS_RE.test(toEmail)) {
    return { ok: false, error: 'Organizer email address is missing.' }
  }

  const label =
    input.response === 'accepted' ? 'Accepted' : input.response === 'tentative' ? 'Tentative' : 'Declined'
  const transporter = await createSmtpTransport(account, pass)

  await transporter.sendMail({
    from: { name: account.name, address: account.email },
    to: { name: '', address: toEmail },
    subject: `${label}: ${input.summary || 'Meeting'}`,
    text: `${account.name || account.email} ${label.toLowerCase()} "${input.summary || 'Meeting'}".`,
    alternatives: [
      {
        contentType: 'text/calendar; charset=UTF-8; method=REPLY',
        content: input.icsContent
      }
    ],
    attachments: [
      {
        filename: 'invite.ics',
        content: input.icsContent,
        contentType: 'text/calendar; charset=UTF-8; method=REPLY'
      }
    ]
  })
  return { ok: true }
}

async function fetchTargetCalDavObject(
  client: NonNullable<Awaited<ReturnType<typeof openCalDavClient>>>,
  target: { url?: string },
  uid: string,
  objectUrl?: string
): Promise<{ url: string; etag?: string; data?: unknown } | undefined> {
  // Fetch ONLY the target object by URL (calendar-multiget) whenever we have its URL.
  if (objectUrl) {
    const byUrl = await client.fetchCalendarObjects({
      calendar: target as never,
      objectUrls: [objectUrl]
    })
    const exact = byUrl.find((obj) => obj.url === objectUrl || matchesCalDavUid(obj, uid))
    if (exact && typeof exact.url === 'string') return exact
  }
  // Fallback for legacy rows without a stored caldavObjectUrl
  const objects = await client.fetchCalendarObjects({ calendar: target as never })
  const found = objects.find((obj) => matchesCalDavUid(obj, uid))
  return found && typeof found.url === 'string' ? found : undefined
}

export async function updateCalDavEvent(
  account: Account,
  secrets: SecretStore,
  existing: CalendarEvent,
  payload: UpdateCalendarEventPayload,
  db: GlassmailDB
): Promise<{ ok: boolean; error?: string }> {
  const client = await openCalDavClient(account, secrets)
  if (!client) return { ok: false, error: 'CalDAV connection unavailable.' }

  const calendars = await client.fetchCalendars()
  const target = calendars.find((c) => c.url === existing.calendarId) || calendars[0]
  if (!target?.url) return { ok: false, error: 'CalDAV calendar not found.' }

  const uid = existing.remoteId || `everybox-${Date.now()}@local`
  const attendees = mergeCalDavAttendees(existing.attendees, payload.attendees)

  const match = await fetchTargetCalDavObject(client, target, uid, existing.caldavObjectUrl)
  const seriesDate = seriesDateOf(existing)
  // Written anew, one date would take the place of the whole series
  if (seriesDate !== undefined && !(typeof match?.data === 'string' && match.data.trim())) {
    return { ok: false, error: 'The series was not found on the calendar. Sync calendars and try again.' }
  }

  let caldavObjectUrl = existing.caldavObjectUrl
  let caldavEtag = existing.caldavEtag
  if (match) {
    const iCalString =
      typeof match.data === 'string' && match.data.trim()
        ? patchCalDavVEventIcs(match.data, uid, {
            title: payload.title,
            description: payload.description,
            location: payload.location,
            startAt: payload.startAt,
            endAt: payload.endAt,
            allDay: payload.allDay,
            attendees: payload.attendees === undefined ? undefined : attendees.map((a) => a.email)
          }, { seriesDate, own: account.email })
        : buildCalDavVEventIcs(uid, {
            ...payload,
            attendees: attendees.map((a) => a.email)
          })

    const updateRes = await client.updateCalendarObject({
      calendarObject: {
        ...match,
        data: iCalString
      }
    })
    if (updateRes && updateRes.ok === false) {
      return { ok: false, error: `CalDAV update failed (HTTP ${updateRes.status})` }
    }
    caldavObjectUrl = match.url || existing.caldavObjectUrl
    caldavEtag = updateRes?.headers?.get?.('etag') || match.etag || existing.caldavEtag
  } else {
    const iCalString = buildCalDavVEventIcs(uid, {
      ...payload,
      attendees: attendees.map((a) => a.email)
    })
    // Never the event's own id: whoever wrote the event chose it, and it would pick the address written to
    const filename = `everybox-${randomUUID()}.ics`
    const createRes = await client.createCalendarObject({
      calendar: target,
      filename,
      iCalString
    })
    if (createRes && createRes.ok === false) {
      return { ok: false, error: `CalDAV create failed (HTTP ${createRes.status})` }
    }
    const baseCollectionUrl = target.url.endsWith('/') ? target.url : `${target.url}/`
    caldavObjectUrl =
      createRes?.url && createRes.url.trim() ? createRes.url.trim() : new URL(`./${filename}`, baseCollectionUrl).href
    caldavEtag = createRes?.headers?.get?.('etag') || existing.caldavEtag
  }

  const { description, descriptionHtml } = normalizeEventDescription(payload.description || '')
  const meetingUrl = extractMeetingUrl(`${payload.location || ''}\n${description}`, descriptionHtml)
  db.upsertCalendarEvent({
    id: existing.id,
    accountId: account.id,
    calendarId: existing.calendarId,
    calendarName: existing.calendarName,
    remoteId: uid,
    title: payload.title,
    description,
    descriptionHtml,
    location: payload.location || '',
    meetingUrl,
    htmlLink: existing.htmlLink,
    organizer: existing.organizer,
    startAt: payload.startAt,
    endAt: payload.endAt,
    allDay: payload.allDay,
    attendees,
    attachments: existing.attachments,
    status: existing.status,
    source: 'caldav',
    readOnly: existing.readOnly,
    caldavObjectUrl,
    caldavEtag
  })
  return { ok: true }
}

export async function respondCalDavEvent(
  account: Account,
  secrets: SecretStore,
  existing: CalendarEvent,
  response: CalendarRsvpStatus,
  db: GlassmailDB,
  seriesDate?: number
): Promise<CalendarRsvpResult> {
  const client = await openCalDavClient(account, secrets)
  if (!client) return { ok: false, eventId: existing.id, error: 'CalDAV connection unavailable.' }

  const calendars = await client.fetchCalendars()
  const target = calendars.find((c) => c.url === existing.calendarId) || calendars[0]
  if (!target?.url) return { ok: false, eventId: existing.id, error: 'CalDAV calendar not found.' }

  const uid = existing.remoteId || existing.id
  const match = await fetchTargetCalDavObject(client, target, uid, existing.caldavObjectUrl)
  if (!match || typeof match.data !== 'string' || !match.data.trim()) {
    return { ok: false, eventId: existing.id, error: 'CalDAV event object not found on server.' }
  }

  const patchedIcs = patchCalDavAttendeePartstat(match.data, uid, account.email, account.name || undefined, response, seriesDate)
  const updateRes = await client.updateCalendarObject({
    calendarObject: {
      ...match,
      data: patchedIcs
    }
  })
  if (updateRes && updateRes.ok === false) {
    return { ok: false, eventId: existing.id, error: `CalDAV RSVP update failed (HTTP ${updateRes.status})` }
  }

  const selfKey = account.email.trim().toLowerCase()
  let foundSelf = false
  const updatedAttendees = existing.attendees.map((a) => {
    if (a.email.trim().toLowerCase() === selfKey) {
      foundSelf = true
      return { ...a, status: response }
    }
    return a
  })
  if (!foundSelf) {
    updatedAttendees.push({
      name: account.name || undefined,
      email: account.email,
      status: response
    })
  }

  db.upsertCalendarEvent({
    id: existing.id,
    accountId: account.id,
    calendarId: existing.calendarId,
    calendarName: existing.calendarName,
    remoteId: uid,
    title: existing.title,
    description: existing.description,
    descriptionHtml: existing.descriptionHtml,
    location: existing.location,
    meetingUrl: existing.meetingUrl,
    htmlLink: existing.htmlLink,
    organizer: existing.organizer,
    startAt: existing.startAt,
    endAt: existing.endAt,
    allDay: existing.allDay,
    attendees: updatedAttendees,
    attachments: existing.attachments,
    status: existing.status,
    source: 'caldav',
    readOnly: existing.readOnly,
    caldavObjectUrl: match.url || existing.caldavObjectUrl,
    caldavEtag: updateRes?.headers?.get?.('etag') || match.etag || existing.caldavEtag
  })

  return { ok: true, eventId: existing.id }
}

/** Takes one date out of a series; the others stay. */
export async function deleteCalDavSeriesDate(account: Account, secrets: SecretStore, event: CalendarEvent): Promise<void> {
  const seriesDate = seriesDateOf(event)
  const client = await openCalDavClient(account, secrets)
  if (!client) throw new Error('CalDAV credentials or server URL missing.')
  const target = (await client.fetchCalendars()).find((c) => c.url === event.calendarId)
  const match = target && (await fetchTargetCalDavObject(client, target, event.remoteId, event.caldavObjectUrl))
  if (seriesDate === undefined || typeof match?.data !== 'string') {
    throw new Error('The series was not found on the calendar. Sync calendars and try again.')
  }
  const data = removeSeriesDate(match.data, event.remoteId, seriesDate)
  const res = data
    ? await client.updateCalendarObject({ calendarObject: { ...match, data } })
    : await client.deleteCalendarObject({ calendarObject: match })
  if (!res.ok) throw new Error(`CalDAV delete failed (HTTP ${res.status})`)
}

export async function deleteCalDavEvent(
  account: Account,
  secrets: SecretStore,
  event: CalendarEvent
): Promise<void> {
  if (!event.caldavObjectUrl) {
    throw new Error('Missing CalDAV object URL for this event. Sync calendars and try again.')
  }
  const client = await openCalDavClient(account, secrets)
  if (!client) {
    throw new Error('CalDAV credentials or server URL missing.')
  }
  const res = await client.deleteCalendarObject({
    calendarObject: {
      url: event.caldavObjectUrl,
      etag: event.caldavEtag
    }
  })
  if (res.status === 404 || res.status === 410) {
    return
  }
  if (!res.ok) {
    throw new Error(`CalDAV delete failed (HTTP ${res.status})`)
  }
}
