import * as AuthSession from 'expo-auth-session'
import * as WebBrowser from 'expo-web-browser'
import { deleteSecret, getSecret, setSecret } from '../../modules/everybox-mail-native/src'

WebBrowser.maybeCompleteAuthSession()

export interface StoredOAuthTokens {
  provider: 'gmail' | 'microsoft'
  clientId: string
  accessToken: string
  refreshToken?: string
  expiresAt: number
  email?: string
  displayName?: string
}

const GOOGLE_DISCOVERY: AuthSession.DiscoveryDocument = {
  authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenEndpoint: 'https://oauth2.googleapis.com/token',
  revocationEndpoint: 'https://oauth2.googleapis.com/revoke'
}

const MICROSOFT_DISCOVERY: AuthSession.DiscoveryDocument = {
  authorizationEndpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
  tokenEndpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/token'
}

export const DEFAULT_GOOGLE_ANDROID_CLIENT_ID = (
  process.env.EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID || ''
).trim()

const GOOGLE_CALENDAR_FULL_SCOPE = 'https://www.googleapis.com/auth/calendar'
const GOOGLE_CALENDAR_NARROW_SCOPES = new Set([
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.readonly'
])

export const GOOGLE_MAIL_AND_CALENDAR_SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.readonly'
]

/** Google lets people leave permissions unticked, and may not tick them by default. */
export function missingGooglePermissions(granted: string | undefined): boolean {
  if (!granted) return false
  const have = new Set(granted.split(' '))
  const hasFullCalendar = have.has(GOOGLE_CALENDAR_FULL_SCOPE)
  return GOOGLE_MAIL_AND_CALENDAR_SCOPES.some(
    (scope) => !have.has(scope) && !(hasFullCalendar && GOOGLE_CALENDAR_NARROW_SCOPES.has(scope))
  )
}

export function oauthSecretKey(provider: 'gmail' | 'microsoft', accountId: string): string {
  return `${provider}_tokens:${accountId}`
}

/** The address the provider sends the person back to; null while Google's cannot be known, as it follows the client id. */
export function oauthRedirectUri(provider: 'gmail' | 'microsoft', clientId: string): string | null {
  const trimmed = clientId.trim()
  if (provider === 'gmail' && !trimmed) return null
  if (provider === 'gmail' && trimmed.endsWith('.apps.googleusercontent.com')) {
    const prefix = trimmed.replace(/\.apps\.googleusercontent\.com$/, '')
    return `com.googleusercontent.apps.${prefix}:/oauth2redirect/google`
  }
  return AuthSession.makeRedirectUri({
    scheme: 'everybox',
    path: 'oauthredirect'
  })
}

export async function signInWithGooglePkce(clientId?: string): Promise<StoredOAuthTokens> {
  const trimmedClientId = (clientId || DEFAULT_GOOGLE_ANDROID_CLIENT_ID).trim()
  if (!trimmedClientId) {
    throw new Error('Google OAuth Client ID is required.')
  }
  const redirectUri = oauthRedirectUri('gmail', trimmedClientId)!
  const request = new AuthSession.AuthRequest({
    clientId: trimmedClientId,
    redirectUri,
    usePKCE: true,
    responseType: AuthSession.ResponseType.Code,
    scopes: ['openid', 'email', 'profile', ...GOOGLE_MAIL_AND_CALENDAR_SCOPES]
  })

  const result = await request.promptAsync(GOOGLE_DISCOVERY)
  if (result.type !== 'success' || !result.params?.code) {
    throw new Error(
      result.type === 'cancel' || result.type === 'dismiss'
        ? 'Google sign-in was cancelled.'
        : 'Google sign-in did not return an authorization code.'
    )
  }

  const tokenRes = await AuthSession.exchangeCodeAsync(
    {
      clientId: trimmedClientId,
      code: result.params.code,
      redirectUri,
      extraParams: request.codeVerifier ? { code_verifier: request.codeVerifier } : undefined
    },
    GOOGLE_DISCOVERY
  )

  if (missingGooglePermissions(tokenRes.scope)) {
    throw new Error("Some permissions were not ticked. Sign in again and tick all of them on Google's last page.")
  }
  const accessToken = tokenRes.accessToken
  const expiresInSec = tokenRes.expiresIn ?? 3600
  const profile = await fetchGoogleUserInfo(accessToken)

  return {
    provider: 'gmail',
    clientId: trimmedClientId,
    accessToken,
    refreshToken: tokenRes.refreshToken,
    expiresAt: Date.now() + expiresInSec * 1000,
    email: profile.email,
    displayName: profile.name
  }
}

export async function signInWithMicrosoftPkce(clientId: string): Promise<StoredOAuthTokens> {
  const trimmedClientId = clientId.trim()
  if (!trimmedClientId) {
    throw new Error('Microsoft Entra Application (Client) ID is required.')
  }
  const redirectUri = oauthRedirectUri('microsoft', trimmedClientId)!
  const request = new AuthSession.AuthRequest({
    clientId: trimmedClientId,
    redirectUri,
    usePKCE: true,
    responseType: AuthSession.ResponseType.Code,
    scopes: [
      'openid',
      'profile',
      'email',
      'offline_access',
      'User.Read',
      'Mail.ReadWrite',
      'Mail.Send',
      'Calendars.ReadWrite'
    ],
    extraParams: {
      prompt: 'select_account'
    }
  })

  const result = await request.promptAsync(MICROSOFT_DISCOVERY)
  if (result.type !== 'success' || !result.params?.code) {
    throw new Error(
      result.type === 'cancel' || result.type === 'dismiss'
        ? 'Microsoft sign-in was cancelled.'
        : 'Microsoft sign-in did not return an authorization code.'
    )
  }

  const tokenRes = await AuthSession.exchangeCodeAsync(
    {
      clientId: trimmedClientId,
      code: result.params.code,
      redirectUri,
      extraParams: request.codeVerifier ? { code_verifier: request.codeVerifier } : undefined
    },
    MICROSOFT_DISCOVERY
  )

  const accessToken = tokenRes.accessToken
  const expiresInSec = tokenRes.expiresIn ?? 3600
  const profile = await fetchMicrosoftUserInfo(accessToken)

  return {
    provider: 'microsoft',
    clientId: trimmedClientId,
    accessToken,
    refreshToken: tokenRes.refreshToken,
    expiresAt: Date.now() + expiresInSec * 1000,
    email: profile.email,
    displayName: profile.name
  }
}

async function fetchGoogleUserInfo(
  accessToken: string
): Promise<{ email: string; name: string }> {
  const resp = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` }
  })
  if (!resp.ok) {
    throw new Error(`Failed to fetch Google profile (${resp.status})`)
  }
  const data = (await resp.json()) as { email?: string; name?: string }
  return {
    email: (data.email || '').trim().toLowerCase(),
    name: (data.name || data.email?.split('@')[0] || 'Google').trim()
  }
}

async function fetchMicrosoftUserInfo(
  accessToken: string
): Promise<{ email: string; name: string }> {
  const resp = await fetch('https://graph.microsoft.com/v1.0/me', {
    headers: { Authorization: `Bearer ${accessToken}` }
  })
  if (!resp.ok) {
    throw new Error(`Failed to fetch Microsoft profile (${resp.status})`)
  }
  const data = (await resp.json()) as {
    mail?: string
    userPrincipalName?: string
    displayName?: string
  }
  const email = (data.mail || data.userPrincipalName || '').trim().toLowerCase()
  return {
    email,
    name: (data.displayName || email.split('@')[0] || 'Outlook').trim()
  }
}

// Short in-memory access-token cache keyed by provider+account, bounded by 60 s and token expiry
// (minus 2 min safety margin) so bursts of concurrent/sequential requests avoid repeated Keystore reads.
const ACCESS_TOKEN_MEMORY_TTL_MS = 60_000
const accessTokenCache = new Map<string, { accessToken: string; expiresAt: number; cacheUntil: number }>()

/** Drops a cached access token (call on HTTP 401 so the next request re-reads/refreshes from Keystore). */
export function invalidateOAuthAccessToken(
  provider: 'gmail' | 'microsoft',
  accountId: string
): void {
  accessTokenCache.delete(oauthSecretKey(provider, accountId))
}

/** Clears the in-memory access-token cache (for tests). */
export function clearOAuthTokenCacheForTesting(): void {
  accessTokenCache.clear()
}

export async function saveOAuthTokens(
  accountId: string,
  tokens: StoredOAuthTokens
): Promise<void> {
  const key = oauthSecretKey(tokens.provider, accountId)
  await setSecret(key, JSON.stringify(tokens))
  const now = Date.now()
  if (tokens.expiresAt > now + 120_000) {
    accessTokenCache.set(key, {
      accessToken: tokens.accessToken,
      expiresAt: tokens.expiresAt,
      cacheUntil: Math.min(tokens.expiresAt - 120_000, now + ACCESS_TOKEN_MEMORY_TTL_MS)
    })
  } else {
    accessTokenCache.delete(key)
  }
}

// Removing an account ends the Google grant as well as the local copy. Microsoft offers a public
// client no way to revoke one refresh token, so its tokens are only deleted. An offline removal
// still deletes the local copy.
export async function forgetOAuthAccount(accountId: string): Promise<void> {
  accessTokenCache.delete(oauthSecretKey('gmail', accountId))
  accessTokenCache.delete(oauthSecretKey('microsoft', accountId))
  const raw = await getSecret(oauthSecretKey('gmail', accountId))
  const refreshToken = raw ? (JSON.parse(raw) as StoredOAuthTokens).refreshToken : undefined
  if (refreshToken) {
    await fetch(GOOGLE_DISCOVERY.revocationEndpoint!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `token=${encodeURIComponent(refreshToken)}`
    }).catch(() => undefined)
  }
  await deleteSecret(oauthSecretKey('gmail', accountId))
  await deleteSecret(oauthSecretKey('microsoft', accountId))
}

// Mail and calendar sync ask for a token at the same moment. Callers for one account share a
// single read-and-refresh, so a rotated refresh token is saved once and never overwritten by a
// second refresh that used the old one.
const tokenReads = new Map<string, Promise<string>>()

export function getValidOAuthAccessToken(
  provider: 'gmail' | 'microsoft',
  accountId: string
): Promise<string> {
  const key = oauthSecretKey(provider, accountId)
  const cached = accessTokenCache.get(key)
  const now = Date.now()
  if (cached && now < cached.cacheUntil && cached.expiresAt > now + 120_000) {
    return Promise.resolve(cached.accessToken)
  }
  const pending = tokenReads.get(key) ?? readOrRefreshAccessToken(provider, accountId).finally(() => tokenReads.delete(key))
  tokenReads.set(key, pending)
  return pending
}

async function readOrRefreshAccessToken(
  provider: 'gmail' | 'microsoft',
  accountId: string
): Promise<string> {
  const key = oauthSecretKey(provider, accountId)
  const raw = await getSecret(key)
  if (!raw) {
    accessTokenCache.delete(key)
    throw new Error('OAuth session expired. Please reconnect this account in Settings.')
  }
  const tokens = JSON.parse(raw) as StoredOAuthTokens
  // Refresh if within 2 minutes of expiry
  const now = Date.now()
  if (tokens.expiresAt > now + 120_000) {
    accessTokenCache.set(key, {
      accessToken: tokens.accessToken,
      expiresAt: tokens.expiresAt,
      cacheUntil: Math.min(tokens.expiresAt - 120_000, now + ACCESS_TOKEN_MEMORY_TTL_MS)
    })
    return tokens.accessToken
  }
  accessTokenCache.delete(key)
  if (!tokens.refreshToken) {
    throw new Error('No refresh token available. Please reconnect this account.')
  }

  const discovery = provider === 'gmail' ? GOOGLE_DISCOVERY : MICROSOFT_DISCOVERY
  const refreshed = await AuthSession.refreshAsync(
    {
      clientId: tokens.clientId,
      refreshToken: tokens.refreshToken
    },
    discovery
  )

  const updated: StoredOAuthTokens = {
    ...tokens,
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken ?? tokens.refreshToken,
    expiresAt: Date.now() + (refreshed.expiresIn ?? 3600) * 1000
  }
  await saveOAuthTokens(accountId, updated)
  return updated.accessToken
}
