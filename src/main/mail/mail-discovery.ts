import { Resolver } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { DiscoveredMailServers, MailDiscoveryResult } from '../../shared/types'

export interface MxRecordLike {
  exchange: string
  priority: number
}

export interface SrvRecordLike {
  name: string
  port: number
  priority: number
  weight: number
}

export interface MailDnsResolver {
  resolveMx(hostname: string): Promise<MxRecordLike[]>
  resolveSrv(hostname: string): Promise<SrvRecordLike[]>
  cancel?(): void
}

const DEFAULT_TIMEOUT_MS = 3500
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

const GOOGLE_MX_RE =
  /^(?:(?:alt\d+\.)?aspmx\d*\.l\.google\.com|aspmx\d*\.googlemail\.com|smtp\.google\.com|gmr-smtp-in\.l\.google\.com)$/i

const MICROSOFT_MX_RE =
  /^(?:[a-z0-9-]+\.)*(?:mail\.protection\.outlook\.com|mail\.eo\.outlook\.com|olc\.protection\.outlook\.com|mx\.microsoft)$/i

function normalizeHostname(raw: string): string | null {
  const trimmed = raw.trim().replace(/\.+$/, '').toLowerCase()
  if (!trimmed || trimmed.length > 253 || /[\s/\\:@?#]/.test(trimmed)) return null
  if (!URL.canParse(`https://${trimmed}`)) return null
  const ascii = new URL(`https://${trimmed}`).hostname.replace(/\.+$/, '').toLowerCase()
  if (!ascii || ascii.length > 253 || isIP(ascii) !== 0) return null
  const labels = ascii.split('.')
  if (labels.length < 2) return null
  if (!labels.every((label) => LABEL_RE.test(label))) return null
  return ascii
}

function isDisallowedSrvTarget(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost')
}

/** Validates an email address or domain received over IPC and returns the normalized ASCII domain, or null. */
export function extractAndValidateDomain(emailOrDomain: unknown): string | null {
  if (typeof emailOrDomain !== 'string') return null
  const trimmed = emailOrDomain.trim()
  if (!trimmed || trimmed.length > 320 || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return null
  const atIndex = trimmed.lastIndexOf('@')
  if (atIndex !== -1) {
    if (atIndex === 0) return null
    return normalizeHostname(trimmed.slice(atIndex + 1))
  }
  return normalizeHostname(trimmed)
}

/** Matches the lowest-priority MX tier against Google Workspace or Microsoft 365 hosts. */
export function matchMxProvider(records: ReadonlyArray<MxRecordLike>): 'google' | 'microsoft' | null {
  const valid = records
    .filter((r) => typeof r.priority === 'number' && Number.isFinite(r.priority) && typeof r.exchange === 'string')
    .map((r) => ({ priority: r.priority, exchange: r.exchange.trim().replace(/\.+$/, '').toLowerCase() }))
    .filter((r) => r.exchange.length > 0 && r.exchange !== '.')
  if (valid.length === 0) return null

  const lowestPriority = Math.min(...valid.map((r) => r.priority))
  const primary = valid.filter((r) => r.priority === lowestPriority)
  if (primary.every((r) => GOOGLE_MX_RE.test(r.exchange))) return 'google'
  if (primary.every((r) => MICROSOFT_MX_RE.test(r.exchange))) return 'microsoft'
  return null
}

/**
 * Selects the preferred RFC 6186 / RFC 2782 SRV target.
 * Per RFC 6186 §3.4, a target of "." means the service is unavailable at this domain.
 */
export function pickBestSrv(records: ReadonlyArray<SrvRecordLike>): { host: string; port: number } | null {
  const ordered = [...records]
    .filter(
      (r) =>
        typeof r.priority === 'number' &&
        Number.isFinite(r.priority) &&
        typeof r.weight === 'number' &&
        Number.isFinite(r.weight) &&
        typeof r.name === 'string'
    )
    .sort((a, b) => a.priority - b.priority || b.weight - a.weight)

  for (const record of ordered) {
    const rawName = record.name.trim()
    if (rawName === '.' || rawName === '') return null
    const host = normalizeHostname(rawName)
    if (!host || isDisallowedSrvTarget(host)) continue
    if (!Number.isInteger(record.port) || record.port < 1 || record.port > 65535) continue
    return { host, port: record.port }
  }
  return null
}

/**
 * Looks up mail records for a domain using only the computer's configured DNS (no third-party lookup service).
 * Times out after a few seconds and falls back to manual entry.
 */
export async function discoverMailAccount(
  emailOrDomain: unknown,
  opts?: { resolver?: MailDnsResolver; timeoutMs?: number }
): Promise<MailDiscoveryResult> {
  const domain = extractAndValidateDomain(emailOrDomain)
  if (!domain) return { kind: 'manual', domain: '' }

  const timeoutMs = Math.max(100, opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const resolver: MailDnsResolver =
    opts?.resolver ?? new Resolver({ timeout: Math.min(timeoutMs, 2500), tries: 1 })

  const query = async (): Promise<MailDiscoveryResult> => {
    const [mxRes, imapsRes, imapRes, submissionsRes, submissionRes] = await Promise.allSettled([
      resolver.resolveMx(domain),
      resolver.resolveSrv(`_imaps._tcp.${domain}`),
      resolver.resolveSrv(`_imap._tcp.${domain}`),
      resolver.resolveSrv(`_submissions._tcp.${domain}`),
      resolver.resolveSrv(`_submission._tcp.${domain}`)
    ])

    const servers: DiscoveredMailServers = {}
    const imaps = imapsRes.status === 'fulfilled' ? pickBestSrv(imapsRes.value) : null
    const imap = imapRes.status === 'fulfilled' ? pickBestSrv(imapRes.value) : null
    if (imaps) {
      servers.imapHost = imaps.host
      servers.imapPort = imaps.port
      servers.imapSecure = true
    } else if (imap) {
      servers.imapHost = imap.host
      servers.imapPort = imap.port
      servers.imapSecure = false
    }

    const submissions = submissionsRes.status === 'fulfilled' ? pickBestSrv(submissionsRes.value) : null
    const submission = submissionRes.status === 'fulfilled' ? pickBestSrv(submissionRes.value) : null
    if (submissions) {
      servers.smtpHost = submissions.host
      servers.smtpPort = submissions.port
      servers.smtpSecure = true
    } else if (submission) {
      servers.smtpHost = submission.host
      servers.smtpPort = submission.port
      servers.smtpSecure = false
    }

    const hasServers = Boolean(servers.imapHost || servers.smtpHost)
    const mxProvider = mxRes.status === 'fulfilled' ? matchMxProvider(mxRes.value) : null
    if (mxProvider === 'google') {
      return hasServers ? { kind: 'google', domain, servers } : { kind: 'google', domain }
    }
    if (mxProvider === 'microsoft') {
      return hasServers ? { kind: 'microsoft', domain, servers } : { kind: 'microsoft', domain }
    }
    if (hasServers) {
      return { kind: 'imap', domain, servers }
    }
    return { kind: 'manual', domain }
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<MailDiscoveryResult>((resolve) => {
    timer = setTimeout(() => {
      try {
        resolver.cancel?.()
      } catch {
        // ignore cancel errors on closing resolver
      }
      resolve({ kind: 'manual', domain })
    }, timeoutMs)
  })

  try {
    return await Promise.race([query(), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
