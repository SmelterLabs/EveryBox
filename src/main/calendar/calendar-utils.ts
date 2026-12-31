import { createHash } from 'crypto'
import type ICAL from 'ical.js'
import { getIcal, withinRecurLimits, type RecurAllowance } from './ical-loader'
import { decodeHtmlEntities } from '../../shared/html-entities'
import { walkHtml } from '../../shared/html-text'
import type { CalendarEvent } from '../../shared/types'

const MEETING_URL_REGEX =
  /https?:\/\/(?:(?:[\w-]+\.)*zoom\.us\/(?:j|w|s|my)\/[^\s<>"']+|meet\.google\.com\/[a-z0-9-]+(?:[^\s<>"']*)?|teams\.microsoft\.com\/l\/meetup-join\/[^\s<>"']+|teams\.live\.com\/meet\/[^\s<>"']+|aka\.ms\/JoinTeamsMeeting[^\s<>"']*|(?:[\w-]+\.)*webex\.com\/(?:meet|join|[\w.-]+\/j\.php)[^\s<>"']*|(?:[\w-]+\.)*webex\.com\/[^\s<>"']+|(?:global\.)?gotomeeting\.com\/join\/[^\s<>"']+|meet\.goto\.com\/[^\s<>"']+|whereby\.com\/[^\s<>"']+|bluejeans\.com\/[^\s<>"']+|chime\.aws\/[^\s<>"']+|meet\.jit\.si\/[^\s<>"']+|meetings\.ringcentral\.com\/j\/[^\s<>"']+|app\.gather\.town\/app\/[^\s<>"']+|cal\.com\/video\/[^\s<>"']+|hangouts\.google\.com\/[^\s<>"']+)/i

// `[^<>]` keeps each try inside one tag, so the scan stays linear on unclosed tags
const HTML_TAG_REGEX = /<(?:a|p|div|br|span|ul|ol|li|b|strong|i|em|h[1-6]|table|tr|td|html|body)\b[^<>]*>/i

// Invite and feed values are cut to these lengths where they are read, so nothing after them
// runs on more than this much text (real links are well under 2 KB, real descriptions a few KB)
const MAX_URL_CHARS = 4096
const MAX_DESCRIPTION_CHARS = 64 * 1024
const MAX_TITLE_CHARS = 1024
const MAX_LOCATION_CHARS = 4096
const MAX_NAME_CHARS = 512
const MAX_ATTENDEES = 500
const MAX_ATTACHMENTS = 50
// An id is stored twice with every occurrence; a longer one is kept as its hash
const MAX_UID_CHARS = 512

/** The id a meeting is stored under. */
export const storedUid = (uid: string): string => (uid.length > MAX_UID_CHARS ? createHash('sha256').update(uid).digest('hex') : uid)
const MAX_MISSING_LINKS = 20
// ical.js walks a duration month by month, so one longer than this (ten years) is not used
const MAX_DURATION_SECONDS = 10 * 366 * 24 * 3600

// A value longer than MAX_URL_CHARS is not a link and comes back empty
export function cleanExtractedUrl(raw: string): string {
  if (raw.length > MAX_URL_CHARS) return ''
  let url = decodeHtmlEntities(raw).trim()
  // Strip wrapping angle brackets, then trailing sentence punctuation with a backward walk
  // (an end-anchored pattern would rescan a long punctuation run from every position)
  url = url.replace(/^[<("']+/, '')
  let end = url.length
  while (end > 0 && '>.,;!?\'"])'.includes(url[end - 1])) end -= 1
  url = url.slice(0, end)
  // Balance unmatched closing parens if any remain
  while (url.endsWith(')') && (url.match(/\(/g)?.length || 0) < (url.match(/\)/g)?.length || 0)) {
    url = url.slice(0, -1)
  }
  return url
}

const hrefOf = (rawTag: string): string => {
  const m = rawTag.match(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i)
  return cleanExtractedUrl(m?.[1] || m?.[2] || m?.[3] || '')
}

export function extractHrefUrls(html: string): string[] {
  if (!html) return []
  const urls: string[] = []
  walkHtml(html, {
    text: () => {},
    tag: (name, raw) => {
      if (name !== 'a') return
      const candidate = hrefOf(raw)
      if (/^https?:\/\//i.test(candidate)) urls.push(candidate)
    }
  })
  return urls
}

export function extractMeetingUrl(text: string, html?: string): string | undefined {
  // Check explicit hrefs in HTML first (most reliable for Teams/Zoom "Click here to join" links)
  if (html) {
    for (const href of extractHrefUrls(html)) {
      const m = href.match(MEETING_URL_REGEX)
      if (m) return cleanExtractedUrl(m[0])
    }
    const htmlMatch = html.match(MEETING_URL_REGEX)
    if (htmlMatch) return cleanExtractedUrl(htmlMatch[0])
  }
  if (text) {
    const textMatch = text.match(MEETING_URL_REGEX)
    if (textMatch) return cleanExtractedUrl(textMatch[0])
  }
  return undefined
}

export function looksLikeHtml(value?: string): boolean {
  return Boolean(value && HTML_TAG_REGEX.test(value))
}

/**
 * Convert HTML event descriptions into readable plain text while preserving every
 * `<a href="https://...">label</a>` URL so plain-text renderers never lose clickable links.
 * One linear walk over the markup, so hostile descriptions cost no more than their length.
 */
export function htmlToPlainTextWithLinks(html: string): string {
  if (!html) return ''
  let out = ''
  // Set inside the walk callbacks, so it is typed by assertion rather than narrowed to null
  let link = null as { href: string; label: string } | null
  const endLink = () => {
    if (!link) return
    const { href } = link
    const label = decodeHtmlEntities(link.label).replace(/\s+/g, ' ').trim()
    link = null
    if (!/^https?:\/\//i.test(href)) {
      out += label
      return
    }
    // Avoid duplicating URL if label is already the URL (or a prefix of it)
    const normLabel = label.replace(/\/$/, '').toLowerCase()
    const normHref = href.replace(/\/$/, '').toLowerCase()
    if (!label || normLabel === normHref || normHref.includes(normLabel) || normLabel.includes(normHref)) {
      out += href
    } else {
      out += `${label} (${href})`
    }
  }
  walkHtml(html, {
    text: (text) => {
      if (link) link.label += text
      else out += text
    },
    tag: (name, raw) => {
      if (name === 'a' && /\bhref\s*=/i.test(raw)) {
        // An anchor left open is shown as its plain label, as an unmatched one always was
        if (link) out += link.label
        link = { href: hrefOf(raw), label: '' }
      } else if (name === '/a') {
        endLink()
      } else if (link) {
        // Markup inside a link label is dropped
      } else if (name === 'br') {
        out += '\n'
      } else if (/^\/(?:p|div|tr|li|h[1-6]|blockquote)$/.test(name)) {
        out += '\n'
      } else if (name === 'li') {
        out += '• '
      } else if (name === 'hr') {
        out += '\n---\n'
      }
    }
  })
  if (link) out += link.label

  return decodeHtmlEntities(out)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function normalizeEventDescription(
  rawDescription?: string,
  rawHtml?: string
): { description: string; descriptionHtml?: string } {
  const cutHtml = rawHtml?.slice(0, MAX_DESCRIPTION_CHARS).trim()
  const cutText = rawDescription?.slice(0, MAX_DESCRIPTION_CHARS).trim()
  const htmlCandidate = cutHtml || (cutText && looksLikeHtml(cutText) ? cutText : undefined)

  let plain = cutText || ''
  if (plain && looksLikeHtml(plain)) {
    plain = htmlToPlainTextWithLinks(plain)
  }

  if (htmlCandidate) {
    const htmlPlain = htmlToPlainTextWithLinks(htmlCandidate)
    if (!plain) {
      plain = htmlPlain
    } else {
      // Ensure any important http(s) hrefs present in HTML (e.g. Teams join links) are not missing from plain text
      const meetingLinks = [...new Set(extractHrefUrls(htmlCandidate))].filter((u) => MEETING_URL_REGEX.test(u))
      const importantMissing = meetingLinks.slice(0, MAX_MISSING_LINKS).filter((u) => !plain.includes(u))
      if (importantMissing.length > 0) {
        plain = `${plain}\n\n${importantMissing.join('\n')}`.trim()
      }
    }
  }

  return {
    description: plain,
    descriptionHtml: htmlCandidate
  }
}

export function normalizeAttendeeStatus(raw?: string | number | null): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw === 'number') {
    // Outlook OlResponseStatus: 0=None, 1=Organized, 2=Tentative, 3=Accepted, 4=Declined, 5=NotResponded
    if (raw === 3) return 'accepted'
    if (raw === 4) return 'declined'
    if (raw === 2) return 'tentative'
    if (raw === 1) return 'accepted'
    if (raw === 5) return 'needsAction'
    return undefined
  }
  const s = String(raw).trim().toLowerCase()
  if (s === 'accepted') return 'accepted'
  if (s === 'declined') return 'declined'
  if (s === 'tentative') return 'tentative'
  if (s === 'needs-action' || s === 'needsaction' || s === 'notresponded' || s === 'delegated') {
    return 'needsAction'
  }
  return s || undefined
}

export function normalizeEventStatus(raw?: string | null): CalendarEvent['status'] {
  const s = String(raw || '').trim().toLowerCase()
  if (s === 'cancelled' || s === 'canceled') return 'cancelled'
  if (s === 'tentative') return 'tentative'
  return 'confirmed'
}

export interface ParsedIcsVEventDetails {
  uid: string
  title: string
  description: string
  descriptionHtml?: string
  location: string
  meetingUrl?: string
  htmlLink?: string
  organizer?: { name?: string; email: string }
  attendees: CalendarEvent['attendees']
  attachments: NonNullable<CalendarEvent['attachments']>
  status: CalendarEvent['status']
  allDay: boolean
  startAt: number
  endAt: number
  isRecurring: boolean
  recurrenceIdMs?: number
}

function stripMailto(val: string): string {
  return val.replace(/^mailto:/i, '').trim()
}

function filenameFromUrl(url: string): string {
  try {
    const parsed = new URL(url)
    const seg = parsed.pathname.split('/').filter(Boolean).pop()
    return seg ? decodeURIComponent(seg) : 'Attachment'
  } catch {
    return 'Attachment'
  }
}

/** Throws when the event's dates take too long to work out (see withinRecurLimits). */
export function extractIcsVEventDetails(
  vevent: ICAL.Component,
  allowance?: RecurAllowance
): ParsedIcsVEventDetails | null {
  const ical = getIcal()
  const duration = vevent.getFirstPropertyValue('duration') as ICAL.Duration | null
  if (duration && !(Math.abs(duration.toSeconds()) <= MAX_DURATION_SECONDS)) vevent.removeAllProperties('duration')

  // Converting a date can expand the rules of the time zone the calendar defines for it
  const times = withinRecurLimits(() => {
    // Without the option, every event would gather the changed occurrences of all the others
    const event = new ical.Event(vevent, { exceptions: [] })
    if (!event.startDate) return null
    const recurrenceId = vevent.getFirstPropertyValue('recurrence-id') as ICAL.Time | null
    return {
      event,
      startAt: event.startDate.toJSDate().getTime(),
      rawEndAt: event.endDate.toJSDate().getTime(),
      recurrenceIdMs: typeof recurrenceId?.toJSDate === 'function' ? recurrenceId.toJSDate().getTime() : undefined
    }
  }, allowance)
  if (!times) return null
  const { event: ev, startAt, rawEndAt, recurrenceIdMs } = times
  const endAt = rawEndAt > startAt ? rawEndAt : startAt + 3600_000
  const fullUid = ev.uid || `${startAt}-${ev.summary || 'event'}`
  const uid = storedUid(fullUid)

  // Description + X-ALT-DESC (HTML)
  const altDescProp = vevent.getFirstProperty('x-alt-desc')
  const rawAltDesc = altDescProp ? String(altDescProp.getFirstValue() || '').slice(0, MAX_DESCRIPTION_CHARS) : undefined
  const { description, descriptionHtml } = normalizeEventDescription(
    (ev.description || '').slice(0, MAX_DESCRIPTION_CHARS),
    rawAltDesc
  )

  // Organizer
  const orgProp = vevent.getFirstProperty('organizer')
  let organizer: { name?: string; email: string } | undefined
  if (orgProp) {
    const orgEmail = stripMailto(String(orgProp.getFirstValue() || '').slice(0, MAX_NAME_CHARS))
    const orgCn = orgProp.getParameter('cn') ? String(orgProp.getParameter('cn')).slice(0, MAX_NAME_CHARS).trim() : undefined
    if (orgEmail || orgCn) {
      organizer = { name: orgCn || undefined, email: orgEmail }
    }
  }

  // Attendees (CN + PARTSTAT + ROLE)
  const attendees: CalendarEvent['attendees'] = []
  const seenEmails = new Set<string>()
  for (const prop of vevent.getAllProperties('attendee')) {
    if (attendees.length >= MAX_ATTENDEES) break
    const email = stripMailto(String(prop.getFirstValue() || '').slice(0, MAX_NAME_CHARS))
    const cn = prop.getParameter('cn') ? String(prop.getParameter('cn')).slice(0, MAX_NAME_CHARS).trim() : undefined
    if (!email && !cn) continue
    const key = (email || cn || '').toLowerCase()
    if (seenEmails.has(key)) continue
    seenEmails.add(key)

    const partstat = prop.getParameter('partstat')
    const role = prop.getParameter('role') ? String(prop.getParameter('role')).toUpperCase() : ''
    const isOrganizer = Boolean(organizer?.email && email && organizer.email.toLowerCase() === email.toLowerCase())

    attendees.push({
      name: cn || undefined,
      email,
      status: normalizeAttendeeStatus(partstat ? String(partstat) : undefined),
      optional: role === 'OPT-PARTICIPANT' ? true : undefined,
      organizer: isOrganizer ? true : undefined
    })
  }

  // Attachments (ATTACH with http(s) URI)
  const attachments: NonNullable<CalendarEvent['attachments']> = []
  const seenAttUrls = new Set<string>()
  for (const prop of vevent.getAllProperties('attach')) {
    if (attachments.length >= MAX_ATTACHMENTS) break
    const val = cleanExtractedUrl(String(prop.getFirstValue() || ''))
    if (!/^https?:\/\//i.test(val) || seenAttUrls.has(val)) continue
    seenAttUrls.add(val)
    const filenameParam = prop.getParameter('filename') || prop.getParameter('x-filename')
    const fmtType = prop.getParameter('fmttype')
    attachments.push({
      title: (filenameParam ? String(filenameParam) : filenameFromUrl(val)).slice(0, MAX_NAME_CHARS),
      fileUrl: val,
      mimeType: fmtType ? String(fmtType).slice(0, MAX_NAME_CHARS) : undefined
    })
  }

  // Meeting URL & htmlLink from explicit ICS conference/URL properties first, then regex fallback
  const readUrlProp = (name: string): string | undefined => {
    const p = vevent.getFirstProperty(name)
    if (!p) return undefined
    const v = cleanExtractedUrl(String(p.getFirstValue() || ''))
    return /^https?:\/\//i.test(v) ? v : undefined
  }

  const teamsProp = readUrlProp('x-microsoft-skypeteamsmeetingurl')
  const googleConfProp = readUrlProp('x-google-conference')
  let conferenceProp: string | undefined
  for (const cp of vevent.getAllProperties('conference')) {
    const v = cleanExtractedUrl(String(cp.getFirstValue() || ''))
    if (/^https?:\/\//i.test(v)) {
      conferenceProp = v
      break
    }
  }
  const urlProp = readUrlProp('url')

  const location = (ev.location || '').slice(0, MAX_LOCATION_CHARS).trim()
  const meetingUrl =
    teamsProp ||
    googleConfProp ||
    conferenceProp ||
    (urlProp && extractMeetingUrl(urlProp)) ||
    extractMeetingUrl(`${location}\n${description}`, descriptionHtml)

  const htmlLink = urlProp && urlProp !== meetingUrl ? urlProp : undefined

  const statusProp = vevent.getFirstPropertyValue('status')
  const status = normalizeEventStatus(statusProp ? String(statusProp) : undefined)

  return {
    uid,
    title: (ev.summary || '').slice(0, MAX_TITLE_CHARS).trim() || '(No title)',
    description,
    descriptionHtml,
    location,
    meetingUrl,
    htmlLink,
    organizer,
    attendees,
    attachments,
    status,
    allDay: Boolean(ev.startDate.isDate),
    startAt,
    endAt,
    isRecurring: ev.isRecurring(),
    recurrenceIdMs
  }
}
