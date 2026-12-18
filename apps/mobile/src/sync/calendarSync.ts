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

// A feed address must be https and must not name a loopback, private, link-local or metadata
// address literally (names that resolve to private addresses are not checked). React Native's URL
// cannot read a host, so it is taken with a pattern; an address with a backslash, white space or a
// second @ before the path is refused, since HTTP clients disagree on where its host starts.
export function isPublicHttpsUrl(raw: string): boolean {
  if (/[\\\s]|@[^/?#]*@/.test(raw)) return false
  const host = raw
    .match(/^https:\/\/(?:[^@/\\?#]*@)?(\[[^\]]*\]|[^:/\\?#]*)/i)?.[1]
    ?.toLowerCase()
    .replace(/^\[|\]$/g, '')
  if (!host) return false
  if (host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal') return false
  // An IPv4-mapped IPv6 address (::ffff:7f00:1) is judged by the IPv4 address it carries
  const mapped = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  const ipv4 = mapped
    ? [mapped[1], mapped[2]].flatMap((group) => [parseInt(group, 16) >> 8, parseInt(group, 16) & 255])
    : /^\d+\.\d+\.\d+\.\d+$/.test(host)
      ? host.split('.').map(Number)
      : null
  if (ipv4) {
    const [a, b] = ipv4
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
  if (host.includes(':')) return !(host === '::' || host === '::1' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host))
  return true
}

export function parseIcsFeed(
  icsText: string,
  feedId: string,
  feedName: string
): StoredCalendarEventRow[] {
  // Unfold RFC 5545 folded lines
  const unfolded = icsText.replace(/\r?\n[ \t]/g, '')
  const lines = unfolded.split(/\r?\n/)
  const out: StoredCalendarEventRow[] = []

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
      if (start && summary) {
        const end = parseIcsDate(endRaw) ?? {
          ts: start.ts + (start.allDay ? 86_400_000 : 3600_000),
          allDay: start.allDay
        }
        const meetingUrl = extractMeetingUrl(`${location}\n${description}`)
        out.push({
          id: `ics|${feedId}|${uid || start.ts}`,
          accountId: `feed:${feedId}`,
          calendarId: feedId,
          calendarName: feedName,
          remoteId: uid || String(start.ts),
          title: unescapeIcsText(summary),
          description: unescapeIcsText(description),
          location: unescapeIcsText(location),
          startAt: start.ts,
          endAt: Math.max(end.ts, start.ts + 900_000),
          allDay: start.allDay,
          meetingUrl,
          attendees: [],
          source: 'ics'
        })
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

async function syncGoogleCalendar(account: StoredAccount): Promise<number> {
  const token = await getValidOAuthAccessToken('gmail', account.id)
  const now = Date.now()
  const timeMin = new Date(now - 7 * 86_400_000).toISOString()
  const timeMax = new Date(now + 35 * 86_400_000).toISOString()

  const url = `https://www.googleapis.com/calendar/v3/calendars/primary/events?singleEvents=true&orderBy=startTime&timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}&maxResults=100`
  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` }
  })
  if (!resp.ok) {
    throw new Error(`Google Calendar sync failed (HTTP ${resp.status})`)
  }
  const data = (await resp.json()) as {
    items?: Array<{
      id: string
      summary?: string
      description?: string
      location?: string
      hangoutLink?: string
      start?: { dateTime?: string; date?: string }
      end?: { dateTime?: string; date?: string }
      attendees?: Array<{ displayName?: string; email?: string }>
    }>
  }

  const rows: StoredCalendarEventRow[] = []
  for (const item of data.items || []) {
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
  if (typeof pruneCalendarEvents === 'function') {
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
  const url = `https://graph.microsoft.com/v1.0/me/calendarView?startDateTime=${encodeURIComponent(startIso)}&endDateTime=${encodeURIComponent(endIso)}&$top=100`

  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` }
  })
  if (!resp.ok) {
    throw new Error(`Microsoft Calendar sync failed (HTTP ${resp.status})`)
  }
  const data = (await resp.json()) as {
    value?: Array<{
      id: string
      subject?: string
      bodyPreview?: string
      location?: { displayName?: string }
      start?: { dateTime?: string }
      end?: { dateTime?: string }
      isAllDay?: boolean
      onlineMeeting?: { joinUrl?: string }
      attendees?: Array<{ emailAddress?: { name?: string; address?: string } }>
    }>
  }

  const rows: StoredCalendarEventRow[] = []
  for (const item of data.value || []) {
    if (!item.id || !item.start?.dateTime) continue
    const startAt = Date.parse(
      item.start.dateTime.endsWith('Z') ? item.start.dateTime : `${item.start.dateTime}Z`
    )
    const endAt = item.end?.dateTime
      ? Date.parse(item.end.dateTime.endsWith('Z') ? item.end.dateTime : `${item.end.dateTime}Z`)
      : startAt + 3600_000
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
  if (typeof pruneCalendarEvents === 'function') {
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
            start: { date: new Date(opts.startAt).toISOString().slice(0, 10) },
            end: { date: new Date(opts.endAt).toISOString().slice(0, 10) }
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
          start: { dateTime: new Date(opts.startAt).toISOString(), timeZone: 'UTC' },
          end: { dateTime: new Date(opts.endAt).toISOString(), timeZone: 'UTC' }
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
            ? { date: localDateString(edit.endAt), dateTime: null }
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
            ? { dateTime: `${localDateString(edit.endAt)}T00:00:00`, timeZone: 'UTC' }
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
      // before it is requested. The native side caps the body and the time spent reading it.
      let resp = await httpsGetWithoutRedirects(feed.url, MAX_ICS_BYTES, ICS_FETCH_TIMEOUT_MS)
      let refusedRedirect = false
      for (let hop = 0; hop < 5 && resp.status >= 300 && resp.status < 400; hop++) {
        if (!resp.location || !isPublicHttpsUrl(resp.location)) {
          refusedRedirect = true
          break
        }
        resp = await httpsGetWithoutRedirects(resp.location, MAX_ICS_BYTES, ICS_FETCH_TIMEOUT_MS)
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
