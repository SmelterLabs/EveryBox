import ICAL from 'ical.js'
import { createDAVClient } from 'tsdav'
import type { GlassmailDB } from '../db/database'
import type { SecretStore } from '../security/secrets'
import type { Account, CalendarEvent, CreateCalendarEventPayload } from '../../shared/types'
import { extractIcsVEventDetails, extractMeetingUrl, normalizeEventDescription } from './calendar-utils'

export { extractMeetingUrl }

const MAX_ICS_BYTES = 5 * 1024 * 1024
const MAX_VEVENTS_PER_INGEST = 2000
const ICS_FETCH_TIMEOUT_MS = 15_000

function isAllowedCalDavUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol === 'https:') return true
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')
    ) {
      return true
    }
  } catch {
    // invalid URL
  }
  return false
}

function isAllowedIcsFeedUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
    const host = parsed.hostname.toLowerCase()
    // Block cloud metadata IP
    if (host === '169.254.169.254' || host === 'metadata.google.internal') return false
    return true
  } catch {
    return false
  }
}

export function ingestIcsText(
  icsText: string,
  account: Account,
  calendarId: string,
  calendarName: string,
  source: 'caldav' | 'ics' | 'local',
  readOnly: boolean,
  db: GlassmailDB
): number {
  if (!icsText || icsText.length > MAX_ICS_BYTES) return 0
  let count = 0
  try {
    const jcal = ICAL.parse(icsText)
    const comp = new ICAL.Component(jcal)
    const vevents = comp.getAllSubcomponents('vevent').slice(0, MAX_VEVENTS_PER_INGEST)
    const windowStart = Date.now() - 180 * 24 * 3600 * 1000
    const windowEnd = Date.now() + 365 * 24 * 3600 * 1000

    // Process master/regular VEVENTs first, then RECURRENCE-ID override VEVENTs so overrides win cleanly.
    const masters: ICAL.Component[] = []
    const overrides: ICAL.Component[] = []
    for (const vevent of vevents) {
      if (vevent.getFirstProperty('recurrence-id')) overrides.push(vevent)
      else masters.push(vevent)
    }

    for (const vevent of [...masters, ...overrides]) {
      const details = extractIcsVEventDetails(vevent)
      if (!details) continue
      const ev = new ICAL.Event(vevent)

      if (details.isRecurring && details.recurrenceIdMs === undefined) {
        const durationMs = Math.max(details.endAt - details.startAt, 15 * 60_000)
        const iter = ev.iterator()
        let next = iter.next()
        let guard = 0
        while (next && guard < 250) {
          guard += 1
          const occStart = next.toJSDate().getTime()
          if (occStart > windowEnd) break
          if (occStart >= windowStart) {
            db.upsertCalendarEvent({
              id: `${account.id}|${source}|${calendarId}|${details.uid}|${occStart}`,
              accountId: account.id,
              calendarId,
              calendarName,
              remoteId: details.uid,
              title: details.title,
              description: details.description,
              descriptionHtml: details.descriptionHtml,
              location: details.location,
              meetingUrl: details.meetingUrl,
              htmlLink: details.htmlLink,
              organizer: details.organizer,
              startAt: occStart,
              endAt: occStart + durationMs,
              allDay: details.allDay,
              attendees: details.attendees,
              attachments: details.attachments,
              status: details.status,
              source,
              readOnly
            })
            count += 1
          }
          next = iter.next()
        }
      } else {
        const idSuffix =
          details.recurrenceIdMs !== undefined ? `|${details.recurrenceIdMs}` : ''
        db.upsertCalendarEvent({
          id: `${account.id}|${source}|${calendarId}|${details.uid}${idSuffix}`,
          accountId: account.id,
          calendarId,
          calendarName,
          remoteId: details.uid,
          title: details.title,
          description: details.description,
          descriptionHtml: details.descriptionHtml,
          location: details.location,
          meetingUrl: details.meetingUrl,
          htmlLink: details.htmlLink,
          organizer: details.organizer,
          startAt: details.startAt,
          endAt: details.endAt,
          allDay: details.allDay,
          attendees: details.attendees,
          attachments: details.attachments,
          status: details.status,
          source,
          readOnly
        })
        count += 1
      }
    }
  } catch {
    // Ignore malformed ICS entries
  }
  return count
}

function escapeIcsText(val: string): string {
  return val
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n')
}

function sanitizeIcsSingleLine(val: string): string {
  return val.replace(/[\r\n\u0000-\u001F\u007F]/g, '').trim()
}

function sanitizeIcsUrl(raw: string): string | null {
  const cleaned = sanitizeIcsSingleLine(raw)
  try {
    const parsed = new URL(cleaned)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString()
    }
  } catch {
    // invalid URL
  }
  return null
}

function quoteIcsParamValue(val: string): string {
  const cleaned = sanitizeIcsSingleLine(val).replace(/"/g, '')
  return `"${cleaned}"`
}

const VALID_ICS_STATUS = new Set(['CONFIRMED', 'TENTATIVE', 'CANCELLED'])

export function exportEventsToIcs(events: CalendarEvent[]): string {
  const fmtUtc = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
  const fmtDate = (ms: number) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '')
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//EveryBox//Calendar Export//EN',
    'CALSCALE:GREGORIAN'
  ]

  for (const ev of events) {
    lines.push('BEGIN:VEVENT')
    lines.push(`UID:${sanitizeIcsSingleLine(ev.remoteId || ev.id)}`)
    lines.push(`DTSTAMP:${fmtUtc(Date.now())}`)
    if (ev.allDay) {
      lines.push(`DTSTART;VALUE=DATE:${fmtDate(ev.startAt)}`)
      lines.push(`DTEND;VALUE=DATE:${fmtDate(Math.max(ev.endAt, ev.startAt + 86400_000))}`)
    } else {
      lines.push(`DTSTART:${fmtUtc(ev.startAt)}`)
      lines.push(`DTEND:${fmtUtc(ev.endAt)}`)
    }
    lines.push(`SUMMARY:${escapeIcsText(ev.title || '(No title)')}`)
    if (ev.location) lines.push(`LOCATION:${escapeIcsText(ev.location)}`)
    if (ev.description) lines.push(`DESCRIPTION:${escapeIcsText(ev.description)}`)
    const safeUrl = sanitizeIcsUrl(ev.meetingUrl || ev.htmlLink || '')
    if (safeUrl) lines.push(`URL:${safeUrl}`)
    if (ev.organizer?.email) {
      const safeEmail = sanitizeIcsSingleLine(ev.organizer.email)
      if (safeEmail) {
        const cn = ev.organizer.name ? `;CN=${quoteIcsParamValue(ev.organizer.name)}` : ''
        lines.push(`ORGANIZER${cn}:mailto:${safeEmail}`)
      }
    }
    const upperStatus = (ev.status || '').toUpperCase()
    if (VALID_ICS_STATUS.has(upperStatus)) lines.push(`STATUS:${upperStatus}`)
    lines.push('END:VEVENT')
  }

  lines.push('END:VCALENDAR')
  return lines.join('\r\n') + '\r\n'
}

export async function syncImapAccountCalendars(
  account: Account,
  secrets: SecretStore,
  db: GlassmailDB
): Promise<{ synced: number }> {
  let synced = 0

  // 1. Optional Two-Way CalDAV (require HTTPS unless loopback)
  if (account.caldavUrl && isAllowedCalDavUrl(account.caldavUrl)) {
    const password = secrets.get(`caldav_pass:${account.id}`) || secrets.get(`imap_pass:${account.id}`)
    if (password) {
      const client = await createDAVClient({
        serverUrl: account.caldavUrl,
        credentials: {
          username: account.caldavUsername || account.email,
          password
        },
        authMethod: 'Basic',
        defaultAccountType: 'caldav'
      })
      const calendars = await client.fetchCalendars()
      const timeRange = {
        start: new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString(),
        end: new Date(Date.now() + 90 * 24 * 3600 * 1000).toISOString()
      }
      for (const cal of calendars) {
        if (!cal.url) continue
        const objects = await client.fetchCalendarObjects({ calendar: cal, timeRange })
        for (const obj of objects) {
          if (typeof obj.data === 'string') {
            synced += ingestIcsText(
              obj.data,
              account,
              cal.url,
              String(cal.displayName || 'CalDAV'),
              'caldav',
              false,
              db
            )
          }
        }
      }
    }
  }

  // 2. Optional Read-Only ICS Feed URL (timeout + size cap)
  if (account.icsFeedUrl && isAllowedIcsFeedUrl(account.icsFeedUrl)) {
    const res = await fetch(account.icsFeedUrl, { signal: AbortSignal.timeout(ICS_FETCH_TIMEOUT_MS) })
    if (res.ok) {
      const contentLen = Number(res.headers.get('content-length') || '0')
      if (!contentLen || contentLen <= MAX_ICS_BYTES) {
        const text = await res.text()
        if (text.length <= MAX_ICS_BYTES) {
          synced += ingestIcsText(text, account, 'ics-feed', `${account.name} Feed`, 'ics', true, db)
        }
      }
    }
  }

  return { synced }
}

export async function createCalDavEvent(
  account: Account,
  secrets: SecretStore,
  payload: CreateCalendarEventPayload,
  db: GlassmailDB
): Promise<{ ok: boolean; id?: string }> {
  if (!account.caldavUrl || !isAllowedCalDavUrl(account.caldavUrl)) return { ok: false }
  const password = secrets.get(`caldav_pass:${account.id}`) || secrets.get(`imap_pass:${account.id}`)
  if (!password) return { ok: false }

  const client = await createDAVClient({
    serverUrl: account.caldavUrl,
    credentials: {
      username: account.caldavUsername || account.email,
      password
    },
    authMethod: 'Basic',
    defaultAccountType: 'caldav'
  })

  const calendars = await client.fetchCalendars()
  const target = calendars.find((c) => c.url === payload.calendarId) || calendars[0]
  if (!target?.url) return { ok: false }

  const uid = `everybox-${Date.now()}@local`
  const fmt = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
  const iCalString = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//EveryBox//Calendar//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${fmt(Date.now())}`,
    `DTSTART:${fmt(payload.startAt)}`,
    `DTEND:${fmt(payload.endAt)}`,
    `SUMMARY:${escapeIcsText(payload.title)}`,
    ...(payload.location ? [`LOCATION:${escapeIcsText(payload.location)}`] : []),
    ...(payload.description ? [`DESCRIPTION:${escapeIcsText(payload.description)}`] : []),
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n')

  await client.createCalendarObject({
    calendar: target,
    filename: `${uid}.ics`,
    iCalString
  })

  const id = `${account.id}|caldav|${target.url}|${uid}`
  const { description, descriptionHtml } = normalizeEventDescription(payload.description || '')
  const meetingUrl = extractMeetingUrl(`${payload.location || ''}\n${description}`, descriptionHtml)
  db.upsertCalendarEvent({
    id,
    accountId: account.id,
    calendarId: target.url,
    calendarName: String(target.displayName || 'CalDAV'),
    remoteId: uid,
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
    source: 'caldav',
    readOnly: false
  })
  return { ok: true, id }
}
