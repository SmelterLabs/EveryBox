import { GOOGLE_OAUTH_SECRET_KEY, type SecretStore } from '../security/secrets'

export interface GoogleOAuthClient {
  clientId: string
  clientSecret: string
}

export interface GoogleOAuthSettings {
  googleOAuthClientId?: string
  googleOAuthClientSecret?: string
}

declare const __EVERYBOX_GOOGLE_CLIENT_ID__: string | undefined
declare const __EVERYBOX_GOOGLE_CLIENT_SECRET__: string | undefined

function client(clientId: string | undefined, clientSecret: string | undefined): GoogleOAuthClient | null {
  return clientId && clientSecret ? { clientId, clientSecret } : null
}

/**
 * EveryBox's own Google registration, filled in when a release is built. A build without it needs the
 * person's own. Google does not treat a desktop app's secret as confidential; it stays out of the
 * source so that a fork does not sign people in under EveryBox's name.
 */
export function builtInGoogleClient(): GoogleOAuthClient | null {
  return client(
    typeof __EVERYBOX_GOOGLE_CLIENT_ID__ === 'string' ? __EVERYBOX_GOOGLE_CLIENT_ID__ : '',
    typeof __EVERYBOX_GOOGLE_CLIENT_SECRET__ === 'string' ? __EVERYBOX_GOOGLE_CLIENT_SECRET__ : ''
  )
}

/**
 * The credentials to use: the person's own when they set them, otherwise the built-in ones.
 * Google only refreshes a sign-in for the client that made it, so pass `issuedTo` for a stored one.
 */
export function resolveGoogleClient(
  settings: GoogleOAuthSettings,
  secrets: SecretStore,
  issuedTo?: string,
  builtIn = builtInGoogleClient()
): GoogleOAuthClient | null {
  if (builtIn && issuedTo === builtIn.clientId) return builtIn
  const own = client(
    settings.googleOAuthClientId?.trim(),
    secrets.get(GOOGLE_OAUTH_SECRET_KEY) || settings.googleOAuthClientSecret
  )
  return own || builtIn
}
