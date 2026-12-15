import type ICAL from 'ical.js'
import type { createDAVClient as CreateDAVClientFn } from 'tsdav'
import { getIcal } from './ical-loader'

let cachedCreateDAVClient: typeof CreateDAVClientFn | null = null
async function getCreateDAVClient(): Promise<typeof CreateDAVClientFn> {
  if (!cachedCreateDAVClient) {
    const mod = await import('tsdav')
    cachedCreateDAVClient = mod.createDAVClient
  }
  return cachedCreateDAVClient
}
import type { GlassmailDB } from '../db/database'
import type { SecretStore } from '../security/secrets'
import type {
  Account,
  CalendarEvent,
  CreateCalendarEventPayload,
  UpdateCalendarEventPayload
} from '../../shared/types'
import { extractIcsVEventDetails, extractMeetingUrl, normalizeEventDescription } from './calendar-utils'

export { extractMeetingUrl }

const MAX_ICS_BYTES = 5 * 1024 * 1024
const MAX_VEVENTS_PER_INGEST = 2000
const MAX_OCCURRENCES_PER_INGEST = 5000
// Text written to the database by one ingest (rows times their text), on top of the row cap
const MAX_STORED_CHARS_PER_INGEST = 32 * 1024 * 1024
// Steps ical.js may take looking for the occurrences of one repeating event
const MAX_RECUR_STEPS_PER_EVENT = 20_000
// Some rules make each step slow, so the same search is also bounded by the clock
const MAX_RECUR_MS_PER_EVENT = 250
const MAX_RECUR_MS_PER_INGEST = 1500
const MAX_EXPORT_EVENTS = 20_000
const MAX_EXPORT_CHARS = 32 * 1024 * 1024
const ICS_FETCH_TIMEOUT_MS = 15_000
const MAX_REDIRECTS = 5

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

// Follows redirects by hand so the first address and every redirect target pass `allowed`
// before anything is sent to them. A caller that asks for `redirect: 'manual'` gets the 3xx back.
async function fetchChecked(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  allowed: (url: URL) => boolean
): Promise<Response> {
  let url = new URL(input instanceof Request ? input.url : input)
  for (let hop = 0; ; hop += 1) {
    if (!allowed(url)) throw new Error(`Calendar request to ${url.origin} refused`)
    const res = await fetch(url.href, { ...init, redirect: 'manual' })
    const location = res.headers.get('location')
    if (init?.redirect === 'manual' || res.status < 300 || res.status > 399 || !location) return res
    if (hop === MAX_REDIRECTS) throw new Error('Calendar server redirected too many times')
    url = new URL(location, url)
  }
}

// Only hosts in the configured server's domain are ever contacted, over the configured scheme
// (providers send clients on to per-user hosts such as p12-caldav.example.com), so discovery and
// collection URLs the server hands back cannot point the credentials anywhere else
async function openCalDavClient(account: Account, secrets: SecretStore) {
  if (!account.caldavUrl || !isAllowedCalDavUrl(account.caldavUrl)) return null
  const server = new URL(account.caldavUrl.trim())
  // The mail password is reused only for a calendar server in the mail server's domain. This
  // compares the last two host labels, so sites under one public suffix (co.uk) count as one domain.
  const domainOf = (host: string) =>
    /^[\d.]+$|:/.test(host) ? host.toLowerCase() : host.toLowerCase().split('.').slice(-2).join('.')
  const password =
    secrets.get(`caldav_pass:${account.id}`) ||
    (account.imapHost && domainOf(account.imapHost) === domainOf(server.hostname)
      ? secrets.get(`imap_pass:${account.id}`)
      : null)
  if (!password) return null
  const createDAVClient = await getCreateDAVClient()
  return createDAVClient({
    serverUrl: server.href,
    credentials: { username: account.caldavUsername || account.email, password },
    authMethod: 'Basic',
    defaultAccountType: 'caldav',
    fetch: (input, init) =>
      fetchChecked(
        input,
        init,
        (url) => url.protocol === server.protocol && domainOf(url.hostname) === domainOf(server.hostname)
      )
  })
}

// ical.js looks for the next occurrence in loops that end only when a date matches the rule, so a
// rule that can never match (February 30) or matches very rarely spins inside a single call: the
// search loop of iterator.next() calls check_contracting_rules on every pass, and the yearly
// set-up loop calls expand_year_days for every year it tries. Both spend from one budget of steps
// and time; when it is gone they throw, and ingestIcsText skips that event.
let recurStepsLeft = Infinity
let recurDeadline = Infinity
const spendRecurStep = (): void => {
  recurStepsLeft -= 1
  if (recurStepsLeft < 0 || Date.now() > recurDeadline) throw new Error('This repeat rule takes too long to expand')
}
let recurBudgetPatched = false
function ensureRecurBudgetPatched(ical: typeof ICAL): void {
  if (recurBudgetPatched) return
  recurBudgetPatched = true
  const checkContractingRules = ical.RecurIterator.prototype.check_contracting_rules
  ical.RecurIterator.prototype.check_contracting_rules = function (this: ICAL.RecurIterator) {
    spendRecurStep()
    return checkContractingRules.call(this)
  }
  const expandYearDays = ical.RecurIterator.prototype.expand_year_days
  ical.RecurIterator.prototype.expand_year_days = function (this: ICAL.RecurIterator, year: number) {
    spendRecurStep()
    return expandYearDays.call(this, year)
  }
}

export function ingestIcsText(
  icsText: string,
  account: Account,
  calendarId: string,
  calendarName: string,
  source: 'caldav' | 'ics' | 'local',
  readOnly: boolean,
  db: GlassmailDB,
  caldavMeta?: { objectUrl?: string; etag?: string }
): number {
  if (!icsText || icsText.length > MAX_ICS_BYTES) return 0
  let count = 0
  let storedChars = 0
  const ingestDeadline = Date.now() + MAX_RECUR_MS_PER_INGEST
  try {
    const ical = getIcal()
    ensureRecurBudgetPatched(ical)
    const jcal = ical.parse(icsText)
    const comp = new ical.Component(jcal)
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
      if (count >= MAX_OCCURRENCES_PER_INGEST || storedChars > MAX_STORED_CHARS_PER_INGEST) break
      // An event ical.js cannot read, or whose repeat rule takes too long, is skipped (occurrences
      // already found are kept); the rest of the calendar is still stored
      try {
        const details = extractIcsVEventDetails(vevent)
        if (!details) continue
        const ev = new ical.Event(vevent)
        // Every row of this event carries the same text, so its size is counted once per row
        const rowChars =
          details.title.length +
          details.description.length +
          (details.descriptionHtml?.length ?? 0) +
          details.location.length +
          JSON.stringify(details.attendees).length +
          JSON.stringify(details.attachments).length

        if (details.isRecurring && details.recurrenceIdMs === undefined) {
          const durationMs = Math.max(details.endAt - details.startAt, 15 * 60_000)
          recurStepsLeft = MAX_RECUR_STEPS_PER_EVENT
          recurDeadline = Math.min(Date.now() + MAX_RECUR_MS_PER_EVENT, ingestDeadline)
          const iter = ev.iterator()
          let next = iter.next()
          let guard = 0
          while (
            next &&
            guard < 250 &&
            count < MAX_OCCURRENCES_PER_INGEST &&
            storedChars <= MAX_STORED_CHARS_PER_INGEST
          ) {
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
                readOnly,
                caldavObjectUrl: caldavMeta?.objectUrl,
                caldavEtag: caldavMeta?.etag
              })
              count += 1
              storedChars += rowChars
            }
            next = iter.next()
          }
          recurStepsLeft = Infinity
          recurDeadline = Infinity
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
            readOnly,
            caldavObjectUrl: caldavMeta?.objectUrl,
            caldavEtag: caldavMeta?.etag
          })
          count += 1
          storedChars += rowChars
        }
      } catch {
        recurStepsLeft = Infinity
        recurDeadline = Infinity
      }
    }
  } catch {
    // Ignore a calendar that does not parse at all
  }
  recurStepsLeft = Infinity
  recurDeadline = Infinity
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

// Writes at most MAX_EXPORT_EVENTS events and about MAX_EXPORT_CHARS of text; count is how many went in
export function exportEventsToIcs(events: CalendarEvent[]): { ics: string; count: number } {
  const fmtUtc = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
  const fmtDate = (ms: number) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '')
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//EveryBox//Calendar Export//EN',
    'CALSCALE:GREGORIAN'
  ]

  let chars = 0
  let count = 0
  for (const ev of events) {
    if (count >= MAX_EXPORT_EVENTS || chars > MAX_EXPORT_CHARS) break
    const first = lines.length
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
    for (let i = first; i < lines.length; i += 1) chars += lines[i].length + 2
    count += 1
  }

  lines.push('END:VCALENDAR')
  return { ics: lines.join('\r\n') + '\r\n', count }
}

export async function syncImapAccountCalendars(
  account: Account,
  secrets: SecretStore,
  db: GlassmailDB
): Promise<{ synced: number; errors: Array<{ source: 'caldav' | 'ics'; error: string }> }> {
  let synced = 0
  const errors: Array<{ source: 'caldav' | 'ics'; error: string; rawError?: unknown }> = []

  // 1. Optional Two-Way CalDAV (require HTTPS unless loopback)
  if (account.caldavUrl) {
    try {
      const client = await openCalDavClient(account, secrets)
      if (!client) {
        errors.push({
          source: 'caldav',
          error: 'CalDAV credentials missing or server URL is not allowed.'
        })
      } else {
        const calendars = await client.fetchCalendars()
        const timeRange = {
          start: new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString(),
          end: new Date(Date.now() + 90 * 24 * 3600 * 1000).toISOString()
        }
        for (const cal of calendars) {
          const calUrl = cal.url
          if (!calUrl) continue
          const objects = await client.fetchCalendarObjects({ calendar: cal, timeRange })
          // The server's answer for the range replaces what is stored for it (older rows are kept)
          db.replaceCalendarEvents(account.id, calUrl, Date.parse(timeRange.start), () => {
            for (const obj of objects) {
              if (typeof obj.data === 'string') {
                synced += ingestIcsText(
                  obj.data,
                  account,
                  calUrl,
                  String(cal.displayName || 'CalDAV'),
                  'caldav',
                  false,
                  db,
                  {
                    objectUrl: obj.url ? String(obj.url) : undefined,
                    etag: obj.etag ? String(obj.etag) : undefined
                  }
                )
              }
            }
          })
        }
      }
    } catch (err) {
      errors.push({
        source: 'caldav',
        error: err instanceof Error ? err.message : String(err),
        rawError: err
      })
    }
  }

  // 2. Optional Read-Only ICS Feed URL: https only (webcal means https), never a literal private,
  // loopback, link-local or metadata address. Names that resolve to private addresses are not checked.
  if (account.icsFeedUrl) {
    try {
      const isPublicHttps = (url: URL): boolean => {
        if (url.protocol !== 'https:') return false
        const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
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
      const feedUrl = account.icsFeedUrl.trim().replace(/^webcal:/i, 'https:')
      const res = await fetchChecked(feedUrl, { signal: AbortSignal.timeout(ICS_FETCH_TIMEOUT_MS) }, isPublicHttps)
      if (!res.ok) {
        errors.push({
          source: 'ics',
          error: `ICS feed request failed (HTTP ${res.status})`
        })
      } else if (!res.body) {
        errors.push({
          source: 'ics',
          error: 'ICS feed returned an empty response.'
        })
      } else {
        // Read as a stream and stop at the cap: a missing or false Content-Length cannot get past it
        const reader = res.body.getReader()
        const chunks: Uint8Array[] = []
        let size = 0
        for (let part = await reader.read(); !part.done; part = await reader.read()) {
          size += part.value.byteLength
          if (size > MAX_ICS_BYTES) {
            await reader.cancel()
            break
          }
          chunks.push(part.value)
        }
        if (size > MAX_ICS_BYTES) {
          errors.push({
            source: 'ics',
            error: 'ICS feed exceeds the 5 MB size limit.'
          })
        } else {
          const text = Buffer.concat(chunks).toString('utf8')
          // The feed is the whole calendar, so each fetch replaces every stored row of it. An answer
          // that is not a calendar at all (a sign-in page on hotel Wi-Fi) leaves the stored copy alone.
          if (/^\s*BEGIN:VCALENDAR/i.test(text.slice(0, 1024))) {
            db.replaceCalendarEvents(account.id, 'ics-feed', 0, () => {
              synced += ingestIcsText(text, account, 'ics-feed', `${account.name} Feed`, 'ics', true, db)
            })
          } else {
            errors.push({
              source: 'ics',
              error: 'ICS feed did not return a valid iCalendar file.'
            })
          }
        }
      }
    } catch (err) {
      errors.push({
        source: 'ics',
        error: err instanceof Error ? err.message : String(err),
        rawError: err
      })
    }
  }

  if (synced === 0 && errors.length === 1 && errors[0].rawError instanceof Error) {
    throw errors[0].rawError
  }

  return {
    synced,
    errors: errors.map(({ source, error }) => ({ source, error }))
  }
}

function formatLocalIcsDate(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}${m}${day}`
}

function buildCalDavVEventIcs(
  uid: string,
  payload: {
    title: string
    description?: string
    location?: string
    startAt: number
    endAt: number
    allDay: boolean
    attendees?: string[]
  }
): string {
  const fmtUtc = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
  const dateLines = payload.allDay
    ? [
        `DTSTART;VALUE=DATE:${formatLocalIcsDate(payload.startAt)}`,
        `DTEND;VALUE=DATE:${formatLocalIcsDate(Math.max(payload.endAt, payload.startAt + 86_400_000))}`
      ]
    : [`DTSTART:${fmtUtc(payload.startAt)}`, `DTEND:${fmtUtc(payload.endAt)}`]

  const attendeeLines: string[] = []
  const seen = new Set<string>()
  for (const raw of payload.attendees || []) {
    const email = sanitizeIcsSingleLine(raw)
    if (!email) continue
    const key = email.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    attendeeLines.push(`ATTENDEE:mailto:${email}`)
  }

  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//EveryBox//Calendar//EN',
    'BEGIN:VEVENT',
    `UID:${sanitizeIcsSingleLine(uid)}`,
    `DTSTAMP:${fmtUtc(Date.now())}`,
    ...dateLines,
    `SUMMARY:${escapeIcsText(payload.title)}`,
    ...(payload.location ? [`LOCATION:${escapeIcsText(payload.location)}`] : []),
    ...(payload.description ? [`DESCRIPTION:${escapeIcsText(payload.description)}`] : []),
    ...attendeeLines,
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n')
}

function mergeCalDavAttendees(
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

export async function createCalDavEvent(
  account: Account,
  secrets: SecretStore,
  payload: CreateCalendarEventPayload,
  db: GlassmailDB
): Promise<{ ok: boolean; id?: string; error?: string }> {
  const client = await openCalDavClient(account, secrets)
  if (!client) return { ok: false, error: 'CalDAV credentials or server URL missing.' }

  const calendars = await client.fetchCalendars()
  const target = calendars.find((c) => c.url === payload.calendarId) || calendars[0]
  if (!target?.url) return { ok: false, error: 'No writable CalDAV calendar found.' }

  const uid = `everybox-${Date.now()}@local`
  const filename = `${uid}.ics`
  const iCalString = buildCalDavVEventIcs(uid, payload)

  const createRes = await client.createCalendarObject({
    calendar: target,
    filename,
    iCalString
  })
  if (createRes && !createRes.ok) {
    return { ok: false, error: `CalDAV create failed (HTTP ${createRes.status})` }
  }

  const baseCollectionUrl = target.url.endsWith('/') ? target.url : `${target.url}/`
  const caldavObjectUrl =
    createRes?.url && createRes.url.trim() ? createRes.url.trim() : new URL(`./${filename}`, baseCollectionUrl).href
  const caldavEtag = createRes?.headers?.get('etag') || undefined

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
    readOnly: false,
    caldavObjectUrl,
    caldavEtag
  })
  return { ok: true, id }
}

function matchesCalDavUid(obj: { url?: string; data?: unknown }, uid: string): boolean {
  if (typeof obj.data === 'string') {
    const match = obj.data.match(/^UID:([^\r\n]+)/m)
    if (match && match[1].trim() === uid) return true
  }
  if (typeof obj.url === 'string' && obj.url.endsWith(`/${uid}.ics`)) {
    return true
  }
  return false
}

export async function updateCalDavEvent(
  account: Account,
  secrets: SecretStore,
  existing: CalendarEvent,
  payload: UpdateCalendarEventPayload,
  db: GlassmailDB
): Promise<{ ok: boolean; error?: string }> {
  const client = await openCalDavClient(account, secrets)
  if (!client) return { ok: false, error: 'CalDAV connection unavailable.' }

  const calendars = await client.fetchCalendars()
  const target = calendars.find((c) => c.url === existing.calendarId) || calendars[0]
  if (!target?.url) return { ok: false, error: 'CalDAV calendar not found.' }

  const uid = existing.remoteId || `everybox-${Date.now()}@local`
  const attendees = mergeCalDavAttendees(existing.attendees, payload.attendees)
  const iCalString = buildCalDavVEventIcs(uid, {
    ...payload,
    attendees: attendees.map((a) => a.email)
  })

  const objects = await client.fetchCalendarObjects({ calendar: target })
  const match = objects.find((obj) => matchesCalDavUid(obj, uid))

  let caldavObjectUrl = existing.caldavObjectUrl
  let caldavEtag = existing.caldavEtag
  if (match) {
    const updateRes = await client.updateCalendarObject({
      calendarObject: {
        ...match,
        data: iCalString
      }
    })
    caldavObjectUrl = match.url || existing.caldavObjectUrl
    caldavEtag = updateRes?.headers?.get?.('etag') || match.etag || existing.caldavEtag
  } else {
    const filename = `${uid}.ics`
    const createRes = await client.createCalendarObject({
      calendar: target,
      filename,
      iCalString
    })
    const baseCollectionUrl = target.url.endsWith('/') ? target.url : `${target.url}/`
    caldavObjectUrl =
      createRes?.url && createRes.url.trim() ? createRes.url.trim() : new URL(`./${filename}`, baseCollectionUrl).href
    caldavEtag = createRes?.headers?.get?.('etag') || existing.caldavEtag
  }

  const { description, descriptionHtml } = normalizeEventDescription(payload.description || '')
  const meetingUrl = extractMeetingUrl(`${payload.location || ''}\n${description}`, descriptionHtml)
  db.upsertCalendarEvent({
    id: existing.id,
    accountId: account.id,
    calendarId: existing.calendarId,
    calendarName: existing.calendarName,
    remoteId: uid,
    title: payload.title,
    description,
    descriptionHtml,
    location: payload.location || '',
    meetingUrl,
    htmlLink: existing.htmlLink,
    organizer: existing.organizer,
    startAt: payload.startAt,
    endAt: payload.endAt,
    allDay: payload.allDay,
    attendees,
    attachments: existing.attachments,
    status: existing.status,
    source: 'caldav',
    readOnly: existing.readOnly,
    caldavObjectUrl,
    caldavEtag
  })
  return { ok: true }
}

export async function deleteCalDavEvent(
  account: Account,
  secrets: SecretStore,
  event: CalendarEvent
): Promise<void> {
  if (!event.caldavObjectUrl) {
    throw new Error('Missing CalDAV object URL for this event. Sync calendars and try again.')
  }
  const client = await openCalDavClient(account, secrets)
  if (!client) {
    throw new Error('CalDAV credentials or server URL missing.')
  }
  const res = await client.deleteCalendarObject({
    calendarObject: {
      url: event.caldavObjectUrl,
      etag: event.caldavEtag
    }
  })
  if (res.status === 404 || res.status === 410) {
    return
  }
  if (!res.ok) {
    throw new Error(`CalDAV delete failed (HTTP ${res.status})`)
  }
}
