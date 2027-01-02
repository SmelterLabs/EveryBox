import { sha256 } from '@noble/hashes/sha2'
import { clockIn, extractMeetingUrl, graphRecurrence, repeatOf, type CalendarEvent } from '@everybox/shared'
import {
  deleteCalendarEventById,
  getKvSetting,
  listAccounts,
  listCalendarFeeds,
  pruneCalendarEvents,
  setKvSetting,
  updateCalendarEventFields,
  upsertCalendarEvents,
  upsertCalendarFeed,
  type StoredAccount,
  type StoredCalendarEventRow,
  type StoredCalendarFeed
} from '../db/mobileDatabase'
import { getValidOAuthAccessToken, invalidateOAuthAccessToken } from './oauthClients'
import { httpsGetWithoutRedirects } from '../../modules/everybox-mail-native/src'

function parseIcsDate(raw: string): { ts: number; allDay: boolean } | null {
  const val = raw.trim()
  // YYYYMMDD (all-day)
  const dOnly = val.match(/^(\d{4})(\d{2})(\d{2})$/)
  if (dOnly) {
    const dt = new Date(
      Number(dOnly[1]),
      Number(dOnly[2]) - 1,
      Number(dOnly[3]),
      0,
      0,
      0
    )
    return { ts: dt.getTime(), allDay: true }
  }
  // YYYYMMDDTHHMMSSZ or local
  const dTime = val.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/)
  if (dTime) {
    const y = Number(dTime[1])
    const mo = Number(dTime[2]) - 1
    const d = Number(dTime[3])
    const h = Number(dTime[4])
    const mi = Number(dTime[5])
    const s = Number(dTime[6])
    const ts =
      dTime[7] === 'Z'
        ? Date.UTC(y, mo, d, h, mi, s)
        : new Date(y, mo, d, h, mi, s).getTime()
    return { ts, allDay: false }
  }
  return null
}

function unescapeIcsText(s: string): string {
  return s
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim()
}

const MAX_ICS_BYTES = 5 * 1024 * 1024
const ICS_FETCH_TIMEOUT_MS = 15_000

/** An IPv6 address as its eight 16-bit groups, however it is shortened; null when it is not one. */
function ipv6Groups(host: string): number[] | null {
  // The last 32 bits may be written as an IPv4 address
  const text = host.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_m, a: string, b: string, c: string, d: string) =>
    [(Number(a) << 8) | Number(b), (Number(c) << 8) | Number(d)].map((n) => n.toString(16)).join(':')
  )
  const sides = text.split('::')
  if (sides.length > 2) return null
  const [head, tail] = [sides[0], sides[1] ?? ''].map((side) => (side ? side.split(':') : []))
  const missing = 8 - head.length - tail.length
  if (sides.length === 2 ? missing < 1 : missing !== 0) return null
  const groups = [...head, ...Array<string>(missing).fill('0'), ...tail]
  return groups.every((g) => /^[0-9a-f]{1,4}$/.test(g)) ? groups.map((g) => parseInt(g, 16)) : null
}

function isPublicIpv4(a: number, b: number): boolean {
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  )
}

// A feed address must be https and must not name a loopback, private, link-local or metadata
// address literally (where a name leads is checked by the native side when it connects). React
// Native's URL cannot read a host, so it is taken with a pattern; an address with a backslash, white
// space or a second @ before the path is refused, since HTTP clients disagree on where its host
// starts, and so is a host with an escape or a number that is not a whole plain IPv4 address.
export function isPublicHttpsUrl(raw: string): boolean {
  if (/[\\\s]|@[^/?#]*@/.test(raw)) return false
  const authority = raw.match(/^https:\/\/(?:[^@/\\?#]*@)?(\[[^\]]*\]|[^:/\\?#]*)/i)?.[1]?.toLowerCase() ?? ''
  if (authority.startsWith('[')) {
    const g = ipv6Groups(authority.slice(1, -1))
    if (!g) return false
    // Forms that carry an IPv4 address are judged by it: ::a.b.c.d, ::ffff:a.b.c.d, 64:ff9b::a.b.c.d, 2002:ab:cd::
    const zeros = g.slice(0, 5).every((n) => n === 0)
    if ((zeros && (g[5] === 0 || g[5] === 0xffff)) || (g[0] === 0x64 && g[1] === 0xff9b)) return isPublicIpv4(g[6] >> 8, g[6] & 255)
    if (g[0] === 0x2002) return isPublicIpv4(g[1] >> 8, g[1] & 255)
    // Unique-local, link-local and the older site-local ranges
    return !((g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xff80) === 0xfe80)
  }
  const host = authority.replace(/\.$/, '')
  if (!host || host.includes('%')) return false
  if (host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal') return false
  if (/(?:^|\.)(?:\d+|0x[0-9a-f]*)$/.test(host)) {
    const parts = host.split('.')
    return parts.length === 4 && parts.every((p) => /^(?:0|[1-9]\d{0,2})$/.test(p)) && isPublicIpv4(Number(parts[0]), Number(parts[1]))
  }
  return true
}

// The screens show about two months back and six ahead. A feed keeps what falls in or near that range, up
// to the same number of events as the desktop, so no feed can fill the phone with entries nobody sees.
const FEED_DAYS_BACK = 93
const FEED_DAYS_AHEAD = 366
const MAX_FEED_EVENTS = 2000

export function parseIcsFeed(
  icsText: string,
  feedId: string,
  feedName: string,
  now = Date.now()
): StoredCalendarEventRow[] {
  // Unfold RFC 5545 folded lines
  const unfolded = icsText.replace(/\r?\n[ \t]/g, '')
  const lines = unfolded.split(/\r?\n/)
  const out: StoredCalendarEventRow[] = []
  const from = now - FEED_DAYS_BACK * 86_400_000
  const until = now + FEED_DAYS_AHEAD * 86_400_000

  let inEvent = false
  let uid = ''
  let summary = ''
  let description = ''
  let location = ''
  let startRaw = ''
  let endRaw = ''

  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') {
      inEvent = true
      uid = ''
      summary = ''
      description = ''
      location = ''
      startRaw = ''
      endRaw = ''
      continue
    }
    if (line === 'END:VEVENT') {
      inEvent = false
      const start = parseIcsDate(startRaw)
      if (start && summary && start.ts <= until) {
        const end = parseIcsDate(endRaw) ?? {
          ts: start.ts + (start.allDay ? 86_400_000 : 3600_000),
          allDay: start.allDay
        }
        if (Math.max(end.ts, start.ts) < from) continue
        const meetingUrl = extractMeetingUrl(`${location}\n${description}`)
        out.push({
          id: `ics|${feedId}|${uid || start.ts}`,
          accountId: `feed:${feedId}`,
          calendarId: feedId,
          calendarName: feedName,
          remoteId: uid || String(start.ts),
          title: unescapeIcsText(summary.slice(0, 500)),
          description: unescapeIcsText(description.slice(0, 10_000)),
          location: unescapeIcsText(location.slice(0, 1000)),
          startAt: start.ts,
          endAt: Math.max(end.ts, start.ts + 900_000),
          allDay: start.allDay,
          meetingUrl,
          attendees: [],
          source: 'ics'
        })
        if (out.length >= MAX_FEED_EVENTS) break
      }
      continue
    }
    if (!inEvent) continue
    const sep = line.indexOf(':')
    if (sep < 0) continue
    const key = line.slice(0, sep).split(';')[0].toUpperCase()
    const val = line.slice(sep + 1)
    if (key === 'UID') uid = val.trim()
    else if (key === 'SUMMARY') summary = val
    else if (key === 'DESCRIPTION') description = val
    else if (key === 'LOCATION') location = val
    else if (key === 'DTSTART') startRaw = val
    else if (key === 'DTEND') endRaw = val
  }

  return out
}

const CALENDAR_PAGE_SIZE = 250
const MAX_CALENDAR_PAGES = 10

// Fallback in-memory sync cursor store when kv_settings is unavailable (e.g., partial unit-test mocks).
const memoryCalSyncState = new Map<string, string>()

/** Clears in-memory fallback calendar sync cursors (for unit tests). */
export function resetCalendarSyncStateForTesting(): void {
  memoryCalSyncState.clear()
}

function readCalSyncState<T>(key: string): T | null {
  let raw: string | null = null
  try {
    raw = typeof getKvSetting === 'function' ? getKvSetting(key) : (memoryCalSyncState.get(key) ?? null)
  } catch {
    raw = memoryCalSyncState.get(key) ?? null
  }
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function writeCalSyncState(key: string, value: unknown | null): void {
  const serialized = value === null ? '' : JSON.stringify(value)
  if (value === null) memoryCalSyncState.delete(key)
  else memoryCalSyncState.set(key, serialized)
  try {
    if (typeof setKvSetting === 'function') setKvSetting(key, serialized)
  } catch {
    // Ignore if DB is not open or partially mocked in a unit test
  }
}

function safeInvalidateOAuth(provider: 'gmail' | 'microsoft', accountId: string): void {
  try {
    if (typeof invalidateOAuthAccessToken === 'function') invalidateOAuthAccessToken(provider, accountId)
  } catch {
    // Partial test mock
  }
}

function safeDeleteCalendarEvent(id: string): void {
  try {
    if (typeof deleteCalendarEventById === 'function') deleteCalendarEventById(id)
  } catch {
    // Partial test mock
  }
}

function sha256Hex(text: string): string {
  const bytes = sha256(new TextEncoder().encode(text))
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0')
  return out
}

function anchoredCalendarWindow(now = Date.now()): {
  windowDay: string
  startIso: string
  endIso: string
} {
  const d = new Date(now)
  const y = d.getUTCFullYear()
  const m = d.getUTCMonth()
  const day = d.getUTCDate()
  const windowDay = `${y}-${String(m + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  const startIso = new Date(Date.UTC(y, m, day - 7, 0, 0, 0)).toISOString()
  const endIso = new Date(Date.UTC(y, m, day + 35, 23, 59, 59)).toISOString()
  return { windowDay, startIso, endIso }
}

/**
 * Reads a calendar listing page by page. `complete` is false when there was more than the page limit takes:
 * what is missing from the list may then still exist, so nothing may be removed because of it.
 */
async function readCalendarPages<T, P>(
  firstUrl: string,
  token: string,
  provider: 'gmail' | 'microsoft',
  accountId: string,
  label: string,
  read: (page: P) => { items?: T[]; next?: string; syncToken?: string },
  extraHeaders?: Record<string, string>
): Promise<{ items: T[]; complete: boolean; syncToken?: string }> {
  const items: T[] = []
  let url: string | undefined = firstUrl
  let syncToken: string | undefined
  for (let page = 0; page < MAX_CALENDAR_PAGES && url; page++) {
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, ...(extraHeaders || {}) }
    })
    if (!resp.ok) {
      if (resp.status === 401) safeInvalidateOAuth(provider, accountId)
      const err = new Error(`${label} Calendar sync failed (HTTP ${resp.status})`) as Error & {
        status?: number
      }
      err.status = resp.status
      throw err
    }
    const { items: found, next, syncToken: nextSyncToken } = read((await resp.json()) as P)
    items.push(...(found || []))
    if (nextSyncToken) syncToken = nextSyncToken
    url = next
  }
  return { items, complete: !url, syncToken }
}

interface GoogleCalSyncCursor {
  syncToken?: string
  windowDay?: string
}

async function syncGoogleCalendar(account: StoredAccount): Promise<number> {
  const token = await getValidOAuthAccessToken('gmail', account.id)
  const stateKey = `calSync:google:${account.id}`
  const { windowDay, startIso: timeMin, endIso: timeMax } = anchoredCalendarWindow()
  const saved = readCalSyncState<GoogleCalSyncCursor>(stateKey)
  const canUseIncremental = Boolean(saved?.syncToken && saved.windowDay === windowDay)

  interface GoogleEvent {
    id: string
    status?: string
    summary?: string
    description?: string
    location?: string
    hangoutLink?: string
    start?: { dateTime?: string; date?: string }
    end?: { dateTime?: string; date?: string }
    attendees?: Array<{ displayName?: string; email?: string; responseStatus?: string; organizer?: boolean }>
  }
  interface GoogleEventsPage {
    items?: GoogleEvent[]
    nextPageToken?: string
    nextSyncToken?: string
  }

  const runFetch = (incrementalToken?: string) => {
    // Omit orderBy=startTime: Google Calendar API v3 only returns nextSyncToken when orderBy is not set.
    const baseUrl = incrementalToken
      ? `https://www.googleapis.com/calendar/v3/calendars/primary/events?singleEvents=true&syncToken=${encodeURIComponent(incrementalToken)}&maxResults=${CALENDAR_PAGE_SIZE}`
      : `https://www.googleapis.com/calendar/v3/calendars/primary/events?singleEvents=true&timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}&maxResults=${CALENDAR_PAGE_SIZE}`
    return readCalendarPages<GoogleEvent, GoogleEventsPage>(
      baseUrl,
      token,
      'gmail',
      account.id,
      'Google',
      (page) => ({
        items: page.items,
        next: page.nextPageToken ? `${baseUrl}&pageToken=${encodeURIComponent(page.nextPageToken)}` : undefined,
        syncToken: page.nextSyncToken
      })
    )
  }

  let isIncremental = canUseIncremental
  let result: { items: GoogleEvent[]; complete: boolean; syncToken?: string }
  if (isIncremental) {
    try {
      result = await runFetch(saved!.syncToken)
    } catch (err) {
      const status = (err as { status?: number })?.status
      if (status === 410 || status === 400) {
        // Sync token expired or rejected: clear cursor and fall back cleanly to full sync
        writeCalSyncState(stateKey, null)
        isIncremental = false
        result = await runFetch(undefined)
      } else {
        throw err
      }
    }
  } else {
    result = await runFetch(undefined)
  }

  const rows: StoredCalendarEventRow[] = []
  let removedCount = 0
  for (const item of result.items) {
    if (!item.id) continue
    if (item.status === 'cancelled') {
      if (isIncremental) {
        safeDeleteCalendarEvent(`gcal|${account.id}|${item.id}`)
        removedCount += 1
      }
      continue
    }
    if (!item.start) continue
    const allDay = Boolean(item.start.date && !item.start.dateTime)
    const startAt = item.start.dateTime
      ? Date.parse(item.start.dateTime)
      : Date.parse(`${item.start.date}T00:00:00`)
    const endAt = item.end?.dateTime
      ? Date.parse(item.end.dateTime)
      : item.end?.date
        ? Date.parse(`${item.end.date}T00:00:00`)
        : startAt + 3600_000
    const meetingUrl =
      item.hangoutLink ||
      extractMeetingUrl(`${item.location || ''}\n${item.description || ''}`)

    rows.push({
      id: `gcal|${account.id}|${item.id}`,
      accountId: account.id,
      calendarId: 'primary',
      calendarName: account.name,
      remoteId: item.id,
      title: item.summary || '(No title)',
      description: item.description || '',
      location: item.location || '',
      startAt,
      endAt,
      allDay,
      meetingUrl,
      attendees: (item.attendees || [])
        .filter((a) => Boolean(a.email))
        .map((a) => ({ name: a.displayName, email: a.email!, status: a.responseStatus, organizer: a.organizer })),
      status: item.status === 'tentative' ? 'tentative' : 'confirmed',
      source: 'google'
    })
  }

  if (rows.length > 0) {
    upsertCalendarEvents(rows)
  }
  if (!isIncremental && result.complete) {
    pruneCalendarEvents(
      account.id,
      'google',
      rows.map((r) => r.id)
    )
  }
  if (result.complete && result.syncToken) {
    writeCalSyncState(stateKey, { syncToken: result.syncToken, windowDay })
  }
  return rows.length + removedCount
}

interface MicrosoftSeriesMasterMeta {
  subject?: string
  bodyPreview?: string
  location?: string
  meetingUrl?: string
  attendees?: StoredCalendarEventRow['attendees']
}

interface MicrosoftCalSyncCursor {
  deltaLink?: string
  windowDay?: string
  seriesMasters?: Record<string, MicrosoftSeriesMasterMeta>
}

async function syncMicrosoftCalendar(account: StoredAccount): Promise<number> {
  const token = await getValidOAuthAccessToken('microsoft', account.id)
  const stateKey = `calSync:microsoft:${account.id}`
  const { windowDay, startIso, endIso } = anchoredCalendarWindow()
  const saved = readCalSyncState<MicrosoftCalSyncCursor>(stateKey)
  const canUseIncremental = Boolean(
    saved?.deltaLink &&
      saved.windowDay === windowDay &&
      saved.deltaLink.startsWith('https://graph.microsoft.com/')
  )

  interface GraphEvent {
    id: string
    type?: 'singleInstance' | 'occurrence' | 'exception' | 'seriesMaster' | string
    seriesMasterId?: string
    subject?: string
    bodyPreview?: string
    location?: { displayName?: string }
    start?: { dateTime?: string }
    end?: { dateTime?: string }
    isAllDay?: boolean
    onlineMeeting?: { joinUrl?: string }
    attendees?: Array<{ emailAddress?: { name?: string; address?: string }; status?: { response?: string } }>
    isOrganizer?: boolean
    isCancelled?: boolean
    responseStatus?: { response?: string }
    '@removed'?: { reason?: string }
  }
  interface GraphCalPage {
    value?: GraphEvent[]
    '@odata.nextLink'?: string
    '@odata.deltaLink'?: string
  }

  // Microsoft Graph calendarView/delta rejects $select and $top query params; use Prefer: odata.maxpagesize instead.
  const fullDeltaUrl =
    `https://graph.microsoft.com/v1.0/me/calendarView/delta?startDateTime=${encodeURIComponent(startIso)}&endDateTime=${encodeURIComponent(endIso)}`

  const runFetch = (startUrl: string) =>
    readCalendarPages<GraphEvent, GraphCalPage>(
      startUrl,
      token,
      'microsoft',
      account.id,
      'Microsoft',
      (page) => {
        const next = page['@odata.nextLink']
        if (next && !next.startsWith('https://graph.microsoft.com/')) {
          throw new Error('Refused to send the Microsoft sign-in to an address outside Microsoft Graph')
        }
        const delta = page['@odata.deltaLink']
        if (delta && !delta.startsWith('https://graph.microsoft.com/')) {
          throw new Error('Refused to send the Microsoft sign-in to an address outside Microsoft Graph')
        }
        return { items: page.value, next, syncToken: delta }
      },
      { Prefer: `odata.maxpagesize=${CALENDAR_PAGE_SIZE}` }
    )

  let isIncremental = canUseIncremental
  let result: { items: GraphEvent[]; complete: boolean; syncToken?: string }
  if (isIncremental) {
    try {
      result = await runFetch(saved!.deltaLink!)
    } catch (err) {
      const status = (err as { status?: number })?.status
      if (status === 410 || status === 400 || status === 404) {
        writeCalSyncState(stateKey, null)
        isIncremental = false
        result = await runFetch(fullDeltaUrl)
      } else {
        throw err
      }
    }
  } else {
    result = await runFetch(fullDeltaUrl)
  }

  const seriesMasters: Record<string, MicrosoftSeriesMasterMeta> =
    isIncremental && saved?.seriesMasters ? { ...saved.seriesMasters } : {}

  const own = account.email.trim().toLowerCase()
  const guestsOf = (item: GraphEvent): StoredCalendarEventRow['attendees'] =>
    (item.attendees || [])
      .filter((a) => Boolean(a.emailAddress?.address))
      .map((a) => {
        const email = a.emailAddress!.address!
        // Outlook keeps the person's own answer beside the guest list, not in it
        const answer = email.toLowerCase() === own && !item.isOrganizer ? item.responseStatus?.response : a.status?.response
        return { name: a.emailAddress?.name, email, status: answer === 'tentativelyAccepted' ? 'tentative' : answer }
      })

  // First pass: capture/update seriesMaster templates so occurrences can inherit omitted fields
  for (const item of result.items) {
    if (!item.id || item.type !== 'seriesMaster') continue
    if (item['@removed']) {
      delete seriesMasters[item.id]
      continue
    }
    const loc = item.location?.displayName || ''
    const masterMeetingUrl =
      item.onlineMeeting?.joinUrl || extractMeetingUrl(`${loc}\n${item.bodyPreview || ''}`)
    seriesMasters[item.id] = {
      subject: item.subject,
      bodyPreview: item.bodyPreview,
      location: loc || undefined,
      meetingUrl: masterMeetingUrl || undefined,
      attendees: guestsOf(item)
    }
  }

  const rows: StoredCalendarEventRow[] = []
  let removedCount = 0
  for (const item of result.items) {
    if (!item.id) continue
    if (item.type === 'seriesMaster') continue
    if (item['@removed']) {
      if (isIncremental) {
        safeDeleteCalendarEvent(`mscal|${account.id}|${item.id}`)
        removedCount += 1
      }
      continue
    }
    if (!item.start?.dateTime) continue
    const master = item.seriesMasterId ? seriesMasters[item.seriesMasterId] : undefined
    // An all-day event is written as midnight UTC but means that date here
    const timeOf = (dateTime: string): number =>
      Date.parse(item.isAllDay ? `${dateTime.slice(0, 10)}T00:00:00` : dateTime.endsWith('Z') ? dateTime : `${dateTime}Z`)
    const startAt = timeOf(item.start.dateTime)
    const endAt = item.end?.dateTime ? timeOf(item.end.dateTime) : startAt + 3600_000
    const loc = item.location?.displayName || master?.location || ''
    const description = item.bodyPreview ?? master?.bodyPreview ?? ''
    const meetingUrl =
      item.onlineMeeting?.joinUrl ||
      extractMeetingUrl(`${loc}\n${description}`) ||
      master?.meetingUrl
    const itemAttendees = guestsOf(item)

    rows.push({
      id: `mscal|${account.id}|${item.id}`,
      accountId: account.id,
      calendarId: 'primary',
      calendarName: account.name,
      remoteId: item.id,
      title: item.subject || master?.subject || '(No title)',
      description,
      location: loc,
      startAt,
      endAt,
      allDay: Boolean(item.isAllDay),
      meetingUrl,
      attendees: itemAttendees.length > 0 ? itemAttendees : (master?.attendees || []),
      status: item.isCancelled ? 'cancelled' : 'confirmed',
      source: 'microsoft'
    })
  }

  if (rows.length > 0) {
    upsertCalendarEvents(rows)
  }
  if (!isIncremental && result.complete) {
    pruneCalendarEvents(
      account.id,
      'microsoft',
      rows.map((r) => r.id)
    )
  }
  if (result.complete && result.syncToken) {
    writeCalSyncState(stateKey, {
      deltaLink: result.syncToken,
      windowDay,
      ...(Object.keys(seriesMasters).length > 0 ? { seriesMasters } : {})
    })
  }
  return rows.length + removedCount
}

/** Whether a new event of this account can repeat: an event kept only on this device is stored as one date. */
export function canRepeatEvents(account: Pick<StoredAccount, 'provider'> | undefined): boolean {
  return account?.provider === 'gmail' || account?.provider === 'microsoft' || account?.provider === 'companion'
}

/**
 * Saves a new event where the account keeps its calendar: Google, Microsoft, the paired desktop, or this
 * device for an account without one. Throws when the service refuses. Returns null for a repeating event,
 * whose dates have ids of their own that the next sync brings.
 */
export async function createRemoteOrLocalEvent(opts: {
  account?: StoredAccount
  title: string
  startAt: number
  endAt: number
  allDay: boolean
  location?: string
  description?: string
  recurrence?: string
  showAs?: 'tentative' | 'busy'
}): Promise<StoredCalendarEventRow | null> {
  const { account } = opts
  const location = opts.location || ''
  const description = opts.description || ''
  const repeat = canRepeatEvents(account) ? repeatOf(opts) : null
  const status: StoredCalendarEventRow['status'] = opts.showAs === 'tentative' ? 'tentative' : 'confirmed'
  const row = (id: string, remoteId: string, calendarId: string, source: StoredCalendarEventRow['source']): StoredCalendarEventRow => ({
    id,
    accountId: account?.id ?? 'local',
    calendarId,
    calendarName: account?.name ?? 'Local',
    remoteId,
    title: opts.title,
    description,
    location,
    startAt: opts.startAt,
    endAt: opts.endAt,
    allDay: opts.allDay,
    meetingUrl: extractMeetingUrl(`${location}\n${description}`),
    attendees: [],
    status,
    source
  })

  let created: StoredCalendarEventRow
  if (account?.provider === 'gmail') {
    const token = await getValidOAuthAccessToken('gmail', account.id)
    const at = (ms: number) => ({ dateTime: new Date(ms).toISOString(), ...(repeat && { timeZone: repeat.timeZone }) })
    const googleStatus =
      opts.showAs === 'tentative' ? 'tentative' : opts.showAs === 'busy' ? 'confirmed' : undefined
    const resp = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        summary: opts.title,
        location,
        description,
        start: opts.allDay ? { date: localDateString(opts.startAt) } : at(opts.startAt),
        end: opts.allDay ? { date: allDayEndDate(opts) } : at(opts.endAt),
        ...(googleStatus ? { status: googleStatus } : {}),
        ...(repeat && { recurrence: [`RRULE:FREQ=${repeat.freq}`] })
      })
    })
    if (!resp.ok) throw new Error(`Google did not save the event (error ${resp.status}).`)
    const { id } = (await resp.json()) as { id: string }
    created = row(`gcal|${account.id}|${id}`, id, 'primary', 'google')
  } else if (account?.provider === 'microsoft') {
    const token = await getValidOAuthAccessToken('microsoft', account.id)
    const at = (ms: number) =>
      repeat
        ? { dateTime: clockIn(ms, repeat.timeZone), timeZone: repeat.timeZone }
        : { dateTime: new Date(ms).toISOString(), timeZone: 'UTC' }
    // An all-day event must start and end at midnight, so its dates are sent as written
    const start = opts.allDay ? { dateTime: `${localDateString(opts.startAt)}T00:00:00`, timeZone: 'UTC' } : at(opts.startAt)
    const resp = await fetch('https://graph.microsoft.com/v1.0/me/events', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: opts.title,
        isAllDay: opts.allDay,
        body: { contentType: 'Text', content: description },
        location: { displayName: location },
        start,
        end: opts.allDay ? { dateTime: `${allDayEndDate(opts)}T00:00:00`, timeZone: 'UTC' } : at(opts.endAt),
        ...(opts.showAs ? { showAs: opts.showAs } : {}),
        ...(repeat && { recurrence: graphRecurrence(repeat.freq, start.dateTime.slice(0, 10)) })
      })
    })
    if (!resp.ok) throw new Error(`Microsoft did not save the event (error ${resp.status}).`)
    const { id } = (await resp.json()) as { id: string }
    created = row(`mscal|${account.id}|${id}`, id, 'primary', 'microsoft')
  } else if (account?.provider === 'companion') {
    const { createCompanionCalendarEvent } = await import('./companionClient')
    const answer = await createCompanionCalendarEvent(account, {
      title: opts.title,
      startAt: opts.startAt,
      endAt: opts.endAt,
      allDay: opts.allDay,
      location: opts.location,
      description: opts.description,
      ...(opts.showAs ? { showAs: opts.showAs } : {}),
      ...(repeat && { recurrence: opts.recurrence, timeZone: repeat.timeZone })
    })
    if (!answer.ok) throw new Error(answer.error || 'Your computer could not save the event.')
    if (!answer.id) return null
    created = row(`comp|${account.id}|${answer.id}`, answer.id, 'companion', 'companion')
  } else {
    const id = `local|${account?.id ?? 'local'}|${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    created = row(id, id, 'local', 'local')
  }
  if (repeat) return null
  upsertCalendarEvents([created])
  return created
}

export async function deleteRemoteOrLocalEvent(
  account: StoredAccount | undefined,
  event: CalendarEvent,
  opts?: { allowSeriesDelete?: boolean }
): Promise<void> {
  const isLocalOnly = event.source === 'local' || event.id.startsWith('local|')
  if (!event.readOnly && event.source !== 'ics' && !isLocalOnly && account) {
    if (account.provider === 'companion') {
      const prefix = `comp|${account.id}|`
      const desktopEventId = event.id.startsWith(prefix)
        ? event.id.slice(prefix.length)
        : event.remoteId || event.id
      try {
        const { deleteCompanionCalendarEvent } = await import('./companionClient')
        await deleteCompanionCalendarEvent(account, desktopEventId, opts)
      } catch (err) {
        if ((err as { status?: number })?.status !== 404) {
          throw err
        }
      }
    } else if (account.provider === 'gmail' && event.source === 'google' && event.remoteId) {
      const token = await getValidOAuthAccessToken('gmail', account.id)
      const calId = encodeURIComponent(event.calendarId || 'primary')
      const evId = encodeURIComponent(event.remoteId)
      const resp = await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/${calId}/events/${evId}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` }
        }
      )
      if (!resp.ok && resp.status !== 404 && resp.status !== 410) {
        const body = await resp.text().catch(() => '')
        throw new Error(`Google Calendar delete ${resp.status}: ${body.slice(0, 160)}`)
      }
    } else if (account.provider === 'microsoft' && event.source === 'microsoft' && event.remoteId) {
      const token = await getValidOAuthAccessToken('microsoft', account.id)
      const resp = await fetch(
        `https://graph.microsoft.com/v1.0/me/events/${encodeURIComponent(event.remoteId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` }
        }
      )
      if (!resp.ok && resp.status !== 404 && resp.status !== 410) {
        const body = await resp.text().catch(() => '')
        throw new Error(`Microsoft Calendar delete ${resp.status}: ${body.slice(0, 160)}`)
      }
    }
  }

  deleteCalendarEventById(event.id)
}

export interface CalendarEventEdit {
  title: string
  startAt: number
  endAt: number
  allDay: boolean
  location: string
  description: string
  attendees?: string[]
  sendUpdates?: 'all' | 'none'
  showAs?: 'tentative' | 'busy'
}

/** The local calendar date of a moment, as YYYY-MM-DD (all-day events are whole local days). */
function localDateString(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** The date after an all-day event's last day, never its first day: 24 hours end before midnight when clocks go back. */
function allDayEndDate({ startAt, endAt }: { startAt: number; endAt: number }): string {
  const start = new Date(startAt)
  return localDateString(Math.max(endAt, new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1).getTime()))
}

/**
 * Saves an edit to an event where it lives (the paired desktop, Google, Microsoft, or this device
 * only), then to this device's copy. Throws when the service refuses, leaving the stored event as it was.
 */
export async function updateRemoteOrLocalEvent(
  account: StoredAccount | undefined,
  event: CalendarEvent,
  edit: CalendarEventEdit
): Promise<void> {
  if (event.readOnly || (event.source as string) === 'ics') {
    throw new Error('This calendar is read-only.')
  }
  const isLocalOnly = event.source === 'local' || event.id.startsWith('local|')
  if (!isLocalOnly && account) {
    if (account.provider === 'companion') {
      const prefix = `comp|${account.id}|`
      const desktopEventId = event.id.startsWith(prefix) ? event.id.slice(prefix.length) : event.remoteId || event.id
      const { updateCompanionCalendarEvent } = await import('./companionClient')
      await updateCompanionCalendarEvent(account, desktopEventId, edit)
    } else if (account.provider === 'gmail' && event.source === 'google' && event.remoteId) {
      const token = await getValidOAuthAccessToken('gmail', account.id)
      const calId = encodeURIComponent(event.calendarId || 'primary')
      const evId = encodeURIComponent(event.remoteId)
      const sendUpdatesParam =
        edit.attendees && edit.attendees.length > 0
          ? `?sendUpdates=${edit.sendUpdates === 'none' ? 'none' : 'all'}`
          : ''
      const googleStatus =
        edit.showAs === 'tentative' ? 'tentative' : edit.showAs === 'busy' ? 'confirmed' : undefined
      const resp = await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/${calId}/events/${evId}${sendUpdatesParam}`,
        {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            summary: edit.title,
            location: edit.location,
            description: edit.description,
            ...(googleStatus ? { status: googleStatus } : {}),
            ...(edit.attendees && edit.attendees.length > 0
              ? { attendees: edit.attendees.map((email) => ({ email })) }
              : {}),
            // The unused half of each pair is cleared, so a timed event can become all-day and back
            start: edit.allDay
              ? { date: localDateString(edit.startAt), dateTime: null }
              : { dateTime: new Date(edit.startAt).toISOString(), date: null },
            end: edit.allDay
              ? { date: allDayEndDate(edit), dateTime: null }
              : { dateTime: new Date(edit.endAt).toISOString(), date: null }
          })
        }
      )
      if (!resp.ok) {
        const body = await resp.text().catch(() => '')
        throw new Error(`Google Calendar update ${resp.status}: ${body.slice(0, 160)}`)
      }
    } else if (account.provider === 'microsoft' && event.source === 'microsoft' && event.remoteId) {
      const token = await getValidOAuthAccessToken('microsoft', account.id)
      const resp = await fetch(`https://graph.microsoft.com/v1.0/me/events/${encodeURIComponent(event.remoteId)}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subject: edit.title,
          isAllDay: edit.allDay,
          body: { contentType: 'Text', content: edit.description },
          location: { displayName: edit.location },
          ...(edit.showAs ? { showAs: edit.showAs } : {}),
          ...(edit.attendees && edit.attendees.length > 0
            ? {
                attendees: edit.attendees.map((email) => ({
                  emailAddress: { address: email },
                  type: 'required'
                }))
              }
            : {}),
          // An all-day event must start and end at midnight, so its dates are sent as written
          start: edit.allDay
            ? { dateTime: `${localDateString(edit.startAt)}T00:00:00`, timeZone: 'UTC' }
            : { dateTime: new Date(edit.startAt).toISOString(), timeZone: 'UTC' },
          end: edit.allDay
            ? { dateTime: `${allDayEndDate(edit)}T00:00:00`, timeZone: 'UTC' }
            : { dateTime: new Date(edit.endAt).toISOString(), timeZone: 'UTC' }
        })
      })
      if (!resp.ok) {
        const body = await resp.text().catch(() => '')
        throw new Error(`Microsoft Calendar update ${resp.status}: ${body.slice(0, 160)}`)
      }
    }
  }

  const mergedAttendees =
    edit.attendees && edit.attendees.length > 0
      ? (() => {
          const existingByEmail = new Map(
            (event.attendees || []).map((a) => [a.email.trim().toLowerCase(), a])
          )
          const seen = new Set<string>()
          const out: Array<{ name?: string; email: string; status?: string }> = []
          for (const raw of edit.attendees) {
            const email = raw.trim()
            if (!email) continue
            const key = email.toLowerCase()
            if (seen.has(key)) continue
            seen.add(key)
            const prev = existingByEmail.get(key)
            out.push(prev ? { ...prev, email } : { email, status: 'needsAction' })
          }
          return out
        })()
      : undefined

  const nextStatus =
    edit.showAs === 'tentative' ? 'tentative' : edit.showAs === 'busy' ? 'confirmed' : undefined

  updateCalendarEventFields(event.id, {
    title: edit.title,
    description: edit.description,
    location: edit.location,
    startAt: edit.startAt,
    endAt: edit.endAt,
    allDay: edit.allDay,
    meetingUrl: extractMeetingUrl(`${edit.location}\n${edit.description}`),
    ...(mergedAttendees !== undefined ? { attendees: mergedAttendees } : {}),
    ...(nextStatus !== undefined ? { status: nextStatus } : {})
  })
}

export interface MobileCalendarSyncError {
  targetId: string
  targetName: string
  source: 'google' | 'microsoft' | 'ics'
  error: string
}

export interface MobileCalendarSyncResult {
  synced: number
  errors: MobileCalendarSyncError[]
}

interface IcsFeedSyncCursor {
  url: string
  windowDay?: string
  etag?: string
  lastModified?: string
  bodySha256?: string
}

async function syncIcsFeed(feed: StoredCalendarFeed): Promise<number> {
  if (!isPublicHttpsUrl(feed.url)) {
    throw new Error('Calendar feed URL must be a public https:// address.')
  }
  const stateKey = `calSync:ics:${feed.id}`
  const { windowDay } = anchoredCalendarWindow()
  const savedRaw = readCalSyncState<IcsFeedSyncCursor>(stateKey)
  // Drop validators and body hash when the UTC day rolls over so parseIcsFeed's rolling
  // [-93d, +366d] date window brings newly-in-range events in and prunes expired ones.
  const saved = savedRaw && savedRaw.url === feed.url && savedRaw.windowDay === windowDay ? savedRaw : null
  const conditional =
    saved?.etag || saved?.lastModified
      ? {
          ...(saved.etag ? { ifNoneMatch: saved.etag } : {}),
          ...(saved.lastModified ? { ifModifiedSince: saved.lastModified } : {})
        }
      : undefined

  // React Native's fetch on Android follows redirects itself, so feeds are read with the native
  // GET that never does: redirects are followed here, at most 5, and each address is checked
  // before it is requested. The native side caps the body and the time the whole request takes.
  let resp = conditional
    ? await httpsGetWithoutRedirects(feed.url, MAX_ICS_BYTES, ICS_FETCH_TIMEOUT_MS, false, conditional)
    : await httpsGetWithoutRedirects(feed.url, MAX_ICS_BYTES, ICS_FETCH_TIMEOUT_MS, false)
  // A calendar on the person's own network may send them on within it; one on the internet may not
  // send this device to a server only it can reach
  const publicOnly = resp.privateAddress !== true
  for (let hop = 0; hop < 5 && resp.status >= 300 && resp.status < 400; hop++) {
    if (resp.status === 304) break
    if (!resp.location || !isPublicHttpsUrl(resp.location)) {
      throw new Error('Calendar feed redirected to a refused address.')
    }
    resp = conditional
      ? await httpsGetWithoutRedirects(resp.location, MAX_ICS_BYTES, ICS_FETCH_TIMEOUT_MS, publicOnly, conditional)
      : await httpsGetWithoutRedirects(resp.location, MAX_ICS_BYTES, ICS_FETCH_TIMEOUT_MS, publicOnly)
  }

  // 304 Not Modified within the same UTC day: 0 ICS parsing and 0 event writes, still refresh lastSyncAt
  if (resp.status === 304) {
    if (resp.etag || resp.lastModified) {
      writeCalSyncState(stateKey, {
        url: feed.url,
        windowDay,
        etag: resp.etag || saved?.etag,
        lastModified: resp.lastModified || saved?.lastModified,
        bodySha256: saved?.bodySha256
      })
    }
    upsertCalendarFeed({ ...feed, lastSyncAt: Date.now() })
    return 0
  }

  if (resp.status < 200 || resp.status > 299) {
    throw new Error(`Calendar feed request failed (HTTP ${resp.status})`)
  }
  // An answer that is not a calendar (a sign-in page on hotel Wi-Fi) leaves the stored events alone
  if (!/^\s*BEGIN:VCALENDAR/i.test(resp.body.slice(0, 1024))) {
    throw new Error('Calendar feed did not return a calendar.')
  }

  const bodySha256 = sha256Hex(resp.body)
  if (saved?.bodySha256 && saved.bodySha256 === bodySha256) {
    if (resp.etag || resp.lastModified) {
      writeCalSyncState(stateKey, {
        url: feed.url,
        windowDay,
        etag: resp.etag || saved.etag,
        lastModified: resp.lastModified || saved.lastModified,
        bodySha256
      })
    }
    upsertCalendarFeed({ ...feed, lastSyncAt: Date.now() })
    return 0
  }

  const events = parseIcsFeed(resp.body, feed.id, feed.name)
  upsertCalendarEvents(events)
  if (typeof pruneCalendarEvents === 'function') {
    pruneCalendarEvents(
      `feed:${feed.id}`,
      'ics',
      events.map((e) => e.id)
    )
  }
  upsertCalendarFeed({ ...feed, lastSyncAt: Date.now() })
  writeCalSyncState(stateKey, {
    url: feed.url,
    windowDay,
    ...(resp.etag ? { etag: resp.etag } : {}),
    ...(resp.lastModified ? { lastModified: resp.lastModified } : {}),
    bodySha256
  })
  return events.length
}

export async function syncAllCalendars(): Promise<MobileCalendarSyncResult> {
  const accounts = listAccounts().filter(
    (a) => a.isEnabled && a.calendarEnabled !== false && (a.provider === 'gmail' || a.provider === 'microsoft')
  )
  const feeds = listCalendarFeeds()

  type SyncTarget = {
    targetId: string
    targetName: string
    source: 'google' | 'microsoft' | 'ics'
    run: () => Promise<number>
  }

  const targets: SyncTarget[] = [
    ...accounts.map((acc): SyncTarget => ({
      targetId: acc.id,
      targetName: acc.name || acc.email,
      source: acc.provider === 'microsoft' ? 'microsoft' : 'google',
      run: () => (acc.provider === 'microsoft' ? syncMicrosoftCalendar(acc) : syncGoogleCalendar(acc))
    })),
    ...feeds.map((feed): SyncTarget => ({
      targetId: feed.id,
      targetName: feed.name || feed.url,
      source: 'ics',
      run: () => syncIcsFeed(feed)
    }))
  ]

  const settled = await Promise.allSettled(targets.map((t) => t.run()))
  let total = 0
  const errors: MobileCalendarSyncError[] = []

  for (let i = 0; i < settled.length; i++) {
    const outcome = settled[i]
    if (outcome.status === 'fulfilled') {
      total += outcome.value
    } else {
      const target = targets[i]
      const err = outcome.reason
      errors.push({
        targetId: target.targetId,
        targetName: target.targetName,
        source: target.source,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }

  return { synced: total, errors }
}
