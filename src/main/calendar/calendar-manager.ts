import { randomUUID } from 'crypto'
import { isSeries } from './repeat'
import { regionLocale } from '../../shared/region'
import type { GlassmailDB } from '../db/database'
import type { SecretStore } from '../security/secrets'
import type {
  Account,
  CalendarEvent,
  CalendarInvite,
  CalendarRsvpResult,
  CalendarRsvpStatus,
  CalendarSyncError,
  CalendarSyncResult,
  ConfirmSchedulingHoldPayload,
  ConfirmSchedulingHoldResult,
  CreateCalendarEventPayload,
  CreateSchedulingHoldBatchPayload,
  ForwardInvitePayload,
  ImplicitCalendarEvent,
  Message,
  OutlookCalendarInfo,
  ProposeNewTimePayload,
  ProposeNewTimeResult,
  ReleaseSchedulingHoldsResult,
  SchedulingHoldBatch,
  SchedulingHoldSlot,
  SendEmailPayload,
  UpdateCalendarEventPayload
} from '../../shared/types'
import { findTimeConflicts } from '../../../packages/shared/src/calendar-conflicts'
import { getLocalTimeZone, isHoldTitle, isValidTimeZone } from '../../../packages/shared/src/availability'
import {
  buildConfirmedHoldTitle,
  MAX_SCHEDULING_HOLD_SLOTS,
  type CreateSchedulingHoldsResult
} from '../../../packages/shared/src/scheduling-holds'
import { getAuthorizedGoogleClient } from '../mail/gmail-oauth'
import {
  createGoogleCalendarEvent,
  deleteGoogleCalendarEvent,
  findGoogleEventByICalUid,
  listGoogleUserCalendars,
  respondGoogleCalendarEvent,
  syncGoogleCalendar,
  updateGoogleCalendarEvent,
  type GoogleCalendarSummary
} from './google-calendar'
import {
  buildItipCounterIcs,
  buildItipReplyIcs,
  CALDAV_SERIES_DELETE_ONLY_CODE,
  CALDAV_SERIES_DELETE_ONLY_ERROR,
  inviteDateOf,
  createCalDavEvent,
  deleteCalDavEvent,
  deleteCalDavSeriesDate,
  exportEventsToIcs,
  ingestIcsText,
  PLAIN_ADDRESS_RE,
  prepareForwardIcs,
  respondCalDavEvent,
  sendItipReplyEmail,
  syncImapAccountCalendars,
  seriesDateId,
  seriesDateOf,
  updateCalDavEvent,
  updateCalDavMeeting
} from './caldav-sync'
import { createGraphClient } from '../mail/microsoft-graph'
import {
  createMicrosoftEvent,
  deleteMicrosoftEvent,
  findMicrosoftEventForMessage,
  respondMicrosoftEvent,
  syncMicrosoftCalendar,
  updateMicrosoftEvent
} from './microsoft-calendar'
import { extractMeetingUrl, normalizeEventDescription } from './calendar-utils'
import { inviteDiffersFromEvent, isFromOrganizer } from './invite-match'
import { importOutlookCalendar, listOutlookCalendars } from './outlook-import'
import { removeOutlookCancelledMeeting, respondOutlookMeeting } from '../mail/outlook-com-sync'
import { isInviteCancelled } from '../../../packages/shared/src/invite-actions'
import { mayActForSender } from '../../../packages/shared/src/sender-verification'

/** Sends one message from an account; the mail side of the app provides it (`SyncManager.sendEmail`). */
export type CalendarMailSender = (payload: SendEmailPayload) => Promise<{ ok: boolean; error?: string }>

const MAX_FORWARD_RECIPIENTS = 20
const INVITE_DIFFERS = 'This invite does not match the event on your calendar, so nothing was sent.'
const MAX_INVITE_NOTE_LENGTH = 1000
const MAX_PROPOSED_DURATION_MS = 14 * 24 * 3600_000

function cleanNote(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, MAX_INVITE_NOTE_LENGTH)
}

function formatWhen(startAt: number, endAt: number, allDay: boolean): string {
  const start = new Date(startAt)
  const end = new Date(endAt)
  const day: Intl.DateTimeFormatOptions = { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }
  if (allDay) return `${start.toLocaleDateString(regionLocale(), day)} (all day)`
  const time: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' }
  const sameDay = start.toDateString() === end.toDateString()
  const zone =
    new Intl.DateTimeFormat(regionLocale(), { timeZoneName: 'short' })
      .formatToParts(start)
      .find((p) => p.type === 'timeZoneName')?.value || ''
  return sameDay
    ? `${start.toLocaleDateString(regionLocale(), day)}, ${start.toLocaleTimeString(regionLocale(), time)} – ${end.toLocaleTimeString(regionLocale(), time)} ${zone}`.trim()
    : `${start.toLocaleString(regionLocale(), { ...day, ...time })} – ${end.toLocaleString(regionLocale(), { ...day, ...time })} ${zone}`.trim()
}

export interface SyncAllCalendarsOptions {
  /** When true, bypasses provider unchanged-sync probes/caches (e.g. manual Refresh / Sync All). */
  forceFull?: boolean
  /** Optional current-time override for deterministic tests. */
  nowMs?: number
}

/** Whether a background calendar sync changed events or any account's calendar sync error state. */
export function shouldBroadcastCalendarSync(result: Pick<CalendarSyncResult, 'changed'> | null | undefined): boolean {
  return result?.changed !== false
}

export class CalendarManager {
  private syncing = false
  private mailSender: CalendarMailSender | null = null

  constructor(
    private db: GlassmailDB,
    private secrets: SecretStore
  ) {}

  async syncAllCalendars(options?: SyncAllCalendarsOptions): Promise<CalendarSyncResult> {
    if (this.syncing) return { synced: 0, changed: false, errors: [] }
    this.syncing = true
    try {
      const accounts = this.db.listAccounts().filter((a) => a.isEnabled && a.calendarEnabled && !a.isDemo)
      const settings = this.db.getSettings()
      let total = 0
      let anyChanged = false
      const errors: CalendarSyncError[] = []

      await Promise.all(
        accounts.map(async (account) => {
          const accountLabel = account.name || account.email
          const prevError = account.calendarSyncError ?? null
          let nextError: string | null = null
          let accountDataChanged = false
          const recordError = (source: CalendarSyncError['source'], message: string) => {
            errors.push({ accountId: account.id, accountName: accountLabel, source, error: message })
          }

          try {
            if (account.provider === 'gmail') {
              const auth = getAuthorizedGoogleClient(
                account.id,
                settings,
                this.secrets
              )
              if (!auth) {
                const msg = 'Gmail calendar authentication is missing or expired.'
                nextError = msg
                recordError('google', msg)
                this.db.updateAccountCalendarSyncState(account.id, msg)
                return
              }
              const res = await syncGoogleCalendar(account, auth, this.db, {
                forceFull: options?.forceFull,
                nowMs: options?.nowMs
              })
              total += res.synced
              if (res.changed) accountDataChanged = true
              if (res.truncated) {
                const notice = 'This Google calendar has more events than EveryBox can read at once. Some were left out.'
                nextError = notice
                recordError('google', notice)
                this.db.updateAccountCalendarSyncState(account.id, notice)
              } else {
                this.db.updateAccountCalendarSyncState(account.id, null)
              }
            } else if (account.provider === 'microsoft') {
              const res = await syncMicrosoftCalendar(account, createGraphClient(account.id, this.secrets), this.db, {
                forceFull: options?.forceFull,
                nowMs: options?.nowMs
              })
              total += res.synced
              if (res.changed) accountDataChanged = true
              this.db.updateAccountCalendarSyncState(account.id, null)
            } else if (account.provider === 'outlook-local') {
              if (account.caldavUrl) {
                const res = await importOutlookCalendar(account.caldavUrl, account, this.db)
                if (res.ok) {
                  total += res.imported
                  accountDataChanged = true
                  nextError = res.notice ?? null
                  if (res.notice) recordError('outlook-local', res.notice)
                  this.db.updateAccountCalendarSyncState(account.id, res.notice ?? null)
                } else {
                  const msg = res.error || 'Outlook calendar import failed.'
                  nextError = msg
                  recordError('outlook-local', msg)
                  this.db.updateAccountCalendarSyncState(account.id, msg)
                }
              }
            } else {
              const res = await syncImapAccountCalendars(account, this.secrets, this.db, {
                forceFull: options?.forceFull,
                nowMs: options?.nowMs
              })
              total += res.synced
              if (res.changed) accountDataChanged = true
              if (res.errors.length > 0) {
                for (const e of res.errors) {
                  recordError(e.source, e.error)
                }
                const combined = res.errors.map((e) => e.error).join('; ')
                nextError = combined
                this.db.updateAccountCalendarSyncState(account.id, combined)
              } else {
                this.db.updateAccountCalendarSyncState(account.id, null)
              }
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            const source: CalendarSyncError['source'] =
              account.provider === 'gmail'
                ? 'google'
                : account.provider === 'outlook-local' || account.provider === 'microsoft'
                  ? account.provider
                  : account.icsFeedUrl && !account.caldavUrl
                    ? 'ics'
                    : 'caldav'
            nextError = msg
            recordError(source, msg)
            this.db.updateAccountCalendarSyncState(account.id, msg)
          } finally {
            if (accountDataChanged || nextError !== prevError) {
              anyChanged = true
            }
          }
        })
      )

      const error =
        errors.length === 0
          ? undefined
          : errors.length === 1
            ? `${errors[0].accountName}: ${errors[0].error}`
            : `${errors.length} calendar sync errors (${errors[0].accountName}: ${errors[0].error})`

      return { synced: total, changed: anyChanged, errors, error }
    } finally {
      this.syncing = false
    }
  }

  listEvents(startAt: number, endAt: number, accountIds?: string[]): CalendarEvent[] {
    return this.db.listCalendarEvents(startAt, endAt, accountIds)
  }

  /**
   * Fetches Google and Microsoft calendar events for a navigated date range beyond the default -30d..+90d
   * window, merging results into the local cache without wiping events outside that range.
   */
  async syncRange(startAt: number, endAt: number, accountIds?: string[]): Promise<CalendarSyncResult> {
    if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) {
      return { synced: 0, errors: [] }
    }
    const filterSet = accountIds && accountIds.length > 0 ? new Set(accountIds) : null
    const accounts = this.db
      .listAccounts()
      .filter((a) => a.isEnabled && a.calendarEnabled && !a.isDemo && (!filterSet || filterSet.has(a.id)))
    const settings = this.db.getSettings()
    let total = 0
    const errors: CalendarSyncError[] = []

    await Promise.all(
      accounts.map(async (account) => {
        if (account.provider !== 'gmail' && account.provider !== 'microsoft') return
        const accountLabel = account.name || account.email
        try {
          if (account.provider === 'microsoft') {
            total += (await syncMicrosoftCalendar(account, createGraphClient(account.id, this.secrets), this.db, { startAt, endAt })).synced
            return
          }
          const auth = getAuthorizedGoogleClient(
            account.id,
            settings,
            this.secrets
          )
          if (!auth) return
          const res = await syncGoogleCalendar(account, auth, this.db, {
            timeMinMs: startAt,
            timeMaxMs: endAt,
            mergeRange: true
          })
          total += res.synced
        } catch (err) {
          errors.push({
            accountId: account.id,
            accountName: accountLabel,
            source: account.provider === 'microsoft' ? 'microsoft' : 'google',
            error: err instanceof Error ? err.message : String(err)
          })
        }
      })
    )

    const error =
      errors.length === 0
        ? undefined
        : errors.length === 1
          ? `${errors[0].accountName}: ${errors[0].error}`
          : `${errors.length} calendar sync errors (${errors[0].accountName}: ${errors[0].error})`

    return { synced: total, errors, error }
  }

  async listGoogleCalendars(
    accountId: string
  ): Promise<{ ok: boolean; calendars: GoogleCalendarSummary[]; error?: string }> {
    const account = this.db.getAccount(accountId)
    if (!account || account.provider !== 'gmail') {
      return { ok: false, calendars: [], error: 'Gmail account not found.' }
    }
    const settings = this.db.getSettings()
    const auth = getAuthorizedGoogleClient(
      account.id,
      settings,
      this.secrets
    )
    if (!auth) {
      return { ok: false, calendars: [], error: 'Gmail calendar authentication is missing or expired.' }
    }
    try {
      const calendars = await listGoogleUserCalendars(auth)
      return { ok: true, calendars }
    } catch (err) {
      return { ok: false, calendars: [], error: err instanceof Error ? err.message : String(err) }
    }
  }

  findEventForInvite(
    accountId: string,
    uid?: string,
    startAt?: number,
    title?: string
  ): CalendarEvent | null {
    return this.db.findCalendarEventForInvite(accountId, uid, startAt, title)
  }

  /** `invite` is the meeting the new event is the person's copy of. */
  async createEvent(
    payload: CreateCalendarEventPayload,
    invite?: CalendarInvite
  ): Promise<{ ok: boolean; id?: string; error?: string }> {
    const res = await this.storeNewEvent(payload, invite)
    // Without an id the event is only at the provider, as a series is: a sync brings its dates
    if (res.ok && !res.id) await this.syncWhenFree()
    return res
  }

  private async storeNewEvent(
    payload: CreateCalendarEventPayload,
    invite?: CalendarInvite
  ): Promise<{ ok: boolean; id?: string; error?: string }> {
    const account = this.db.getAccount(payload.accountId)
    if (!account) return { ok: false, error: 'Account not found.' }

    if (account.isDemo || account.provider === 'outlook-local' || (account.provider === 'imap' && !account.caldavUrl)) {
      // The organizer's new time moves the copy that is there; a change to one date of a series is no new time for all
      const isOneDate = /^RECURRENCE-ID/im.test(invite?.rawIcs || '')
      const copy = invite?.uid && !isOneDate ? this.db.findOwnCopyOfInvite(account.id, invite.uid, invite.organizerEmail || '') : null
      const id = copy ?? `${account.id}|local|primary|${Date.now()}-${randomUUID().slice(0, 8)}`
      const { description, descriptionHtml } = normalizeEventDescription(payload.description || '')
      const meetingUrl = invite?.meetingUrl || extractMeetingUrl(`${payload.location || ''}\n${description}`, descriptionHtml)
      this.db.upsertCalendarEvent({
        id,
        accountId: account.id,
        calendarId: 'primary',
        calendarName: account.name,
        remoteId: invite?.uid || id,
        title: payload.title,
        description,
        descriptionHtml,
        location: payload.location || '',
        meetingUrl,
        organizer: invite?.organizerEmail
          ? { name: invite.organizerName, email: invite.organizerEmail }
          : invite
            ? undefined
            : { name: account.name || undefined, email: account.email },
        startAt: payload.startAt,
        endAt: payload.endAt,
        allDay: payload.allDay,
        attendees: (payload.attendees || []).map((email) => ({ email })),
        status: payload.showAs === 'tentative' ? 'tentative' : 'confirmed',
        source: 'local',
        readOnly: false
      })
      return { ok: true, id }
    }

    try {
      if (account.provider === 'gmail') {
        const settings = this.db.getSettings()
        const auth = getAuthorizedGoogleClient(
          account.id,
          settings,
          this.secrets
        )
        if (!auth) throw new Error('Gmail calendar auth missing.')
        return await createGoogleCalendarEvent(account, auth, payload, this.db)
      } else if (account.provider === 'microsoft') {
        return await createMicrosoftEvent(account, createGraphClient(account.id, this.secrets), payload, this.db)
      } else {
        return await createCalDavEvent(account, this.secrets, payload, this.db, invite)
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  // A received invite is added to this user's calendar only: the event is built from the stored invite
  // and carries no guests, so nobody on the sender's list is invited from this user's account.
  // `answered`: the person said yes, so the meeting's id is kept to match later changes, whoever passed it on.
  async addInvite(
    threadId: string,
    messageId: string,
    answered = false
  ): Promise<{ ok: boolean; id?: string; error?: string }> {
    const message = this.db.getThreadDetail(threadId)?.messages.find((m) => m.id === messageId)
    const invite = message?.calendarInvite
    if (!message || !invite) return { ok: false, error: 'Invite not found.' }
    if (invite.calendarEventId) return { ok: true, id: invite.calendarEventId }
    // Whose meeting it is counts only when that person sent the invite: a stranger could name anyone
    const sender = { email: invite.senderRefused ? undefined : message.from.email, folderRole: message.folderRole }
    const fromOrganizer = isFromOrganizer(sender, { organizer: { email: invite.organizerEmail || '' } })
    const res = await this.createEvent(
      {
        accountId: message.accountId,
        title: invite.summary,
        location: invite.location,
        description: invite.description,
        startAt: Date.parse(invite.startIso),
        endAt: Date.parse(invite.endIso),
        allDay: Boolean(invite.allDay)
      },
      fromOrganizer ? invite : answered ? { ...invite, organizerEmail: undefined, organizerName: undefined } : undefined
    )
    if (res.ok && res.id) {
      this.db.updateMessageInviteStatus(message.id, invite.status, res.id)
    }
    return res
  }

  private async answerOrganizer(
    account: Account,
    invite: CalendarInvite,
    senderEmail: string,
    response: CalendarRsvpStatus
  ): Promise<{ ok: boolean; error?: string }> {
    const organizerEmail = (invite.organizerEmail || senderEmail || '').trim()
    if (!organizerEmail) return { ok: false, error: 'Organizer email address is missing.' }
    const parsedStart = Date.parse(invite.startIso)
    const parsedEnd = Date.parse(invite.endIso)
    const startAt = Number.isFinite(parsedStart) ? parsedStart : Date.now()
    const icsContent = buildItipReplyIcs({
      uid: invite.uid,
      summary: invite.summary,
      startAt,
      endAt: Number.isFinite(parsedEnd) && parsedEnd > startAt ? parsedEnd : startAt + 3600_000,
      allDay: Boolean(invite.allDay),
      organizerEmail,
      organizerName: invite.organizerName,
      attendeeEmail: account.email,
      attendeeName: account.name || undefined,
      response,
      seriesDate: inviteDateOf(invite.rawIcs)
    })
    return sendItipReplyEmail(account, this.secrets, {
      toEmail: organizerEmail,
      summary: invite.summary,
      response,
      icsContent
    })
  }

  // A sync that is already running may have read the calendar before the change
  private async syncWhenFree(): Promise<void> {
    for (let i = 0; this.syncing && i < 150; i++) await new Promise((resolve) => setTimeout(resolve, 200))
    await this.syncAllCalendars()
  }

  private toInviteRsvpStatus(response: CalendarRsvpStatus): CalendarInvite['status'] {
    if (response === 'accepted') return 'ACCEPTED'
    if (response === 'tentative') return 'TENTATIVE'
    return 'DECLINED'
  }

  /**
   * Sends a real RSVP for an existing stored calendar event:
   * - Google Calendar: patches attendees[].responseStatus with sendUpdates: 'all'
   * - CalDAV: patches ATTENDEE PARTSTAT in-place via ical.js (and sends iTIP REPLY over SMTP if configured)
   * - Local/demo: updates local attendee status (and sends iTIP REPLY over SMTP if configured for non-demo IMAP)
   * One date of a CalDAV series is answered on its own. `invited` is for an answer to an email, which says itself
   * whether it is about one date or the whole meeting.
   */
  async respondToEvent(eventId: string, response: CalendarRsvpStatus, invited?: { seriesDate?: number }): Promise<CalendarRsvpResult> {
    if (response !== 'accepted' && response !== 'tentative' && response !== 'declined') {
      return { ok: false, error: 'Invalid RSVP response.' }
    }
    const ev = this.db.getCalendarEventById(eventId)
    if (!ev) return { ok: false, error: 'Event not found.' }

    const account = this.db.getAccount(ev.accountId)
    if (!account) return { ok: false, eventId: ev.id, error: 'Account not found.' }

    if (account.isDemo) {
      const selfKey = account.email.trim().toLowerCase()
      let found = false
      const attendees = ev.attendees.map((a) => {
        if (a.email.trim().toLowerCase() === selfKey) {
          found = true
          return { ...a, status: response }
        }
        return a
      })
      if (!found) attendees.push({ name: account.name || undefined, email: account.email, status: response })
      this.db.upsertCalendarEvent({
        id: ev.id,
        accountId: ev.accountId,
        calendarId: ev.calendarId,
        calendarName: ev.calendarName,
        remoteId: ev.remoteId,
        title: ev.title,
        description: ev.description,
        descriptionHtml: ev.descriptionHtml,
        location: ev.location,
        meetingUrl: ev.meetingUrl,
        htmlLink: ev.htmlLink,
        organizer: ev.organizer,
        startAt: ev.startAt,
        endAt: ev.endAt,
        allDay: ev.allDay,
        attendees,
        attachments: ev.attachments,
        status: ev.status,
        source: ev.source,
        readOnly: ev.readOnly,
        caldavObjectUrl: ev.caldavObjectUrl,
        caldavEtag: ev.caldavEtag
      })
      return { ok: true, eventId: ev.id }
    }

    try {
      if (ev.source === 'google') {
        const settings = this.db.getSettings()
        const auth = getAuthorizedGoogleClient(
          account.id,
          settings,
          this.secrets
        )
        if (!auth) return { ok: false, eventId: ev.id, error: 'Gmail calendar auth missing.' }
        return await respondGoogleCalendarEvent(account, auth, ev, response, this.db)
      }

      if (ev.source === 'microsoft') {
        return await respondMicrosoftEvent(account, createGraphClient(account.id, this.secrets), ev, response, this.db)
      }

      if (ev.source === 'caldav') {
        const seriesDate = invited ? invited.seriesDate : seriesDateOf(ev)
        const caldavRes = await respondCalDavEvent(account, this.secrets, ev, response, this.db, seriesDate)
        if (!caldavRes.ok) return caldavRes
        const organizerEmail = ev.organizer?.email?.trim()
        if (
          organizerEmail &&
          organizerEmail.toLowerCase() !== account.email.trim().toLowerCase() &&
          account.smtpHost
        ) {
          try {
            const icsContent = buildItipReplyIcs({
              uid: ev.remoteId || ev.id,
              summary: ev.title,
              startAt: ev.startAt,
              endAt: ev.endAt,
              allDay: ev.allDay,
              organizerEmail,
              organizerName: ev.organizer?.name,
              attendeeEmail: account.email,
              attendeeName: account.name || undefined,
              response,
              seriesDate
            })
            await sendItipReplyEmail(account, this.secrets, {
              toEmail: organizerEmail,
              summary: ev.title,
              response,
              icsContent
            })
          } catch {
            // CalDAV server already accepted the updated PARTSTAT; SMTP iTIP is best-effort
          }
        }
        // Every date of the series is one file on the server, which has just changed
        if (seriesDateOf(ev) !== undefined) await this.syncWhenFree()
        return caldavRes
      }

      if (ev.source === 'local' && !ev.readOnly && account.provider === 'imap') {
        const organizerEmail = ev.organizer?.email?.trim()
        if (organizerEmail && organizerEmail.toLowerCase() !== account.email.trim().toLowerCase()) {
          const icsContent = buildItipReplyIcs({
            uid: ev.remoteId || ev.id,
            summary: ev.title,
            startAt: ev.startAt,
            endAt: ev.endAt,
            allDay: ev.allDay,
            organizerEmail,
            organizerName: ev.organizer?.name,
            attendeeEmail: account.email,
            attendeeName: account.name || undefined,
            response,
            seriesDate: invited?.seriesDate
          })
          const sendRes = await sendItipReplyEmail(account, this.secrets, {
            toEmail: organizerEmail,
            summary: ev.title,
            response,
            icsContent
          })
          if (!sendRes.ok) {
            return { ok: false, eventId: ev.id, error: sendRes.error }
          }
        }
        const selfKey = account.email.trim().toLowerCase()
        let found = false
        const attendees = ev.attendees.map((a) => {
          if (a.email.trim().toLowerCase() === selfKey) {
            found = true
            return { ...a, status: response }
          }
          return a
        })
        if (!found) attendees.push({ name: account.name || undefined, email: account.email, status: response })
        this.db.upsertCalendarEvent({
          id: ev.id,
          accountId: ev.accountId,
          calendarId: ev.calendarId,
          calendarName: ev.calendarName,
          remoteId: ev.remoteId,
          title: ev.title,
          description: ev.description,
          descriptionHtml: ev.descriptionHtml,
          location: ev.location,
          meetingUrl: ev.meetingUrl,
          htmlLink: ev.htmlLink,
          organizer: ev.organizer,
          startAt: ev.startAt,
          endAt: ev.endAt,
          allDay: ev.allDay,
          attendees,
          attachments: ev.attachments,
          status: ev.status,
          source: ev.source,
          readOnly: ev.readOnly
        })
        return { ok: true, eventId: ev.id }
      }

      return { ok: false, eventId: ev.id, error: 'RSVP is not supported for this calendar source.' }
    } catch (err) {
      return { ok: false, eventId: ev.id, error: err instanceof Error ? err.message : String(err) }
    }
  }

  /**
   * Sends a real RSVP to an email calendar invite (never creates a guestless duplicate copy).
   * Updates Google Calendar attendees[].responseStatus or sends iTIP METHOD:REPLY via CalDAV/SMTP.
   */
  async respondToInvite(
    threadId: string,
    messageId: string,
    response: CalendarRsvpStatus
  ): Promise<CalendarRsvpResult> {
    if (response !== 'accepted' && response !== 'tentative' && response !== 'declined') {
      return { ok: false, error: 'Invalid RSVP response.' }
    }
    const message = this.db.getThreadDetail(threadId)?.messages.find((m) => m.id === messageId)
    const invite = message?.calendarInvite
    if (!message || !invite) return { ok: false, error: 'Invite not found.' }
    if (isInviteCancelled(invite)) {
      return { ok: false, error: 'Cannot RSVP to a cancelled meeting.' }
    }
    if (invite.calendarMismatch) {
      return { ok: false, error: 'Invite details do not match the stored calendar event.' }
    }

    const account = this.db.getAccount(message.accountId)
    if (!account) return { ok: false, error: 'Account not found.' }
    const organizerEmail = (invite.organizerEmail || '').trim().toLowerCase()
    if (organizerEmail && organizerEmail === account.email.trim().toLowerCase()) {
      return { ok: false, error: 'You organized this meeting.' }
    }

    const inviteStatus = this.toInviteRsvpStatus(response)

    // Classic Outlook answers through Outlook itself, which notifies the organizer and updates its calendar
    if (account.provider === 'outlook-local' && !account.isDemo) {
      const method = invite.method?.toUpperCase()
      if (method && method !== 'REQUEST') return { ok: false, error: 'This email is not a meeting request.' }
      try {
        const res = await respondOutlookMeeting(message.remoteId, response)
        if (!res?.ok) return { ok: false, error: res?.error || 'Outlook could not send the response.' }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
      this.db.updateMessageInviteStatus(message.id, inviteStatus)
      // Outlook takes a declined meeting off its calendar; EveryBox's copy goes too, even if the re-import fails
      if (response === 'declined' && invite.calendarEventId) this.db.deleteCalendarEvent(invite.calendarEventId)
      if (account.caldavUrl) {
        // The answer is already sent; a calendar refresh that fails only delays the Calendar view
        await importOutlookCalendar(account.caldavUrl, account, this.db).catch(() => undefined)
      }
      return { ok: true, eventId: response === 'declined' ? undefined : invite.calendarEventId }
    }

    if (invite.calendarEventId) {
      const seriesDate = inviteDateOf(invite.rawIcs)
      const matched = this.db.getCalendarEventById(invite.calendarEventId)
      // An invitation is matched by its time, which for a moved date may be nearer to another date of the series
      const event = (seriesDate !== undefined && matched && this.db.getCalendarEventById(seriesDateId(matched, seriesDate))) || matched
      const isImap = account.provider === 'imap' && !account.isDemo
      const sender = { email: invite.senderRefused ? undefined : message.from.email, folderRole: message.folderRole }
      // The organizer moved the meeting: the copy on the calendar takes the new time along with the answer
      if (isImap && event?.source === 'caldav' && response !== 'declined' && isFromOrganizer(sender, event)) {
        const moved = await updateCalDavMeeting(account, this.secrets, event, invite, this.db).catch(
          (err: Error): { ok: boolean; error?: string } => ({ ok: false, error: err.message })
        )
        if (!moved.ok) return { ok: false, error: moved.error }
      }
      const res = await this.respondToEvent(event?.id ?? invite.calendarEventId, response, { seriesDate })
      if (res.ok) {
        this.db.updateMessageInviteStatus(message.id, inviteStatus, res.eventId)
        // An invitation someone else passed on is stored without an organizer, so the answer above told nobody
        const stored = isImap && event && !event.organizer?.email ? this.db.getStoredInvite(message.id) : null
        if (stored) {
          const sent = await this.answerOrganizer(account, stored, message.from.email, response)
          if (!sent.ok) return { ok: false, error: sent.error }
        }
      }
      return res
    }

    if (account.isDemo) {
      this.db.updateMessageInviteStatus(message.id, inviteStatus)
      return { ok: true }
    }

    try {
      if (account.provider === 'gmail') {
        const settings = this.db.getSettings()
        const auth = getAuthorizedGoogleClient(
          account.id,
          settings,
          this.secrets
        )
        if (!auth) return { ok: false, error: 'Gmail calendar auth missing.' }
        const remoteEv = await findGoogleEventByICalUid(account, auth, invite.uid, this.db)
        if (!remoteEv) {
          return {
            ok: false,
            error: 'Matching Google Calendar event not found. Sync your calendar and try again.'
          }
        }
        // Found by an id the email's writer chose: it must be the meeting the person was shown
        const sender = { email: message.from.email, folderRole: message.folderRole }
        const sameTitle = remoteEv.title.trim().toLowerCase() === (invite.summary || '').trim().toLowerCase()
        if (inviteDiffersFromEvent(invite, remoteEv, sender) || !(sameTitle || isFromOrganizer(sender, remoteEv))) {
          return { ok: false, error: 'Invite details do not match the calendar event.' }
        }
        const res = await respondGoogleCalendarEvent(account, auth, remoteEv, response, this.db)
        if (res.ok) {
          this.db.updateMessageInviteStatus(message.id, inviteStatus, remoteEv.id)
        }
        return res
      }

      if (account.provider === 'microsoft') {
        // Outlook itself made this event from this very message, so there is nothing to compare
        const graph = createGraphClient(account.id, this.secrets)
        const event = await findMicrosoftEventForMessage(account, graph, message.remoteId, this.db)
        if (!event) return { ok: false, error: 'This meeting is not on your Outlook calendar.' }
        const res = await respondMicrosoftEvent(account, graph, event, response, this.db)
        this.db.updateMessageInviteStatus(message.id, inviteStatus, res.eventId)
        return res
      }

      if (account.provider === 'imap') {
        const sendRes = await this.answerOrganizer(account, invite, message.from.email, response)
        if (!sendRes.ok) {
          return { ok: false, error: sendRes.error || 'Failed to send RSVP reply.' }
        }
        this.db.updateMessageInviteStatus(message.id, inviteStatus)
        if (response === 'declined') return { ok: true }
        // Nothing else puts the meeting on this calendar: the answer only went to the organizer
        const added = await this.addInvite(threadId, messageId, true)
        const calendarError = !added.ok
          ? `It is not on your calendar: ${added.error}`
          : !account.caldavUrl && isSeries(invite.rawIcs)
            ? 'Only its first date is on your calendar, because a calendar kept on this computer cannot repeat events.'
            : undefined
        return { ok: true, eventId: added.id, calendarError }
      }

      return { ok: false, error: 'RSVP is not supported for this account type.' }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  /**
   * Creates a calendar event from an AI-extracted implicit event and persists `addedEventId`
   * in `thread_ai_meta` so it cannot be duplicated after switching threads or restarting.
   */
  async createEventFromImplicit(input: {
    accountId: string
    threadId?: string
    event: ImplicitCalendarEvent
  }): Promise<{ ok: boolean; id?: string; error?: string }> {
    if (input.threadId) {
      const meta = this.db.getThreadAiMeta(input.threadId)
      const existingAddedId = meta?.implicitEvent?.addedEventId
      if (existingAddedId) {
        return { ok: true, id: existingAddedId }
      }
    }

    const startAt = Date.parse(input.event.startIso)
    if (!Number.isFinite(startAt)) {
      return { ok: false, error: 'Invalid event start time.' }
    }
    const parsedEnd = input.event.endIso ? Date.parse(input.event.endIso) : NaN
    const endAt = Number.isFinite(parsedEnd) && parsedEnd > startAt ? parsedEnd : startAt + 60 * 60_000

    const descriptionParts: string[] = []
    if (input.event.notes?.trim()) descriptionParts.push(input.event.notes.trim())
    if (input.threadId) {
      const detail = this.db.getThreadDetail(input.threadId)
      if (detail?.subject) {
        descriptionParts.push(`From email: ${detail.subject}`)
      }
    }

    const res = await this.createEvent({
      accountId: input.accountId,
      title: input.event.title,
      description: descriptionParts.join('\n\n'),
      location: input.event.location,
      startAt,
      endAt,
      allDay: false
    })
    if (res.ok && res.id && input.threadId) {
      this.db.markImplicitEventAdded(input.threadId, res.id)
    }
    return res
  }

  /** Proposing a new time and forwarding an invite send mail from the invite's own account. */
  setMailSender(sender: CalendarMailSender): void {
    this.mailSender = sender
  }

  private findInviteMessage(
    threadId: string,
    messageId: string
  ): { message: Message; invite: CalendarInvite } | null {
    const message = this.db.getThreadDetail(threadId)?.messages.find((m) => m.id === messageId)
    const invite = message?.calendarInvite
    return message && invite ? { message, invite } : null
  }

  /** The email's calendar file, or one with what the card shows when somebody else wrote the file. */
  private fileToForward(message: Message, invite: CalendarInvite): string {
    const event = invite.calendarEventId ? this.db.getCalendarEventById(invite.calendarEventId) : null
    if (!event || isFromOrganizer({ email: message.from.email, folderRole: message.folderRole }, event)) return invite.rawIcs
    const stored = this.db.getStoredInvite(message.id)
    const shown = (i: CalendarInvite | null): string => JSON.stringify([i?.summary, i?.location, i?.description, i?.organizerEmail])
    const window = this.inviteWindow(invite)
    if (!window || shown(stored) === shown(invite)) return invite.rawIcs
    return exportEventsToIcs([
      {
        ...event,
        ...window,
        remoteId: invite.uid,
        title: invite.summary,
        description: invite.description,
        location: invite.location,
        meetingUrl: invite.meetingUrl,
        htmlLink: undefined,
        allDay: Boolean(invite.allDay)
      }
    ]).ics
  }

  private inviteWindow(invite: CalendarInvite): { startAt: number; endAt: number } | null {
    const startAt = Date.parse(invite.startIso)
    if (!Number.isFinite(startAt)) return null
    const parsedEnd = Date.parse(invite.endIso)
    return { startAt, endAt: Number.isFinite(parsedEnd) && parsedEnd > startAt ? parsedEnd : startAt + 3600_000 }
  }

  /**
   * The calendar entries that clash with an invite's time, across the given accounts (every
   * account when none are named), for a caller that has no window to compute it in.
   */
  inviteConflicts(threadId: string, messageId: string, accountIds?: string[]): CalendarEvent[] {
    const found = this.findInviteMessage(threadId, messageId)
    if (!found) return []
    const { invite } = found
    if (invite.allDay || invite.status === 'CANCELLED' || invite.method?.toUpperCase() === 'CANCEL') return []
    const window = this.inviteWindow(invite)
    if (!window) return []
    return findTimeConflicts(
      {
        ...window,
        excludeEventIds: invite.calendarEventId ? [invite.calendarEventId] : [],
        summary: invite.summary
      },
      this.db.listCalendarEvents(window.startAt - 86_400_000, window.endAt + 86_400_000, accountIds)
    )
  }

  /**
   * Suggests another time for a meeting to its organizer. The mail carries an iTIP
   * counter-proposal (METHOD:COUNTER): over SMTP as a calendar body part the organizer's calendar
   * can act on; on Gmail and Classic Outlook, which have no counter-proposal a mail app can send, as
   * an email stating the proposed time with the same calendar file attached. The stored invite and
   * this user's own answer are left as they are.
   */
  async proposeNewTime(
    threadId: string,
    messageId: string,
    proposal: ProposeNewTimePayload
  ): Promise<ProposeNewTimeResult> {
    const found = this.findInviteMessage(threadId, messageId)
    if (!found) return { ok: false, error: 'Invite not found.' }
    const { message } = found
    if (found.invite.status === 'CANCELLED' || found.invite.method?.toUpperCase() === 'CANCEL') {
      return { ok: false, error: 'This meeting was cancelled.' }
    }
    if (found.invite.calendarMismatch) return { ok: false, error: INVITE_DIFFERS }
    // With no organizer on the calendar event the mail goes to the sender, so it says only what they wrote
    const invite = (!found.invite.organizerEmail && this.db.getStoredInvite(message.id)) || found.invite
    const startAt = Number(proposal?.startAt)
    const endAt = Number(proposal?.endAt)
    if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) {
      return { ok: false, error: 'The proposed end time must be after the start time.' }
    }
    if (endAt - startAt > MAX_PROPOSED_DURATION_MS) {
      return { ok: false, error: 'The proposed time is too long.' }
    }
    const account = this.db.getAccount(message.accountId)
    if (!account) return { ok: false, error: 'Account not found.' }
    const organizerEmail = (invite.organizerEmail || message.from?.email || '').trim()
    if (!PLAIN_ADDRESS_RE.test(organizerEmail)) {
      return { ok: false, error: 'Organizer email address is missing.' }
    }
    if (organizerEmail.toLowerCase() === account.email.trim().toLowerCase()) {
      return { ok: false, error: 'You organize this meeting. Change its time in your calendar instead.' }
    }
    if (!this.mailSender) return { ok: false, error: 'Sending mail is not available.' }

    const comment = cleanNote(proposal.comment)
    const allDay = Boolean(invite.allDay)
    const summary = invite.summary || 'Meeting'
    const original = this.inviteWindow(invite)
    const ics = buildItipCounterIcs({
      uid: invite.uid,
      summary,
      proposedStartAt: startAt,
      proposedEndAt: endAt,
      allDay,
      organizerEmail,
      organizerName: invite.organizerName,
      attendeeEmail: account.email,
      attendeeName: account.name || undefined,
      location: invite.location,
      comment
    })
    const lines = [
      `${account.name || account.email} proposed a new time for "${summary}".`,
      '',
      `Proposed: ${formatWhen(startAt, endAt, allDay)}`,
      ...(original ? [`Current: ${formatWhen(original.startAt, original.endAt, allDay)}`] : []),
      ...(comment ? ['', comment] : [])
    ]
    const sent = await this.mailSender({
      accountId: account.id,
      to: [organizerEmail],
      subject: `New time proposed: ${summary}`.replace(/[\r\n]+/g, ' '),
      bodyText: lines.join('\n'),
      bodyHtml: '',
      replyToMessageId: message.messageIdHeader || undefined,
      threadId: message.threadId,
      calendarPart: { method: 'COUNTER', content: ics }
    })
    if (!sent.ok) return { ok: false, error: sent.error || 'The proposal could not be sent.' }
    return { ok: true, delivery: account.provider === 'imap' || account.isDemo ? 'counter' : 'email' }
  }

  /**
   * Sends a received invite on to other people with its calendar file, so it opens as a meeting
   * in their calendar rather than as plain text. The organizer and meeting identity stay the
   * original's; nothing changes on this user's calendar.
   */
  async forwardInvite(
    threadId: string,
    messageId: string,
    payload: ForwardInvitePayload
  ): Promise<{ ok: boolean; error?: string }> {
    const found = this.findInviteMessage(threadId, messageId)
    if (!found) return { ok: false, error: 'Invite not found.' }
    const { message, invite } = found
    if (invite.status === 'CANCELLED' || invite.method?.toUpperCase() === 'CANCEL') {
      return { ok: false, error: 'This meeting was cancelled.' }
    }
    if (invite.calendarMismatch) return { ok: false, error: INVITE_DIFFERS }
    const rawRecipients = Array.isArray(payload?.to) ? payload.to : []
    const recipients: string[] = []
    const seen = new Set<string>()
    for (const raw of rawRecipients) {
      const address = typeof raw === 'string' ? raw.trim() : ''
      if (!PLAIN_ADDRESS_RE.test(address)) {
        return { ok: false, error: `"${String(raw).slice(0, 80)}" is not an email address.` }
      }
      if (seen.has(address.toLowerCase())) continue
      seen.add(address.toLowerCase())
      recipients.push(address)
    }
    if (recipients.length === 0) return { ok: false, error: 'Add at least one recipient.' }
    if (recipients.length > MAX_FORWARD_RECIPIENTS) {
      return { ok: false, error: `An invite can be forwarded to at most ${MAX_FORWARD_RECIPIENTS} people at once.` }
    }
    const ics = prepareForwardIcs(this.fileToForward(message, invite))
    if (!ics) return { ok: false, error: 'This invite has no calendar file to forward.' }
    const account = this.db.getAccount(message.accountId)
    if (!account) return { ok: false, error: 'Account not found.' }
    if (!this.mailSender) return { ok: false, error: 'Sending mail is not available.' }

    const note = cleanNote(payload.note)
    const summary = invite.summary || 'Meeting'
    const window = this.inviteWindow(invite)
    const organizer = invite.organizerName
      ? `${invite.organizerName} <${invite.organizerEmail || ''}>`.replace(' <>', '')
      : invite.organizerEmail || message.from?.email || ''
    const lines = [
      ...(note ? [note, ''] : []),
      '---------- Forwarded meeting invite ----------',
      `Meeting: ${summary}`,
      ...(window ? [`When: ${formatWhen(window.startAt, window.endAt, Boolean(invite.allDay))}`] : []),
      ...(invite.location?.trim() ? [`Where: ${invite.location.trim()}`] : []),
      ...(organizer ? [`Organizer: ${organizer}`] : []),
      ...(invite.meetingUrl ? [`Link: ${invite.meetingUrl}`] : []),
      '',
      'Open the attached invite to add this meeting to your calendar.'
    ]
    const sent = await this.mailSender({
      accountId: account.id,
      to: recipients,
      subject: `Fwd: ${summary}`.replace(/[\r\n]+/g, ' '),
      bodyText: lines.join('\n'),
      bodyHtml: '',
      calendarPart: { method: 'REQUEST', content: ics }
    })
    return sent.ok ? { ok: true } : { ok: false, error: sent.error || 'The invite could not be forwarded.' }
  }

  // Takes a meeting the organizer cancelled off this user's calendar. Nothing is sent to anyone.
  async removeCancelledInvite(threadId: string, messageId: string): Promise<{ ok: boolean; error?: string }> {
    const message = this.db.getThreadDetail(threadId)?.messages.find((m) => m.id === messageId)
    const invite = message?.calendarInvite
    if (!message || !invite) return { ok: false, error: 'Invite not found.' }
    // `removedFromMeeting` is set only when reading the invite against the calendar (an update that no longer lists the user)
    if (!isInviteCancelled(invite)) {
      return { ok: false, error: 'This meeting has not been cancelled.' }
    }
    if (invite.calendarMismatch) {
      return {
        ok: false,
        error: 'Refusing to remove calendar event because the cancellation details do not match the stored event.'
      }
    }
    const account = this.db.getAccount(message.accountId)
    // Demo accounts never reach a real calendar app
    if (account?.isDemo) {
      if (invite.calendarEventId) this.db.deleteCalendarEvent(invite.calendarEventId)
      this.db.markMessageInviteRemoved(message.id)
      return { ok: true }
    }
    if (account?.provider === 'outlook-local') {
      const res = await removeOutlookCancelledMeeting(message.remoteId, account.email)
      if (!res?.ok) return res || { ok: false, error: 'Outlook did not answer.' }
      // EveryBox's own copy goes too, even when the Outlook calendar is not imported
      if (invite.calendarEventId) this.db.deleteCalendarEvent(invite.calendarEventId)
      if (account.caldavUrl) await importOutlookCalendar(account.caldavUrl, account, this.db).catch(() => undefined)
      this.db.markMessageInviteRemoved(message.id)
      return { ok: true }
    }
    if (!mayActForSender(message.senderVerified)) {
      return {
        ok: false,
        error: 'Refusing to remove calendar event because the cancellation sender could not be verified.'
      }
    }
    if (!invite.calendarEventId) {
      return { ok: false, error: 'No verified matching calendar event found to remove.' }
    }
    const stored = this.db.getCalendarEventById(invite.calendarEventId)
    if (!stored) {
      return { ok: false, error: 'Calendar event not found.' }
    }
    if (!isFromOrganizer({ email: message.from?.email, folderRole: message.folderRole }, stored)) {
      return {
        ok: false,
        error: 'Refusing to remove calendar event because the sender does not match the event organizer.'
      }
    }
    const seriesDate = inviteDateOf(invite.rawIcs)
    // One cancelled date leaves the others where they are
    const isOneDate = seriesDate !== undefined && stored.source === 'caldav' && seriesDateOf(stored) !== undefined
    const cancelled = isOneDate ? this.db.getCalendarEventById(seriesDateId(stored, seriesDate)) : stored
    if (!cancelled) return { ok: false, error: 'That date was not found on your calendar. Sync calendars and try again.' }
    const res = await this.deleteEvent(cancelled.id, isOneDate)
    if (res.ok) this.db.markMessageInviteRemoved(message.id)
    return res
  }

  async updateEvent(payload: UpdateCalendarEventPayload): Promise<{ ok: boolean; error?: string }> {
    const title = payload.title?.trim()
    if (!title) return { ok: false, error: 'Event title is required.' }
    if (!Number.isFinite(payload.startAt) || !Number.isFinite(payload.endAt) || payload.endAt <= payload.startAt) {
      return { ok: false, error: 'End time must be after start time.' }
    }

    const ev = this.db.getCalendarEventById(payload.eventId)
    if (!ev) return { ok: false, error: 'Event not found.' }
    if (ev.readOnly) return { ok: false, error: 'Read-only events cannot be edited.' }

    const account = this.db.getAccount(ev.accountId)
    if (!account) return { ok: false, error: 'Account not found.' }

    const normalizedPayload: UpdateCalendarEventPayload = {
      ...payload,
      title,
      location: payload.location?.trim() || undefined,
      description: payload.description?.trim() || undefined
    }

    const isLocalOnly =
      account.isDemo ||
      ev.source === 'local' ||
      account.provider === 'outlook-local' ||
      (account.provider === 'imap' && !account.caldavUrl)

    if (isLocalOnly) {
      const { description, descriptionHtml } = normalizeEventDescription(normalizedPayload.description || '')
      const meetingUrl = extractMeetingUrl(`${normalizedPayload.location || ''}\n${description}`, descriptionHtml)
      const attendees =
        normalizedPayload.attendees === undefined
          ? ev.attendees
          : (() => {
              const byEmail = new Map(ev.attendees.map((a) => [a.email.trim().toLowerCase(), a]))
              const seen = new Set<string>()
              const merged: CalendarEvent['attendees'] = []
              for (const raw of normalizedPayload.attendees) {
                const email = raw.trim()
                if (!email) continue
                const key = email.toLowerCase()
                if (seen.has(key)) continue
                seen.add(key)
                const prev = byEmail.get(key)
                merged.push(prev ? { ...prev, email } : { email })
              }
              return merged
            })()

      this.db.upsertCalendarEvent({
        id: ev.id,
        accountId: ev.accountId,
        calendarId: ev.calendarId,
        calendarName: ev.calendarName,
        remoteId: ev.remoteId,
        title,
        description,
        descriptionHtml,
        location: normalizedPayload.location || '',
        meetingUrl,
        htmlLink: ev.htmlLink,
        organizer: ev.organizer,
        startAt: normalizedPayload.startAt,
        endAt: normalizedPayload.endAt,
        allDay: normalizedPayload.allDay,
        attendees,
        attachments: ev.attachments,
        status:
          normalizedPayload.showAs === 'tentative'
            ? 'tentative'
            : normalizedPayload.showAs === 'busy'
              ? 'confirmed'
              : ev.status,
        source: ev.source,
        readOnly: ev.readOnly
      })
      return { ok: true }
    }

    try {
      if (ev.source === 'google') {
        const settings = this.db.getSettings()
        const auth = getAuthorizedGoogleClient(
          account.id,
          settings,
          this.secrets
        )
        if (!auth) throw new Error('Gmail calendar auth missing.')
        return await updateGoogleCalendarEvent(account, auth, ev, normalizedPayload, this.db)
      }
      if (ev.source === 'microsoft') {
        return await updateMicrosoftEvent(account, createGraphClient(account.id, this.secrets), ev, normalizedPayload, this.db)
      }
      if (ev.source === 'caldav') {
        const res = await updateCalDavEvent(account, this.secrets, ev, normalizedPayload, this.db)
        // Every date of the series is one file on the server, which has just changed
        if (res.ok && seriesDateOf(ev) !== undefined) await this.syncWhenFree()
        return res
      }
      return { ok: false, error: 'Editing is not supported for this calendar source.' }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  /** `onlyThisDate` leaves the other dates of a CalDAV series; Google and Microsoft always delete one date. */
  async deleteEvent(
    eventId: string,
    onlyThisDate = false
  ): Promise<{ ok: boolean; error?: string; code?: string }> {
    const ev = this.db.getCalendarEventById(eventId)
    if (!ev) return { ok: false, error: 'Event not found.' }
    if (ev.readOnly) return { ok: false, error: 'Read-only events cannot be deleted.' }

    // Never silently delete an entire recurring CalDAV series when the caller asked for only one date.
    if (
      onlyThisDate &&
      ev.source === 'caldav' &&
      seriesDateOf(ev) === undefined &&
      ev.caldavObjectUrl &&
      typeof this.db.countCalendarEventsByCalDavObjectUrl === 'function' &&
      this.db.countCalendarEventsByCalDavObjectUrl(ev.accountId, ev.caldavObjectUrl) > 1
    ) {
      return {
        ok: false,
        code: CALDAV_SERIES_DELETE_ONLY_CODE,
        error: CALDAV_SERIES_DELETE_ONLY_ERROR
      }
    }

    const account = this.db.getAccount(ev.accountId)
    if (account && !account.isDemo) {
      if (ev.source === 'google') {
        const settings = this.db.getSettings()
        const auth = getAuthorizedGoogleClient(
          account.id,
          settings,
          this.secrets
        )
        if (!auth) {
          return { ok: false, error: 'Gmail calendar auth missing.' }
        }
        try {
          await deleteGoogleCalendarEvent(auth, ev.calendarId, ev.remoteId)
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      } else if (ev.source === 'microsoft') {
        try {
          await deleteMicrosoftEvent(createGraphClient(account.id, this.secrets), ev)
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      } else if (ev.source === 'caldav') {
        try {
          if (onlyThisDate && seriesDateOf(ev) !== undefined) {
            await deleteCalDavSeriesDate(account, this.secrets, ev)
            this.db.deleteCalendarEvent(eventId)
            await this.syncWhenFree()
            return { ok: true }
          }
          await deleteCalDavEvent(account, this.secrets, ev, onlyThisDate ? { refuseIfSeries: true } : undefined)
        } catch (err) {
          const code = (err as { code?: string })?.code
          return {
            ok: false,
            ...(code ? { code } : {}),
            error: err instanceof Error ? err.message : String(err)
          }
        }
      }
    }

    this.db.runTransaction(() => {
      if (ev.source === 'caldav' && ev.caldavObjectUrl) {
        this.db.deleteCalendarEventsByCalDavObjectUrl(ev.accountId, ev.caldavObjectUrl)
      }
      this.db.deleteCalendarEvent(eventId)
    })
    return { ok: true }
  }

  /**
   * Creates a batch of tentative no-invite calendar holds and links them to the email thread
   * so a recipient's reply can confirm one slot and automatically release the unused holds.
   */
  async createSchedulingHolds(
    payload: CreateSchedulingHoldBatchPayload
  ): Promise<CreateSchedulingHoldsResult> {
    const account = this.db.getAccount(payload.accountId)
    if (!account) return { ok: false, created: 0, failed: 0, error: 'Account not found.' }
    const rawSlots = Array.isArray(payload.slots)
      ? payload.slots
          .filter(
            (s) =>
              typeof s?.startAt === 'number' &&
              typeof s?.endAt === 'number' &&
              Number.isFinite(s.startAt) &&
              Number.isFinite(s.endAt) &&
              s.endAt > s.startAt
          )
          .slice(0, MAX_SCHEDULING_HOLD_SLOTS)
      : []
    if (rawSlots.length === 0) {
      return { ok: false, created: 0, failed: 0, error: 'No valid time slots provided.' }
    }

    const title = (payload.title || '').trim() || '[Hold] Proposed meeting'
    const timeZone = isValidTimeZone(payload.timeZone) ? payload.timeZone!.trim() : getLocalTimeZone()
    const secondaryTimeZone =
      payload.secondaryTimeZone &&
      isValidTimeZone(payload.secondaryTimeZone) &&
      payload.secondaryTimeZone.trim() !== timeZone
        ? payload.secondaryTimeZone.trim()
        : null
    const draftKey = typeof payload.draftKey === 'string' && payload.draftKey.trim() ? payload.draftKey.trim() : null
    const sentAt = typeof payload.sentAt === 'number' && Number.isFinite(payload.sentAt) ? payload.sentAt : null
    const recipients = Array.from(
      new Set((payload.recipients || []).map((r) => r.trim().toLowerCase()).filter(Boolean))
    )
    const holdSlots: SchedulingHoldSlot[] = []
    let failed = 0

    for (const slot of rawSlots) {
      try {
        const res = await this.createEvent({
          accountId: account.id,
          title,
          description: 'Tentative hold created while sharing availability in EveryBox.',
          startAt: slot.startAt,
          endAt: slot.endAt,
          allDay: false,
          sendUpdates: 'none',
          showAs: 'tentative'
        })
        if (res.ok && res.id) {
          holdSlots.push({
            eventId: res.id,
            startAt: slot.startAt,
            endAt: slot.endAt,
            status: 'held'
          })
        } else {
          failed += 1
        }
      } catch {
        failed += 1
      }
    }

    if (holdSlots.length === 0) {
      return {
        ok: false,
        created: 0,
        failed,
        error: 'Calendar holds could not be created.'
      }
    }

    const now = Date.now()
    const batch: SchedulingHoldBatch = {
      id: `hold-${randomUUID()}`,
      accountId: account.id,
      threadId: payload.threadId || null,
      draftKey,
      sentAt,
      subject: (payload.subject || '').trim(),
      recipients,
      title,
      timeZone,
      secondaryTimeZone,
      status: 'active',
      confirmedEventId: null,
      slots: holdSlots,
      createdAt: now,
      updatedAt: now
    }
    this.db.createSchedulingHoldBatch(batch)
    return { ok: true, batch, created: holdSlots.length, failed }
  }

  /**
   * Confirms one tentative hold into a real meeting (stripping `[Hold]` and attaching attendees),
   * then automatically releases every other unused hold from the same batch.
   */
  async confirmSchedulingHold(
    payload: ConfirmSchedulingHoldPayload
  ): Promise<ConfirmSchedulingHoldResult> {
    const batch = this.db.getSchedulingHoldBatch(payload.batchId)
    if (!batch || batch.status !== 'active') {
      return { ok: false, error: 'These calendar holds are no longer active.' }
    }
    if (batch.confirmedEventId || batch.slots.some((s) => s.status === 'confirmed')) {
      return {
        ok: false,
        error: 'A meeting from these holds is already booked. Release the remaining unused holds.'
      }
    }
    const chosenSlot = batch.slots.find((s) => s.eventId === payload.eventId && s.status === 'held')
    if (!chosenSlot) {
      return { ok: false, error: 'That held slot is no longer active.' }
    }
    const existingEvent = this.db.getCalendarEventById(chosenSlot.eventId)
    if (!existingEvent) {
      return { ok: false, error: 'That calendar hold was already removed from your calendar.' }
    }

    const confirmedTitle = (payload.title || '').trim() || buildConfirmedHoldTitle(batch, batch.subject)
    let attendees: string[]
    if (Array.isArray(payload.attendees)) {
      if (payload.attendees.length > 50) {
        return { ok: false, error: 'Too many attendees (maximum 50).' }
      }
      const seen = new Set<string>()
      attendees = []
      for (const raw of payload.attendees) {
        if (typeof raw !== 'string') continue
        const trimmed = raw.trim().slice(0, 320)
        if (!trimmed) continue
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
          return { ok: false, error: `Invalid attendee email: ${trimmed}` }
        }
        const key = trimmed.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        attendees.push(trimmed)
      }
    } else {
      const seen = new Set<string>()
      attendees = []
      for (const raw of batch.recipients) {
        const trimmed = raw.trim().slice(0, 320)
        if (!trimmed || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) continue
        const key = trimmed.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        attendees.push(trimmed)
        if (attendees.length >= 50) break
      }
    }
    const description =
      payload.description !== undefined
        ? payload.description
        : batch.subject
          ? `Confirmed from email thread: ${batch.subject}`
          : 'Confirmed in EveryBox.'

    // Atomic safety: only release sibling holds after the chosen slot updates cleanly
    const updateRes = await this.updateEvent({
      eventId: existingEvent.id,
      title: confirmedTitle,
      description,
      location: existingEvent.location || undefined,
      startAt: existingEvent.startAt,
      endAt: existingEvent.endAt,
      allDay: false,
      attendees,
      sendUpdates: payload.sendUpdates ?? 'all',
      showAs: 'busy'
    })
    if (!updateRes.ok) {
      return { ok: false, error: updateRes.error || 'Could not confirm the selected hold.' }
    }

    let releasedCount = 0
    let failedReleaseCount = 0
    const nextSlots: SchedulingHoldSlot[] = []
    for (const slot of batch.slots) {
      if (slot.eventId === chosenSlot.eventId) {
        nextSlots.push({ ...slot, status: 'confirmed' })
        continue
      }
      if (slot.status !== 'held') {
        nextSlots.push(slot)
        continue
      }
      const otherEvent = this.db.getCalendarEventById(slot.eventId)
      if (!otherEvent || otherEvent.status === 'cancelled') {
        nextSlots.push({ ...slot, status: 'released' })
        continue
      }
      if (otherEvent.title !== batch.title && !isHoldTitle(otherEvent.title)) {
        nextSlots.push({ ...slot, status: 'confirmed' })
        continue
      }
      const delRes = await this.deleteEvent(slot.eventId)
      if (delRes.ok) {
        releasedCount += 1
        nextSlots.push({ ...slot, status: 'released' })
      } else {
        failedReleaseCount += 1
        nextSlots.push(slot)
      }
    }

    // Keep batch active when unused sibling holds failed to delete so the user can retry release from the banner
    const updatedBatch = this.db.updateSchedulingHoldBatch(batch.id, {
      status: failedReleaseCount === 0 ? 'confirmed' : 'active',
      confirmedEventId: chosenSlot.eventId,
      slots: nextSlots
    })
    return {
      ok: true,
      confirmedEventId: chosenSlot.eventId,
      releasedCount,
      failedReleaseCount,
      batch: updatedBatch || undefined
    }
  }

  /**
   * Releases every active tentative hold in a batch, freeing those blocks on the calendar.
   */
  async releaseSchedulingHolds(batchId: string): Promise<ReleaseSchedulingHoldsResult> {
    const batch = this.db.getSchedulingHoldBatch(batchId)
    if (!batch) {
      return { ok: false, releasedCount: 0, failedCount: 0, error: 'Hold batch not found.' }
    }

    let releasedCount = 0
    let failedCount = 0
    const nextSlots: SchedulingHoldSlot[] = []
    for (const slot of batch.slots) {
      if (slot.status !== 'held') {
        nextSlots.push(slot)
        continue
      }
      const ev = this.db.getCalendarEventById(slot.eventId)
      if (!ev || ev.status === 'cancelled') {
        nextSlots.push({ ...slot, status: 'released' })
        continue
      }
      if (ev.title !== batch.title && !isHoldTitle(ev.title)) {
        nextSlots.push({ ...slot, status: 'confirmed' })
        continue
      }
      const delRes = await this.deleteEvent(slot.eventId)
      if (delRes.ok) {
        releasedCount += 1
        nextSlots.push({ ...slot, status: 'released' })
      } else {
        failedCount += 1
        nextSlots.push(slot)
      }
    }

    const nextStatus =
      failedCount > 0 ? 'active' : batch.confirmedEventId ? 'confirmed' : 'released'
    this.db.updateSchedulingHoldBatch(batch.id, {
      status: nextStatus,
      slots: nextSlots
    })
    return {
      ok: failedCount === 0,
      releasedCount,
      failedCount,
      ...(failedCount > 0 ? { error: `Could not release ${failedCount} calendar hold(s).` } : {})
    }
  }

  importIcsText(accountId: string, icsText: string, label?: string): { ok: boolean; imported: number; error?: string } {
    const account = this.db.getAccount(accountId)
    if (!account) return { ok: false, imported: 0, error: 'Account not found.' }
    const imported = ingestIcsText(
      icsText,
      account,
      `ics-import:${label || 'file'}`,
      label ? `${account.name} · ${label}` : `${account.name} (Imported)`,
      'local',
      false,
      this.db
    )
    return { ok: true, imported }
  }

  exportIcs(accountIds?: string[]): { ics: string; count: number } {
    const start = Date.now() - 5 * 365 * 24 * 3600 * 1000
    const end = Date.now() + 5 * 365 * 24 * 3600 * 1000
    return exportEventsToIcs(this.db.listCalendarEvents(start, end, accountIds))
  }

  async listOutlookCalendars(): Promise<{ available: boolean; calendars: OutlookCalendarInfo[]; error?: string }> {
    return listOutlookCalendars()
  }

  async importOutlookCalendar(
    accountId: string,
    folderPath: string
  ): Promise<{ ok: boolean; imported: number; calendarName?: string; notice?: string; error?: string }> {
    const account = this.db.getAccount(accountId)
    if (!account) return { ok: false, imported: 0, error: 'Account not found.' }
    return importOutlookCalendar(folderPath, account, this.db)
  }
}
