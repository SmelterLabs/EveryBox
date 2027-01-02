import type { calendar_v3 } from 'googleapis'
import type { OAuth2Client } from 'google-auth-library'
import { createCalendarClient } from '../mail/google-apis'
import { repeatOf } from './repeat'
import type { GlassmailDB } from '../db/database'
import type {
  Account,
  CalendarEvent,
  CalendarRsvpResult,
  CalendarRsvpStatus,
  CreateCalendarEventPayload,
  UpdateCalendarEventPayload
} from '../../shared/types'
import {
  cleanExtractedUrl,
  extractMeetingUrl,
  normalizeAttendeeStatus,
  normalizeEventDescription,
  normalizeEventStatus
} from './calendar-utils'

const MAX_GCAL_PAGES = 20
// Every Google calendar still gets a full windowed refresh at least every 6 hours so the rolling -30d..+90d window stays accurate.
export const GOOGLE_CALENDAR_FULL_REFRESH_MS = 6 * 60 * 60 * 1000

export interface GoogleCalendarSyncStateEntry {
  syncToken: string
  lastFullSyncAt: number
}

function gcalSyncStateKey(accountId: string): string {
  return `gcal_sync_state:${accountId}`
}

function readGoogleSyncStateMap(db: GlassmailDB, accountId: string): Record<string, GoogleCalendarSyncStateEntry> {
  if (typeof db.getRawKv !== 'function') return {}
  const raw = db.getRawKv(gcalSyncStateKey(accountId))
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as Record<string, GoogleCalendarSyncStateEntry>
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeGoogleSyncStateMap(
  db: GlassmailDB,
  accountId: string,
  map: Record<string, GoogleCalendarSyncStateEntry>
): void {
  if (typeof db.setRawKv !== 'function') return
  db.setRawKv(gcalSyncStateKey(accountId), JSON.stringify(map))
}

function googleErrorStatus(err: unknown): number {
  const e = err as { code?: number | string; status?: number; response?: { status?: number } }
  return Number(e?.response?.status ?? e?.status ?? e?.code)
}

async function fetchGoogleCalendarSyncToken(
  calendar: ReturnType<typeof createCalendarClient>,
  calendarId: string
): Promise<string | undefined> {
  let pageToken: string | undefined
  let pageCount = 0
  while (pageCount < MAX_GCAL_PAGES) {
    try {
      const res = await calendar.events.list({
        calendarId,
        maxResults: 2500,
        fields: 'nextPageToken,nextSyncToken',
        pageToken
      })
      const data = res?.data
      if (!data) return undefined
      if (data.nextSyncToken) return data.nextSyncToken
      pageToken = data.nextPageToken || undefined
      pageCount += 1
      if (!pageToken) break
    } catch (err) {
      // Only swallow 400 (e.g., if a calendar rejects the fields/token query); propagate auth/network/5xx
      // errors so real failures fail fast instead of issuing a second doomed windowed request.
      if (googleErrorStatus(err) === 400) return undefined
      throw err
    }
  }
  return undefined
}

function safeHttpUrl(raw?: string | null): string | undefined {
  if (!raw) return undefined
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString()
    }
  } catch {
    // ignore invalid URL
  }
  return undefined
}

function extractGoogleMeetingUrl(
  item: calendar_v3.Schema$Event,
  plainDescription: string,
  descriptionHtml?: string
): string | undefined {
  if (item.hangoutLink) {
    const safe = safeHttpUrl(cleanExtractedUrl(item.hangoutLink))
    if (safe) return safe
  }
  const entryPoints = item.conferenceData?.entryPoints || []
  const videoEntry = entryPoints.find((e) => e.entryPointType === 'video' && e.uri)
  if (videoEntry?.uri) {
    const safe = safeHttpUrl(cleanExtractedUrl(videoEntry.uri))
    if (safe) return safe
  }
  const moreEntry = entryPoints.find((e) => e.uri && /^https?:\/\//i.test(e.uri))
  if (moreEntry?.uri) {
    const safe = safeHttpUrl(cleanExtractedUrl(moreEntry.uri))
    if (safe) return safe
  }
  return extractMeetingUrl(`${item.location || ''}\n${plainDescription}`, descriptionHtml)
}

export interface GoogleCalendarSummary {
  id: string
  summary: string
  primary: boolean
  accessRole: 'owner' | 'writer' | 'reader' | 'freeBusyReader'
  backgroundColor?: string
}

export interface SyncGoogleCalendarOptions {
  timeMinMs?: number
  timeMaxMs?: number
  calendarIds?: string[]
  /** When true, only replaces events within [timeMinMs, timeMaxMs] instead of wiping all Google events. */
  mergeRange?: boolean
  /** When true, skips the syncToken change-probe and performs a full windowed sync. */
  forceFull?: boolean
  /** Optional current-time override for deterministic tests. */
  nowMs?: number
}

function mapGoogleEventItem(
  account: Account,
  calendarId: string,
  calSummary: string,
  item: calendar_v3.Schema$Event,
  readOnly = false
): Omit<CalendarEvent, 'accountColor' | 'accountEmail'> | null {
  if (!item.id) return null
  if (item.status === 'cancelled') return null
  // Skip Google Calendar "Working Location" (Home/Office) blocks that clutter multi-account views
  if (item.eventType === 'workingLocation') return null

  const allDay = Boolean(item.start?.date && !item.start?.dateTime)
  const startAt = item.start?.dateTime
    ? new Date(item.start.dateTime).getTime()
    : item.start?.date
      ? new Date(`${item.start.date}T00:00:00`).getTime()
      : Date.now()
  // Google Calendar's all-day end.date is EXCLUSIVE (e.g. Nov 26 event has end.date = Nov 27).
  // Using T00:00:00 ensures 1-day all-day events stay strictly on their own day.
  const endAt = item.end?.dateTime
    ? new Date(item.end.dateTime).getTime()
    : item.end?.date
      ? Math.max(new Date(`${item.end.date}T00:00:00`).getTime(), startAt + 3600_000)
      : startAt + 3600_000

  const { description, descriptionHtml } = normalizeEventDescription(item.description || '')
  const meetingUrl = extractGoogleMeetingUrl(item, description, descriptionHtml)

  const organizer =
    item.organizer && (item.organizer.email || item.organizer.displayName)
      ? {
          name: item.organizer.displayName || undefined,
          email: item.organizer.email || ''
        }
      : undefined

  return {
    id: `${account.id}|gcal|${calendarId}|${item.id}`,
    accountId: account.id,
    calendarId,
    calendarName: calSummary,
    remoteId: item.id,
    title: item.summary || '(No title)',
    description,
    descriptionHtml,
    location: item.location || '',
    meetingUrl,
    htmlLink: safeHttpUrl(item.htmlLink),
    organizer,
    startAt,
    endAt,
    allDay,
    attendees: (item.attendees || []).map((a) => ({
      name: a.displayName || undefined,
      email: a.email || '',
      status: normalizeAttendeeStatus(a.responseStatus),
      organizer: a.organizer ? true : undefined,
      optional: a.optional ? true : undefined
    })),
    attachments: (item.attachments || [])
      .map((att) => ({
        title: att.title || 'Attachment',
        fileUrl: safeHttpUrl(att.fileUrl),
        mimeType: att.mimeType || undefined
      }))
      .filter((att): att is { title: string; fileUrl: string; mimeType: string | undefined } => Boolean(att.fileUrl)),
    status: normalizeEventStatus(item.status),
    source: 'google',
    readOnly
  }
}

export async function listGoogleUserCalendars(auth: OAuth2Client): Promise<GoogleCalendarSummary[]> {
  const calendar = createCalendarClient(auth)
  const results: GoogleCalendarSummary[] = []
  let pageToken: string | undefined
  let pageCount = 0

  while (pageCount < MAX_GCAL_PAGES) {
    const res = await calendar.calendarList.list({
      minAccessRole: 'writer',
      maxResults: 100,
      pageToken
    })
    for (const item of res.data.items || []) {
      if (!item.id || item.deleted) continue
      const role = item.accessRole
      if (role !== 'owner' && role !== 'writer' && !item.primary) continue
      results.push({
        id: item.primary ? 'primary' : item.id,
        summary: item.summaryOverride || item.summary || item.id,
        primary: Boolean(item.primary),
        accessRole: (role as GoogleCalendarSummary['accessRole']) || 'owner',
        backgroundColor: item.backgroundColor || undefined
      })
    }
    pageToken = res.data.nextPageToken || undefined
    pageCount += 1
    if (!pageToken) break
  }

  return results
}

export async function syncGoogleCalendar(
  account: Account,
  auth: OAuth2Client,
  db: GlassmailDB,
  options?: SyncGoogleCalendarOptions
): Promise<{ synced: number; changed: boolean; truncated: boolean }> {
  const calendar = createCalendarClient(auth)
  const now = options?.nowMs ?? Date.now()

  const timeMinMs = options?.timeMinMs ?? now - 30 * 24 * 3600 * 1000
  const timeMaxMs = options?.timeMaxMs ?? now + 90 * 24 * 3600 * 1000
  const timeMin = new Date(timeMinMs).toISOString()
  const timeMax = new Date(timeMaxMs).toISOString()

  const rawCalendarIds =
    options?.calendarIds && options.calendarIds.length > 0
      ? options.calendarIds
      : account.googleCalendarIds && account.googleCalendarIds.length > 0
        ? ['primary', ...account.googleCalendarIds]
        : ['primary']
  const calendarIds = Array.from(new Set(rawCalendarIds.map((c) => c.trim()).filter(Boolean)))
  if (calendarIds.length === 0) calendarIds.push('primary')

  const mergeRange = Boolean(options?.mergeRange)
  const forceFull = Boolean(options?.forceFull)
  const prevStateMap = mergeRange ? {} : readGoogleSyncStateMap(db, account.id)
  const workingStateMap: Record<string, GoogleCalendarSyncStateEntry> = { ...prevStateMap }
  const nextStateMap: Record<string, GoogleCalendarSyncStateEntry> = {}
  const storedCalendarIds =
    !mergeRange && typeof db.listCalendarIdsBySource === 'function'
      ? db.listCalendarIdsBySource(account.id, 'google')
      : []
  const removedCalendarIds = mergeRange
    ? []
    : Array.from(
        new Set([
          ...Object.keys(prevStateMap).filter((id) => !calendarIds.includes(id)),
          ...storedCalendarIds.filter((id) => !calendarIds.includes(id))
        ])
      )

  const eventsByCalendar = new Map<string, Omit<CalendarEvent, 'accountColor' | 'accountEmail'>[]>()
  const skippedCalendars = new Set<string>()
  let totalSynced = 0
  let anyTruncated = false

  // Sync 'primary' by default plus any explicitly opted-in user-owned secondary calendars.
  // For regular full-window syncs, probe with the persisted unfiltered syncToken first (without
  // singleEvents/timeMin/timeMax/orderBy) so unchanged calendars skip the full download and SQLite rewrite
  // until something changes or 6 hours pass.
  for (const calendarId of calendarIds) {
    const prev = workingStateMap[calendarId]
    const canProbe =
      !mergeRange &&
      !forceFull &&
      Boolean(prev?.syncToken) &&
      Number.isFinite(prev?.lastFullSyncAt) &&
      now >= prev.lastFullSyncAt &&
      now - prev.lastFullSyncAt < GOOGLE_CALENDAR_FULL_REFRESH_MS

    if (canProbe) {
      try {
        const probeRes = await calendar.events.list({
          calendarId,
          syncToken: prev.syncToken,
          maxResults: 1,
          fields: 'items(id),nextPageToken,nextSyncToken'
        })
        const probeData = probeRes?.data
        const hasChanges =
          !probeData ||
          (probeData.items?.length ?? 0) > 0 ||
          Boolean(probeData.nextPageToken)
        if (!hasChanges) {
          skippedCalendars.add(calendarId)
          nextStateMap[calendarId] = {
            syncToken: probeData.nextSyncToken || prev.syncToken,
            lastFullSyncAt: prev.lastFullSyncAt
          }
          continue
        }
      } catch (err) {
        const status = googleErrorStatus(err)
        if (status === 410 || status === 400) {
          // Expired or invalid syncToken: clear immediately and fall back to a full windowed sync.
          delete workingStateMap[calendarId]
          writeGoogleSyncStateMap(db, account.id, workingStateMap)
        } else {
          throw err
        }
      }
    }

    // Acquire the unfiltered syncToken BEFORE the windowed fetch so token minting and future probes always
    // use the exact same unfiltered query shape, and any edit occurring during the windowed fetch triggers at
    // most one harmless extra sync on the next pass rather than being missed.
    const nextSyncToken = mergeRange ? undefined : await fetchGoogleCalendarSyncToken(calendar, calendarId)

    const calEvents: Omit<CalendarEvent, 'accountColor' | 'accountEmail'>[] = []
    let calSummary = calendarId === 'primary' ? account.name || account.email : calendarId
    let pageToken: string | undefined
    let pageCount = 0

    while (pageCount < MAX_GCAL_PAGES) {
      const evRes = await calendar.events.list({
        calendarId,
        timeMin,
        timeMax,
        singleEvents: true,
        orderBy: 'startTime',
        maxResults: 250,
        pageToken
      })

      if (pageCount === 0 && evRes.data.summary) {
        calSummary = evRes.data.summary
      }

      for (const item of evRes.data.items || []) {
        const mapped = mapGoogleEventItem(account, calendarId, calSummary, item, false)
        if (mapped) calEvents.push(mapped)
      }

      pageToken = evRes.data.nextPageToken || undefined
      pageCount += 1
      if (!pageToken) break
    }

    const truncated = Boolean(pageToken)
    if (truncated) anyTruncated = true
    eventsByCalendar.set(calendarId, calEvents)
    totalSynced += calEvents.length

    if (!mergeRange && !truncated && nextSyncToken) {
      nextStateMap[calendarId] = { syncToken: nextSyncToken, lastFullSyncAt: now }
    }
  }

  if (mergeRange) {
    const writeRanges = () => {
      for (const [calendarId, calEvents] of eventsByCalendar.entries()) {
        db.replaceCalendarEventsInRange(account.id, calendarId, timeMinMs, timeMaxMs, () => {
          if (typeof db.upsertCalendarEventsBatch === 'function') {
            db.upsertCalendarEventsBatch(calEvents)
          } else {
            for (const ev of calEvents) {
              db.upsertCalendarEvent(ev)
            }
          }
        })
      }
    }
    if (typeof db.runTransaction === 'function') {
      db.runTransaction(writeRanges)
    } else {
      writeRanges()
    }
    return { synced: totalSynced, changed: totalSynced > 0, truncated: anyTruncated }
  }

  if (eventsByCalendar.size === 0 && removedCalendarIds.length === 0) {
    if (JSON.stringify(nextStateMap) !== JSON.stringify(prevStateMap)) {
      writeGoogleSyncStateMap(db, account.id, nextStateMap)
    }
    return { synced: 0, changed: false, truncated: false }
  }

  if (skippedCalendars.size === 0) {
    const allEvents: Omit<CalendarEvent, 'accountColor' | 'accountEmail'>[] = []
    for (const calEvents of eventsByCalendar.values()) {
      allEvents.push(...calEvents)
    }
    if (typeof db.replaceCalendarEventsBySource === 'function') {
      db.replaceCalendarEventsBySource(account.id, 'google', allEvents)
    } else {
      db.deleteCalendarEventsBySource(account.id, 'google')
      for (const ev of allEvents) {
        db.upsertCalendarEvent(ev)
      }
    }
  } else {
    const writeChanged = () => {
      for (const [calendarId, calEvents] of eventsByCalendar.entries()) {
        if (typeof db.replaceCalendarEventsByCalendarId === 'function') {
          db.replaceCalendarEventsByCalendarId(account.id, calendarId, calEvents)
        } else {
          db.deleteCalendarEventsByCalendarId(account.id, calendarId)
          for (const ev of calEvents) {
            db.upsertCalendarEvent(ev)
          }
        }
      }
      for (const removedId of removedCalendarIds) {
        if (typeof db.deleteCalendarEventsByCalendarId === 'function') {
          db.deleteCalendarEventsByCalendarId(account.id, removedId)
        }
      }
    }
    if (typeof db.runTransaction === 'function') {
      db.runTransaction(writeChanged)
    } else {
      writeChanged()
    }
  }

  if (JSON.stringify(nextStateMap) !== JSON.stringify(prevStateMap)) {
    writeGoogleSyncStateMap(db, account.id, nextStateMap)
  }

  return { synced: totalSynced, changed: true, truncated: anyTruncated }
}

function formatLocalYmd(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function mergeUpdatedAttendees(
  existing: CalendarEvent['attendees'],
  nextEmails?: string[]
): CalendarEvent['attendees'] {
  if (nextEmails === undefined) return existing
  const byEmail = new Map(existing.map((a) => [a.email.trim().toLowerCase(), a]))
  const seen = new Set<string>()
  const merged: CalendarEvent['attendees'] = []
  for (const raw of nextEmails) {
    const email = raw.trim()
    if (!email) continue
    const key = email.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const prev = byEmail.get(key)
    merged.push(prev ? { ...prev, email } : { email })
  }
  return merged
}

export async function createGoogleCalendarEvent(
  account: Account,
  auth: OAuth2Client,
  payload: CreateCalendarEventPayload,
  db: GlassmailDB
): Promise<{ ok: boolean; id?: string }> {
  const calendar = createCalendarClient(auth)
  const calendarId = payload.calendarId || 'primary'
  const repeat = repeatOf(payload)

  const start = payload.allDay
    ? { date: formatLocalYmd(payload.startAt) }
    : { dateTime: new Date(payload.startAt).toISOString(), timeZone: repeat?.timeZone }
  const end = payload.allDay
    ? { date: formatLocalYmd(Math.max(payload.endAt, payload.startAt + 86_400_000)) }
    : { dateTime: new Date(payload.endAt).toISOString(), timeZone: repeat?.timeZone }

  const googleStatus =
    payload.showAs === 'tentative' ? 'tentative' : payload.showAs === 'busy' ? 'confirmed' : undefined

  const res = await calendar.events.insert({
    calendarId,
    // Default to 'none' unless the caller explicitly requests 'all' guest notifications
    sendUpdates: payload.sendUpdates === 'all' ? 'all' : 'none',
    requestBody: {
      summary: payload.title,
      description: payload.description,
      location: payload.location,
      start,
      end,
      ...(googleStatus ? { status: googleStatus } : {}),
      ...(repeat && { recurrence: [`RRULE:FREQ=${repeat.freq}`] }),
      attendees: (payload.attendees || []).filter(Boolean).map((email) => ({ email }))
    }
  })

  const item = res.data
  // The dates of a series have ids of their own, which the next sync brings
  if (item.id && repeat) return { ok: true }
  if (item.id) {
    const id = `${account.id}|gcal|${calendarId}|${item.id}`
    const { description, descriptionHtml } = normalizeEventDescription(item.description ?? payload.description ?? '')
    const meetingUrl = extractGoogleMeetingUrl(item, description, descriptionHtml)
    const storedStatus: CalendarEvent['status'] =
      item.status === 'cancelled'
        ? 'cancelled'
        : item.status === 'tentative' || (!item.status && googleStatus === 'tentative')
          ? 'tentative'
          : 'confirmed'
    db.upsertCalendarEvent({
      id,
      accountId: account.id,
      calendarId,
      calendarName: account.name || 'Primary',
      remoteId: item.id,
      title: payload.title,
      description,
      descriptionHtml,
      location: payload.location || '',
      meetingUrl,
      htmlLink: item.htmlLink || undefined,
      organizer: { name: account.name || undefined, email: account.email },
      startAt: payload.startAt,
      endAt: payload.endAt,
      allDay: payload.allDay,
      attendees: (payload.attendees || []).map((email) => ({ email })),
      status: storedStatus,
      source: 'google',
      readOnly: false
    })
    return { ok: true, id }
  }
  return { ok: false }
}

export async function updateGoogleCalendarEvent(
  account: Account,
  auth: OAuth2Client,
  existing: CalendarEvent,
  payload: UpdateCalendarEventPayload,
  db: GlassmailDB
): Promise<{ ok: boolean; error?: string }> {
  const calendar = createCalendarClient(auth)
  const calendarId = existing.calendarId || 'primary'

  const start = payload.allDay
    ? { date: formatLocalYmd(payload.startAt), dateTime: null }
    : { dateTime: new Date(payload.startAt).toISOString(), date: null }
  const end = payload.allDay
    ? { date: formatLocalYmd(Math.max(payload.endAt, payload.startAt + 86_400_000)), dateTime: null }
    : { dateTime: new Date(payload.endAt).toISOString(), date: null }

  const attendees = mergeUpdatedAttendees(existing.attendees, payload.attendees)

  const googleStatus =
    payload.showAs === 'tentative' ? 'tentative' : payload.showAs === 'busy' ? 'confirmed' : undefined

  const res = await calendar.events.patch({
    calendarId,
    eventId: existing.remoteId,
    // Default to 'none' unless the caller explicitly requests 'all' guest notifications
    sendUpdates: payload.sendUpdates === 'all' ? 'all' : 'none',
    requestBody: {
      summary: payload.title,
      description: payload.description ?? '',
      location: payload.location ?? '',
      start,
      end,
      ...(googleStatus ? { status: googleStatus } : {}),
      attendees: attendees.map((a) => ({
        email: a.email,
        ...(a.name ? { displayName: a.name } : {}),
        ...(a.optional ? { optional: true } : {})
      }))
    }
  })

  const item = res.data
  const { description, descriptionHtml } = normalizeEventDescription(item.description ?? payload.description ?? '')
  const meetingUrl = extractGoogleMeetingUrl(item, description, descriptionHtml)
  const storedStatus: CalendarEvent['status'] =
    googleStatus ??
    (item.status === 'cancelled'
      ? 'cancelled'
      : item.status === 'tentative'
        ? 'tentative'
        : existing.status)

  db.upsertCalendarEvent({
    id: existing.id,
    accountId: account.id,
    calendarId,
    calendarName: existing.calendarName,
    remoteId: existing.remoteId,
    title: payload.title,
    description,
    descriptionHtml,
    location: payload.location || '',
    meetingUrl,
    htmlLink: safeHttpUrl(item.htmlLink) || existing.htmlLink,
    organizer: existing.organizer,
    startAt: payload.startAt,
    endAt: payload.endAt,
    allDay: payload.allDay,
    attendees,
    attachments: existing.attachments,
    status: storedStatus,
    source: 'google',
    readOnly: existing.readOnly
  })

  return { ok: true }
}

export async function findGoogleEventByICalUid(
  account: Account,
  auth: OAuth2Client,
  iCalUid: string,
  db: GlassmailDB,
  calendarId = 'primary'
): Promise<CalendarEvent | null> {
  const cleanUid = iCalUid.trim()
  if (!cleanUid) return null
  const calendar = createCalendarClient(auth)
  if (typeof calendar.events?.list !== 'function') return null

  const res = await calendar.events.list({
    calendarId,
    iCalUID: cleanUid,
    maxResults: 5
  })
  const calSummary = res.data.summary || account.name || account.email
  for (const item of res.data.items || []) {
    const mapped = mapGoogleEventItem(account, calendarId, calSummary, item, false)
    if (mapped) {
      db.upsertCalendarEvent(mapped)
      return db.getCalendarEventById(mapped.id)
    }
  }
  return null
}

export async function respondGoogleCalendarEvent(
  account: Account,
  auth: OAuth2Client,
  existing: CalendarEvent,
  response: CalendarRsvpStatus,
  db: GlassmailDB
): Promise<CalendarRsvpResult> {
  const calendar = createCalendarClient(auth)
  const calendarId = existing.calendarId || 'primary'
  const selfEmail = account.email.trim().toLowerCase()

  let remoteAttendees: calendar_v3.Schema$EventAttendee[] | null = null
  if (typeof calendar.events?.get === 'function') {
    try {
      const current = await calendar.events.get({
        calendarId,
        eventId: existing.remoteId
      })
      if (Array.isArray(current.data.attendees)) {
        remoteAttendees = current.data.attendees
      }
    } catch {
      // Fall back to locally cached attendees if remote fetch is unavailable
    }
  }

  const baseAttendees: calendar_v3.Schema$EventAttendee[] = remoteAttendees
    ? remoteAttendees.map((a) => ({ ...a }))
    : existing.attendees.map((a) => ({
        email: a.email,
        ...(a.name ? { displayName: a.name } : {}),
        ...(a.status ? { responseStatus: a.status } : {}),
        ...(a.organizer ? { organizer: true } : {}),
        ...(a.optional ? { optional: true } : {})
      }))

  let matchedSelf = false
  const updatedRemoteAttendees = baseAttendees.map((a) => {
    const isSelf = Boolean(a.self) || (a.email || '').trim().toLowerCase() === selfEmail
    if (isSelf) {
      matchedSelf = true
      return { ...a, responseStatus: response }
    }
    return a
  })
  if (!matchedSelf) {
    updatedRemoteAttendees.push({
      email: account.email,
      ...(account.name ? { displayName: account.name } : {}),
      responseStatus: response
    })
  }

  const res = await calendar.events.patch({
    calendarId,
    eventId: existing.remoteId,
    sendUpdates: 'all',
    requestBody: {
      attendees: updatedRemoteAttendees
    }
  })

  const finalAttendees: CalendarEvent['attendees'] = Array.isArray(res.data?.attendees)
    ? res.data.attendees.map((a) => ({
        name: a.displayName || undefined,
        email: a.email || '',
        status: normalizeAttendeeStatus(a.responseStatus),
        organizer: a.organizer ? true : undefined,
        optional: a.optional ? true : undefined
      }))
    : updatedRemoteAttendees.map((a) => ({
        name: a.displayName || undefined,
        email: a.email || '',
        status: normalizeAttendeeStatus(a.responseStatus),
        organizer: a.organizer ? true : undefined,
        optional: a.optional ? true : undefined
      }))

  db.upsertCalendarEvent({
    id: existing.id,
    accountId: account.id,
    calendarId,
    calendarName: existing.calendarName,
    remoteId: existing.remoteId,
    title: existing.title,
    description: existing.description,
    descriptionHtml: existing.descriptionHtml,
    location: existing.location,
    meetingUrl: existing.meetingUrl,
    htmlLink: existing.htmlLink,
    organizer: existing.organizer,
    startAt: existing.startAt,
    endAt: existing.endAt,
    allDay: existing.allDay,
    attendees: finalAttendees,
    attachments: existing.attachments,
    status: existing.status,
    source: 'google',
    readOnly: existing.readOnly
  })

  return { ok: true, eventId: existing.id }
}

export async function deleteGoogleCalendarEvent(
  auth: OAuth2Client,
  calendarId: string,
  remoteId: string,
  sendUpdates: 'all' | 'none' = 'none'
): Promise<void> {
  const calendar = createCalendarClient(auth)
  try {
    await calendar.events.delete({
      calendarId,
      eventId: remoteId,
      ...(sendUpdates === 'all' ? { sendUpdates: 'all' } : {})
    })
  } catch (err) {
    const e = err as { code?: number | string; status?: number; response?: { status?: number } }
    const status = Number(e?.response?.status ?? e?.status ?? e?.code)
    if (status === 404 || status === 410) {
      return
    }
    throw err
  }
}
