import type { GlassmailDB } from '../db/database'
import { getGoogleOAuthClientSecret, type SecretStore } from '../security/secrets'
import type {
  CalendarEvent,
  CalendarSyncError,
  CalendarSyncResult,
  CreateCalendarEventPayload,
  OutlookCalendarInfo,
  UpdateCalendarEventPayload
} from '../../shared/types'
import { getAuthorizedGoogleClient } from '../mail/gmail-oauth'
import {
  createGoogleCalendarEvent,
  deleteGoogleCalendarEvent,
  syncGoogleCalendar,
  updateGoogleCalendarEvent
} from './google-calendar'
import {
  createCalDavEvent,
  deleteCalDavEvent,
  exportEventsToIcs,
  ingestIcsText,
  syncImapAccountCalendars,
  updateCalDavEvent
} from './caldav-sync'
import { extractMeetingUrl, normalizeEventDescription } from './calendar-utils'
import { importOutlookCalendar, listOutlookCalendars } from './outlook-import'
import { removeOutlookCancelledMeeting } from '../mail/outlook-com-sync'

export class CalendarManager {
  private syncing = false

  constructor(
    private db: GlassmailDB,
    private secrets: SecretStore
  ) {}

  async syncAllCalendars(): Promise<CalendarSyncResult> {
    if (this.syncing) return { synced: 0, errors: [] }
    this.syncing = true
    try {
      const accounts = this.db.listAccounts().filter((a) => a.isEnabled && a.calendarEnabled && !a.isDemo)
      const settings = this.db.getSettings()
      let total = 0
      const errors: CalendarSyncError[] = []

      await Promise.all(
        accounts.map(async (account) => {
          const accountLabel = account.name || account.email
          const recordError = (source: CalendarSyncError['source'], message: string) => {
            errors.push({ accountId: account.id, accountName: accountLabel, source, error: message })
          }

          try {
            if (account.provider === 'gmail') {
              const clientSecret = getGoogleOAuthClientSecret(settings, this.secrets)
              if (!settings.googleOAuthClientId || !clientSecret) {
                const msg = 'Google OAuth is not configured.'
                recordError('google', msg)
                this.db.updateAccountCalendarSyncState(account.id, msg)
                return
              }
              const auth = getAuthorizedGoogleClient(
                account.id,
                settings.googleOAuthClientId,
                clientSecret,
                this.secrets
              )
              if (!auth) {
                const msg = 'Gmail calendar authentication is missing or expired.'
                recordError('google', msg)
                this.db.updateAccountCalendarSyncState(account.id, msg)
                return
              }
              const res = await syncGoogleCalendar(account, auth, this.db)
              total += res.synced
              this.db.updateAccountCalendarSyncState(account.id, null)
            } else if (account.provider === 'outlook-local') {
              if (account.caldavUrl) {
                const res = await importOutlookCalendar(account.caldavUrl, account, this.db)
                if (res.ok) {
                  total += res.imported
                  this.db.updateAccountCalendarSyncState(account.id, null)
                } else {
                  const msg = res.error || 'Outlook calendar import failed.'
                  recordError('outlook-local', msg)
                  this.db.updateAccountCalendarSyncState(account.id, msg)
                }
              }
            } else {
              const res = await syncImapAccountCalendars(account, this.secrets, this.db)
              total += res.synced
              if (res.errors.length > 0) {
                for (const e of res.errors) {
                  recordError(e.source, e.error)
                }
                const combined = res.errors.map((e) => e.error).join('; ')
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
                : account.provider === 'outlook-local'
                  ? 'outlook-local'
                  : account.icsFeedUrl && !account.caldavUrl
                    ? 'ics'
                    : 'caldav'
            recordError(source, msg)
            this.db.updateAccountCalendarSyncState(account.id, msg)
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
    } finally {
      this.syncing = false
    }
  }

  listEvents(startAt: number, endAt: number, accountIds?: string[]): CalendarEvent[] {
    return this.db.listCalendarEvents(startAt, endAt, accountIds)
  }

  findEventForInvite(
    accountId: string,
    uid?: string,
    startAt?: number,
    title?: string
  ): CalendarEvent | null {
    return this.db.findCalendarEventForInvite(accountId, uid, startAt, title)
  }

  async createEvent(payload: CreateCalendarEventPayload): Promise<{ ok: boolean; id?: string; error?: string }> {
    const account = this.db.getAccount(payload.accountId)
    if (!account) return { ok: false, error: 'Account not found.' }

    if (account.isDemo || account.provider === 'outlook-local' || (account.provider === 'imap' && !account.caldavUrl)) {
      const id = `${account.id}|local|primary|${Date.now()}`
      const { description, descriptionHtml } = normalizeEventDescription(payload.description || '')
      const meetingUrl = extractMeetingUrl(`${payload.location || ''}\n${description}`, descriptionHtml)
      this.db.upsertCalendarEvent({
        id,
        accountId: account.id,
        calendarId: 'primary',
        calendarName: account.name,
        remoteId: id,
        title: payload.title,
        description,
        descriptionHtml,
        location: payload.location || '',
        meetingUrl,
        organizer: { name: account.name || undefined, email: account.email },
        startAt: payload.startAt,
        endAt: payload.endAt,
        allDay: payload.allDay,
        attendees: (payload.attendees || []).map((email) => ({ email })),
        status: 'confirmed',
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
          settings.googleOAuthClientId || '',
          getGoogleOAuthClientSecret(settings, this.secrets),
          this.secrets
        )
        if (!auth) throw new Error('Gmail calendar auth missing.')
        return await createGoogleCalendarEvent(account, auth, payload, this.db)
      } else {
        return await createCalDavEvent(account, this.secrets, payload, this.db)
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  // A received invite is added to this user's calendar only: the event is built from the stored invite
  // and carries no guests, so nobody on the sender's list is invited from this user's account.
  async addInvite(threadId: string, messageId: string): Promise<{ ok: boolean; id?: string; error?: string }> {
    const message = this.db.getThreadDetail(threadId)?.messages.find((m) => m.id === messageId)
    const invite = message?.calendarInvite
    if (!message || !invite) return { ok: false, error: 'Invite not found.' }
    if (invite.calendarEventId) return { ok: true, id: invite.calendarEventId }
    return this.createEvent({
      accountId: message.accountId,
      title: invite.summary,
      location: invite.location,
      description: invite.description,
      startAt: Date.parse(invite.startIso),
      endAt: Date.parse(invite.endIso),
      allDay: Boolean(invite.allDay)
    })
  }

  // Takes a meeting the organizer cancelled off this user's calendar. Nothing is sent to anyone.
  async removeCancelledInvite(threadId: string, messageId: string): Promise<{ ok: boolean; error?: string }> {
    const message = this.db.getThreadDetail(threadId)?.messages.find((m) => m.id === messageId)
    const invite = message?.calendarInvite
    if (!message || !invite) return { ok: false, error: 'Invite not found.' }
    if (invite.status !== 'CANCELLED' && invite.method !== 'CANCEL') {
      return { ok: false, error: 'This meeting has not been cancelled.' }
    }
    const account = this.db.getAccount(message.accountId)
    if (account?.provider === 'outlook-local') {
      const res = await removeOutlookCancelledMeeting(message.remoteId)
      if (!res.ok) return res
      if (account.caldavUrl) await importOutlookCalendar(account.caldavUrl, account, this.db)
      return { ok: true }
    }
    return invite.calendarEventId ? this.deleteEvent(invite.calendarEventId) : { ok: true }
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
      ev.source === 'microsoft' ||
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
        status: ev.status,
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
          settings.googleOAuthClientId || '',
          getGoogleOAuthClientSecret(settings, this.secrets),
          this.secrets
        )
        if (!auth) throw new Error('Gmail calendar auth missing.')
        return await updateGoogleCalendarEvent(account, auth, ev, normalizedPayload, this.db)
      }
      if (ev.source === 'caldav') {
        return await updateCalDavEvent(account, this.secrets, ev, normalizedPayload, this.db)
      }
      return { ok: false, error: 'Editing is not supported for this calendar source.' }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async deleteEvent(eventId: string): Promise<{ ok: boolean; error?: string }> {
    const ev = this.db.getCalendarEventById(eventId)
    if (!ev) return { ok: false, error: 'Event not found.' }
    if (ev.readOnly) return { ok: false, error: 'Read-only events cannot be deleted.' }

    const account = this.db.getAccount(ev.accountId)
    if (account && !account.isDemo) {
      if (ev.source === 'google') {
        const settings = this.db.getSettings()
        const auth = getAuthorizedGoogleClient(
          account.id,
          settings.googleOAuthClientId || '',
          getGoogleOAuthClientSecret(settings, this.secrets),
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
      } else if (ev.source === 'caldav') {
        try {
          await deleteCalDavEvent(account, this.secrets, ev)
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      }
    }

    if (ev.source === 'caldav' && ev.caldavObjectUrl) {
      this.db.deleteCalendarEventsByCalDavObjectUrl(ev.accountId, ev.caldavObjectUrl)
    }
    this.db.deleteCalendarEvent(eventId)
    return { ok: true }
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
  ): Promise<{ ok: boolean; imported: number; calendarName?: string; error?: string }> {
    const account = this.db.getAccount(accountId)
    if (!account) return { ok: false, imported: 0, error: 'Account not found.' }
    return importOutlookCalendar(folderPath, account, this.db)
  }
}
