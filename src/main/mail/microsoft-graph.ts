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

/**
 * The id of EveryBox's own registration with Microsoft. It names the app on the sign-in page and is no secret:
 * a desktop app has none, and the sign-in is protected by PKCE. Empty until the registration exists.
 */
export const EVERYBOX_MICROSOFT_CLIENT_ID = ''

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

export function createGraphClient(accountId: string, secrets: SecretStore): GraphClient {
  const send = (pathOrUrl: string, request: GraphRequest = {}): Promise<Response> => {
    // A path is joined to the Graph base. A full address (the next page, a stored change link) is used only when
    // it is on Graph itself, so the sign-in is never sent to another host.
    const url = pathOrUrl.startsWith('/') ? `${GRAPH_ROOT}${pathOrUrl}` : pathOrUrl
    if (!url.startsWith('https://graph.microsoft.com/')) {
      throw new Error('Refused to send the Microsoft sign-in to an address outside Microsoft Graph.')
    }
    return inSlot(accountId, async () => {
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
      if (!res.ok) throw await graphError(res)
      return res
    })
  }
  return {
    async json<T>(pathOrUrl: string, request?: GraphRequest): Promise<T> {
      const text = await (await send(pathOrUrl, request)).text()
      return (text ? JSON.parse(text) : {}) as T
    },
    async bytes(path: string): Promise<Buffer> {
      return Buffer.from(await (await send(path)).arrayBuffer())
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

const callbackPage = (title: string, text: string): string =>
  `<html><body style="font-family:Segoe UI,sans-serif;background:#171615;color:#eee;padding:48px;text-align:center;"><h2>${title}</h2><p>${text}</p></body></html>`

/** Signs in through the person's own browser and answers with who signed in and their tokens. */
export async function runMicrosoftSignIn(
  clientId: string,
  loginHint?: string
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
