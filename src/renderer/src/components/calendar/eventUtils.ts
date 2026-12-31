import { formatShortTime, getCachedDateTimeFormat, regionLocale } from '../../../../shared/region'
import type { Account, CalendarEvent } from '../../../../shared/types'
import { normalizeAnchorHttpHref } from '../../utils/linkify'
import { parseHtml } from '../../utils/parseHtml'

export type RsvpResponse = 'accepted' | 'tentative' | 'declined'

export interface EventOrganizer {
  name?: string
  email?: string
}

/**
 * Forward-compatible extension of CalendarEvent so optional fields added by
 * calendar sync providers (organizer, htmlLink, descriptionHtml, etc.) render
 * gracefully whenever present.
 */
export interface RichAttendee {
  name?: string
  email: string
  status?: string
  organizer?: boolean
  optional?: boolean
}

export type RichCalendarEvent = Omit<CalendarEvent, 'attendees'> & {
  attendees: RichAttendee[]
  organizer?: EventOrganizer | string | null
  organizerName?: string
  organizerEmail?: string
  htmlLink?: string
  descriptionHtml?: string
  conferenceName?: string
  recurrence?: string
  timeZone?: string
}

export interface EventOccurrence {
  eventId: string
  accountId: string
  email: string
  color: string
  calendarName: string
  icon?: CalendarEvent['accountIcon']
  readOnly: boolean
}

export interface MergedCalendarEvent {
  primary: RichCalendarEvent
  occurrences: EventOccurrence[]
}

export interface PositionedEvent {
  item: MergedCalendarEvent
  topPx: number
  heightPx: number
  col: number
  colCount: number
}

export type RichTextSegment =
  | { type: 'text'; text: string }
  | { type: 'link'; label: string; url: string }

export interface RichTextLine {
  isBullet: boolean
  segments: RichTextSegment[]
}

export function startOfDay(d: Date): Date {
  const copy = new Date(d)
  copy.setHours(0, 0, 0, 0)
  return copy
}

export function addDays(d: Date, n: number): Date {
  const copy = new Date(d)
  copy.setDate(copy.getDate() + n)
  return copy
}

export function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

export function formatLocalDateInput(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function formatLocalTimeInput(d: Date): string {
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function isValidAttendeeEmail(raw: string): boolean {
  const email = raw.trim()
  if (!email || email.length > 254) return false
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)
}

export function computeEventBounds(input: {
  allDay: boolean
  dateStr: string
  endDateStr: string
  startTime: string
  endTime: string
}): { startAt: number; endAt: number } | { error: string } {
  const parseLocalYmd = (s: string): Date | null => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim())
    if (!m) return null
    const y = Number(m[1])
    const mo = Number(m[2]) - 1
    const d = Number(m[3])
    const dt = new Date(y, mo, d, 0, 0, 0, 0)
    if (dt.getFullYear() !== y || dt.getMonth() !== mo || dt.getDate() !== d) return null
    return dt
  }

  const startDay = parseLocalYmd(input.dateStr)
  if (!startDay) return { error: 'Enter a valid start date.' }

  if (input.allDay) {
    const endDay = parseLocalYmd(input.endDateStr || input.dateStr)
    if (!endDay) return { error: 'Enter a valid end date.' }
    if (endDay.getTime() < startDay.getTime()) {
      return { error: 'End date must be on or after the start date.' }
    }
    // Inclusive endDate in UI maps to exclusive next-day local midnight timestamp
    const exclusiveEnd = new Date(endDay.getFullYear(), endDay.getMonth(), endDay.getDate() + 1, 0, 0, 0, 0)
    return { startAt: startDay.getTime(), endAt: exclusiveEnd.getTime() }
  }

  const parseHm = (s: string): [number, number] | null => {
    const m = /^(\d{2}):(\d{2})$/.exec(s.trim())
    if (!m) return null
    const hh = Number(m[1])
    const mm = Number(m[2])
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null
    return [hh, mm]
  }

  const startHm = parseHm(input.startTime)
  const endHm = parseHm(input.endTime)
  if (!startHm || !endHm) return { error: 'Enter valid start and end times.' }

  const endDay = parseLocalYmd(input.endDateStr || input.dateStr)
  if (!endDay) return { error: 'Enter a valid end date.' }

  const startAt = new Date(
    startDay.getFullYear(),
    startDay.getMonth(),
    startDay.getDate(),
    startHm[0],
    startHm[1],
    0,
    0
  ).getTime()
  const endAt = new Date(
    endDay.getFullYear(),
    endDay.getMonth(),
    endDay.getDate(),
    endHm[0],
    endHm[1],
    0,
    0
  ).getTime()

  if (endAt <= startAt) {
    return { error: 'End time must be after start time.' }
  }

  return { startAt, endAt }
}

export function formatDuration(startAt: number, endAt: number): string {
  const mins = Math.max(0, Math.round((endAt - startAt) / 60_000))
  if (mins < 60) return `${mins} min`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return m > 0 ? `${h} hr ${m} min` : `${h} hr${h === 1 ? '' : 's'}`
}

export function formatTimeShort(ts: number): string {
  return formatShortTime(ts, regionLocale())
}

const DATE_FMT_SHORT: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric' }
const DATE_FMT_SHORT_YEAR: Intl.DateTimeFormatOptions = {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  year: 'numeric'
}
const DATE_FMT_LONG_YEAR: Intl.DateTimeFormatOptions = {
  weekday: 'long',
  month: 'long',
  day: 'numeric',
  year: 'numeric'
}

export function formatEventSchedule(ev: CalendarEvent): {
  dateLabel: string
  timeLabel: string
  durationLabel: string
} {
  const locale = regionLocale()
  const start = new Date(ev.startAt)
  const end = new Date(ev.endAt)
  if (ev.allDay) {
    const endDisplay = new Date(Math.max(ev.startAt, ev.endAt - 60_000))
    const multiDay = !isSameDay(start, endDisplay)
    const dateLabel = multiDay
      ? `${getCachedDateTimeFormat(locale, 'date-short', DATE_FMT_SHORT).format(start)} – ${getCachedDateTimeFormat(locale, 'date-short-year', DATE_FMT_SHORT_YEAR).format(endDisplay)}`
      : getCachedDateTimeFormat(locale, 'date-long-year', DATE_FMT_LONG_YEAR).format(start)
    return { dateLabel, timeLabel: 'All day', durationLabel: 'All day' }
  }
  const dateLabel = getCachedDateTimeFormat(locale, 'date-long-year', DATE_FMT_LONG_YEAR).format(start)
  const timeLabel = isSameDay(start, end)
    ? `${formatTimeShort(ev.startAt)} – ${formatTimeShort(ev.endAt)}`
    : `${formatTimeShort(ev.startAt)} – ${getCachedDateTimeFormat(locale, 'date-short', DATE_FMT_SHORT).format(end)}, ${formatTimeShort(ev.endAt)}`
  const durationLabel = formatDuration(ev.startAt, ev.endAt)
  return { dateLabel, timeLabel, durationLabel }
}

const MEETING_URL_REGEX =
  /https?:\/\/(?:[a-z0-9-]+\.)?(?:zoom\.us\/[jw]\/[^\s"'<>)]+|teams\.microsoft\.com\/l\/meetup-join\/[^\s"'<>)]+|teams\.live\.com\/meet\/[^\s"'<>)]+|meet\.google\.com\/[a-z0-9-]+[^\s"'<>)]*|webex\.com\/[^\s"'<>)]+|meet\.goto\.com\/[^\s"'<>)]+|gotomeet\.me\/[^\s"'<>)]+|whereby\.com\/[^\s"'<>)]+|chime\.aws\/[^\s"'<>)]+|meet\.jit\.si\/[^\s"'<>)]+|bluejeans\.com\/[^\s"'<>)]+|meetings\.ringcentral\.com\/[^\s"'<>)]+|dialpad\.com\/[^\s"'<>)]+)/i

// Longer matches are not real links and are left as plain text
const MAX_URL_CHARS = 4096

// A backward walk: an end-anchored pattern would rescan a long punctuation run from every position
export function cleanTrailingPunctuation(url: string): string {
  let end = url.length
  while (end > 0 && '.,;:!?)]'.includes(url[end - 1])) end -= 1
  return url.slice(0, end)
}

const meetingUrlCache = new WeakMap<RichCalendarEvent, string | null>()

function computeMeetingUrl(ev: RichCalendarEvent): string | undefined {
  const own = ev.meetingUrl && normalizeAnchorHttpHref(ev.meetingUrl)
  if (own) return own
  const sources = [ev.location, ev.descriptionHtml, ev.description]
  for (const src of sources) {
    if (!src) continue
    const match = src.match(MEETING_URL_REGEX)
    if (match?.[0] && match[0].length <= MAX_URL_CHARS) return cleanTrailingPunctuation(match[0])
  }
  return undefined
}

export function extractMeetingUrl(ev: RichCalendarEvent): string | undefined {
  if (!ev || typeof ev !== 'object') return undefined
  const cached = meetingUrlCache.get(ev)
  if (cached !== undefined) return cached ?? undefined
  const resolved = computeMeetingUrl(ev)
  meetingUrlCache.set(ev, resolved ?? null)
  return resolved
}

// The host a meeting link really opens, or '' when it is not a web address.
export function meetingLinkHost(url: string): string {
  const parsed = URL.canParse(url) ? new URL(url) : null
  return parsed && /^https?:$/.test(parsed.protocol) ? parsed.hostname.toLowerCase() : ''
}

// A provider's name is shown only when the link's host is that provider's domain or one of
// its subdomains; anything else could be a lookalike page.
export function getMeetingProviderLabel(url: string): string {
  const host = meetingLinkHost(url)
  const on = (...domains: string[]) => domains.some((d) => host === d || host.endsWith(`.${d}`))
  if (on('zoom.us')) return 'Join Zoom'
  if (on('teams.microsoft.com', 'teams.live.com')) return 'Join Teams'
  if (on('meet.google.com')) return 'Join Google Meet'
  if (on('webex.com')) return 'Join Webex'
  if (on('goto.com', 'gotomeet.me')) return 'Join GoTo'
  if (on('whereby.com')) return 'Join Whereby'
  return 'Join meeting'
}

export function getOrganizerInfo(ev: RichCalendarEvent): EventOrganizer | null {
  if (ev.organizer) {
    if (typeof ev.organizer === 'string') {
      const trimmed = ev.organizer.trim()
      if (!trimmed) return null
      return trimmed.includes('@') ? { email: trimmed } : { name: trimmed }
    }
    if (ev.organizer.name || ev.organizer.email) {
      return ev.organizer
    }
  }
  if (ev.organizerName || ev.organizerEmail) {
    return { name: ev.organizerName, email: ev.organizerEmail }
  }
  return null
}

const BARE_URL_OR_MAILTO = /(https?:\/\/[^\s<>"']+|mailto:[^\s<>"']+)/gi

function pushTextWithAutoLinks(target: RichTextSegment[], text: string): void {
  if (!text) return
  let lastIdx = 0
  BARE_URL_OR_MAILTO.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = BARE_URL_OR_MAILTO.exec(text)) !== null) {
    const start = match.index
    if (start > lastIdx) {
      target.push({ type: 'text', text: text.slice(lastIdx, start) })
    }
    const rawUrl = match[0]
    if (rawUrl.length > MAX_URL_CHARS) continue
    const cleanUrl = cleanTrailingPunctuation(rawUrl)
    const trailing = rawUrl.slice(cleanUrl.length)
    target.push({ type: 'link', label: cleanUrl, url: cleanUrl })
    if (trailing) {
      target.push({ type: 'text', text: trailing })
    }
    lastIdx = start + rawUrl.length
  }
  if (lastIdx < text.length) {
    target.push({ type: 'text', text: text.slice(lastIdx) })
  }
}

function isSafeExternalUrl(href: string): boolean {
  return /^(https?:|mailto:|tel:)/i.test(href.trim())
}

/**
 * Safely parses HTML or plain-text calendar descriptions into renderable lines
 * while preserving `<a href="...">label</a>` links and auto-linking bare URLs.
 * Uses DOMParser (no script execution, no dangerouslySetInnerHTML).
 */
export function parseRichDescription(raw: string): RichTextLine[] {
  if (!raw || !raw.trim()) return []

  const hasHtml = /<[a-z][^<>]*>/i.test(raw)
  if (!hasHtml) {
    return raw
      .replace(/\r\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .split('\n')
      .map((line) => {
        const segments: RichTextSegment[] = []
        pushTextWithAutoLinks(segments, line)
        return { isBullet: false, segments }
      })
  }

  const doc = parseHtml(raw)

  // Remove style/script/head elements
  doc.querySelectorAll('script, style, noembed, head, meta, link').forEach((el) => el.remove())

  const lines: RichTextLine[] = []
  let current: RichTextLine = { isBullet: false, segments: [] }

  const flushLine = (forceEmpty = false) => {
    const hasContent = current.segments.some((s) =>
      s.type === 'link' ? s.label.trim().length > 0 : s.text.trim().length > 0
    )
    if (hasContent || forceEmpty) {
      lines.push(current)
    }
    current = { isBullet: false, segments: [] }
  }

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent || '').replace(/\u00a0/g, ' ').replace(/\r?\n/g, ' ')
      if (text) {
        pushTextWithAutoLinks(current.segments, text)
      }
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return

    const el = node as HTMLElement
    const tag = el.tagName.toLowerCase()

    if (tag === 'br') {
      flushLine(true)
      return
    }

    if (tag === 'a') {
      const href = (el.getAttribute('href') || '').trim()
      const label = (el.textContent || '').replace(/\s+/g, ' ').trim()
      if (href && isSafeExternalUrl(href)) {
        current.segments.push({ type: 'link', label: label || href, url: href })
      } else if (label) {
        pushTextWithAutoLinks(current.segments, label)
      }
      return
    }

    if (tag === 'li') {
      flushLine(false)
      current = { isBullet: true, segments: [] }
      for (const child of Array.from(el.childNodes)) walk(child)
      flushLine(false)
      return
    }

    const isBlock =
      tag === 'p' ||
      tag === 'div' ||
      tag === 'section' ||
      tag === 'article' ||
      tag === 'blockquote' ||
      tag === 'tr' ||
      tag === 'h1' ||
      tag === 'h2' ||
      tag === 'h3' ||
      tag === 'h4' ||
      tag === 'ul' ||
      tag === 'ol'

    if (isBlock) {
      flushLine(false)
      for (const child of Array.from(el.childNodes)) walk(child)
      flushLine(tag === 'p')
      return
    }

    for (const child of Array.from(el.childNodes)) walk(child)
  }

  for (const child of Array.from(doc.body.childNodes)) {
    walk(child)
  }
  flushLine(false)

  // Collapse runs of more than 1 blank line and trim leading/trailing blank lines
  const normalized: RichTextLine[] = []
  for (const line of lines) {
    const empty =
      !line.isBullet &&
      line.segments.every((s) => s.type === 'text' && s.text.trim().length === 0)
    if (empty) {
      if (normalized.length === 0) continue
      const prev = normalized[normalized.length - 1]
      const prevEmpty =
        !prev.isBullet &&
        prev.segments.every((s) => s.type === 'text' && s.text.trim().length === 0)
      if (prevEmpty) continue
    }
    normalized.push(line)
  }
  while (
    normalized.length > 0 &&
    !normalized[normalized.length - 1].isBullet &&
    normalized[normalized.length - 1].segments.every(
      (s) => s.type === 'text' && s.text.trim().length === 0
    )
  ) {
    normalized.pop()
  }

  return normalized
}

export function formatAgendaPlainText(raw: string): string {
  const lines = parseRichDescription(raw)
  return lines
    .map((line) => {
      const prefix = line.isBullet ? '• ' : ''
      const text = line.segments
        .map((seg) => {
          if (seg.type === 'text') return seg.text
          return seg.label === seg.url ? seg.url : `${seg.label} (${seg.url})`
        })
        .join('')
      return prefix + text
    })
    .join('\n')
    .trim()
}

const MERGE_TITLE_PREFIX_RE =
  /^(?:(?:fw|fwd|re|accepted|tentative|declined|canceled|cancelled|updated|invitation)\s*:\s*)+/i

const MERGE_TIME_SKEW_MS = 5 * 60_000

export function normalizeEventTitleForMerge(title: string): string {
  return title
    .trim()
    .replace(MERGE_TITLE_PREFIX_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

// The Outlook import is stored as local, but it is a calendar of its own beside the local one
function calendarServiceOf(ev: Pick<RichCalendarEvent, 'calendarId' | 'source'>): string {
  return ev.calendarId.startsWith('outlook:') ? 'outlook' : ev.source
}

/** The id every calendar gives one meeting (its iCalendar UID), read from the form each service keeps it in. */
function meetingUidOf(ev: RichCalendarEvent): string {
  let uid = ev.remoteId
  if (ev.source === 'google') {
    // One date of a series has its start behind the id. A meeting from elsewhere has its UID in base32hex.
    const id = uid.replace(/_\d{8}(?:T\d{6}Z)?$/, '')
    uid = `${id}@google.com`
    if (id.startsWith('_')) {
      const bits = Array.from(id.slice(1), (c) => parseInt(c, 32).toString(2).padStart(5, '0')).join('')
      uid = (bits.match(/[01]{8}/g) ?? []).map((byte) => String.fromCharCode(parseInt(byte, 2))).join('')
    }
  } else if (calendarServiceOf(ev) === 'outlook' && /^[0-9a-f]{80,}$/i.test(uid)) {
    // Outlook wraps the UID of a meeting from elsewhere ("vCal-Uid"), and writes the date of a series into its own
    uid = /^7643616c2d556964/i.test(uid.slice(80))
      ? (uid.slice(104).match(/../g) ?? []).map((byte) => String.fromCharCode(parseInt(byte, 16))).join('').replace(/\0.*$/s, '')
      : `${uid.slice(0, 32)}00000000${uid.slice(40)}`
  }
  return uid.toLowerCase()
}

/**
 * Shows the copies of one meeting in several calendars as one event. A title and a time are easy to
 * know, so they are not enough: the same person must organize both, and two copies from one calendar
 * service must have the same id. Copies from two services with the same meeting id are also one when one
 * has no address for the organizer, or another address of the same domain. Otherwise a stranger's
 * invitation could take the place of a real meeting, or put its link and guests there.
 */
export function mergeDuplicateEvents(
  list: RichCalendarEvent[],
  accountPriority: Map<string, number>
): MergedCalendarEvent[] {
  const rankOf = (accountId: string) =>
    accountPriority.has(accountId) ? accountPriority.get(accountId)! : Number.MAX_SAFE_INTEGER

  const buckets = new Map<string, MergedCalendarEvent[]>()
  const result: MergedCalendarEvent[] = []

  const richness = (e: RichCalendarEvent) =>
    (e.readOnly ? 0 : 4) +
    (e.meetingUrl ? 2 : 0) +
    (e.descriptionHtml || e.description ? 1 : 0) +
    ((e.attachments?.length || 0) > 0 ? 1 : 0)

  const pickCleanerTitle = (winnerTitle: string, loserTitle: string): string => {
    const winnerHasPrefix = MERGE_TITLE_PREFIX_RE.test(winnerTitle.trim())
    const loserHasPrefix = MERGE_TITLE_PREFIX_RE.test(loserTitle.trim())
    if (winnerHasPrefix && !loserHasPrefix && loserTitle.trim()) {
      return loserTitle
    }
    return winnerTitle
  }

  const ownAddresses = new Set(list.map((e) => e.accountEmail.trim().toLowerCase()))
  // '' is an event the person keeps for themselves
  const organizerOf = (e: RichCalendarEvent): string => {
    const info = getOrganizerInfo(e)
    const email = info?.email?.trim().toLowerCase()
    if (!email) return info?.name || ''
    return ownAddresses.has(email) || email === e.calendarId.toLowerCase() ? '' : email
  }
  const isSameMeeting = (a: RichCalendarEvent, b: RichCalendarEvent): boolean => {
    const [organizer, other] = [organizerOf(a), organizerOf(b)]
    const twoServices = calendarServiceOf(a) !== calendarServiceOf(b)
    if (organizer === other) return !organizer || twoServices || a.remoteId === b.remoteId
    const domainOf = (address: string): string => address.split('@')[1] ?? ''
    const canBeSamePerson = !domainOf(organizer) || !domainOf(other) || domainOf(organizer) === domainOf(other)
    return twoServices && canBeSamePerson && meetingUidOf(a) === meetingUidOf(b)
  }

  const mergeFields = (winner: RichCalendarEvent, loser: RichCalendarEvent): RichCalendarEvent => ({
    ...winner,
    title: pickCleanerTitle(winner.title, loser.title),
    // Whoever publishes a subscribed feed writes what they like in it, so it adds nothing
    ...(loser.source === 'ics' ? {} : fillIn(winner, loser))
  })

  const fillIn = (winner: RichCalendarEvent, loser: RichCalendarEvent): Partial<RichCalendarEvent> => ({
    meetingUrl: winner.meetingUrl || loser.meetingUrl,
    description: winner.description || loser.description,
    descriptionHtml: winner.descriptionHtml || loser.descriptionHtml,
    location: winner.location || loser.location,
    organizer: winner.organizer || loser.organizer,
    organizerName: winner.organizerName || loser.organizerName,
    organizerEmail: winner.organizerEmail || loser.organizerEmail,
    htmlLink: winner.htmlLink || loser.htmlLink,
    recurrence: winner.recurrence || loser.recurrence,
    timeZone: winner.timeZone || loser.timeZone,
    attendees: winner.attendees.length >= loser.attendees.length ? winner.attendees : loser.attendees,
    attachments:
      (winner.attachments?.length || 0) >= (loser.attachments?.length || 0)
        ? winner.attachments
        : loser.attachments
  })

  for (const ev of list) {
    const normTitle = normalizeEventTitleForMerge(ev.title)
    const bucketKey = `${normTitle}|${ev.allDay ? '1' : '0'}`
    const candidates = buckets.get(bucketKey)
    const existing = candidates?.find(
      (entry) =>
        Math.abs(entry.primary.startAt - ev.startAt) <= MERGE_TIME_SKEW_MS &&
        Math.abs(entry.primary.endAt - ev.endAt) <= MERGE_TIME_SKEW_MS &&
        isSameMeeting(entry.primary, ev)
    )

    const occ: EventOccurrence = {
      eventId: ev.id,
      accountId: ev.accountId,
      email: ev.accountEmail,
      color: ev.accountColor,
      calendarName: ev.calendarName,
      icon: ev.accountIcon,
      readOnly: ev.readOnly
    }

    if (!existing) {
      const entry: MergedCalendarEvent = { primary: ev, occurrences: [occ] }
      if (candidates) {
        candidates.push(entry)
      } else {
        buckets.set(bucketKey, [entry])
      }
      result.push(entry)
    } else {
      const curRank = rankOf(existing.primary.accountId)
      const newRank = rankOf(ev.accountId)
      const curFeed = existing.primary.source === 'ics'
      const newFeed = ev.source === 'ics'

      if (
        curFeed !== newFeed
          ? curFeed
          : newRank < curRank || (newRank === curRank && richness(ev) > richness(existing.primary))
      ) {
        existing.primary = mergeFields(ev, existing.primary)
      } else {
        existing.primary = mergeFields(existing.primary, ev)
      }

      if (!existing.occurrences.some((o) => o.eventId === occ.eventId)) {
        existing.occurrences.push(occ)
      }
    }
  }

  for (const entry of result) {
    entry.occurrences.sort((a, b) => rankOf(a.accountId) - rankOf(b.accountId))
  }
  return result
}

export const CONFLICT_WINDOW_PAD_MS = 24 * 3600_000
export const MAX_CONFLICT_QUERY_WINDOWS = 20

export interface ConflictQueryWindow {
  start: number
  end: number
}

/**
 * Expands each `{ startAt, endAt }` invite/event interval by +/- `padMs` (default 24h),
 * sorts by start time, merges overlapping or touching intervals, and caps pathological
 * threads (> `maxWindows` disjoint merged intervals, default 20) by falling back to the
 * single bounding `[minStart, maxEnd]` span so IPC call count stays bounded.
 */
export function mergeConflictQueryWindows(
  windows: readonly { startAt: number; endAt: number }[],
  padMs = CONFLICT_WINDOW_PAD_MS,
  maxWindows = MAX_CONFLICT_QUERY_WINDOWS
): ConflictQueryWindow[] {
  const padded: ConflictQueryWindow[] = []
  for (const w of windows) {
    if (!Number.isFinite(w.startAt) || !Number.isFinite(w.endAt)) continue
    padded.push({
      start: w.startAt - padMs,
      end: Math.max(w.endAt, w.startAt) + padMs
    })
  }
  if (padded.length === 0) return []

  padded.sort((a, b) => a.start - b.start || a.end - b.end)

  const merged: ConflictQueryWindow[] = [{ start: padded[0].start, end: padded[0].end }]
  for (let i = 1; i < padded.length; i += 1) {
    const next = padded[i]
    const last = merged[merged.length - 1]
    if (next.start <= last.end) {
      if (next.end > last.end) last.end = next.end
    } else {
      merged.push({ start: next.start, end: next.end })
    }
  }

  if (merged.length > maxWindows) {
    return [{ start: merged[0].start, end: merged[merged.length - 1].end }]
  }
  return merged
}

/** Deduplicates calendar events returned across multiple conflict-window queries by `ev.id`. */
export function deduplicateCalendarEventsById<T extends Pick<CalendarEvent, 'id'>>(
  batches: readonly (readonly T[])[]
): T[] {
  if (batches.length === 0) return []
  const seen = new Set<string>()
  const out: T[] = []
  for (const batch of batches) {
    for (const ev of batch) {
      if (seen.has(ev.id)) continue
      seen.add(ev.id)
      out.push(ev)
    }
  }
  return out
}

export function findConflictingEvents(
  target: {
    startAt: number
    endAt: number
    allDay?: boolean
    excludeEventIds?: string[]
  },
  candidates: MergedCalendarEvent[]
): MergedCalendarEvent[] {
  if (target.allDay || !Number.isFinite(target.startAt) || !Number.isFinite(target.endAt) || target.endAt <= target.startAt) {
    return []
  }
  const excluded = new Set(target.excludeEventIds || [])
  return candidates
    .filter((item) => {
      const ev = item.primary
      if (ev.allDay || isOffCalendar(item)) return false
      if (excluded.has(ev.id) || item.occurrences.some((o) => excluded.has(o.eventId))) {
        return false
      }
      return ev.startAt < target.endAt && ev.endAt > target.startAt
    })
    .sort((a, b) => a.primary.startAt - b.primary.startAt)
}

export interface DayConflictSummary {
  conflictingEventIds: Set<string>
  crossAccountEventIds: Set<string>
  conflictPairCount: number
  crossAccountPairCount: number
  conflictsByEventId: Map<string, MergedCalendarEvent[]>
}

export function detectDayConflicts(timedEvents: MergedCalendarEvent[]): DayConflictSummary {
  const conflictingEventIds = new Set<string>()
  const crossAccountEventIds = new Set<string>()
  const conflictsByEventId = new Map<string, MergedCalendarEvent[]>()
  let conflictPairCount = 0
  let crossAccountPairCount = 0

  const active = timedEvents.filter((item) => !item.primary.allDay && !isOffCalendar(item))

  const isCrossAccountPair = (a: MergedCalendarEvent, b: MergedCalendarEvent): boolean => {
    const accountsA = new Set(a.occurrences.length > 0 ? a.occurrences.map((o) => o.accountId) : [a.primary.accountId])
    const accountsB = new Set(b.occurrences.length > 0 ? b.occurrences.map((o) => o.accountId) : [b.primary.accountId])
    if (accountsA.size === 1 && accountsB.size === 1) {
      return a.primary.accountId !== b.primary.accountId
    }
    for (const id of accountsA) {
      if (!accountsB.has(id)) return true
    }
    for (const id of accountsB) {
      if (!accountsA.has(id)) return true
    }
    return false
  }

  for (let i = 0; i < active.length; i += 1) {
    const a = active[i]
    for (let j = i + 1; j < active.length; j += 1) {
      const b = active[j]
      if (a.primary.startAt < b.primary.endAt && b.primary.startAt < a.primary.endAt) {
        conflictPairCount += 1
        conflictingEventIds.add(a.primary.id)
        conflictingEventIds.add(b.primary.id)

        const listA = conflictsByEventId.get(a.primary.id)
        if (listA) listA.push(b)
        else conflictsByEventId.set(a.primary.id, [b])

        const listB = conflictsByEventId.get(b.primary.id)
        if (listB) listB.push(a)
        else conflictsByEventId.set(b.primary.id, [a])

        if (isCrossAccountPair(a, b)) {
          crossAccountPairCount += 1
          crossAccountEventIds.add(a.primary.id)
          crossAccountEventIds.add(b.primary.id)
        }
      }
    }
  }

  return {
    conflictingEventIds,
    crossAccountEventIds,
    conflictPairCount,
    crossAccountPairCount,
    conflictsByEventId
  }
}

/** A meeting that is cancelled or that the person declined: still shown, but it does not take up their time. */
export function isOffCalendar(item: MergedCalendarEvent): boolean {
  return item.primary.status === 'cancelled' || getUserRsvpInfo(item).currentStatus === 'declined'
}

/** What the label beside an event's title says: the person's own answer, where there is one, over the meeting's state. */
export function eventStatusLabel(item: MergedCalendarEvent): { text: string; color: string; bg: string } {
  const { status } = item.primary
  const answer = getUserRsvpInfo(item).currentStatus
  if (status === 'cancelled' || answer === 'declined') {
    const text = status === 'cancelled' ? 'Cancelled' : 'Declined'
    return { text, color: 'var(--danger)', bg: 'color-mix(in srgb, var(--danger) 14%, transparent)' }
  }
  if (status === 'tentative' || answer === 'tentative') {
    return { text: answer === 'tentative' ? 'Maybe' : 'Tentative', color: 'var(--accent-text)', bg: 'var(--accent-soft)' }
  }
  return { text: answer === 'needsAction' ? 'Not answered' : 'Confirmed', color: 'var(--text-muted)', bg: 'var(--bg-main)' }
}

export interface UserRsvpInfo {
  isInvited: boolean
  canRespond: boolean
  currentStatus?: 'accepted' | 'tentative' | 'declined' | 'needsAction'
  userEmail?: string
}

export function getUserRsvpInfo(item: MergedCalendarEvent): UserRsvpInfo {
  const ev = item.primary
  const userEmails = new Set<string>()
  if (ev.accountEmail) userEmails.add(ev.accountEmail.trim().toLowerCase())
  for (const occ of item.occurrences) {
    if (occ.email) userEmails.add(occ.email.trim().toLowerCase())
  }

  const organizerInfo = getOrganizerInfo(ev)
  const organizerEmail = organizerInfo?.email?.trim().toLowerCase()
  const organizerAttendee = ev.attendees.find((a) => a.organizer)
  const effectiveOrganizerEmail = organizerEmail || organizerAttendee?.email?.trim().toLowerCase()

  const userAttendee = ev.attendees.find(
    (a) => a.email && userEmails.has(a.email.trim().toLowerCase()) && !a.organizer
  )

  const userIsOrganizer =
    Boolean(effectiveOrganizerEmail && userEmails.has(effectiveOrganizerEmail)) ||
    ev.attendees.some((a) => a.organizer && a.email && userEmails.has(a.email.trim().toLowerCase()))

  const normalizeStatus = (
    status?: string
  ): 'accepted' | 'tentative' | 'declined' | 'needsAction' | undefined => {
    if (!status) return undefined
    const s = status.toLowerCase()
    if (s === 'accepted') return 'accepted'
    if (s === 'tentative') return 'tentative'
    if (s === 'declined') return 'declined'
    if (s === 'needsaction' || s === 'needs-action') return 'needsAction'
    return undefined
  }

  if (userAttendee) {
    const isSelfOrganized =
      Boolean(effectiveOrganizerEmail) &&
      userAttendee.email.trim().toLowerCase() === effectiveOrganizerEmail
    if (!isSelfOrganized) {
      return {
        isInvited: true,
        canRespond: ev.source !== 'ics',
        currentStatus: normalizeStatus(userAttendee.status),
        userEmail: userAttendee.email
      }
    }
  }

  if (effectiveOrganizerEmail && !userIsOrganizer) {
    return {
      isInvited: true,
      canRespond: ev.source !== 'ics',
      currentStatus: ev.status === 'tentative' ? 'tentative' : undefined,
      userEmail: ev.accountEmail
    }
  }

  return { isInvited: false, canRespond: false }
}

export function isClassicOutlookEvent(
  ev: Pick<RichCalendarEvent, 'calendarId' | 'source' | 'accountId'>,
  accounts?: Pick<Account, 'id' | 'provider'>[]
): boolean {
  if (ev.calendarId.startsWith('outlook:')) return true
  if (accounts && accounts.some((a) => a.id === ev.accountId && a.provider === 'outlook-local')) {
    return true
  }
  return false
}

export const RECURRENCE_OPTIONS: { value: string; label: string }[] = [
  { value: '', label: 'Does not repeat' },
  { value: 'FREQ=DAILY', label: 'Daily' },
  { value: 'FREQ=WEEKLY', label: 'Weekly' },
  { value: 'FREQ=MONTHLY', label: 'Monthly' }
]

export function normalizeRecurrenceRule(raw?: string): string {
  if (!raw) return ''
  const cleaned = raw.trim().replace(/^RRULE:/i, '').toUpperCase()
  if (!cleaned) return ''
  if (cleaned === 'FREQ=DAILY' || cleaned === 'FREQ=WEEKLY' || cleaned === 'FREQ=MONTHLY') {
    return cleaned
  }
  if (cleaned.startsWith('FREQ=DAILY')) return 'FREQ=DAILY'
  if (cleaned.startsWith('FREQ=WEEKLY')) return 'FREQ=WEEKLY'
  if (cleaned.startsWith('FREQ=MONTHLY')) return 'FREQ=MONTHLY'
  return cleaned
}

const DEFAULT_TIMEZONES = [
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Anchorage',
  'Pacific/Honolulu',
  'America/Toronto',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Europe/Stockholm',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
  'Pacific/Auckland'
]

export function getLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export function getTimeZoneOptions(currentTz?: string): string[] {
  const local = getLocalTimeZone()
  const out: string[] = []
  const seen = new Set<string>()
  const add = (tz?: string) => {
    const trimmed = tz?.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }
  add(currentTz)
  add(local)
  for (const tz of DEFAULT_TIMEZONES) add(tz)
  return out
}

/**
 * Computes side-by-side column positions for overlapping timed events on a single day.
 */
export function layoutDayTimedEvents(
  items: MergedCalendarEvent[],
  dayStartMs: number,
  hourHeightPx: number
): PositionedEvent[] {
  const dayEndMs = addDays(startOfDay(new Date(dayStartMs)), 1).getTime()
  const sorted = [...items].sort((a, b) => {
    if (a.primary.startAt !== b.primary.startAt) return a.primary.startAt - b.primary.startAt
    const durA = a.primary.endAt - a.primary.startAt
    const durB = b.primary.endAt - b.primary.startAt
    if (durA !== durB) return durB - durA
    return a.primary.title.localeCompare(b.primary.title)
  })

  type Entry = {
    item: MergedCalendarEvent
    startMin: number
    endMin: number
    col: number
    colCount: number
  }

  const entries: Entry[] = sorted.map((item) => {
    const clampedStart = Math.max(item.primary.startAt, dayStartMs)
    const clampedEnd = Math.min(Math.max(item.primary.endAt, clampedStart + 15 * 60_000), dayEndMs)
    const startMin = (clampedStart - dayStartMs) / 60_000
    const endMin = Math.max(startMin + 20, (clampedEnd - dayStartMs) / 60_000)
    return { item, startMin, endMin, col: 0, colCount: 1 }
  })

  // Cluster overlapping intervals and assign columns greedily per cluster
  let cluster: Entry[] = []
  let clusterEnd = -1

  const finalizeCluster = (group: Entry[]) => {
    if (group.length === 0) return
    const colEndTimes: number[] = []
    for (const e of group) {
      let placed = false
      for (let c = 0; c < colEndTimes.length; c++) {
        if (colEndTimes[c] <= e.startMin) {
          e.col = c
          colEndTimes[c] = e.endMin
          placed = true
          break
        }
      }
      if (!placed) {
        e.col = colEndTimes.length
        colEndTimes.push(e.endMin)
      }
    }
    const total = Math.max(1, colEndTimes.length)
    for (const e of group) {
      e.colCount = total
    }
  }

  for (const e of entries) {
    if (cluster.length === 0 || e.startMin < clusterEnd) {
      cluster.push(e)
      clusterEnd = Math.max(clusterEnd, e.endMin)
    } else {
      finalizeCluster(cluster)
      cluster = [e]
      clusterEnd = e.endMin
    }
  }
  finalizeCluster(cluster)

  return entries.map((e) => ({
    item: e.item,
    topPx: (e.startMin / 60) * hourHeightPx,
    heightPx: Math.max(24, ((e.endMin - e.startMin) / 60) * hourHeightPx - 2),
    col: e.col,
    colCount: e.colCount
  }))
}
