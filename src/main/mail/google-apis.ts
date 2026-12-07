import { createRequire } from 'module'
import type { calendar_v3, gmail_v1, oauth2_v2 } from 'googleapis'
import type { CodeChallengeMethod, OAuth2Client } from 'google-auth-library'

type GoogleAuthModule = {
  OAuth2Client: new (clientId?: string, clientSecret?: string, redirectUri?: string) => OAuth2Client
  CodeChallengeMethod: typeof CodeChallengeMethod
}

type GmailApiModule = {
  gmail: (options: { version: 'v1'; auth: OAuth2Client }) => gmail_v1.Gmail
}

type CalendarApiModule = {
  calendar: (options: { version: 'v3'; auth: OAuth2Client }) => calendar_v3.Calendar
}

type OAuth2ApiModule = {
  oauth2: (options: { version: 'v2'; auth: OAuth2Client }) => oauth2_v2.Oauth2
}

// Lazily loads only the 3 Google APIs EveryBox actually uses (gmail, calendar, oauth2)
// plus google-auth-library, instead of requiring the root `googleapis` package which
// eagerly loads ~400 unrelated Google Cloud API modules and adds ~10s to startup on Windows.
let googleapisReq: NodeRequire | null = null
let googleAuthMod: GoogleAuthModule | null = null
let gmailMod: GmailApiModule | null = null
let calendarMod: CalendarApiModule | null = null
let oauth2Mod: OAuth2ApiModule | null = null

function getGoogleapisRequire(): NodeRequire {
  if (!googleapisReq) {
    const baseReq = createRequire(import.meta.url)
    const pkgPath = baseReq.resolve('googleapis/package.json')
    googleapisReq = createRequire(pkgPath)
  }
  return googleapisReq
}

function getGoogleAuthModule(): GoogleAuthModule {
  if (!googleAuthMod) {
    googleAuthMod = getGoogleapisRequire()('google-auth-library') as GoogleAuthModule
  }
  return googleAuthMod
}

export function createGoogleOAuth2Client(
  clientId: string,
  clientSecret: string,
  redirectUri: string
): OAuth2Client {
  const { OAuth2Client: OAuth2Ctor } = getGoogleAuthModule()
  return new OAuth2Ctor(clientId, clientSecret, redirectUri)
}

export function getGoogleCodeChallengeMethodS256(): CodeChallengeMethod {
  return getGoogleAuthModule().CodeChallengeMethod.S256
}

export function createGmailClient(auth: OAuth2Client): gmail_v1.Gmail {
  if (!gmailMod) {
    gmailMod = getGoogleapisRequire()('./build/src/apis/gmail') as GmailApiModule
  }
  return gmailMod.gmail({ version: 'v1', auth })
}

export function createCalendarClient(auth: OAuth2Client): calendar_v3.Calendar {
  if (!calendarMod) {
    calendarMod = getGoogleapisRequire()('./build/src/apis/calendar') as CalendarApiModule
  }
  return calendarMod.calendar({ version: 'v3', auth })
}

export function createOAuth2ApiClient(auth: OAuth2Client): oauth2_v2.Oauth2 {
  if (!oauth2Mod) {
    oauth2Mod = getGoogleapisRequire()('./build/src/apis/oauth2') as OAuth2ApiModule
  }
  return oauth2Mod.oauth2({ version: 'v2', auth })
}
