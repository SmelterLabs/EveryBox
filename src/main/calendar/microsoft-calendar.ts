import type { GlassmailDB } from '../db/database'
import type { Account, CalendarEvent, CalendarRsvpStatus, CreateCalendarEventPayload, UpdateCalendarEventPayload } from '../../shared/types'
import { GraphError, isGraphNotFound, type GraphClient } from '../mail/microsoft-graph'
import { cleanExtractedUrl, extractMeetingUrl, normalizeEventDescription } from './calendar-utils'

const MAX_EVENTS = 5000
const DAY_MS = 86_400_000
const FIELDS =
  'id,iCalUId,type,seriesMasterId,subject,body,start,end,isAllDay,location,attendees,organizer,isOrganizer,isCancelled,showAs,onlineMeeting,onlineMeetingUrl,webLink,responseStatus'
const IN_UTC = ['outlook.timezone="UTC"']
const DELTA_PREFER = ['outlook.timezone="UTC"', 'odata.maxpagesize=500']

type StoredEvent = Omit<CalendarEvent, 'accountColor' | 'accountEmail'>

interface GraphPerson {
  emailAddress?: { name?: string; address?: string }
}

interface GraphEvent {
  id: string
  '@removed'?: { reason?: string }
  iCalUId?: string
  type?: string
  seriesMasterId?: string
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

interface MicrosoftCalendarDeltaState {
  deltaLink: string
  startAt: number
  endAt: number
  calendarName: string
  seriesOccurrences?: Record<string, string[]>
  seriesRemoteIds?: Record<string, string>
}

export interface SyncMicrosoftCalendarOptions {
  startAt?: number
  endAt?: number
  forceFull?: boolean
  nowMs?: number
}

const deltaStateKey = (accountId: string): string => `microsoft_cal_delta:${accountId}`

/** Anchors the rolling -30d..+90d window to UTC midnight so the Graph delta window stays stable for 24 hours. */
export function anchoredMicrosoftCalendarWindow(nowMs = Date.now()): { startAt: number; endAt: number } {
  const d = new Date(nowMs)
  const utcMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
  return {
    startAt: utcMidnight - 30 * DAY_MS,
    endAt: utcMidnight + 90 * DAY_MS
  }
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

async function followCalendarDelta(
  graph: GraphClient,
  startUrl: string,
  maxItems: number
): Promise<{ items: GraphEvent[]; deltaLink?: string; complete: boolean }> {
  const items: GraphEvent[] = []
  let next: string | undefined = startUrl
  let deltaLink: string | undefined
  while (next && items.length < maxItems) {
    const page: { value?: GraphEvent[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string } = await graph.json(next, {
      prefer: DELTA_PREFER
    })
    items.push(...(page.value || []))
    if (page['@odata.deltaLink']) {
      deltaLink = page['@odata.deltaLink']
      next = undefined
      break
    }
    next = page['@odata.nextLink']
  }
  return {
    items: items.slice(0, maxItems),
    deltaLink,
    complete: !next && items.length <= maxItems
  }
}

function parseDeltaState(raw: string | null): MicrosoftCalendarDeltaState | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<MicrosoftCalendarDeltaState>
    if (
      typeof parsed?.deltaLink === 'string' &&
      parsed.deltaLink.length > 0 &&
      typeof parsed.startAt === 'number' &&
      typeof parsed.endAt === 'number' &&
      typeof parsed.calendarName === 'string'
    ) {
      return {
        deltaLink: parsed.deltaLink,
        startAt: parsed.startAt,
        endAt: parsed.endAt,
        calendarName: parsed.calendarName,
        seriesOccurrences: parsed.seriesOccurrences && typeof parsed.seriesOccurrences === 'object' ? parsed.seriesOccurrences : {},
        seriesRemoteIds: parsed.seriesRemoteIds && typeof parsed.seriesRemoteIds === 'object' ? parsed.seriesRemoteIds : {}
      }
    }
  } catch {
    // Ignore malformed saved state
  }
  return null
}

function trackSeriesLink(
  seriesOccurrences: Record<string, string[]>,
  seriesRemoteIds: Record<string, string>,
  ev: GraphEvent
): void {
  if (ev.type === 'seriesMaster') {
    seriesRemoteIds[ev.id] = meetingUid(ev.iCalUId || ev.id)
    return
  }
  if (ev.seriesMasterId) {
    const existing = seriesOccurrences[ev.seriesMasterId]
    if (!existing) seriesOccurrences[ev.seriesMasterId] = [ev.id]
    else if (!existing.includes(ev.id)) existing.push(ev.id)
  }
}

/**
 * Syncs the account's primary Microsoft calendar using `/me/calendarView/delta` anchored to UTC midnight.
 * Follows the persisted `deltaLink` when the window is unchanged (skipping SQLite writes when 0 changes arrive),
 * and resets cleanly to a full replace on midnight rollover, custom `syncRange` requests, `forceFull`, or 410/400.
 */
export async function syncMicrosoftCalendar(
  account: Account,
  graph: GraphClient,
  db: GlassmailDB,
  rangeOrOpts?: SyncMicrosoftCalendarOptions
): Promise<{ synced: number; changed: boolean }> {
  const defaultWindow = anchoredMicrosoftCalendarWindow(rangeOrOpts?.nowMs)
  const startAt = rangeOrOpts?.startAt ?? defaultWindow.startAt
  const endAt = rangeOrOpts?.endAt ?? defaultWindow.endAt
  const forceFull = Boolean(rangeOrOpts?.forceFull)
  const stateKey = deltaStateKey(account.id)
  const saved = forceFull ? null : parseDeltaState(db.getRawKv(stateKey))

  if (saved && saved.startAt === startAt && saved.endAt === endAt) {
    try {
      const { items, deltaLink, complete } = await followCalendarDelta(graph, saved.deltaLink, MAX_EVENTS)
      if (!complete) throw new Error('This calendar has more events than EveryBox can read at once.')

      if (items.length === 0) {
        if (deltaLink && deltaLink !== saved.deltaLink) {
          db.setRawKv(stateKey, JSON.stringify({ ...saved, deltaLink }))
        }
        return { synced: 0, changed: false }
      }

      const seriesOccurrences: Record<string, string[]> = { ...(saved.seriesOccurrences || {}) }
      const seriesRemoteIds: Record<string, string> = { ...(saved.seriesRemoteIds || {}) }
      let appliedCount = 0

      db.runTransaction(() => {
        for (const ev of items) {
          if (ev['@removed']) {
            db.deleteCalendarEventsByIdPrefix(account.id, `${account.id}|msgraph|${ev.id}`)
            const childIds = seriesOccurrences[ev.id]
            if (childIds) {
              for (const childId of childIds) {
                db.deleteCalendarEventsByIdPrefix(account.id, `${account.id}|msgraph|${childId}`)
              }
              delete seriesOccurrences[ev.id]
            }
            const masterRemoteId = seriesRemoteIds[ev.id]
            if (masterRemoteId) {
              db.deleteCalendarEventsByRemoteId(account.id, 'microsoft', masterRemoteId)
              delete seriesRemoteIds[ev.id]
            }
            // Also prune single deleted occurrence from its master's tracking array
            for (const [masterId, occIds] of Object.entries(seriesOccurrences)) {
              const pos = occIds.indexOf(ev.id)
              if (pos !== -1) {
                occIds.splice(pos, 1)
                if (occIds.length === 0) delete seriesOccurrences[masterId]
              }
            }
            continue
          }

          trackSeriesLink(seriesOccurrences, seriesRemoteIds, ev)
          if (ev.type === 'seriesMaster') continue

          // Clear any prior row for this Graph ID (e.g. a rescheduled occurrence whose startAt changed)
          db.deleteCalendarEventsByIdPrefix(account.id, `${account.id}|msgraph|${ev.id}`)
          db.upsertCalendarEvent(toStoredEvent(account, saved.calendarName, ev))
          appliedCount += 1
        }
      })

      if (deltaLink) {
        db.setRawKv(
          stateKey,
          JSON.stringify({
            deltaLink,
            startAt,
            endAt,
            calendarName: saved.calendarName,
            seriesOccurrences,
            seriesRemoteIds
          } satisfies MicrosoftCalendarDeltaState)
        )
      }
      return { synced: appliedCount, changed: true }
    } catch (err) {
      // 410 SyncStateNotFound / 400 invalid delta token / 404 expired delta state -> reset and full replace
      if (!(err instanceof GraphError) || ![400, 404, 410].includes(err.status)) throw err
      db.setRawKv(stateKey, '')
    }
  }

  // Full delta sync for this window: fetch calendar name and initial delta pages in parallel
  const initialUrl = `/me/calendarView/delta?startDateTime=${new Date(startAt).toISOString()}&endDateTime=${new Date(endAt).toISOString()}&$select=${FIELDS}`
  const [{ name }, { items, deltaLink, complete }] = await Promise.all([
    graph.json<{ name?: string }>('/me/calendar?$select=name'),
    followCalendarDelta(graph, initialUrl, MAX_EVENTS)
  ])
  if (!complete) throw new Error('This calendar has more events than EveryBox can read at once.')

  const calendarName = name || account.name
  const seriesOccurrences: Record<string, string[]> = {}
  const seriesRemoteIds: Record<string, string> = {}
  const events: StoredEvent[] = []
  for (const ev of items) {
    if (ev['@removed']) continue
    trackSeriesLink(seriesOccurrences, seriesRemoteIds, ev)
    if (ev.type === 'seriesMaster') continue
    events.push(toStoredEvent(account, calendarName, ev))
  }

  db.replaceCalendarEventsInRange(account.id, 'primary', startAt, endAt, () => db.upsertCalendarEventsBatch(events))
  if (deltaLink) {
    db.setRawKv(
      stateKey,
      JSON.stringify({
        deltaLink,
        startAt,
        endAt,
        calendarName,
        seriesOccurrences,
        seriesRemoteIds
      } satisfies MicrosoftCalendarDeltaState)
    )
  } else {
    db.setRawKv(stateKey, '')
  }
  return { synced: events.length, changed: true }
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
