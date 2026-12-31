import { createHash, randomBytes, timingSafeEqual } from 'crypto'
import { createServer } from 'http'
import { shell } from 'electron'
import type { SecretStore } from '../security/secrets'

const GRAPH_ROOT = 'https://graph.microsoft.com/v1.0'
// "common" takes personal Outlook.com accounts and work or school accounts alike
const LOGIN_BASE = 'https://login.microsoftonline.com/common/oauth2/v2.0'
const REQUEST_TIMEOUT_MS = 60_000
// One mailbox answers four requests of an app at a time
const MAX_PARALLEL_PER_ACCOUNT = 4
// Bounded exponential backoff for idempotent Graph calls on transient transport/gateway failures
const MAX_RETRY_ATTEMPTS = 3
const RETRY_MIN_DELAY_MS = 150
const RETRY_MAX_DELAY_MS = 600
const RETRYABLE_HTTP_STATUSES = new Set([502, 503, 504])
const TRANSIENT_TRANSPORT_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_SOCKET'])
// Microsoft Graph /$batch hard limit is 20 sub-requests per call
export const GRAPH_BATCH_MAX_REQUESTS = 20
const DEFAULT_BATCH_MAX_RETRY_AFTER_MS = 15_000
const DEFAULT_BATCH_SUBREQUEST_RETRIES = 4

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function retryDelayMs(retryIndex: number, random: () => number = Math.random): number {
  const min = Math.min(RETRY_MAX_DELAY_MS, RETRY_MIN_DELAY_MS * 2 ** retryIndex)
  const max = Math.min(RETRY_MAX_DELAY_MS, min * 2)
  const r = Math.min(1, Math.max(0, random()))
  return Math.round(min + r * (max - min))
}

function isTransientTransportError(err: unknown): boolean {
  if (!(err instanceof Error) || err instanceof GraphError) return false
  let cur: unknown = err
  for (let depth = 0; depth < 4 && cur && typeof cur === 'object'; depth++) {
    const code = (cur as { code?: unknown }).code
    if (typeof code === 'string' && TRANSIENT_TRANSPORT_CODES.has(code)) return true
    cur = (cur as { cause?: unknown }).cause
  }
  const msg = err.message || ''
  return /\bfetch failed\b/i.test(msg) || /\b(?:ECONNRESET|ETIMEDOUT|UND_ERR_SOCKET)\b/.test(msg)
}

function isIdempotentGraphRequest(url: string, request: GraphRequest): boolean {
  const method = (request.method || 'GET').toUpperCase()
  if (method === 'GET' || method === 'PATCH' || method === 'DELETE') return true
  if (method !== 'POST') return false
  let pathname = ''
  try {
    pathname = new URL(url).pathname
  } catch {
    return false
  }
  if (pathname !== '/v1.0/$batch') return false
  const body = request.body as { requests?: Array<{ method?: unknown }> } | undefined
  if (!body || !Array.isArray(body.requests) || body.requests.length === 0) return false
  return body.requests.every((sub) => typeof sub?.method === 'string' && sub.method.toUpperCase() === 'GET')
}

function parseRetryAfterMs(raw: string | null | undefined, now = Date.now()): number | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds * 1000)
  const at = Date.parse(trimmed)
  if (Number.isFinite(at) && at > now) return at - now
  return undefined
}

function getHeaderIgnoreCase(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v
  }
  return undefined
}

/**
 * The id of EveryBox's own registration with Microsoft. It names the app on the sign-in page and is no secret:
 * a desktop app has none, and the sign-in is protected by PKCE.
 */
export const EVERYBOX_MICROSOFT_CLIENT_ID = '52908818-33d9-42ce-a056-7595640d8c9c'

export const MICROSOFT_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'User.Read',
  'Mail.ReadWrite',
  'Mail.Send',
  'Calendars.ReadWrite',
  'Contacts.Read'
]

export interface MicrosoftTokens {
  clientId: string
  accessToken: string
  refreshToken: string
  expiresAt: number
}

export function microsoftClientId(settings: { microsoftOAuthClientId?: string }): string {
  return settings.microsoftOAuthClientId?.trim() || EVERYBOX_MICROSOFT_CLIENT_ID
}

export const microsoftSecretKey = (accountId: string): string => `microsoft_tokens:${accountId}`

/** An answer from Microsoft that is not a success; `retryAt` is when a limited mailbox may be asked again. */
export class GraphError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly retryAt?: number
  ) {
    super(message)
  }
}

export const isGraphNotFound = (err: unknown): boolean =>
  err instanceof GraphError && (err.status === 404 || err.status === 410)

export interface GraphRequest {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  body?: unknown
  /** Extra `Prefer` values, beside the one that asks for ids that survive a move */
  prefer?: string[]
}

/** One mailbox on Microsoft Graph. Paths start at `/me`. */
export interface GraphClient {
  json<T>(pathOrUrl: string, request?: GraphRequest): Promise<T>
  bytes(path: string): Promise<Buffer>
}

async function requestTokens(params: Record<string, string>): Promise<{
  access_token: string
  refresh_token?: string
  expires_in: number
}> {
  const res = await fetch(`${LOGIN_BASE}/token`, {
    method: 'POST',
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })
  const data = (await res.json()) as {
    access_token: string
    refresh_token?: string
    expires_in: number
    error?: string
    error_description?: string
  }
  if (!res.ok) {
    // "invalid_grant" and the like stay in the text: that is how the app knows a new sign-in is needed
    throw new GraphError(
      `Microsoft sign-in failed (${data.error || res.status}): ${(data.error_description || '').split(/\r?\n/)[0].slice(0, 300)}`,
      res.status,
      data.error || ''
    )
  }
  return data
}

const tokenRefreshes = new Map<string, Promise<string>>()

// Callers of one account share a refresh: Microsoft hands out a new refresh token each time, and the last one
// saved must be the last one given.
function accessToken(accountId: string, secrets: SecretStore, stale?: string): Promise<string> {
  const key = microsoftSecretKey(accountId)
  const raw = secrets.get(key)
  if (!raw) return Promise.reject(new Error('Microsoft authorization expired. Please reconnect account.'))
  const tokens = JSON.parse(raw) as MicrosoftTokens
  if (tokens.accessToken !== stale && tokens.expiresAt > Date.now() + 120_000) return Promise.resolve(tokens.accessToken)
  const running = tokenRefreshes.get(accountId)
  if (running) return running
  const refresh = requestTokens({
    client_id: tokens.clientId,
    grant_type: 'refresh_token',
    refresh_token: tokens.refreshToken,
    scope: MICROSOFT_SCOPES.join(' ')
  })
    .then((fresh) => {
      // Removed, or signed in again, while Microsoft was answering
      if (secrets.get(key) === raw) {
        const next: MicrosoftTokens = {
          clientId: tokens.clientId,
          accessToken: fresh.access_token,
          refreshToken: fresh.refresh_token || tokens.refreshToken,
          expiresAt: Date.now() + fresh.expires_in * 1000
        }
        secrets.set(key, JSON.stringify(next))
      }
      return fresh.access_token
    })
    .finally(() => tokenRefreshes.delete(accountId))
  tokenRefreshes.set(accountId, refresh)
  return refresh
}

const slots = new Map<string, { free: number; waiting: (() => void)[] }>()

async function inSlot<T>(accountId: string, run: () => Promise<T>): Promise<T> {
  const slot = slots.get(accountId) ?? { free: MAX_PARALLEL_PER_ACCOUNT, waiting: [] }
  slots.set(accountId, slot)
  if (slot.free > 0) slot.free -= 1
  else await new Promise<void>((resolve) => slot.waiting.push(resolve))
  try {
    return await run()
  } finally {
    const next = slot.waiting.shift()
    if (next) next()
    else slot.free += 1
  }
}

async function graphError(res: Response): Promise<GraphError> {
  const text = await res.text()
  let code = ''
  let message = text.slice(0, 300)
  try {
    const { error } = JSON.parse(text) as { error?: { code?: string; message?: string } }
    code = error?.code || ''
    message = error?.message || message
  } catch {
    // Not JSON: a proxy's page, shown as it is
  }
  const wait = Number(res.headers.get('retry-after'))
  const limited = res.status === 429 || res.status === 503
  return new GraphError(
    code === 'MailboxNotEnabledForRESTAPI' || code === 'MailboxNotSupportedForRESTAPI'
      ? 'This Microsoft account has no Outlook mailbox EveryBox can open.'
      : `Microsoft answered ${res.status}${code ? ` ${code}` : ''}: ${message}`,
    res.status,
    code,
    limited ? Date.now() + (Number.isFinite(wait) && wait > 0 ? wait : 30) * 1000 : undefined
  )
}

export interface GraphClientOptions {
  sleep?: (ms: number) => Promise<void>
  random?: () => number
}

export function createGraphClient(accountId: string, secrets: SecretStore, opts: GraphClientOptions = {}): GraphClient {
  const sleep = opts.sleep ?? defaultSleep
  const random = opts.random ?? Math.random

  const send = async <T>(
    pathOrUrl: string,
    request: GraphRequest,
    readBody: (res: Response) => Promise<T>
  ): Promise<T> => {
    // A path is joined to the Graph base. A full address (the next page, a stored change link) is used only when
    // it is on Graph itself, so the sign-in is never sent to another host.
    const url = pathOrUrl.startsWith('/') ? `${GRAPH_ROOT}${pathOrUrl}` : pathOrUrl
    if (!url.startsWith('https://graph.microsoft.com/')) {
      throw new Error('Refused to send the Microsoft sign-in to an address outside Microsoft Graph.')
    }
    const canRetry = isIdempotentGraphRequest(url, request)
    const maxAttempts = canRetry ? MAX_RETRY_ATTEMPTS : 1

    for (let attemptIdx = 0; attemptIdx < maxAttempts; attemptIdx++) {
      try {
        const outcome = await inSlot(accountId, async () => {
          const attempt = async (token: string): Promise<Response> =>
            fetch(url, {
              method: request.method || 'GET',
              headers: {
                Authorization: `Bearer ${token}`,
                Prefer: ['IdType="ImmutableId"', ...(request.prefer || [])].join(', '),
                ...(request.body === undefined ? {} : { 'Content-Type': 'application/json' })
              },
              body: request.body === undefined ? undefined : JSON.stringify(request.body),
              redirect: 'error',
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
            })
          const token = await accessToken(accountId, secrets)
          let res = await attempt(token)
          // Revoked before its time (a new password, a changed policy): one new token, then the answer stands
          if (res.status === 401) res = await attempt(await accessToken(accountId, secrets, token))
          if (!res.ok) {
            if (canRetry && RETRYABLE_HTTP_STATUSES.has(res.status) && attemptIdx + 1 < maxAttempts) {
              await res.body?.cancel().catch(() => undefined)
              return { retry: true as const }
            }
            throw await graphError(res)
          }
          return { retry: false as const, value: await readBody(res) }
        })
        if (!outcome.retry) return outcome.value
      } catch (err) {
        if (!canRetry || !isTransientTransportError(err) || attemptIdx + 1 >= maxAttempts) throw err
      }
      await sleep(retryDelayMs(attemptIdx, random))
    }
    throw new Error('Microsoft Graph request failed after retries.')
  }

  return {
    async json<T>(pathOrUrl: string, request: GraphRequest = {}): Promise<T> {
      return send(pathOrUrl, request, async (res) => {
        const text = await res.text()
        return (text ? JSON.parse(text) : {}) as T
      })
    },
    async bytes(path: string): Promise<Buffer> {
      return send(path, { method: 'GET' }, async (res) => Buffer.from(await res.arrayBuffer()))
    }
  }
}

/** Every item of a list that comes in pages, up to `max`. */
export async function graphPages<T>(graph: GraphClient, path: string, max: number, prefer?: string[]): Promise<{ items: T[]; complete: boolean }> {
  const items: T[] = []
  let next: string | undefined = path
  while (next && items.length < max) {
    const page: { value?: T[]; '@odata.nextLink'?: string } = await graph.json(next, { prefer })
    items.push(...(page.value || []))
    next = page['@odata.nextLink']
  }
  return { items: items.slice(0, max), complete: !next && items.length <= max }
}

export interface GraphBatchRequest {
  id: string
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  url: string
  headers?: Record<string, string>
  body?: unknown
  dependsOn?: string[]
}

export interface GraphBatchResponse<T = unknown> {
  id: string
  status: number
  headers: Record<string, string>
  body: T
  /** Populated (epoch ms) when the sub-request ended in 429 or 503. */
  retryAt?: number
}

export interface GraphBatchOptions {
  /** Extra `Prefer` values merged into every sub-request alongside `IdType="ImmutableId"`. */
  prefer?: string[]
  /** Sub-requests per `/$batch` call (1..20, default 20). */
  chunkSize?: number
  /** Concurrent `/$batch` calls in flight (1..4, default 1). */
  concurrency?: number
  /** Retries for throttled (`429`) or transient (`502`/`503`/`504`) sub-requests (default 4). */
  maxSubrequestRetries?: number
  /** Longest `Retry-After` delay to wait inline before returning the `429`/`503` response to the caller (default 15_000 ms). */
  maxRetryAfterMs?: number
  /**
   * Opt-in: retry non-`/send` `POST` sub-requests strictly on HTTP `429` (rejected by throttling gateway before execution),
   * such as batched folder moves or draft attachment uploads. Never retries `/send` or `5xx` on `POST`.
   */
  retry429OnNonSendPost?: boolean
  sleep?: (ms: number) => Promise<void>
  random?: () => number
}

/** Converts a non-2xx `/$batch` sub-response into a `GraphError` preserving `status`, `code`, and `retryAt`. */
export function graphBatchError(resp: GraphBatchResponse): GraphError {
  const errObj = (resp.body as { error?: { code?: string; message?: string } } | undefined)?.error
  const code = errObj?.code || ''
  const rawMessage =
    errObj?.message ||
    (typeof resp.body === 'string' ? resp.body : JSON.stringify(resp.body ?? '')).slice(0, 300)
  return new GraphError(
    code === 'MailboxNotEnabledForRESTAPI' || code === 'MailboxNotSupportedForRESTAPI'
      ? 'This Microsoft account has no Outlook mailbox EveryBox can open.'
      : `Microsoft answered ${resp.status}${code ? ` ${code}` : ''}: ${rawMessage}`,
    resp.status,
    code,
    resp.retryAt
  )
}

function normalizeBatchSubUrl(url: string): string {
  if (url.startsWith('/')) return url
  if (url.startsWith(`${GRAPH_ROOT}/`)) return url.slice(GRAPH_ROOT.length)
  throw new Error('Refused to send a Microsoft Graph batch sub-request to an address outside Microsoft Graph.')
}

function buildBatchSubHeaders(sub: GraphBatchRequest, extraPrefer?: string[]): Record<string, string> {
  const headers: Record<string, string> = {}
  let existingPreferKey: string | undefined
  let existingPreferVal = ''
  let hasContentType = false

  if (sub.headers) {
    for (const [k, v] of Object.entries(sub.headers)) {
      const lower = k.toLowerCase()
      if (lower === 'prefer') {
        existingPreferKey = k
        existingPreferVal = existingPreferVal ? `${existingPreferVal}, ${v}` : v
      } else {
        if (lower === 'content-type') hasContentType = true
        headers[k] = v
      }
    }
  }

  const preferParts: string[] = []
  const addPrefer = (val: string): void => {
    const trimmed = val.trim()
    if (!trimmed) return
    if (!preferParts.some((p) => p.toLowerCase() === trimmed.toLowerCase())) {
      preferParts.push(trimmed)
    }
  }

  addPrefer('IdType="ImmutableId"')
  if (extraPrefer) {
    for (const p of extraPrefer) addPrefer(p)
  }
  if (existingPreferVal) {
    for (const part of existingPreferVal.split(',')) addPrefer(part)
  }

  headers[existingPreferKey || 'Prefer'] = preferParts.join(', ')
  if (sub.body !== undefined && !hasContentType) {
    headers['Content-Type'] = 'application/json'
  }
  return headers
}

/**
 * Executes sub-requests through `POST /v1.0/$batch` in chunks of at most 20, preserving per-sub-request headers
 * (always including `Prefer: IdType="ImmutableId"`), returning per-ID status/headers/body, and retrying idempotent
 * sub-requests that receive bounded `429` `Retry-After` or transient `502`/`503`/`504` responses.
 */
export async function graphBatch(
  graph: GraphClient,
  requests: GraphBatchRequest[],
  opts: GraphBatchOptions = {}
): Promise<Map<string, GraphBatchResponse>> {
  const results = new Map<string, GraphBatchResponse>()
  if (requests.length === 0) return results

  const chunkSize = Math.max(1, Math.min(GRAPH_BATCH_MAX_REQUESTS, Math.floor(opts.chunkSize ?? GRAPH_BATCH_MAX_REQUESTS)))
  const concurrency = Math.max(1, Math.min(MAX_PARALLEL_PER_ACCOUNT, Math.floor(opts.concurrency ?? 1)))
  const maxSubrequestRetries = Math.max(0, Math.floor(opts.maxSubrequestRetries ?? DEFAULT_BATCH_SUBREQUEST_RETRIES))
  const maxRetryAfterMs = Math.max(0, opts.maxRetryAfterMs ?? DEFAULT_BATCH_MAX_RETRY_AFTER_MS)
  const retry429OnNonSendPost = Boolean(opts.retry429OnNonSendPost)
  const sleep = opts.sleep ?? defaultSleep
  const random = opts.random ?? Math.random

  const prepared = requests.map((req) => {
    const method = (req.method || 'GET').toUpperCase() as NonNullable<GraphBatchRequest['method']>
    const subUrl = normalizeBatchSubUrl(req.url)
    const serialized: Record<string, unknown> = {
      id: req.id,
      method,
      url: subUrl,
      headers: buildBatchSubHeaders(req, opts.prefer)
    }
    if (req.body !== undefined) serialized.body = req.body
    if (req.dependsOn && req.dependsOn.length > 0) serialized.dependsOn = [...req.dependsOn]
    return { req, method, subUrl, serialized }
  })

  const chunks: Array<typeof prepared> = []
  for (let i = 0; i < prepared.length; i += chunkSize) {
    chunks.push(prepared.slice(i, i + chunkSize))
  }

  const runChunk = async (initialChunk: typeof prepared): Promise<void> => {
    let pending = initialChunk
    for (let retryIdx = 0; pending.length > 0; retryIdx++) {
      const raw = await graph.json<{
        responses?: Array<{ id: string; status: number; headers?: Record<string, string>; body?: unknown }>
      }>('/$batch', {
        method: 'POST',
        body: { requests: pending.map((entry) => entry.serialized) }
      })
      if (!raw || !Array.isArray(raw.responses)) {
        throw new Error('Microsoft Graph batch response was missing responses.')
      }

      const byId = new Map(pending.map((entry) => [entry.req.id, entry]))
      const responseById = new Map(raw.responses.map((item) => [item.id, item]))
      const toRetryIds = new Set<string>()
      const deferredFailedDep: Array<(typeof raw.responses)[number]> = []
      let maxWaitMs = 0

      for (const item of raw.responses) {
        if (item.status === 424) {
          deferredFailedDep.push(item)
          continue
        }
        const headers = item.headers ?? {}
        const retryAfterHeader = getHeaderIgnoreCase(headers, 'retry-after')
        const parsedWaitMs = parseRetryAfterMs(retryAfterHeader)
        const isLimited = item.status === 429 || item.status === 503
        const retryAt = isLimited ? Date.now() + (parsedWaitMs ?? 30_000) : undefined
        const entry = byId.get(item.id)
        const method = entry?.method || 'GET'
        const idempotentSub = method === 'GET' || method === 'PATCH' || method === 'DELETE'
        const isSendUrl = Boolean(entry && /\/send(?:[?#]|$)/i.test(entry.subUrl))
        const allow429Post = retry429OnNonSendPost && method === 'POST' && !isSendUrl && item.status === 429
        const canRetrySub =
          Boolean(entry) &&
          retryIdx < maxSubrequestRetries &&
          ((idempotentSub && (item.status === 429 || RETRYABLE_HTTP_STATUSES.has(item.status))) || allow429Post)

        if (canRetrySub && entry) {
          const waitMs =
            item.status === 429
              ? parsedWaitMs ?? Math.min(maxRetryAfterMs, 1000 * 2 ** retryIdx)
              : parsedWaitMs ?? retryDelayMs(retryIdx, random)
          if (waitMs <= maxRetryAfterMs) {
            toRetryIds.add(entry.req.id)
            if (waitMs > maxWaitMs) maxWaitMs = waitMs
            continue
          }
        }

        results.set(item.id, {
          id: item.id,
          status: item.status,
          headers,
          body: item.body,
          ...(retryAt !== undefined ? { retryAt } : {})
        })
      }

      // If any predecessor in a dependsOn chain is being retried, also re-queue downstream 424 Failed Dependency items
      if (deferredFailedDep.length > 0) {
        let added = true
        while (added) {
          added = false
          for (const item of deferredFailedDep) {
            if (toRetryIds.has(item.id)) continue
            const entry = byId.get(item.id)
            const deps = (entry?.serialized.dependsOn as string[] | undefined) || []
            if (deps.some((d) => toRetryIds.has(d))) {
              toRetryIds.add(item.id)
              added = true
            }
          }
        }
        for (const item of deferredFailedDep) {
          if (toRetryIds.has(item.id)) continue
          results.set(item.id, {
            id: item.id,
            status: item.status,
            headers: item.headers ?? {},
            body: item.body
          })
        }
      }

      if (toRetryIds.size === 0) break
      // Preserve original order and strip dependsOn entries that already finished (e.g. 2xx)
      const nextPending: typeof prepared = []
      for (const entry of pending) {
        if (!toRetryIds.has(entry.req.id)) continue
        const rawDeps = (entry.serialized.dependsOn as string[] | undefined) || []
        const remainingDeps = rawDeps.filter((d) => toRetryIds.has(d) && responseById.has(d))
        const nextSerialized = { ...entry.serialized }
        if (remainingDeps.length > 0) nextSerialized.dependsOn = remainingDeps
        else delete nextSerialized.dependsOn
        nextPending.push({ ...entry, serialized: nextSerialized })
      }
      await sleep(maxWaitMs)
      pending = nextPending
    }
  }

  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, chunks.length) }, async () => {
    while (cursor < chunks.length) {
      const idx = cursor++
      await runChunk(chunks[idx])
    }
  })
  await Promise.all(workers)

  return results
}

const callbackPage = (title: string, text: string): string =>
  `<html><body style="font-family:Segoe UI,sans-serif;background:#171615;color:#eee;padding:48px;text-align:center;"><h2>${title}</h2><p>${text}</p></body></html>`

/** Signs in through the person's own browser and answers with who signed in and their tokens. */
export async function runMicrosoftSignIn(
  clientId: string,
  loginHint?: string,
  cancel?: AbortSignal
): Promise<{ email: string; name: string; tokens: MicrosoftTokens }> {
  const state = randomBytes(32).toString('base64url')
  const verifier = randomBytes(32).toString('base64url')
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  // Microsoft accepts any port for the registered address "http://localhost", but only that host name
  const redirectUri = `http://localhost:${(server.address() as { port: number }).port}`

  const code = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Microsoft sign-in timed out after 5 minutes. Please try again.')),
      5 * 60_000
    )
    cancel?.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(new Error('Microsoft sign-in was cancelled.'))
    })
    server.on('request', (req, res) => {
      const reply = (status: number, title: string, text: string): void => {
        res.writeHead(status, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
          Connection: 'close'
        })
        res.end(callbackPage(title, text))
      }
      const target = `${redirectUri}${req.url || '/'}`
      const params = URL.canParse(target) ? new URL(target).searchParams : new URLSearchParams()
      // Any page or program on this computer can call this address; only the right state ends the sign-in
      const given = Buffer.from(params.get('state') || '', 'utf8')
      const wanted = Buffer.from(state, 'utf8')
      if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
        reply(400, 'Invalid sign-in state', 'Please start the Microsoft sign-in again from EveryBox.')
        return
      }
      clearTimeout(timer)
      const answer = params.get('code')
      if (answer) {
        reply(200, 'Signed in', 'You can close this tab and return to EveryBox.')
        resolve(answer)
        return
      }
      reply(200, 'Sign-in not finished', 'You can close this tab and return to EveryBox.')
      const reason = params.get('error') || ''
      reject(
        new Error(
          reason === 'access_denied' || reason === 'consent_required'
            ? 'Microsoft sign-in was cancelled, or your organization has to approve EveryBox first.'
            : `Microsoft sign-in failed: ${(params.get('error_description') || reason).split(/\r?\n/)[0].slice(0, 300)}`
        )
      )
    })
    void shell.openExternal(
      `${LOGIN_BASE}/authorize?${new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        redirect_uri: redirectUri,
        scope: MICROSOFT_SCOPES.join(' '),
        state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        ...(loginHint ? { login_hint: loginHint } : { prompt: 'select_account' })
      })}`
    )
  }).finally(() => server.close())

  const fresh = await requestTokens({
    client_id: clientId,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier
  })
  if (!fresh.refresh_token) throw new Error('Microsoft did not allow EveryBox to stay signed in.')
  const res = await fetch(`${GRAPH_ROOT}/me?$select=displayName,mail,userPrincipalName`, {
    headers: { Authorization: `Bearer ${fresh.access_token}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })
  if (!res.ok) throw await graphError(res)
  const me = (await res.json()) as { displayName?: string; mail?: string; userPrincipalName?: string }
  const email = (me.mail || me.userPrincipalName || '').trim().toLowerCase()
  if (!email.includes('@')) throw new Error('Microsoft did not say which address this account has.')
  if (cancel?.aborted) throw new Error('Microsoft sign-in was cancelled.')
  return {
    email,
    name: me.displayName?.trim() || email.split('@')[0],
    tokens: {
      clientId,
      accessToken: fresh.access_token,
      refreshToken: fresh.refresh_token,
      expiresAt: Date.now() + fresh.expires_in * 1000
    }
  }
}
