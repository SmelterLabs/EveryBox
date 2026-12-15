export type ParsedGoogleOAuthJson =
  | { ok: true; clientId: string; clientSecret: string }
  | { ok: false; error: string }

/**
 * Parses a downloaded Google Cloud Desktop OAuth 2.0 client JSON file
 * (the `client_secret_*.json` file exported from Google Cloud Console).
 */
export function parseGoogleOAuthClientJson(raw: string): ParsedGoogleOAuthJson {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, error: 'That file is not valid JSON. Download the Desktop OAuth JSON from Google Cloud Console.' }
  }

  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'Invalid Google OAuth JSON format.' }
  }

  const root = parsed as Record<string, unknown>
  const section =
    (root.installed && typeof root.installed === 'object' ? (root.installed as Record<string, unknown>) : null) ||
    (root.web && typeof root.web === 'object' ? (root.web as Record<string, unknown>) : null)

  if (!section) {
    return {
      ok: false,
      error: 'Expected a Google Desktop App OAuth JSON file containing an "installed" section.'
    }
  }

  const clientId = typeof section.client_id === 'string' ? section.client_id.trim() : ''
  const clientSecret = typeof section.client_secret === 'string' ? section.client_secret.trim() : ''

  if (!clientId || !clientSecret) {
    return {
      ok: false,
      error: 'The selected JSON file is missing client_id or client_secret. Create a Desktop App OAuth client in Google Cloud Console.'
    }
  }

  return { ok: true, clientId, clientSecret }
}
