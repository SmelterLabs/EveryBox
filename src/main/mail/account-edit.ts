import type {
  Account,
  AccountCheckResult,
  EditAccountInput,
  EditAccountResult,
  OutlookFocusedMode
} from '../../shared/types'
import {
  checkAccountCalendar,
  mailPasswordCalendarHost,
  normalizeCalDavUrl,
  normalizeIcsFeedUrl,
  testCalDavConnection,
  testIcsFeedConnection
} from '../calendar/caldav-sync'
import type { GlassmailDB } from '../db/database'
import { connectionFailureMessage, isGmailHost } from '../security/guards'
import { newCredentialDestinations } from '../security/ipc-input'
import type { SecretStore } from '../security/secrets'
import { prepareImapServerChange, testImapConnection } from './imap-sync'
import { verifySmtpConnection, type SmtpServer } from './smtp'

/** Shared time limit for parallel outgoing + calendar verification during account setup or edit (~30s total). */
export const SETUP_CHECKS_TIMEOUT_MS = 28_000

export interface OutgoingAndCalendarChecksInput {
  account: Account
  smtpPass: string
  secrets: SecretStore
  checkOutgoing?: boolean
  checkCalDav?: boolean
  checkIcs?: boolean
  timeoutMs?: number
  verifySmtp?: (
    server: SmtpServer,
    pass: string,
    imapHostForError?: string,
    timeoutMs?: number
  ) => Promise<{ ok: true } | { ok: false; error: string }>
  testCalDav?: typeof testCalDavConnection
  testIcs?: typeof testIcsFeedConnection
}

/**
 * Runs outgoing (SMTP) and calendar (CalDAV / ICS) verification side by side within a single shared timeout.
 * Shared by both initial account setup and account editing so both report the same plain-English results.
 */
export async function runOutgoingAndCalendarChecks(input: OutgoingAndCalendarChecksInput): Promise<{
  outgoingCheck?: AccountCheckResult
  calendarCheck: AccountCheckResult
  sendError?: string
  calendarError?: string
}> {
  const timeoutMs = input.timeoutMs ?? SETUP_CHECKS_TIMEOUT_MS
  const verifySmtp = input.verifySmtp ?? verifySmtpConnection
  const shouldCheckOutgoing = input.checkOutgoing !== false

  const [smtpRes, calendarCheck] = await Promise.all([
    shouldCheckOutgoing
      ? verifySmtp(input.account, input.smtpPass, input.account.imapHost || '', timeoutMs)
      : Promise.resolve(null),
    checkAccountCalendar(input.account, input.secrets, {
      checkCalDav: input.checkCalDav,
      checkIcs: input.checkIcs,
      timeoutMs,
      testCalDav: input.testCalDav,
      testIcs: input.testIcs
    })
  ])

  const outgoingCheck: AccountCheckResult | undefined = smtpRes
    ? smtpRes.ok
      ? { part: 'outgoing', status: 'ok', summary: 'Sending works' }
      : { part: 'outgoing', status: 'error', summary: `Sending did not work: ${smtpRes.error}` }
    : undefined

  return {
    outgoingCheck,
    calendarCheck,
    sendError: smtpRes && !smtpRes.ok ? smtpRes.error : undefined,
    calendarError: calendarCheck.status === 'error' ? calendarCheck.summary : undefined
  }
}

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
  verifySmtp?: (
    server: SmtpServer,
    pass: string,
    imapHostForError?: string,
    timeoutMs?: number
  ) => Promise<{ ok: true } | { ok: false; error: string }>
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
  const nextCaldavUrl = normalizeCalDavUrl(input.caldavUrl ?? prev.caldavUrl)
  const nextCaldavUsername = nextCaldavUrl ? (input.caldavUsername ?? prev.caldavUsername ?? '').trim() || undefined : undefined
  const nextIcsFeedUrl = normalizeIcsFeedUrl(input.icsFeedUrl ?? prev.icsFeedUrl)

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
  const incomingHostChanged =
    (prev.imapHost || '').trim().toLowerCase() !== nextImapHost.toLowerCase()
  const incomingPortChanged = (prev.imapPort || 993) !== nextImapPort
  const incomingChanged =
    incomingHostChanged ||
    incomingPortChanged ||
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
  const checks: AccountCheckResult[] = []
  if (incomingChanged) {
    if (!effectiveMailPass) {
      const msg = 'Enter your password to connect.'
      return {
        ok: false,
        failedPart: 'incoming',
        canSaveAnyway: false,
        error: `Incoming server (IMAP): ${msg}`,
        checks: [{ part: 'incoming', status: 'error', summary: msg }]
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
      const msg = connectionFailureMessage(res.error, nextImapHost)
      return {
        ok: false,
        failedPart: 'incoming',
        canSaveAnyway: false,
        error: `Incoming server (IMAP): ${msg}`,
        checks: [{ part: 'incoming', status: 'error', summary: msg }]
      }
    }
    checks.push({ part: 'incoming', status: 'ok', summary: 'Mail arrives' })
  }

  // 2 & 3. Test changed outgoing server (SMTP) and calendar (CalDAV / ICS) side by side — offers "Save anyway" on failure
  let calendarCheckedAndOk = false
  if ((outgoingChanged || caldavChanged || icsChanged) && !input.allowOutgoingOrCalendarFailure) {
    const overlaySecrets = {
      get: (key: string) => {
        if (key === `imap_pass:${prev.id}`) return effectiveMailPass || null
        if (key === `caldav_pass:${prev.id}`) return effectiveCaldavPass || null
        return deps.secrets.get(key)
      }
    } as SecretStore
    const parallel = await runOutgoingAndCalendarChecks({
      account: next,
      smtpPass: effectiveSmtpPass,
      secrets: overlaySecrets,
      checkOutgoing: outgoingChanged,
      checkCalDav: caldavChanged,
      checkIcs: icsChanged,
      verifySmtp: deps.verifySmtp,
      testCalDav: deps.testCalDav,
      testIcs: deps.testIcs
    })
    if (parallel.outgoingCheck) checks.push(parallel.outgoingCheck)
    if (caldavChanged || icsChanged || (!nextCaldavUrl && !nextIcsFeedUrl)) {
      checks.push(parallel.calendarCheck)
    }

    if (parallel.sendError && parallel.calendarError) {
      return {
        ok: false,
        failedPart: 'outgoing',
        canSaveAnyway: true,
        error: `Outgoing server (SMTP): ${parallel.sendError} Calendar: ${parallel.calendarError}`,
        saveAnywayWarning:
          'If you save anyway, mail will still arrive, but sending messages and calendar sync will not work until those settings are fixed.',
        checks
      }
    }
    if (parallel.sendError) {
      return {
        ok: false,
        failedPart: 'outgoing',
        canSaveAnyway: true,
        error: `Outgoing server (SMTP): ${parallel.sendError}`,
        saveAnywayWarning:
          'If you save anyway, mail will still arrive, but sending messages from this account will not work until the outgoing server is fixed.',
        checks
      }
    }
    if (parallel.calendarError) {
      const label = caldavChanged ? 'Calendar address (CalDAV)' : 'Calendar feed (ICS)'
      return {
        ok: false,
        failedPart: 'calendar',
        canSaveAnyway: true,
        error: `${label}: ${parallel.calendarError}`,
        saveAnywayWarning:
          caldavChanged
            ? 'If you save anyway, your mail will keep working, but this account’s calendar will not sync until the calendar address or password is fixed.'
            : 'If you save anyway, your mail will keep working, but this calendar feed will not update until its web address is fixed.',
        checks
      }
    }
    if (caldavChanged || icsChanged) {
      calendarCheckedAndOk = true
    }
  } else if (!nextCaldavUrl && !nextIcsFeedUrl) {
    checks.push({ part: 'calendar', status: 'local', summary: 'Calendar is kept on this computer' })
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

  // Only bump the server epoch when the incoming host itself changes; port-only edits (e.g. 143 -> 993)
  // keep talking to the same mailbox and should not detach or re-download stored mail.
  if (incomingHostChanged) {
    prepareImapServerChange(deps.db, prev.id)
  }

  const clearCalendarError = calendarCheckedAndOk || (!nextCaldavUrl && !nextIcsFeedUrl)
  const savedAccount: Account = {
    ...next,
    syncStatus: incomingChanged ? 'syncing' : prev.syncStatus,
    syncError: incomingChanged ? undefined : prev.syncError,
    syncErrorKind: incomingChanged ? undefined : prev.syncErrorKind,
    calendarSyncError: clearCalendarError ? undefined : prev.calendarSyncError
  }
  deps.db.upsertAccount(savedAccount)
  if (incomingChanged) {
    deps.db.updateAccountSyncState(prev.id, 'syncing')
  }
  if (clearCalendarError && typeof deps.db.updateAccountCalendarSyncState === 'function') {
    deps.db.updateAccountCalendarSyncState(prev.id, null)
  }

  deps.onUpdated?.({
    account: savedAccount,
    incomingChanged,
    calendarChanged: caldavChanged || icsChanged || (prev.caldavUrl || '') !== (nextCaldavUrl || '') || (prev.icsFeedUrl || '') !== (nextIcsFeedUrl || ''),
    outlookModeChanged: false
  })
  return { ok: true, checks: checks.length > 0 ? checks : undefined }
}
