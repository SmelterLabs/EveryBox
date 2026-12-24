import { extractMeetingUrl, type CalendarEvent } from '@everybox/shared'
import {
  deleteCalendarEventById,
  listAccounts,
  listCalendarFeeds,
  pruneCalendarEvents,
  updateCalendarEventFields,
  upsertCalendarEvents,
  upsertCalendarFeed,
  type StoredAccount,
  type StoredCalendarEventRow
} from '../db/mobileDatabase'
import { getValidOAuthAccessToken } from './oauthClients'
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

/**
 * Reads a calendar listing page by page. `complete` is false when there was more than the page limit takes:
 * what is missing from the list may then still exist, so nothing may be removed because of it.
 */
async function readCalendarPages<T, P>(
  firstUrl: string,
  token: string,
  label: string,
  read: (page: P) => { items?: T[]; next?: string }
): Promise<{ items: T[]; complete: boolean }> {
  const items: T[] = []
  let url: string | undefined = firstUrl
  for (let page = 0; page < MAX_CALENDAR_PAGES && url; page++) {
    const resp = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
    if (!resp.ok) throw new Error(`${label} Calendar sync failed (HTTP ${resp.status})`)
    const { items: found, next } = read((await resp.json()) as P)
    items.push(...(found || []))
    url = next
  }
  return { items, complete: !url }
}

async function syncGoogleCalendar(account: StoredAccount): Promise<number> {
  const token = await getValidOAuthAccessToken('gmail', account.id)
  const now = Date.now()
  const timeMin = new Date(now - 7 * 86_400_000).toISOString()
  const timeMax = new Date(now + 35 * 86_400_000).toISOString()

  const url = `https://www.googleapis.com/calendar/v3/calendars/primary/events?singleEvents=true&orderBy=startTime&timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}&maxResults=${CALENDAR_PAGE_SIZE}`
  interface GoogleEvent {
    id: string
    summary?: string
    description?: string
    location?: string
    hangoutLink?: string
    start?: { dateTime?: string; date?: string }
    end?: { dateTime?: string; date?: string }
    attendees?: Array<{ displayName?: string; email?: string }>
  }
  const { items, complete } = await readCalendarPages<GoogleEvent, { items?: GoogleEvent[]; nextPageToken?: string }>(
    url,
    token,
    'Google',
    (page) => ({
      items: page.items,
      next: page.nextPageToken ? `${url}&pageToken=${encodeURIComponent(page.nextPageToken)}` : undefined
    })
  )

  const rows: StoredCalendarEventRow[] = []
  for (const item of items) {
    if (!item.id || !item.start) continue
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
        .map((a) => ({ name: a.displayName, email: a.email! })),
      source: 'google'
    })
  }

  upsertCalendarEvents(rows)
  if (complete) {
    pruneCalendarEvents(
      account.id,
      'google',
      rows.map((r) => r.id)
    )
  }
  return rows.length
}

async function syncMicrosoftCalendar(account: StoredAccount): Promise<number> {
  const token = await getValidOAuthAccessToken('microsoft', account.id)
  const now = Date.now()
  const startIso = new Date(now - 7 * 86_400_000).toISOString()
  const endIso = new Date(now + 35 * 86_400_000).toISOString()
  const url = `https://graph.microsoft.com/v1.0/me/calendarView?startDateTime=${encodeURIComponent(startIso)}&endDateTime=${encodeURIComponent(endIso)}&$top=${CALENDAR_PAGE_SIZE}`
  interface GraphEvent {
    id: string
    subject?: string
    bodyPreview?: string
    location?: { displayName?: string }
    start?: { dateTime?: string }
    end?: { dateTime?: string }
    isAllDay?: boolean
    onlineMeeting?: { joinUrl?: string }
    attendees?: Array<{ emailAddress?: { name?: string; address?: string } }>
  }
  const { items, complete } = await readCalendarPages<GraphEvent, { value?: GraphEvent[]; '@odata.nextLink'?: string }>(
    url,
    token,
    'Microsoft',
    (page) => {
      const next = page['@odata.nextLink']
      if (next && !next.startsWith('https://graph.microsoft.com/')) {
        throw new Error('Refused to send the Microsoft sign-in to an address outside Microsoft Graph')
      }
      return { items: page.value, next }
    }
  )

  const rows: StoredCalendarEventRow[] = []
  for (const item of items) {
    if (!item.id || !item.start?.dateTime) continue
    // An all-day event is written as midnight UTC but means that date here
    const timeOf = (dateTime: string): number =>
      Date.parse(item.isAllDay ? `${dateTime.slice(0, 10)}T00:00:00` : dateTime.endsWith('Z') ? dateTime : `${dateTime}Z`)
    const startAt = timeOf(item.start.dateTime)
    const endAt = item.end?.dateTime ? timeOf(item.end.dateTime) : startAt + 3600_000
    const loc = item.location?.displayName || ''
    const meetingUrl =
      item.onlineMeeting?.joinUrl ||
      extractMeetingUrl(`${loc}\n${item.bodyPreview || ''}`)

    rows.push({
      id: `mscal|${account.id}|${item.id}`,
      accountId: account.id,
      calendarId: 'primary',
      calendarName: account.name,
      remoteId: item.id,
      title: item.subject || '(No title)',
      description: item.bodyPreview || '',
      location: loc,
      startAt,
      endAt,
      allDay: Boolean(item.isAllDay),
      meetingUrl,
      attendees: (item.attendees || [])
        .filter((a) => Boolean(a.emailAddress?.address))
        .map((a) => ({ name: a.emailAddress?.name, email: a.emailAddress!.address! })),
      source: 'microsoft'
    })
  }

  upsertCalendarEvents(rows)
  if (complete) {
    pruneCalendarEvents(
      account.id,
      'microsoft',
      rows.map((r) => r.id)
    )
  }
  return rows.length
}

export async function createRemoteOrLocalEvent(opts: {
  account?: StoredAccount
  title: string
  startAt: number
  endAt: number
  allDay: boolean
  location?: string
  description?: string
}): Promise<StoredCalendarEventRow> {
  const meetingUrl = extractMeetingUrl(`${opts.location || ''}\n${opts.description || ''}`)
  const accountId = opts.account?.id ?? 'local'
  const calendarName = opts.account?.name ?? 'Local'

  // Push to Google Calendar if Gmail OAuth account
  if (opts.account?.provider === 'gmail') {
    try {
      const token = await getValidOAuthAccessToken('gmail', opts.account.id)
      const body = opts.allDay
        ? {
            summary: opts.title,
            location: opts.location || '',
            description: opts.description || '',
            start: { date: localDateString(opts.startAt) },
            end: { date: allDayEndDate(opts) }
          }
        : {
            summary: opts.title,
            location: opts.location || '',
            description: opts.description || '',
            start: { dateTime: new Date(opts.startAt).toISOString() },
            end: { dateTime: new Date(opts.endAt).toISOString() }
          }
      const resp = await fetch(
        'https://www.googleapis.com/calendar/v3/calendars/primary/events',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(body)
        }
      )
      if (resp.ok) {
        const created = (await resp.json()) as { id: string }
        const row: StoredCalendarEventRow = {
          id: `gcal|${opts.account.id}|${created.id}`,
          accountId: opts.account.id,
          calendarId: 'primary',
          calendarName,
          remoteId: created.id,
          title: opts.title,
          description: opts.description || '',
          location: opts.location || '',
          startAt: opts.startAt,
          endAt: opts.endAt,
          allDay: opts.allDay,
          meetingUrl,
          attendees: [],
          source: 'google'
        }
        upsertCalendarEvents([row])
        return row
      }
    } catch {
      // Fall through to local SQLite save
    }
  }

  // Push to Microsoft Graph Calendar if Microsoft OAuth account
  if (opts.account?.provider === 'microsoft') {
    try {
      const token = await getValidOAuthAccessToken('microsoft', opts.account.id)
      const resp = await fetch('https://graph.microsoft.com/v1.0/me/events', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          subject: opts.title,
          isAllDay: opts.allDay,
          body: { contentType: 'Text', content: opts.description || '' },
          location: { displayName: opts.location || '' },
          // An all-day event must start and end at midnight, so its dates are sent as written
          start: {
            dateTime: opts.allDay ? `${localDateString(opts.startAt)}T00:00:00` : new Date(opts.startAt).toISOString(),
            timeZone: 'UTC'
          },
          end: {
            dateTime: opts.allDay ? `${allDayEndDate(opts)}T00:00:00` : new Date(opts.endAt).toISOString(),
            timeZone: 'UTC'
          }
        })
      })
      if (resp.ok) {
        const created = (await resp.json()) as { id: string }
        const row: StoredCalendarEventRow = {
          id: `mscal|${opts.account.id}|${created.id}`,
          accountId: opts.account.id,
          calendarId: 'primary',
          calendarName,
          remoteId: created.id,
          title: opts.title,
          description: opts.description || '',
          location: opts.location || '',
          startAt: opts.startAt,
          endAt: opts.endAt,
          allDay: opts.allDay,
          meetingUrl,
          attendees: [],
          source: 'microsoft'
        }
        upsertCalendarEvents([row])
        return row
      }
    } catch {
      // Fall through to local SQLite save
    }
  }

  // Push to Desktop Companion if Companion account
  if (opts.account?.provider === 'companion') {
    try {
      const { createCompanionCalendarEvent } = await import('./companionClient')
      const created = await createCompanionCalendarEvent(opts.account, {
        title: opts.title,
        startAt: opts.startAt,
        endAt: opts.endAt,
        allDay: opts.allDay,
        location: opts.location,
        description: opts.description
      })
      if (created.ok && created.id) {
        const row: StoredCalendarEventRow = {
          id: `comp|${opts.account.id}|${created.id}`,
          accountId: opts.account.id,
          calendarId: 'companion',
          calendarName,
          remoteId: created.id,
          title: opts.title,
          description: opts.description || '',
          location: opts.location || '',
          startAt: opts.startAt,
          endAt: opts.endAt,
          allDay: opts.allDay,
          meetingUrl,
          attendees: [],
          source: 'companion' as StoredCalendarEventRow['source']
        }
        upsertCalendarEvents([row])
        return row
      }
    } catch {
      // Fall through to local SQLite save
    }
  }

  // Local SQLite calendar event (default for IMAP / offline)
  const localId = `local|${accountId}|${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  const row: StoredCalendarEventRow = {
    id: localId,
    accountId,
    calendarId: 'local',
    calendarName,
    remoteId: localId,
    title: opts.title,
    description: opts.description || '',
    location: opts.location || '',
    startAt: opts.startAt,
    endAt: opts.endAt,
    allDay: opts.allDay,
    meetingUrl,
    attendees: [],
    source: 'local'
  }
  upsertCalendarEvents([row])
  return row
}

export async function deleteRemoteOrLocalEvent(
  account: StoredAccount | undefined,
  event: CalendarEvent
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
        await deleteCompanionCalendarEvent(account, desktopEventId)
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
      const resp = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${calId}/events/${evId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          summary: edit.title,
          location: edit.location,
          description: edit.description,
          // The unused half of each pair is cleared, so a timed event can become all-day and back
          start: edit.allDay
            ? { date: localDateString(edit.startAt), dateTime: null }
            : { dateTime: new Date(edit.startAt).toISOString(), date: null },
          end: edit.allDay
            ? { date: allDayEndDate(edit), dateTime: null }
            : { dateTime: new Date(edit.endAt).toISOString(), date: null }
        })
      })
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

  updateCalendarEventFields(event.id, {
    ...edit,
    meetingUrl: extractMeetingUrl(`${edit.location}\n${edit.description}`)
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

export async function syncAllCalendars(): Promise<MobileCalendarSyncResult> {
  const accounts = listAccounts().filter((a) => a.isEnabled && a.calendarEnabled !== false)
  let total = 0
  const errors: MobileCalendarSyncError[] = []

  for (const acc of accounts) {
    try {
      if (acc.provider === 'gmail') {
        total += await syncGoogleCalendar(acc)
      } else if (acc.provider === 'microsoft') {
        total += await syncMicrosoftCalendar(acc)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      errors.push({
        targetId: acc.id,
        targetName: acc.name || acc.email,
        source: acc.provider === 'microsoft' ? 'microsoft' : 'google',
        error: msg
      })
    }
  }

  const feeds = listCalendarFeeds()
  for (const feed of feeds) {
    const feedName = feed.name || feed.url
    if (!isPublicHttpsUrl(feed.url)) {
      errors.push({
        targetId: feed.id,
        targetName: feedName,
        source: 'ics',
        error: 'Calendar feed URL must be a public https:// address.'
      })
      continue
    }
    try {
      // React Native's fetch on Android follows redirects itself, so feeds are read with the native
      // GET that never does: redirects are followed here, at most 5, and each address is checked
      // before it is requested. The native side caps the body and the time the whole request takes.
      let resp = await httpsGetWithoutRedirects(feed.url, MAX_ICS_BYTES, ICS_FETCH_TIMEOUT_MS, false)
      // A calendar on the person's own network may send them on within it; one on the internet may not
      // send this device to a server only it can reach
      const publicOnly = resp.privateAddress !== true
      let refusedRedirect = false
      for (let hop = 0; hop < 5 && resp.status >= 300 && resp.status < 400; hop++) {
        if (!resp.location || !isPublicHttpsUrl(resp.location)) {
          refusedRedirect = true
          break
        }
        resp = await httpsGetWithoutRedirects(resp.location, MAX_ICS_BYTES, ICS_FETCH_TIMEOUT_MS, publicOnly)
      }
      if (refusedRedirect) {
        errors.push({
          targetId: feed.id,
          targetName: feedName,
          source: 'ics',
          error: 'Calendar feed redirected to a refused address.'
        })
        continue
      }
      if (resp.status < 200 || resp.status > 299) {
        errors.push({
          targetId: feed.id,
          targetName: feedName,
          source: 'ics',
          error: `Calendar feed request failed (HTTP ${resp.status})`
        })
        continue
      }
      // An answer that is not a calendar (a sign-in page on hotel Wi-Fi) leaves the stored events alone
      if (!/^\s*BEGIN:VCALENDAR/i.test(resp.body.slice(0, 1024))) {
        errors.push({
          targetId: feed.id,
          targetName: feedName,
          source: 'ics',
          error: 'Calendar feed did not return a calendar.'
        })
        continue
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
      total += events.length
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      errors.push({
        targetId: feed.id,
        targetName: feedName,
        source: 'ics',
        error: msg
      })
    }
  }

  return { synced: total, errors }
}
