import { createHash, randomBytes, timingSafeEqual } from 'crypto'
import { createServer } from 'http'
import { URL } from 'url'
import { shell } from 'electron'
import type { OAuth2Client } from 'google-auth-library'
import {
  createGoogleOAuth2Client,
  createOAuth2ApiClient,
  getGoogleCodeChallengeMethodS256
} from './google-apis'
import { resolveGoogleClient, type GoogleOAuthSettings } from '../oauth/googleClient'
import type { SecretStore } from '../security/secrets'

function escapeOAuthHtml(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export const GMAIL_AND_CALENDAR_SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile'
]

/** Google lets people leave permissions unticked, and may not tick them by default. */
export function missingGooglePermissions(granted: string | null | undefined): boolean {
  if (!granted) return false
  const have = new Set(granted.split(' '))
  return GMAIL_AND_CALENDAR_SCOPES.some((scope) => !have.has(scope))
}

export interface GoogleTokens {
  access_token?: string | null
  refresh_token?: string | null
  expiry_date?: number | null
  scope?: string
  token_type?: string | null
  /** The OAuth client this sign-in was made with */
  client_id?: string
}

interface CachedGoogleClientEntry {
  client: OAuth2Client
  clientId: string
  clientSecret: string
  secrets: SecretStore
  rawTokens: string
  tokens: GoogleTokens
  refreshInFlight: Promise<unknown> | null
}

const authorizedGoogleClients = new Map<string, CachedGoogleClientEntry>()

export function clearAuthorizedGoogleClientCache(accountId?: string): void {
  if (accountId) {
    authorizedGoogleClients.delete(accountId)
  } else {
    authorizedGoogleClients.clear()
  }
}

export function createOAuthClient(clientId: string, clientSecret: string, redirectUri: string): OAuth2Client {
  return createGoogleOAuth2Client(clientId, clientSecret, redirectUri)
}

function attachRefreshMutex(oauth2: OAuth2Client, entry: CachedGoogleClientEntry): void {
  const originalRefresh = oauth2.refreshAccessToken.bind(oauth2) as () => Promise<unknown>
  const originalGetAccessToken = oauth2.getAccessToken.bind(oauth2) as (...args: unknown[]) => Promise<unknown>

  // Serialize concurrent token refreshes on the shared per-account client so simultaneous
  // sync/send/calendar calls never race on Google's token endpoint or clobber saved tokens.
  const runSerializedRefresh = async (): Promise<unknown> => {
    if (entry.refreshInFlight) {
      return entry.refreshInFlight
    }
    const promise = (async () => {
      return await originalRefresh()
    })()
    entry.refreshInFlight = promise
    try {
      return await promise
    } finally {
      if (entry.refreshInFlight === promise) {
        entry.refreshInFlight = null
      }
    }
  }

  ;(oauth2 as unknown as { refreshAccessToken: typeof oauth2.refreshAccessToken }).refreshAccessToken =
    runSerializedRefresh as unknown as typeof oauth2.refreshAccessToken

  ;(oauth2 as unknown as { getAccessToken: typeof oauth2.getAccessToken }).getAccessToken = (async (
    ...args: unknown[]
  ) => {
    // If a refresh is already in flight, wait for it to finish before reading/refreshing the token
    if (entry.refreshInFlight) {
      try {
        await entry.refreshInFlight
      } catch {
        // Let the caller's own getAccessToken call surface or recover from the error
      }
    }
    const creds = oauth2.credentials
    const expiryDate = creds?.expiry_date
    const needsRefresh =
      !creds?.access_token || (typeof expiryDate === 'number' && expiryDate <= Date.now() + 60_000)
    if (needsRefresh && creds?.refresh_token) {
      await runSerializedRefresh()
      return { token: oauth2.credentials.access_token ?? null, res: null }
    }
    return await originalGetAccessToken(...args)
  }) as unknown as typeof oauth2.getAccessToken
}

export function getAuthorizedGoogleClient(
  accountId: string,
  settings: GoogleOAuthSettings,
  secrets: SecretStore
): OAuth2Client | null {
  const secretKey = `google_tokens:${accountId}`
  const raw = secrets.get(secretKey)
  if (!raw) {
    authorizedGoogleClients.delete(accountId)
    return null
  }
  try {
    const tokens = JSON.parse(raw) as GoogleTokens
    const client = resolveGoogleClient(settings, secrets, tokens.client_id)
    if (!client) return null
    const { clientId, clientSecret } = client
    const existing = authorizedGoogleClients.get(accountId)
    if (
      existing &&
      existing.clientId === clientId &&
      existing.clientSecret === clientSecret &&
      existing.secrets === secrets
    ) {
      if (existing.rawTokens !== raw) {
        existing.tokens = tokens
        existing.rawTokens = raw
        existing.client.setCredentials(tokens)
      }
      return existing.client
    }

    const oauth2 = createOAuthClient(clientId, clientSecret, 'http://127.0.0.1')
    oauth2.setCredentials(tokens)

    const entry: CachedGoogleClientEntry = {
      client: oauth2,
      clientId,
      clientSecret,
      secrets,
      rawTokens: raw,
      tokens,
      refreshInFlight: null
    }

    oauth2.on('tokens', (newTokens) => {
      let baseTokens = entry.tokens
      const latestRaw = secrets.get(secretKey)
      if (latestRaw && latestRaw !== entry.rawTokens) {
        try {
          baseTokens = JSON.parse(latestRaw) as GoogleTokens
        } catch {
          // Keep in-memory tokens if stored JSON is unreadable
        }
      }
      const merged: GoogleTokens = {
        ...baseTokens,
        ...newTokens,
        refresh_token: newTokens.refresh_token || baseTokens.refresh_token
      }
      const serialized = JSON.stringify(merged)
      entry.tokens = merged
      entry.rawTokens = serialized
      secrets.set(secretKey, serialized)
    })

    attachRefreshMutex(oauth2, entry)
    authorizedGoogleClients.set(accountId, entry)
    return oauth2
  } catch {
    return null
  }
}

export async function runGoogleOAuthLoopback(
  clientId: string,
  clientSecret: string,
  cancel?: AbortSignal,
  loginHint?: string
): Promise<{ email: string; name: string; tokens: GoogleTokens }> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    let settled = false

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true
        server.close()
        reject(new Error('Google sign-in timed out after 10 minutes. Please try again.'))
      }
    }, 600_000)
    cancel?.addEventListener('abort', () => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      server.close()
      server.closeAllConnections?.()
      reject(new Error('Google sign-in was cancelled.'))
    })

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        clearTimeout(timeout)
        server.close()
        reject(new Error('Could not bind local OAuth callback port.'))
        return
      }
      const redirectUri = `http://127.0.0.1:${addr.port}/oauth2callback`
      const oauth2 = createOAuthClient(clientId, clientSecret, redirectUri)

      // CSRF state + RFC 8252 PKCE (S256)
      const expectedState = randomBytes(32).toString('base64url')
      const codeVerifier = randomBytes(32).toString('base64url')
      const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')

      const authUrl = oauth2.generateAuthUrl({
        access_type: 'offline',
        prompt: 'consent select_account',
        scope: GMAIL_AND_CALENDAR_SCOPES,
        state: expectedState,
        code_challenge: codeChallenge,
        code_challenge_method: getGoogleCodeChallengeMethodS256(),
        ...(loginHint ? { login_hint: loginHint } : {})
      })

      const callbackHeaders = {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
        Connection: 'close'
      }

      server.on('request', async (req, res) => {
        // Any page or program on this computer can call this address; only a request with the right state ends the sign-in
        const target = redirectUri.replace(/\/oauth2callback$/, '') + (req.url || '/')
        if (!URL.canParse(target)) {
          res.writeHead(400, { Connection: 'close' })
          res.end()
          return
        }
        try {
          const reqUrl = new URL(target)
          if (reqUrl.pathname !== '/oauth2callback') {
            res.writeHead(404, { Connection: 'close' })
            res.end()
            return
          }
          const returnedState = reqUrl.searchParams.get('state') || ''
          const stateBuf = Buffer.from(returnedState, 'utf8')
          const expectedBuf = Buffer.from(expectedState, 'utf8')
          if (stateBuf.length !== expectedBuf.length || !timingSafeEqual(stateBuf, expectedBuf)) {
            res.writeHead(400, callbackHeaders)
            res.end(
              '<html><body style="font-family:Segoe UI,sans-serif;background:#171615;color:#eee;padding:40px;text-align:center;"><h2>Invalid sign-in state</h2><p>Please restart Google sign-in from EveryBox.</p></body></html>'
            )
            return
          }
          const error = reqUrl.searchParams.get('error')
          const code = reqUrl.searchParams.get('code')
          if (error || !code) {
            res.writeHead(200, callbackHeaders)
            res.end(
              '<html><body style="font-family:Segoe UI,sans-serif;background:#171615;color:#eee;padding:40px;text-align:center;"><h2>Sign-in cancelled</h2><p>You can close this tab and return to EveryBox.</p></body></html>'
            )
            if (!settled) {
              settled = true
              clearTimeout(timeout)
              server.close()
              server.closeAllConnections?.()
              reject(new Error(error === 'access_denied' ? 'Google sign-in was cancelled.' : error || 'No authorization code returned.'))
            }
            return
          }

          const { tokens } = await oauth2.getToken({ code, codeVerifier })
          if (missingGooglePermissions(tokens.scope)) {
            res.writeHead(200, callbackHeaders)
            res.end(
              '<html><body style="font-family:Segoe UI,sans-serif;background:#171615;color:#eee;padding:40px;text-align:center;"><h2>Some permissions were not ticked</h2><p>EveryBox needs all of them for your mail and calendar. Go back to EveryBox, sign in again, and click <b>Select all</b> on Google\'s last page.</p></body></html>'
            )
            if (!settled) {
              settled = true
              clearTimeout(timeout)
              server.close()
              server.closeAllConnections?.()
              reject(new Error('Google did not give EveryBox all the permissions it needs. Sign in again and click Select all on Google\'s last page.'))
            }
            return
          }
          oauth2.setCredentials(tokens)

          const oauth2Api = createOAuth2ApiClient(oauth2)
          const { data: userInfo } = await oauth2Api.userinfo.get()
          const email = userInfo.email || ''
          const name = userInfo.name || email.split('@')[0] || 'Gmail'

          res.writeHead(200, callbackHeaders)
          res.end(
            `<html><body style="font-family:Segoe UI,sans-serif;background:#171615;color:#f5f4f2;padding:48px;text-align:center;">
              <h2 style="color:#E87A48;">Connected ${escapeOAuthHtml(email)}</h2>
              <p style="color:#b8b3ac;">Gmail and Google Calendar are now linked to EveryBox. You can close this browser tab.</p>
            </body></html>`
          )

          if (!settled) {
            settled = true
            clearTimeout(timeout)
            server.close()
            server.closeAllConnections?.()
            resolve({ email, name, tokens: { ...tokens, client_id: clientId } })
          }
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain' })
          res.end('Authentication error. You can close this tab.')
          if (!settled) {
            settled = true
            clearTimeout(timeout)
            server.close()
            reject(err)
          }
        }
      })

      shell.openExternal(authUrl)
    })
  })
}
