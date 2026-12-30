import { regionLocale } from '../../shared/region'

export interface GmailRateLimitInfo {
  isRateLimit: boolean
  retryAfterMs?: number
  reason?: string
  formattedMessage?: string
}

const RATE_LIMIT_REASONS = new Set([
  'ratelimitexceeded',
  'userratelimitexceeded',
  'quotaexceeded',
  'dailylimitexceeded'
])

// Fallback exponential backoff schedule when Google omits a Retry-After timestamp
const FALLBACK_BACKOFF_MS = [
  2 * 60_000, // 2 min
  5 * 60_000, // 5 min
  15 * 60_000, // 15 min
  30 * 60_000 // 30 min
]

const MIN_RATE_LIMIT_WAIT_MS = 60_000
const MAX_RATE_LIMIT_WAIT_MS = 6 * 60 * 60_000
const RETRY_AFTER_BUFFER_MS = 15_000

function collectErrorStrings(err: unknown): string[] {
  const out: string[] = []
  if (!err || typeof err !== 'object') {
    if (err !== undefined && err !== null) out.push(String(err))
    return out
  }
  const e = err as Record<string, unknown>
  if (typeof e.message === 'string') out.push(e.message)
  if (Array.isArray(e.errors)) {
    for (const item of e.errors) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>
        if (typeof rec.message === 'string') out.push(rec.message)
        if (typeof rec.reason === 'string') out.push(rec.reason)
      }
    }
  }
  const resp = e.response as Record<string, unknown> | undefined
  const data = resp?.data as Record<string, unknown> | undefined
  const apiErr = data?.error as Record<string, unknown> | undefined
  if (typeof apiErr?.message === 'string') out.push(apiErr.message)
  if (Array.isArray(apiErr?.errors)) {
    for (const item of apiErr.errors) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>
        if (typeof rec.message === 'string') out.push(rec.message)
        if (typeof rec.reason === 'string') out.push(rec.reason)
      }
    }
  }
  return out
}

function getHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined
  const e = err as Record<string, unknown>
  const resp = e.response as Record<string, unknown> | undefined
  const candidates = [e.status, e.code, resp?.status]
  for (const c of candidates) {
    const num = Number(c)
    if (Number.isFinite(num) && num >= 100 && num <= 599) return num
  }
  return undefined
}

function getRetryAfterHeader(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined
  const e = err as Record<string, unknown>
  const resp = e.response as Record<string, unknown> | undefined
  const headers = resp?.headers as Record<string, unknown> | { get?: (k: string) => string | null } | undefined
  if (!headers) return undefined
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const val = (headers as { get: (k: string) => string | null }).get('retry-after')
    if (val) return val
  }
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() === 'retry-after' && typeof v === 'string' && v.trim()) {
      return v.trim()
    }
  }
  return undefined
}

function getErrorReasons(err: unknown): string[] {
  const reasons: string[] = []
  if (!err || typeof err !== 'object') return reasons
  const e = err as Record<string, unknown>
  const collect = (arr: unknown) => {
    if (!Array.isArray(arr)) return
    for (const item of arr) {
      if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).reason === 'string') {
        reasons.push(String((item as Record<string, unknown>).reason).toLowerCase())
      }
    }
  }
  collect(e.errors)
  const resp = e.response as Record<string, unknown> | undefined
  const data = resp?.data as Record<string, unknown> | undefined
  const apiErr = data?.error as Record<string, unknown> | undefined
  collect(apiErr?.errors)
  return reasons
}

export function isGmailNotFoundError(err: unknown): boolean {
  const status = getHttpStatus(err)
  if (status === 404) return true
  const texts = collectErrorStrings(err).join(' ').toLowerCase()
  return texts.includes('not found') && texts.includes('404')
}

export function formatRetryTime(targetMs: number): string {
  try {
    return new Date(targetMs).toLocaleTimeString(regionLocale(), { hour: 'numeric', minute: '2-digit' })
  } catch {
    return new Date(targetMs).toISOString()
  }
}

export function parseGmailRateLimit(
  err: unknown,
  nowMs = Date.now(),
  consecutiveCount = 1
): GmailRateLimitInfo {
  const status = getHttpStatus(err)
  const reasons = getErrorReasons(err)
  const texts = collectErrorStrings(err)
  const joined = texts.join(' ')
  const lower = joined.toLowerCase()

  const hasRateReason = reasons.some((r) => RATE_LIMIT_REASONS.has(r))
  const hasRateText =
    lower.includes('user-rate limit exceeded') ||
    lower.includes('rate limit exceeded') ||
    lower.includes('too many requests') ||
    lower.includes('quota exceeded')

  const isRateLimit = status === 429 || (status === 403 && (hasRateReason || hasRateText)) || hasRateReason || hasRateText
  if (!isRateLimit) {
    return { isRateLimit: false }
  }

  let retryAfterMs: number | undefined

  // 1. Parse explicit Google ISO timestamp: "Retry after 2026-11-25T22:34:00.531Z"
  const isoMatch = joined.match(/retry\s+after\s+(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2}))/i)
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1])
    if (Number.isFinite(parsed) && parsed > nowMs) {
      retryAfterMs = parsed + RETRY_AFTER_BUFFER_MS
    }
  }

  // 2. Parse HTTP Retry-After header (seconds or HTTP-date)
  if (retryAfterMs === undefined) {
    const hdr = getRetryAfterHeader(err)
    if (hdr) {
      if (/^\d+$/.test(hdr)) {
        const secs = Number(hdr)
        if (Number.isFinite(secs) && secs > 0) {
          retryAfterMs = nowMs + secs * 1000 + RETRY_AFTER_BUFFER_MS
        }
      } else {
        const parsed = Date.parse(hdr)
        if (Number.isFinite(parsed) && parsed > nowMs) {
          retryAfterMs = parsed + RETRY_AFTER_BUFFER_MS
        }
      }
    }
  }

  // 3. Exponential backoff fallback when no explicit timestamp is returned
  if (retryAfterMs === undefined) {
    const idx = Math.min(Math.max(consecutiveCount - 1, 0), FALLBACK_BACKOFF_MS.length - 1)
    retryAfterMs = nowMs + FALLBACK_BACKOFF_MS[idx]
  }

  // Clamp to sensible bounds
  retryAfterMs = Math.max(nowMs + MIN_RATE_LIMIT_WAIT_MS, Math.min(nowMs + MAX_RATE_LIMIT_WAIT_MS, retryAfterMs))

  const reason = reasons[0] || (status === 429 ? 'rateLimitExceeded' : 'userRateLimitExceeded')
  const formattedMessage = `Gmail rate-limited — paused until ${formatRetryTime(retryAfterMs)}`

  return {
    isRateLimit: true,
    retryAfterMs,
    reason,
    formattedMessage
  }
}

export function computeGenericErrorBackoffMs(consecutiveCount: number, nowMs = Date.now()): number {
  const schedule = [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000]
  const idx = Math.min(Math.max(consecutiveCount - 1, 0), schedule.length - 1)
  return nowMs + schedule[idx]
}

// ---- Adaptive Gmail per-minute quota pacer ----

export const GMAIL_PACED_UNITS_PER_MINUTE = 5_400
export const GMAIL_PACER_WINDOW_MS = 60_000
const MAX_PER_MINUTE_EXPLICIT_WAIT_MS = 120_000
const DEFAULT_PACER_RETRY_BASE_MS = 2_000
const DEFAULT_PACER_RETRY_CAP_MS = 15_000
const MAX_PACER_RETRIES = 4

export interface GmailPerMinuteQuotaCheck {
  isPerMinute: boolean
  explicitRetryAfterMs?: number
}

/**
 * Extracts an explicit Retry-After target timestamp from a Gmail error (either an ISO
 * `"Retry after ..."` string in the body or an HTTP `Retry-After` header) without applying
 * the 2/5/15/30-min fallback lockout schedule.
 */
export function getExplicitGmailRetryAfterMs(err: unknown, nowMs = Date.now()): number | undefined {
  const joined = collectErrorStrings(err).join(' ')
  const isoMatch = joined.match(/retry\s+after\s+(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2}))/i)
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1])
    if (Number.isFinite(parsed) && parsed > nowMs) {
      return parsed
    }
  }
  const hdr = getRetryAfterHeader(err)
  if (hdr) {
    if (/^\d+$/.test(hdr)) {
      const secs = Number(hdr)
      if (Number.isFinite(secs) && secs > 0) {
        return nowMs + secs * 1000
      }
    } else {
      const parsed = Date.parse(hdr)
      if (Number.isFinite(parsed) && parsed > nowMs) {
        return parsed
      }
    }
  }
  return undefined
}

/**
 * Classifies whether a Gmail error is a short-term per-minute quota refusal (safe for the
 * adaptive token-bucket pacer to smooth over and retry) vs. a non-per-minute refusal
 * (`dailyLimitExceeded` or an explicit multi-minute/multi-hour lockout timestamp) that must
 * escalate directly to the standard full-account lockout backoff.
 */
export function classifyGmailPerMinuteQuotaError(err: unknown, nowMs = Date.now()): GmailPerMinuteQuotaCheck {
  const status = getHttpStatus(err)
  const reasons = getErrorReasons(err)
  const joined = collectErrorStrings(err).join(' ')
  const lower = joined.toLowerCase()

  if (reasons.includes('dailylimitexceeded') || /\bdaily\s+(?:user\s+)?limit\b/i.test(joined)) {
    return { isPerMinute: false }
  }

  const hasRateReason = reasons.some((r) => RATE_LIMIT_REASONS.has(r))
  const hasRateText =
    lower.includes('user-rate limit exceeded') ||
    lower.includes('rate limit exceeded') ||
    lower.includes('too many requests') ||
    lower.includes('quota exceeded')

  const isRateLimit =
    status === 429 || (status === 403 && (hasRateReason || hasRateText)) || hasRateReason || hasRateText
  if (!isRateLimit) {
    return { isPerMinute: false }
  }

  const explicitRetryAfterMs = getExplicitGmailRetryAfterMs(err, nowMs)
  if (explicitRetryAfterMs !== undefined && explicitRetryAfterMs - nowMs > MAX_PER_MINUTE_EXPLICIT_WAIT_MS) {
    // Explicit long server lockout (e.g. 15 min / 4 hour Retry-After): obey via full-account backoff
    return { isPerMinute: false, explicitRetryAfterMs }
  }

  return { isPerMinute: true, explicitRetryAfterMs }
}

interface PacerRuntime {
  now: () => number
  sleep: (ms: number) => Promise<void>
}

const defaultPacerRuntime: PacerRuntime = {
  now: () => Date.now(),
  sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
}

let activePacerRuntime: PacerRuntime = defaultPacerRuntime

/** Overrides clock/sleep for deterministic unit tests; pass null to restore defaults. */
export function setGmailQuotaPacerRuntimeForTests(runtime: Partial<PacerRuntime> | null): void {
  activePacerRuntime = runtime
    ? {
        now: runtime.now ?? defaultPacerRuntime.now,
        sleep: runtime.sleep ?? defaultPacerRuntime.sleep
      }
    : defaultPacerRuntime
}

export function getGmailQuotaPacerNowMs(): number {
  return activePacerRuntime.now()
}

export class GmailQuotaPacer {
  private active = false
  private entries: Array<{ at: number; units: number }> = []
  private windowTotal = 0
  private blockedUntilMs = 0
  private chain: Promise<void> = Promise.resolve()
  private readonly capacity: number
  private readonly windowMs: number

  constructor(
    unitsPerMinute = GMAIL_PACED_UNITS_PER_MINUTE,
    windowMs = GMAIL_PACER_WINDOW_MS
  ) {
    this.capacity = unitsPerMinute
    this.windowMs = windowMs
  }

  isActive(): boolean {
    return this.active
  }

  getAvailableTokens(): number {
    this.prune(activePacerRuntime.now())
    return Math.max(0, this.capacity - this.windowTotal)
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs
    let drop = 0
    while (drop < this.entries.length && this.entries[drop].at <= cutoff) {
      this.windowTotal -= this.entries[drop].units
      drop += 1
    }
    if (drop > 0) {
      this.entries.splice(0, drop)
      if (this.windowTotal < 0) this.windowTotal = 0
    }
  }

  private recordSpend(nowMs: number, cost: number): void {
    this.prune(nowMs)
    const last = this.entries[this.entries.length - 1]
    if (last && nowMs - last.at < 250) {
      last.units += cost
    } else {
      this.entries.push({ at: nowMs, units: cost })
    }
    this.windowTotal += cost
  }

  /**
   * Activates adaptive sliding-window pacing after a per-minute quota refusal and records any
   * server-supplied Retry-After / cooldown floor. Treats the current 60 s window as saturated:
   * real pre-activation spends are already tracked passively, and any remaining shortfall up to
   * `capacity` is seeded as a smooth ramp expiring from the end of the cooldown across `windowMs`
   * so the pacer never admits an immediate 5,400-unit spike right after the first 429.
   */
  activateOnQuotaRefusal(waitUntilMs: number): void {
    const nowMs = activePacerRuntime.now()
    this.active = true
    if (waitUntilMs > this.blockedUntilMs) {
      this.blockedUntilMs = waitUntilMs
    }
    this.prune(nowMs)
    const shortfall = Math.max(0, this.capacity - this.windowTotal)
    if (shortfall > 0) {
      const buckets = 60
      const stepMs = this.windowMs / buckets
      const baseExpire = Math.max(nowMs, this.blockedUntilMs)
      const perBucket = Math.floor(shortfall / buckets)
      let remainder = shortfall - perBucket * buckets
      for (let i = 0; i < buckets; i += 1) {
        const units = perBucket + (remainder > 0 ? 1 : 0)
        if (remainder > 0) remainder -= 1
        if (units <= 0) continue
        this.entries.push({ at: baseExpire + i * stepMs - this.windowMs, units })
        this.windowTotal += units
      }
      this.entries.sort((a, b) => a.at - b.at)
    }
  }

  /**
   * Waits for `units` quota capacity inside a strict 60-second sliding window (`capacity` units
   * max in any `[t, t + windowMs)` interval, even after an idle period). When inactive, passively
   * records spend with zero delay so older higher-quota accounts are never pre-paced while still
   * preserving exact window accounting if a first 429 triggers activation.
   */
  async acquire(units: number): Promise<void> {
    const cost = Math.max(1, Math.min(units, this.capacity))
    if (!this.active) {
      this.recordSpend(activePacerRuntime.now(), cost)
      return
    }
    const run = async (): Promise<void> => {
      if (!this.active) {
        this.recordSpend(activePacerRuntime.now(), cost)
        return
      }
      let nowMs = activePacerRuntime.now()
      if (this.blockedUntilMs > nowMs) {
        const waitMs = this.blockedUntilMs - nowMs
        await activePacerRuntime.sleep(waitMs)
        nowMs = activePacerRuntime.now()
      }

      for (;;) {
        this.prune(nowMs)
        if (this.windowTotal + cost <= this.capacity) break
        const needed = this.windowTotal + cost - this.capacity
        let freed = 0
        let releaseAt = nowMs + this.windowMs
        for (const entry of this.entries) {
          freed += entry.units
          releaseAt = entry.at + this.windowMs
          if (freed >= needed) break
        }
        const waitMs = Math.max(1, releaseAt - nowMs)
        await activePacerRuntime.sleep(waitMs)
        nowMs = activePacerRuntime.now()
        if (this.blockedUntilMs > nowMs) {
          await activePacerRuntime.sleep(this.blockedUntilMs - nowMs)
          nowMs = activePacerRuntime.now()
        }
      }

      this.recordSpend(nowMs, cost)
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }
}

const pacersByAccount = new Map<string, GmailQuotaPacer>()

export function getGmailQuotaPacer(accountId: string): GmailQuotaPacer {
  let pacer = pacersByAccount.get(accountId)
  if (!pacer) {
    pacer = new GmailQuotaPacer()
    pacersByAccount.set(accountId, pacer)
  }
  return pacer
}

export function isGmailQuotaPacerActive(accountId: string): boolean {
  return pacersByAccount.get(accountId)?.isActive() ?? false
}

export function resetGmailQuotaPacers(accountId?: string): void {
  if (accountId) {
    pacersByAccount.delete(accountId)
  } else {
    pacersByAccount.clear()
  }
}

/**
 * Executes a Gmail API request under the account's adaptive quota pacer:
 * - Runs at full speed with zero delay until Gmail returns a per-minute quota refusal.
 * - On the first per-minute quota refusal, activates the 5,400 units / 60s token bucket for
 *   that account, honors any explicit short `Retry-After`, and retries up to `maxRetries` times
 *   without escalating the 2/5/15/30-min full-account lockout backoff.
 * - Non-per-minute refusals (`dailyLimitExceeded`, explicit multi-minute lockouts) rethrow
 *   immediately so standard lockout backoff handles them.
 */
export async function runWithGmailQuotaPacer<T>(
  accountId: string,
  units: number,
  fn: () => Promise<T>,
  opts?: { maxRetries?: number }
): Promise<T> {
  const pacer = getGmailQuotaPacer(accountId)
  const maxRetries = opts?.maxRetries ?? MAX_PACER_RETRIES

  for (let attempt = 0; ; attempt += 1) {
    await pacer.acquire(units)
    try {
      return await fn()
    } catch (err) {
      const nowMs = activePacerRuntime.now()
      const check = classifyGmailPerMinuteQuotaError(err, nowMs)
      if (!check.isPerMinute || attempt >= maxRetries) {
        throw err
      }
      const backoffMs = Math.min(DEFAULT_PACER_RETRY_CAP_MS, DEFAULT_PACER_RETRY_BASE_MS * Math.pow(2, attempt))
      const waitUntilMs =
        check.explicitRetryAfterMs !== undefined
          ? Math.max(check.explicitRetryAfterMs, nowMs + 500)
          : nowMs + backoffMs
      pacer.activateOnQuotaRefusal(waitUntilMs)
    }
  }
}
