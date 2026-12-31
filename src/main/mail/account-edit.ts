import type { Account, EditAccountInput, EditAccountResult, OutlookFocusedMode } from '../../shared/types'
import {
  mailPasswordCalendarHost,
  testCalDavConnection,
  testIcsFeedConnection
} from '../calendar/caldav-sync'
import type { GlassmailDB } from '../db/database'
import { connectionFailureMessage, isGmailHost } from '../security/guards'
import { newCredentialDestinations } from '../security/ipc-input'
import type { SecretStore } from '../security/secrets'
import { prepareImapServerChange, testImapConnection } from './imap-sync'
import { verifySmtpConnection, type SmtpServer } from './smtp'

export interface EditAccountConfirmPrompt {
  message: string
  detail: string
  confirmLabel: string
}

export interface EditAccountDeps {
  db: GlassmailDB
  secrets: SecretStore
  confirm: (opts: EditAccountConfirmPrompt) => Promise<boolean>
  onUpdated?: (info: { account: Account; incomingChanged: boolean; calendarChanged: boolean; outlookModeChanged: boolean }) => void
  testImap?: typeof testImapConnection
  verifySmtp?: (server: SmtpServer, pass: string, imapHostForError?: string) => Promise<{ ok: true } | { ok: false; error: string }>
  testCalDav?: typeof testCalDavConnection
  testIcs?: typeof testIcsFeedConnection
}

const VALID_OUTLOOK_MODES = new Set<OutlookFocusedMode>(['all', 'focused-only', 'other-to-updates'])

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function validPort(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback
}

export function parseEditAccountInput(raw: unknown): EditAccountInput | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.accountId !== 'string' || !r.accountId.trim()) return null
  return {
    accountId: r.accountId.trim(),
    name: typeof r.name === 'string' ? r.name : '',
    password: optionalString(r.password),
    imapHost: optionalString(r.imapHost),
    imapPort: typeof r.imapPort === 'number' ? r.imapPort : undefined,
    imapSecure: typeof r.imapSecure === 'boolean' ? r.imapSecure : undefined,
    smtpHost: optionalString(r.smtpHost),
    smtpPort: typeof r.smtpPort === 'number' ? r.smtpPort : undefined,
    smtpSecure: typeof r.smtpSecure === 'boolean' ? r.smtpSecure : undefined,
    smtpSeparateAuth: typeof r.smtpSeparateAuth === 'boolean' ? r.smtpSeparateAuth : undefined,
    smtpUsername: optionalString(r.smtpUsername),
    smtpPassword: optionalString(r.smtpPassword),
    caldavUrl: optionalString(r.caldavUrl),
    caldavUsername: optionalString(r.caldavUsername),
    caldavPassword: optionalString(r.caldavPassword),
    icsFeedUrl: optionalString(r.icsFeedUrl),
    outlookFocusedMode:
      typeof r.outlookFocusedMode === 'string' && VALID_OUTLOOK_MODES.has(r.outlookFocusedMode as OutlookFocusedMode)
        ? (r.outlookFocusedMode as OutlookFocusedMode)
        : undefined,
    allowOutgoingOrCalendarFailure: r.allowOutgoingOrCalendarFailure === true
  }
}

/**
 * Validates, confirms credential destination changes, tests only changed connection parts,
 * and saves edits to a connected account without deleting mail or exposing secrets to the page.
 */
export async function editConnectedAccount(
  rawInput: unknown,
  deps: EditAccountDeps
): Promise<EditAccountResult> {
  const input = parseEditAccountInput(rawInput)
  if (!input) return { ok: false, failedPart: 'other', error: 'Invalid account settings.' }

  const prev = deps.db.getAccount(input.accountId)
  if (!prev || prev.isDemo) {
    return { ok: false, failedPart: 'other', error: 'Account not found.' }
  }

  const nextName = input.name.trim() || prev.name

  // Google, Microsoft, and Classic Outlook accounts have no password/server fields to test here
  if (prev.provider !== 'imap') {
    const nextOutlookMode =
      prev.provider === 'outlook-local' && input.outlookFocusedMode
        ? input.outlookFocusedMode
        : prev.outlookFocusedMode
    const outlookModeChanged =
      prev.provider === 'outlook-local' &&
      (prev.outlookFocusedMode || 'all') !== (nextOutlookMode || 'all')
    const updated: Account = {
      ...prev,
      name: nextName,
      ...(prev.provider === 'outlook-local' ? { outlookFocusedMode: nextOutlookMode } : {})
    }
    deps.db.upsertAccount(updated)
    deps.onUpdated?.({
      account: updated,
      incomingChanged: false,
      calendarChanged: false,
      outlookModeChanged
    })
    return { ok: true }
  }

  const nextImapHost = (input.imapHost ?? prev.imapHost ?? '').trim()
  const nextImapPort = validPort(input.imapPort ?? prev.imapPort, 993)
  const nextImapSecure = input.imapSecure ?? prev.imapSecure !== false
  const nextSmtpHost = (input.smtpHost ?? prev.smtpHost ?? '').trim()
  const nextSmtpPort = validPort(input.smtpPort ?? prev.smtpPort, 465)
  const nextSmtpSecure = input.smtpSecure ?? prev.smtpSecure !== false
  const nextSmtpSeparateAuth = input.smtpSeparateAuth ?? Boolean(prev.smtpSeparateAuth)
  const nextSmtpUsername = nextSmtpSeparateAuth ? (input.smtpUsername ?? prev.smtpUsername ?? '').trim() : undefined
  const nextCaldavUrl = (input.caldavUrl ?? prev.caldavUrl ?? '').trim() || undefined
  const nextCaldavUsername = nextCaldavUrl ? (input.caldavUsername ?? prev.caldavUsername ?? '').trim() || undefined : undefined
  const nextIcsFeedUrl = (input.icsFeedUrl ?? prev.icsFeedUrl ?? '').trim() || undefined

  if (!nextImapHost) {
    return { ok: false, failedPart: 'incoming', error: 'Incoming server (IMAP): Enter the incoming server name.' }
  }
  if (!nextSmtpHost) {
    return { ok: false, failedPart: 'outgoing', error: 'Outgoing server (SMTP): Enter the outgoing server name.' }
  }

  const next: Account = {
    ...prev,
    name: nextName,
    imapHost: nextImapHost,
    imapPort: nextImapPort,
    imapSecure: nextImapSecure,
    smtpHost: nextSmtpHost,
    smtpPort: nextSmtpPort,
    smtpSecure: nextSmtpSecure,
    smtpSeparateAuth: nextSmtpSeparateAuth,
    smtpUsername: nextSmtpUsername || undefined,
    caldavUrl: nextCaldavUrl,
    caldavUsername: nextCaldavUsername,
    icsFeedUrl: nextIcsFeedUrl
  }

  // Resolve effective passwords in the main process only (empty means keep stored password)
  const rawNewMailPass = input.password || ''
  const hasNewMailPass = rawNewMailPass.length > 0
  let cleanedNewMailPass = rawNewMailPass
  if (hasNewMailPass) {
    const compact = rawNewMailPass.replace(/\s/g, '')
    if (isGmailHost(nextImapHost) && /^[a-z]{16}$/i.test(compact)) cleanedNewMailPass = compact
  }
  const effectiveMailPass = hasNewMailPass ? cleanedNewMailPass : deps.secrets.get(`imap_pass:${prev.id}`) || ''
  const hasNewSmtpPass = Boolean(nextSmtpSeparateAuth && input.smtpPassword && input.smtpPassword.length > 0)
  const effectiveSmtpPass = nextSmtpSeparateAuth
    ? hasNewSmtpPass
      ? input.smtpPassword!
      : deps.secrets.get(`smtp_pass:${prev.id}`) || effectiveMailPass
    : effectiveMailPass
  const hasNewCaldavPass = Boolean(nextCaldavUrl && input.caldavPassword && input.caldavPassword.length > 0)
  const existingCaldavPass = deps.secrets.get(`caldav_pass:${prev.id}`) || ''
  const effectiveCaldavPass = nextCaldavUrl ? (hasNewCaldavPass ? input.caldavPassword! : existingCaldavPass) : ''

  // Ask native confirmation BEFORE sending any password to a new server during testing or saving
  const destinations = newCredentialDestinations(prev, next)
  if (
    destinations.length > 0 &&
    !(await deps.confirm({
      message: `Change the server for ${prev.email}?`,
      detail: `EveryBox will send this account's password to: ${destinations.join('; ')}. Only continue if you made this change yourself.`,
      confirmLabel: 'Change server'
    }))
  ) {
    return { ok: false, failedPart: 'confirmation', error: 'Server change was not confirmed.' }
  }

  const caldavHostChanged =
    Boolean(nextCaldavUrl) &&
    ((prev.caldavUrl || '').trim() !== nextCaldavUrl ||
      (prev.imapHost || '').trim().toLowerCase() !== nextImapHost.toLowerCase())
  const calendarHost =
    caldavHostChanged && !effectiveCaldavPass ? mailPasswordCalendarHost(nextImapHost, nextCaldavUrl) : null
  if (
    calendarHost &&
    !destinations.some((d) => d.includes(calendarHost)) &&
    !(await deps.confirm({
      message: `Send this account's mail password to ${calendarHost}?`,
      detail: `The calendar server you entered (${calendarHost}) is not your mail server (${nextImapHost}). EveryBox signs in to it with your mail password. Only continue if both belong to your mail provider.`,
      confirmLabel: 'Use this server'
    }))
  ) {
    return { ok: false, failedPart: 'confirmation', error: 'The calendar server was not confirmed.' }
  }

  // Determine which parts actually changed so we only test what changed
  const incomingHostOrPortChanged =
    (prev.imapHost || '').trim().toLowerCase() !== nextImapHost.toLowerCase() ||
    (prev.imapPort || 993) !== nextImapPort
  const incomingChanged =
    incomingHostOrPortChanged ||
    (prev.imapSecure !== false) !== nextImapSecure ||
    hasNewMailPass ||
    Boolean(prev.syncError)

  const outgoingChanged =
    (prev.smtpHost || '').trim().toLowerCase() !== nextSmtpHost.toLowerCase() ||
    (prev.smtpPort || 465) !== nextSmtpPort ||
    (prev.smtpSecure !== false) !== nextSmtpSecure ||
    Boolean(prev.smtpSeparateAuth) !== nextSmtpSeparateAuth ||
    (prev.smtpUsername || '').trim() !== (nextSmtpUsername || '') ||
    hasNewSmtpPass ||
    (!nextSmtpSeparateAuth && hasNewMailPass)

  const caldavChanged =
    Boolean(nextCaldavUrl) &&
    ((prev.caldavUrl || '').trim() !== nextCaldavUrl ||
      (prev.caldavUsername || '').trim() !== (nextCaldavUsername || '') ||
      hasNewCaldavPass ||
      (!effectiveCaldavPass && hasNewMailPass))

  const icsChanged = Boolean(nextIcsFeedUrl) && (prev.icsFeedUrl || '').trim() !== nextIcsFeedUrl

  // 1. Test incoming server (IMAP) — never skippable with "Save anyway"
  if (incomingChanged) {
    if (!effectiveMailPass) {
      return {
        ok: false,
        failedPart: 'incoming',
        canSaveAnyway: false,
        error: 'Incoming server (IMAP): Enter your password to connect.'
      }
    }
    const testImap = deps.testImap ?? testImapConnection
    const res = await testImap({
      host: nextImapHost,
      port: nextImapPort,
      secure: nextImapSecure,
      user: next.email,
      pass: effectiveMailPass
    })
    if (!res.ok) {
      return {
        ok: false,
        failedPart: 'incoming',
        canSaveAnyway: false,
        error: `Incoming server (IMAP): ${connectionFailureMessage(res.error, nextImapHost)}`
      }
    }
  }

  // 2. Test outgoing server (SMTP) — offers "Save anyway" on failure
  if (outgoingChanged && !input.allowOutgoingOrCalendarFailure) {
    const verifySmtp = deps.verifySmtp ?? verifySmtpConnection
    const smtpRes = await verifySmtp(next, effectiveSmtpPass, nextImapHost)
    if (!smtpRes.ok) {
      return {
        ok: false,
        failedPart: 'outgoing',
        canSaveAnyway: true,
        error: `Outgoing server (SMTP): ${smtpRes.error}`,
        saveAnywayWarning:
          'If you save anyway, mail will still arrive, but sending messages from this account will not work until the outgoing server is fixed.'
      }
    }
  }

  // 3. Test calendar (CalDAV and/or ICS) — offers "Save anyway" on failure
  if ((caldavChanged || icsChanged) && !input.allowOutgoingOrCalendarFailure) {
    if (caldavChanged) {
      const overlaySecrets = {
        get: (key: string) => {
          if (key === `imap_pass:${prev.id}`) return effectiveMailPass || null
          if (key === `caldav_pass:${prev.id}`) return effectiveCaldavPass || null
          return deps.secrets.get(key)
        }
      } as SecretStore
      const testCalDav = deps.testCalDav ?? testCalDavConnection
      const calRes = await testCalDav(next, overlaySecrets)
      if (!calRes.ok) {
        return {
          ok: false,
          failedPart: 'calendar',
          canSaveAnyway: true,
          error: `Calendar address (CalDAV): ${calRes.error}`,
          saveAnywayWarning:
            'If you save anyway, your mail will keep working, but this account’s calendar will not sync until the calendar address or password is fixed.'
        }
      }
    }
    if (icsChanged && nextIcsFeedUrl) {
      const testIcs = deps.testIcs ?? testIcsFeedConnection
      const icsRes = await testIcs(nextIcsFeedUrl)
      if (!icsRes.ok) {
        return {
          ok: false,
          failedPart: 'calendar',
          canSaveAnyway: true,
          error: `Calendar feed (ICS): ${icsRes.error}`,
          saveAnywayWarning:
            'If you save anyway, your mail will keep working, but this calendar feed will not update until its web address is fixed.'
        }
      }
    }
  }

  // Persist secrets first via trySet so a locked keyring never leaves half-saved DB state
  if (hasNewMailPass) {
    const saved = deps.secrets.trySet(`imap_pass:${prev.id}`, cleanedNewMailPass)
    if (!saved.ok) return { ok: false, failedPart: 'other', error: saved.error }
  }
  if (nextSmtpSeparateAuth && hasNewSmtpPass) {
    const saved = deps.secrets.trySet(`smtp_pass:${prev.id}`, input.smtpPassword!)
    if (!saved.ok) return { ok: false, failedPart: 'other', error: saved.error }
  } else if (!nextSmtpSeparateAuth && prev.smtpSeparateAuth) {
    deps.secrets.delete(`smtp_pass:${prev.id}`)
  }
  if (nextCaldavUrl && hasNewCaldavPass) {
    const saved = deps.secrets.trySet(`caldav_pass:${prev.id}`, input.caldavPassword!)
    if (!saved.ok) return { ok: false, failedPart: 'other', error: saved.error }
  } else if (!nextCaldavUrl && prev.caldavUrl) {
    deps.secrets.delete(`caldav_pass:${prev.id}`)
  }

  // When switching incoming servers, increment server epoch and detach prior UIDs so old mail is kept without clashing
  if (incomingHostOrPortChanged) {
    prepareImapServerChange(deps.db, prev.id)
  }

  const savedAccount: Account = {
    ...next,
    syncStatus: incomingChanged ? 'syncing' : prev.syncStatus,
    syncError: incomingChanged ? undefined : prev.syncError,
    syncErrorKind: incomingChanged ? undefined : prev.syncErrorKind
  }
  deps.db.upsertAccount(savedAccount)
  if (incomingChanged) {
    deps.db.updateAccountSyncState(prev.id, 'syncing')
  }

  deps.onUpdated?.({
    account: savedAccount,
    incomingChanged,
    calendarChanged: caldavChanged || icsChanged || (prev.caldavUrl || '') !== (nextCaldavUrl || '') || (prev.icsFeedUrl || '') !== (nextIcsFeedUrl || ''),
    outlookModeChanged: false
  })
  return { ok: true }
}
