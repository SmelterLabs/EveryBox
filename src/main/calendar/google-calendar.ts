import type { calendar_v3 } from 'googleapis'
import type { OAuth2Client } from 'google-auth-library'
import { createCalendarClient } from '../mail/google-apis'
import type { GlassmailDB } from '../db/database'
import type {
  Account,
  CalendarEvent,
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

export async function syncGoogleCalendar(
  account: Account,
  auth: OAuth2Client,
  db: GlassmailDB
): Promise<{ synced: number }> {
  const calendar = createCalendarClient(auth)

  const timeMin = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString()
  const timeMax = new Date(Date.now() + 90 * 24 * 3600 * 1000).toISOString()

  const freshEvents: Omit<CalendarEvent, 'accountColor' | 'accountEmail'>[] = []
  let calSummary = account.name || account.email
  let pageToken: string | undefined
  let pageCount = 0

  // Sync strictly the account's own 'primary' calendar by default so subscribed coworker,
  // conference-room, or duplicate holiday calendars never pollute the user's schedule.
  // Paginate via nextPageToken so busy calendars never drop events beyond the first 250.
  while (pageCount < MAX_GCAL_PAGES) {
    const evRes = await calendar.events.list({
      calendarId: 'primary',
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
      if (!item.id) continue
      if (item.status === 'cancelled') continue
      // Skip Google Calendar "Working Location" (Home/Office) blocks that clutter multi-account views
      if (item.eventType === 'workingLocation') continue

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

      freshEvents.push({
        id: `${account.id}|gcal|primary|${item.id}`,
        accountId: account.id,
        calendarId: 'primary',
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
        readOnly: false
      })
    }

    pageToken = evRes.data.nextPageToken || undefined
    pageCount += 1
    if (!pageToken) break
  }

  db.deleteCalendarEventsBySource(account.id, 'google')
  for (const ev of freshEvents) {
    db.upsertCalendarEvent(ev)
  }
  return { synced: freshEvents.length }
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

  const start = payload.allDay
    ? { date: formatLocalYmd(payload.startAt) }
    : { dateTime: new Date(payload.startAt).toISOString() }
  const end = payload.allDay
    ? { date: formatLocalYmd(Math.max(payload.endAt, payload.startAt + 86_400_000)) }
    : { dateTime: new Date(payload.endAt).toISOString() }

  const res = await calendar.events.insert({
    calendarId,
    // Google never emails guests about an event EveryBox creates
    sendUpdates: 'none',
    requestBody: {
      summary: payload.title,
      description: payload.description,
      location: payload.location,
      start,
      end,
      attendees: (payload.attendees || []).filter(Boolean).map((email) => ({ email }))
    }
  })

  const item = res.data
  if (item.id) {
    const id = `${account.id}|gcal|${calendarId}|${item.id}`
    const { description, descriptionHtml } = normalizeEventDescription(item.description ?? payload.description ?? '')
    const meetingUrl = extractGoogleMeetingUrl(item, description, descriptionHtml)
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
      status: 'confirmed',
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

  const res = await calendar.events.patch({
    calendarId,
    eventId: existing.remoteId,
    // Google never emails guests unexpectedly when EveryBox updates an event
    sendUpdates: 'none',
    requestBody: {
      summary: payload.title,
      description: payload.description ?? '',
      location: payload.location ?? '',
      start,
      end,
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
    status: existing.status,
    source: 'google',
    readOnly: existing.readOnly
  })

  return { ok: true }
}

export async function deleteGoogleCalendarEvent(
  auth: OAuth2Client,
  calendarId: string,
  remoteId: string
): Promise<void> {
  const calendar = createCalendarClient(auth)
  try {
    await calendar.events.delete({ calendarId, eventId: remoteId })
  } catch (err) {
    const e = err as { code?: number | string; status?: number; response?: { status?: number } }
    const status = Number(e?.response?.status ?? e?.status ?? e?.code)
    if (status === 404 || status === 410) {
      return
    }
    throw err
  }
}
