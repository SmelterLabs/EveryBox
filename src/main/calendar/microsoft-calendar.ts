import type { GlassmailDB } from '../db/database'
import type { Account, CalendarEvent, CalendarRsvpStatus, CreateCalendarEventPayload, UpdateCalendarEventPayload } from '../../shared/types'
import { graphPages, isGraphNotFound, type GraphClient } from '../mail/microsoft-graph'
import { cleanExtractedUrl, extractMeetingUrl, normalizeEventDescription } from './calendar-utils'

const MAX_EVENTS = 5000
const DAY_MS = 86_400_000
const FIELDS =
  'id,iCalUId,type,subject,body,start,end,isAllDay,location,attendees,organizer,isOrganizer,isCancelled,showAs,onlineMeeting,onlineMeetingUrl,webLink,responseStatus'
const IN_UTC = ['outlook.timezone="UTC"']

type StoredEvent = Omit<CalendarEvent, 'accountColor' | 'accountEmail'>

interface GraphPerson {
  emailAddress?: { name?: string; address?: string }
}

interface GraphEvent {
  id: string
  iCalUId?: string
  type?: string
  subject?: string
  body?: { content?: string }
  start?: { dateTime: string }
  end?: { dateTime: string }
  isAllDay?: boolean
  location?: { displayName?: string }
  attendees?: (GraphPerson & { type?: string; status?: { response?: string } })[]
  organizer?: GraphPerson
  isOrganizer?: boolean
  isCancelled?: boolean
  showAs?: string
  onlineMeeting?: { joinUrl?: string } | null
  onlineMeetingUrl?: string | null
  webLink?: string
  responseStatus?: { response?: string }
}

const eventPath = (graphId: string): string => `/me/events/${encodeURIComponent(graphId)}`
/** An event is stored as `account|msgraph|<its id at Microsoft>`, and one date of a series with more behind that. */
const graphIdOf = (event: Pick<CalendarEvent, 'id'>): string => event.id.split('|')[2]

/**
 * The id every calendar gives this meeting. Outlook wraps the one of a meeting from elsewhere ("vCal-Uid"), and
 * writes the date into the id of one date of a series.
 */
function meetingUid(iCalUId: string): string {
  if (!/^[0-9a-f]{80,}$/i.test(iCalUId)) return iCalUId
  return /^7643616c2d556964/i.test(iCalUId.slice(80))
    ? Buffer.from(iCalUId.slice(104), 'hex').toString('latin1').replace(/\0.*$/s, '')
    : `${iCalUId.slice(0, 32)}00000000${iCalUId.slice(40)}`
}

const ANSWERS: Record<string, string> = {
  accepted: 'accepted',
  organizer: 'accepted',
  tentativelyAccepted: 'tentative',
  declined: 'declined',
  notResponded: 'needsAction',
  none: 'needsAction'
}

function toStoredEvent(account: Account, calendarName: string, ev: GraphEvent): StoredEvent {
  // An all-day event is a date, whatever the time zone; anything else was asked for in UTC
  const timeOf = (at?: { dateTime: string }): number =>
    ev.isAllDay ? new Date(`${at?.dateTime.slice(0, 10)}T00:00:00`).getTime() : Date.parse(`${at?.dateTime.slice(0, 19)}Z`)
  const startAt = timeOf(ev.start)
  const remoteId = meetingUid(ev.iCalUId || ev.id)
  const { description, descriptionHtml } = normalizeEventDescription(ev.body?.content || '')
  const joinUrl = cleanExtractedUrl(ev.onlineMeeting?.joinUrl || ev.onlineMeetingUrl || '')
  const own = account.email.toLowerCase()
  const isDate = ev.type === 'occurrence' || ev.type === 'exception'
  return {
    id: `${account.id}|msgraph|${ev.id}${isDate ? `|${remoteId}|${startAt}` : ''}`,
    accountId: account.id,
    calendarId: 'primary',
    calendarName,
    remoteId,
    title: ev.subject || '(No title)',
    description,
    descriptionHtml,
    location: ev.location?.displayName || '',
    meetingUrl: /^https?:\/\//i.test(joinUrl) ? joinUrl : extractMeetingUrl(`${ev.location?.displayName || ''}\n${description}`, descriptionHtml),
    htmlLink: ev.webLink,
    organizer: ev.organizer?.emailAddress?.address
      ? { name: ev.organizer.emailAddress.name, email: ev.organizer.emailAddress.address }
      : undefined,
    startAt,
    endAt: Math.max(timeOf(ev.end), startAt),
    allDay: Boolean(ev.isAllDay),
    attendees: (ev.attendees || []).map((a) => {
      const email = a.emailAddress?.address || ''
      // Outlook keeps the person's own answer beside the guest list, not in it
      const answer = email.toLowerCase() === own && !ev.isOrganizer ? ev.responseStatus?.response : a.status?.response
      return {
        name: a.emailAddress?.name,
        email,
        status: ANSWERS[answer || 'none'] ?? 'needsAction',
        optional: a.type === 'optional' ? true : undefined
      }
    }),
    status: ev.isCancelled ? 'cancelled' : ev.showAs === 'tentative' ? 'tentative' : 'confirmed',
    source: 'microsoft',
    readOnly: false
  }
}

/** Replaces the stored events of the account's calendar between two times. */
export async function syncMicrosoftCalendar(
  account: Account,
  graph: GraphClient,
  db: GlassmailDB,
  range: { startAt: number; endAt: number } = { startAt: Date.now() - 30 * DAY_MS, endAt: Date.now() + 90 * DAY_MS }
): Promise<{ synced: number }> {
  const { name } = await graph.json<{ name?: string }>('/me/calendar?$select=name')
  const { items, complete } = await graphPages<GraphEvent>(
    graph,
    `/me/calendarView?startDateTime=${new Date(range.startAt).toISOString()}&endDateTime=${new Date(range.endAt).toISOString()}&$top=100&$select=${FIELDS}`,
    MAX_EVENTS,
    IN_UTC
  )
  if (!complete) throw new Error('This calendar has more events than EveryBox can read at once.')
  const events = items.map((ev) => toStoredEvent(account, name || account.name, ev))
  db.replaceCalendarEventsInRange(account.id, 'primary', range.startAt, range.endAt, () => db.upsertCalendarEventsBatch(events))
  return { synced: events.length }
}

const localDate = (ms: number): string => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T00:00:00`
}

function toGraphEvent(payload: CreateCalendarEventPayload | UpdateCalendarEventPayload): object {
  const at = (ms: number): object => ({
    dateTime: payload.allDay ? localDate(ms) : new Date(ms).toISOString().slice(0, 19),
    timeZone: 'UTC'
  })
  return {
    subject: payload.title,
    body: { contentType: 'text', content: payload.description || '' },
    location: { displayName: payload.location || '' },
    isAllDay: payload.allDay,
    start: at(payload.startAt),
    end: at(payload.allDay ? Math.max(payload.endAt, payload.startAt + DAY_MS) : payload.endAt),
    ...(payload.attendees && {
      attendees: payload.attendees.filter(Boolean).map((address) => ({ emailAddress: { address }, type: 'required' }))
    })
  }
}

// Outlook mails the guests of a meeting whenever its organizer makes or changes it, and cannot be told not to
function checkGuestsMayBeMailed(hasGuests: boolean, sendUpdates?: 'all' | 'none'): void {
  if (hasGuests && sendUpdates !== 'all') {
    throw new Error(
      'Outlook always emails the guests of a meeting. Turn on "Send email invites/updates to guests" to save it, or remove the guests.'
    )
  }
}

export async function createMicrosoftEvent(
  account: Account,
  graph: GraphClient,
  payload: CreateCalendarEventPayload,
  db: GlassmailDB
): Promise<{ ok: boolean; id: string }> {
  checkGuestsMayBeMailed(Boolean(payload.attendees?.some(Boolean)), payload.sendUpdates)
  const created = await graph.json<GraphEvent>('/me/events', { method: 'POST', body: toGraphEvent(payload), prefer: IN_UTC })
  const event = toStoredEvent(account, account.name, created)
  db.upsertCalendarEvent(event)
  return { ok: true, id: event.id }
}

export async function updateMicrosoftEvent(
  account: Account,
  graph: GraphClient,
  existing: CalendarEvent,
  payload: UpdateCalendarEventPayload,
  db: GlassmailDB
): Promise<{ ok: boolean }> {
  const own = account.email.toLowerCase()
  const isOrganizer = !existing.organizer || existing.organizer.email.toLowerCase() === own
  const hasGuests = (payload.attendees ?? existing.attendees.map((a) => a.email)).some((email) => email && email.toLowerCase() !== own)
  checkGuestsMayBeMailed(isOrganizer && hasGuests, payload.sendUpdates)
  const { description, attendees, ...rest } = payload
  const { body, ...changes } = toGraphEvent({ ...rest, attendees }) as { body: object }
  const guests = attendees?.map((a) => a.trim().toLowerCase()).sort()
  const unchangedGuests = !guests || JSON.stringify(guests) === JSON.stringify(existing.attendees.map((a) => a.email.toLowerCase()).sort())
  const updated = await graph.json<GraphEvent>(eventPath(graphIdOf(existing)), {
    method: 'PATCH',
    // Text and guests are sent only when they were changed: writing the text again takes the join details of an
    // online meeting out of it, and writing the guests again forgets what they answered
    body: {
      ...changes,
      ...(unchangedGuests && { attendees: undefined }),
      ...((description || '') !== (existing.description || '') && { body: { ...body, content: description || '' } })
    },
    prefer: IN_UTC
  })
  db.runTransaction(() => {
    db.deleteCalendarEvent(existing.id)
    db.upsertCalendarEvent(toStoredEvent(account, existing.calendarName, updated))
  })
  return { ok: true }
}

/** Takes an event off the calendar. When the person organizes it, Outlook tells the guests it is cancelled. */
export async function deleteMicrosoftEvent(graph: GraphClient, event: CalendarEvent): Promise<void> {
  await graph.json(eventPath(graphIdOf(event)), { method: 'DELETE' }).catch((err) => {
    if (!isGraphNotFound(err)) throw err
  })
}

/** Answers a meeting and tells its organizer. Outlook takes a declined one off the calendar, so its copy here goes too. */
export async function respondMicrosoftEvent(
  account: Account,
  graph: GraphClient,
  event: CalendarEvent,
  response: CalendarRsvpStatus,
  db: GlassmailDB
): Promise<{ ok: boolean; eventId?: string }> {
  const verb = { accepted: 'accept', tentative: 'tentativelyAccept', declined: 'decline' }[response]
  await graph.json(`${eventPath(graphIdOf(event))}/${verb}`, { method: 'POST', body: { sendResponse: true } })
  if (response === 'declined') {
    db.deleteCalendarEvent(event.id)
    return { ok: true }
  }
  const own = account.email.toLowerCase()
  db.upsertCalendarEvent({
    ...event,
    attendees: event.attendees.map((a) => (a.email.toLowerCase() === own ? { ...a, status: response } : a))
  })
  return { ok: true, eventId: event.id }
}

/** The calendar event Outlook itself made from a meeting request. */
export async function findMicrosoftEventForMessage(
  account: Account,
  graph: GraphClient,
  remoteMessageId: string,
  db: GlassmailDB
): Promise<CalendarEvent | null> {
  try {
    const found = await graph.json<GraphEvent>(
      `/me/messages/${encodeURIComponent(remoteMessageId)}/microsoft.graph.eventMessage/event?$select=${FIELDS}`,
      { prefer: IN_UTC }
    )
    const event = toStoredEvent(account, account.name, found)
    db.upsertCalendarEvent(event)
    return db.getCalendarEventById(event.id)
  } catch (err) {
    if (isGraphNotFound(err)) return null
    throw err
  }
}
