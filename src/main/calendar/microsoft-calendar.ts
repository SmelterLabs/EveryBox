import { clockIn, repeatOf } from './repeat'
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

interface SeriesMasterSnapshot {
  iCalUId?: string
  subject?: string
  body?: { content?: string }
  isAllDay?: boolean
  location?: { displayName?: string }
  attendees?: GraphEvent['attendees']
  organizer?: GraphPerson
  isOrganizer?: boolean
  isCancelled?: boolean
  showAs?: string
  onlineMeeting?: { joinUrl?: string } | null
  onlineMeetingUrl?: string | null
  webLink?: string
  responseStatus?: { response?: string }
}

interface TrackedOccurrence {
  type?: string
  iCalUId?: string
  start?: { dateTime: string }
  end?: { dateTime: string }
}

interface MicrosoftCalendarDeltaState {
  deltaLink: string
  startAt: number
  endAt: number
  calendarName: string
  seriesMasters?: Record<string, SeriesMasterSnapshot>
  seriesOccurrences?: Record<string, Record<string, TrackedOccurrence>>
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

function extractMasterSnapshot(ev: GraphEvent): SeriesMasterSnapshot {
  return {
    iCalUId: ev.iCalUId,
    subject: ev.subject,
    body: ev.body,
    isAllDay: ev.isAllDay,
    location: ev.location,
    attendees: ev.attendees,
    organizer: ev.organizer,
    isOrganizer: ev.isOrganizer,
    isCancelled: ev.isCancelled,
    showAs: ev.showAs,
    onlineMeeting: ev.onlineMeeting,
    onlineMeetingUrl: ev.onlineMeetingUrl,
    webLink: ev.webLink,
    responseStatus: ev.responseStatus
  }
}

/** Merges fields from a recurring `seriesMaster` into a reduced `occurrence` or `exception` returned by `calendarView/delta`. */
function mergeWithSeriesMaster(ev: GraphEvent, master: SeriesMasterSnapshot | undefined): GraphEvent {
  if (!master || ev.type === 'seriesMaster' || !ev.seriesMasterId) return ev
  return {
    ...ev,
    iCalUId: ev.iCalUId || master.iCalUId,
    subject: ev.subject ?? master.subject,
    body: ev.body ?? master.body,
    isAllDay: ev.isAllDay ?? master.isAllDay,
    location: ev.location ?? master.location,
    attendees: ev.attendees ?? master.attendees,
    organizer: ev.organizer ?? master.organizer,
    isOrganizer: ev.isOrganizer ?? master.isOrganizer,
    isCancelled: ev.isCancelled ?? master.isCancelled,
    showAs: ev.showAs ?? master.showAs,
    onlineMeeting: ev.onlineMeeting ?? master.onlineMeeting,
    onlineMeetingUrl: ev.onlineMeetingUrl ?? master.onlineMeetingUrl,
    webLink: ev.webLink ?? master.webLink,
    responseStatus: ev.responseStatus ?? master.responseStatus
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
        seriesMasters: parsed.seriesMasters && typeof parsed.seriesMasters === 'object' ? parsed.seriesMasters : {},
        seriesOccurrences:
          parsed.seriesOccurrences && typeof parsed.seriesOccurrences === 'object' ? parsed.seriesOccurrences : {}
      }
    }
  } catch {
    // Ignore malformed saved state
  }
  return null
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

      const seriesMasters: Record<string, SeriesMasterSnapshot> = { ...(saved.seriesMasters || {}) }
      const seriesOccurrences: Record<string, Record<string, TrackedOccurrence>> = {}
      for (const [mId, occMap] of Object.entries(saved.seriesOccurrences || {})) {
        if (occMap && typeof occMap === 'object' && !Array.isArray(occMap)) {
          seriesOccurrences[mId] = { ...occMap }
        }
      }

      // First pass: capture any updated seriesMaster items before merging occurrences in the same batch
      const updatedMasterIds = new Set<string>()
      for (const ev of items) {
        if (!ev['@removed'] && ev.type === 'seriesMaster') {
          seriesMasters[ev.id] = extractMasterSnapshot(ev)
          updatedMasterIds.add(ev.id)
        }
      }

      const emittedIds = new Set<string>()
      let appliedCount = 0

      db.runTransaction(() => {
        for (const ev of items) {
          if (ev['@removed']) {
            emittedIds.add(ev.id)
            updatedMasterIds.delete(ev.id)
            db.deleteCalendarEventsByIdPrefix(account.id, `${account.id}|msgraph|${ev.id}`)
            const childMap = seriesOccurrences[ev.id]
            if (childMap) {
              for (const childId of Object.keys(childMap)) {
                db.deleteCalendarEventsByIdPrefix(account.id, `${account.id}|msgraph|${childId}`)
              }
              delete seriesOccurrences[ev.id]
            }
            const masterSnap = seriesMasters[ev.id]
            if (masterSnap) {
              if (masterSnap.iCalUId) {
                db.deleteCalendarEventsByRemoteId(account.id, 'microsoft', meetingUid(masterSnap.iCalUId))
              }
              delete seriesMasters[ev.id]
            }
            // Also prune single deleted occurrence from its master's tracking map
            for (const [masterId, occMap] of Object.entries(seriesOccurrences)) {
              if (ev.id in occMap) {
                delete occMap[ev.id]
                if (Object.keys(occMap).length === 0) delete seriesOccurrences[masterId]
              }
            }
            continue
          }

          if (ev.type === 'seriesMaster') continue

          emittedIds.add(ev.id)
          if (ev.seriesMasterId) {
            const bucket = (seriesOccurrences[ev.seriesMasterId] ??= {})
            bucket[ev.id] = {
              type: ev.type,
              iCalUId: ev.iCalUId,
              start: ev.start,
              end: ev.end
            }
          }
          const merged = mergeWithSeriesMaster(ev, ev.seriesMasterId ? seriesMasters[ev.seriesMasterId] : undefined)
          // Clear any prior row for this Graph ID (e.g. a rescheduled occurrence whose startAt changed)
          db.deleteCalendarEventsByIdPrefix(account.id, `${account.id}|msgraph|${ev.id}`)
          db.upsertCalendarEvent(toStoredEvent(account, saved.calendarName, merged))
          appliedCount += 1
        }

        // Propagate updated seriesMaster details (e.g. renamed title, new location/join link) to tracked non-exception occurrences
        for (const masterId of updatedMasterIds) {
          const master = seriesMasters[masterId]
          const occMap = seriesOccurrences[masterId]
          if (!master || !occMap) continue
          for (const [occId, occ] of Object.entries(occMap)) {
            if (emittedIds.has(occId) || occ.type !== 'occurrence') continue
            const synthetic: GraphEvent = {
              id: occId,
              type: 'occurrence',
              seriesMasterId: masterId,
              iCalUId: occ.iCalUId,
              start: occ.start,
              end: occ.end
            }
            const merged = mergeWithSeriesMaster(synthetic, master)
            db.deleteCalendarEventsByIdPrefix(account.id, `${account.id}|msgraph|${occId}`)
            db.upsertCalendarEvent(toStoredEvent(account, saved.calendarName, merged))
            appliedCount += 1
          }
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
            seriesMasters,
            seriesOccurrences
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

  // Full delta sync for this window: `/me/calendarView/delta` does NOT support `$select`, so only send startDateTime/endDateTime
  const initialUrl = `/me/calendarView/delta?startDateTime=${new Date(startAt).toISOString()}&endDateTime=${new Date(endAt).toISOString()}`
  const [{ name }, { items, deltaLink, complete }] = await Promise.all([
    graph.json<{ name?: string }>('/me/calendar?$select=name'),
    followCalendarDelta(graph, initialUrl, MAX_EVENTS)
  ])
  if (!complete) throw new Error('This calendar has more events than EveryBox can read at once.')

  const calendarName = name || account.name
  const seriesMasters: Record<string, SeriesMasterSnapshot> = {}
  const seriesOccurrences: Record<string, Record<string, TrackedOccurrence>> = {}
  // First pass: capture all seriesMaster snapshots before materializing occurrences
  for (const ev of items) {
    if (!ev['@removed'] && ev.type === 'seriesMaster') {
      seriesMasters[ev.id] = extractMasterSnapshot(ev)
    }
  }
  const events: StoredEvent[] = []
  for (const ev of items) {
    if (ev['@removed'] || ev.type === 'seriesMaster') continue
    if (ev.seriesMasterId) {
      const bucket = (seriesOccurrences[ev.seriesMasterId] ??= {})
      bucket[ev.id] = {
        type: ev.type,
        iCalUId: ev.iCalUId,
        start: ev.start,
        end: ev.end
      }
    }
    const merged = mergeWithSeriesMaster(ev, ev.seriesMasterId ? seriesMasters[ev.seriesMasterId] : undefined)
    events.push(toStoredEvent(account, calendarName, merged))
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
        seriesMasters,
        seriesOccurrences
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
): Promise<{ ok: boolean; id?: string }> {
  checkGuestsMayBeMailed(Boolean(payload.attendees?.some(Boolean)), payload.sendUpdates)
  const repeat = repeatOf(payload)
  const body = toGraphEvent(payload)
  if (repeat) {
    const clock = payload.allDay ? localDate(payload.startAt) : clockIn(payload.startAt, repeat.timeZone)
    const startDate = clock.slice(0, 10)
    const weekday = new Date(`${startDate}T00:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' }).toLowerCase()
    const pattern = {
      DAILY: { type: 'daily' },
      WEEKLY: { type: 'weekly', daysOfWeek: [weekday] },
      MONTHLY: { type: 'absoluteMonthly', dayOfMonth: Number(startDate.slice(8)) }
    }[repeat.freq]
    Object.assign(body, {
      ...(!payload.allDay && {
        start: { dateTime: clock, timeZone: repeat.timeZone },
        end: { dateTime: clockIn(payload.endAt, repeat.timeZone), timeZone: repeat.timeZone }
      }),
      recurrence: { pattern: { ...pattern, interval: 1 }, range: { type: 'noEnd', startDate } }
    })
  }
  const created = await graph.json<GraphEvent>('/me/events', { method: 'POST', body, prefer: IN_UTC })
  // The dates of a series have ids of their own, which the next sync brings
  if (repeat) return { ok: true }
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
