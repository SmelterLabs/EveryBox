import { getLocalTimeZone, isValidTimeZone, shortTimeZoneName, stripHoldPrefix } from './availability'

export const MAX_SCHEDULING_HOLD_SLOTS = 20

export type SchedulingHoldSlotStatus = 'held' | 'confirmed' | 'released'
export type SchedulingHoldBatchStatus = 'active' | 'confirmed' | 'released'

export interface SchedulingHoldSlot {
  eventId: string
  startAt: number
  endAt: number
  status: SchedulingHoldSlotStatus
}

export interface SchedulingHoldBatch {
  id: string
  accountId: string
  threadId?: string | null
  draftKey?: string | null
  sentAt?: number | null
  subject: string
  recipients: string[]
  title: string
  timeZone: string
  secondaryTimeZone?: string | null
  status: SchedulingHoldBatchStatus
  confirmedEventId?: string | null
  slots: SchedulingHoldSlot[]
  createdAt: number
  updatedAt: number
  /** Mobile-side provenance: kept on this device or synced with EveryBox Desktop. */
  origin?: 'device' | 'desktop'
}

export interface CreateSchedulingHoldBatchPayload {
  accountId: string
  threadId?: string | null
  draftKey?: string | null
  sentAt?: number | null
  subject: string
  recipients: string[]
  title: string
  timeZone?: string
  secondaryTimeZone?: string | null
  slots: Array<{ startAt: number; endAt: number }>
}

export interface FinalizeSchedulingHoldsOnSendPayload {
  batchIds: string[]
  accountId?: string
  threadId?: string | null
  subject?: string
  recipients?: string[]
  sentAt?: number
}

export interface CreateSchedulingHoldsResult {
  ok: boolean
  batch?: SchedulingHoldBatch
  created: number
  failed: number
  error?: string
}

export interface ConfirmSchedulingHoldPayload {
  batchId: string
  eventId: string
  title?: string
  attendees?: string[]
  description?: string
  sendUpdates?: 'all' | 'none'
}

export interface ConfirmSchedulingHoldResult {
  ok: boolean
  confirmedEventId?: string
  releasedCount?: number
  failedReleaseCount?: number
  batch?: SchedulingHoldBatch
  error?: string
}

export interface ReleaseSchedulingHoldsResult {
  ok: boolean
  releasedCount: number
  failedCount: number
  error?: string
}

export interface HoldThreadMatchTarget {
  threadId: string
  accountId: string
  subject: string
  participantEmails: ReadonlyArray<string>
  /** Latest non-draft message timestamp on the thread; prevents matching pre-existing older threads. */
  lastMessageAt?: number
  /** Non-draft message dates sent by the user on this thread; tightens high-confidence binding. */
  outboundMessageDates?: ReadonlyArray<number>
}

export interface HoldMessageInput {
  id: string
  fromEmail?: string
  date: number
  isDraft?: boolean
  bodyText?: string
  snippet?: string
}

export interface HoldReplyMatch {
  eventId: string
  confidence: 'high' | 'medium'
  sourceMessageId: string
  excerpt: string
}

const FOURTEEN_DAYS_MS = 14 * 86_400_000
const MATCH_CLOCK_SLACK_MS = 120_000

const CALENDAR_RESOURCE_RE =
  /@(resource\.calendar\.google\.com|group\.calendar\.google\.com|group\.v\.calendar\.google\.com)$/i

export function normalizeSchedulingSubject(subject?: string): string {
  return (subject || '')
    .replace(/^\s*((re|fwd|fw)\s*:\s*)+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function normalizeEmail(raw?: string): string {
  const trimmed = (raw || '').trim()
  const angle = trimmed.match(/<([^<>]+)>/)
  return (angle ? angle[1] : trimmed).trim().toLowerCase()
}

function isUnsentDraftBatch(batch: SchedulingHoldBatch): boolean {
  return Boolean(batch.draftKey && !batch.sentAt)
}

function threadIsFreshForBatch(batch: SchedulingHoldBatch, target: HoldThreadMatchTarget): boolean {
  if (typeof target.lastMessageAt !== 'number' || !Number.isFinite(target.lastMessageAt)) return true
  const anchor = typeof batch.sentAt === 'number' && Number.isFinite(batch.sentAt) ? batch.sentAt : batch.createdAt
  return target.lastMessageAt >= anchor - MATCH_CLOCK_SLACK_MS
}

/**
 * Returns true only when an unlinked hold batch has strong enough evidence (sent, matching non-empty
 * subject + recipient, and thread activity at/after send time) to permanently persist `thread_id`.
 * Prevents unrelated or subjectless threads from hijacking a pending hold batch.
 */
export function isHighConfidenceHoldThreadBind(
  batch: SchedulingHoldBatch,
  target: HoldThreadMatchTarget
): boolean {
  if (batch.threadId) return false
  if (isUnsentDraftBatch(batch)) return false
  if (batch.accountId !== target.accountId) return false
  if (!threadIsFreshForBatch(batch, target)) return false

  const targetSubject = normalizeSchedulingSubject(target.subject)
  const batchSubject = normalizeSchedulingSubject(batch.subject)
  if (!targetSubject || !batchSubject || targetSubject !== batchSubject) return false

  const participantSet = new Set(target.participantEmails.map(normalizeEmail).filter(Boolean))
  const batchRecipients = batch.recipients.map(normalizeEmail).filter(Boolean)
  if (!batchRecipients.some((r) => participantSet.has(r))) return false

  if (Array.isArray(target.outboundMessageDates)) {
    const anchor = typeof batch.sentAt === 'number' && Number.isFinite(batch.sentAt) ? batch.sentAt : batch.createdAt
    const hasRecentOutbound = target.outboundMessageDates.some((d) => d >= anchor - MATCH_CLOCK_SLACK_MS)
    if (!hasRecentOutbound) return false
  }
  return true
}

/**
 * Returns active scheduling hold batches that belong to a thread, either via direct threadId
 * or by matching an unlinked sent compose batch to the same account, recipient, and subject.
 * Unsent draft batches never match threads until the email is actually sent.
 */
export function matchHoldBatchesForThread(
  batches: ReadonlyArray<SchedulingHoldBatch>,
  target: HoldThreadMatchTarget,
  nowMs = Date.now()
): SchedulingHoldBatch[] {
  const targetSubject = normalizeSchedulingSubject(target.subject)
  const participantSet = new Set(target.participantEmails.map(normalizeEmail).filter(Boolean))
  const matched: SchedulingHoldBatch[] = []

  for (const batch of batches) {
    if (batch.status !== 'active') continue
    if (isUnsentDraftBatch(batch)) continue
    const activeSlots = batch.slots.filter((s) => s.status === 'held')
    if (activeSlots.length === 0) continue
    // Keep old conversations calm: hide batches where every held slot ended more than 24h ago
    if (activeSlots.every((s) => s.endAt < nowMs - 86_400_000)) continue

    if (batch.threadId && batch.threadId === target.threadId && batch.accountId === target.accountId) {
      matched.push(batch)
      continue
    }

    if (!batch.threadId && batch.accountId === target.accountId) {
      if (!threadIsFreshForBatch(batch, target)) continue
      const batchRecipients = batch.recipients.map(normalizeEmail).filter(Boolean)
      const sharesRecipient = batchRecipients.some((r) => participantSet.has(r))
      if (!sharesRecipient) continue

      const batchSubject = normalizeSchedulingSubject(batch.subject)
      const subjectMatches = Boolean(targetSubject && batchSubject && targetSubject === batchSubject)
      const recentWithFutureSlot =
        !batchSubject &&
        nowMs - batch.createdAt <= FOURTEEN_DAYS_MS &&
        activeSlots.some((s) => s.endAt >= nowMs - 3_600_000)

      if (subjectMatches || recentWithFutureSlot) {
        matched.push(batch)
      }
    }
  }

  return matched.sort((a, b) => b.createdAt - a.createdAt)
}

/**
 * Strips quoted reply history so we only inspect the recipient's newly written text
 * and never falsely match our own proposed time slots echoed at the bottom of the email.
 */
export function stripQuotedReplyText(raw: string): string {
  if (!raw) return ''
  const normalized = raw.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const kept: string[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()

    // Classic quote prefix
    if (trimmed.startsWith('>')) continue

    // Stop at standard reply/forward header boundaries
    if (/^on\s+.{4,120}\s+wrote\s*:$/i.test(trimmed)) break
    if (/^-{2,}\s*(original message|forwarded message)\s*-{2,}$/i.test(trimmed)) break
    if (/^_{4,}$/.test(trimmed)) break
    if (/^from\s*:/i.test(trimmed) && i + 1 < lines.length && /^(sent|date|to)\s*:/i.test(lines[i + 1].trim())) {
      break
    }
    // Common two-line Gmail/Apple quote header
    if (/^on\s+.{4,120}$/i.test(trimmed) && i + 1 < lines.length && /wrote\s*:$/i.test(lines[i + 1].trim())) {
      break
    }

    kept.push(line)
  }

  return kept.join('\n').trim()
}

interface SlotZonedParts {
  weekdayIndex: number // 0=Sun..6=Sat
  monthIndex: number // 0=Jan..11=Dec
  dayOfMonth: number
  hour24: number
  minute: number
  dayKey: string
}

const WEEKDAY_TOKENS: ReadonlyArray<readonly [number, RegExp]> = [
  [0, /\b(?:sunday|sun)\b/i],
  [1, /\b(?:monday|mon)\b/i],
  [2, /\b(?:tuesday|tues|tue)\b/i],
  [3, /\b(?:wednesday|wed)\b/i],
  [4, /\b(?:thursday|thurs|thur|thu)\b/i],
  [5, /\b(?:friday|fri)\b/i],
  [6, /\b(?:saturday|sat)\b/i]
]

const MONTH_MAP: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11
}

const WEEKDAY_SHORT_TO_INDEX: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6
}

// Unambiguous timezone tokens that do not collide with English/French/German prose
const EXPLICIT_TZ_UNAMBIGUOUS_HINTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:edt|eastern\s+(?:time|standard|daylight))\b/i, 'America/New_York'],
  [/\b(?:cdt|central\s+(?:time|standard|daylight))\b/i, 'America/Chicago'],
  [/\b(?:mdt|mountain\s+(?:time|standard|daylight))\b/i, 'America/Denver'],
  [/\b(?:pdt|pacific\s+(?:time|standard|daylight))\b/i, 'America/Los_Angeles'],
  [/\b(?:utc|gmt)\b/i, 'UTC'],
  [/\b(?:uk|london)\s+time\b/i, 'Europe/London'],
  [/\b(?:cest|(?:berlin|paris)\s+time)\b/i, 'Europe/Berlin'],
  [/\bindia\s+time\b/i, 'Asia/Kolkata'],
  [/\btokyo\s+time\b/i, 'Asia/Tokyo'],
  [/\b(?:aedt|aest|sydney\s+time)\b/i, 'Australia/Sydney']
]

// Case-sensitive 3-letter timezone codes (avoiding lowercase French 'est' / German 'ist')
const EXPLICIT_TZ_UPPERCASE_HINTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bEST\b/, 'America/New_York'],
  [/\bCST\b/, 'America/Chicago'],
  [/\bMST\b/, 'America/Denver'],
  [/\bPST\b/, 'America/Los_Angeles'],
  [/\bBST\b/, 'Europe/London'],
  [/\bCET\b/, 'Europe/Berlin'],
  [/\bIST\b/, 'Asia/Kolkata'],
  [/\bJST\b/, 'Asia/Tokyo']
]

// Short 2-letter codes or single region words only count when paired with a clock time or uppercase TZ syntax
const EXPLICIT_TZ_CONTEXTUAL_HINTS: ReadonlyArray<{
  re: RegExp
  iana?: string
  requireClockTime?: boolean
}> = [
  { re: /(?:\d(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?|\bnoon)\s*(?:et|est|eastern)\b/i, iana: 'America/New_York' },
  { re: /(?:\d(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?|\bnoon)\s*(?:ct|cst|central)\b/i, iana: 'America/Chicago' },
  { re: /(?:\d(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?|\bnoon)\s*(?:mt|mst|mountain)\b/i, iana: 'America/Denver' },
  { re: /(?:\d(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?|\bnoon)\s*(?:pt|pst|pacific)\b/i, iana: 'America/Los_Angeles' },
  { re: /(?:\d(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?|\bnoon)\s*(bst|cet|ist|jst)\b/i },
  { re: /\((ET|CT|MT|PT)\)/ },
  { re: /\b(?:in\s+)?(ET|CT|MT|PT)\b/, requireClockTime: true }
]

const SHORT_CODE_TO_IANA: Record<string, string> = {
  et: 'America/New_York',
  est: 'America/New_York',
  edt: 'America/New_York',
  eastern: 'America/New_York',
  ct: 'America/Chicago',
  cst: 'America/Chicago',
  cdt: 'America/Chicago',
  central: 'America/Chicago',
  mt: 'America/Denver',
  mst: 'America/Denver',
  mdt: 'America/Denver',
  mountain: 'America/Denver',
  pt: 'America/Los_Angeles',
  pst: 'America/Los_Angeles',
  pdt: 'America/Los_Angeles',
  pacific: 'America/Los_Angeles',
  bst: 'Europe/London',
  cet: 'Europe/Berlin',
  ist: 'Asia/Kolkata',
  jst: 'Asia/Tokyo'
}

const NEGATION_RE =
  /\b(can't|cannot|cant|won't|wont|doesn't work|does not work|don't work|do not work|doesn't fit|does not fit|won't fit|not available|unavailable|unable|no longer|neither|nor|none of (?:those|these|them)|conflict|conflicts|busy|booked|skip|pass on|instead of|no good|out of office|ooo|won't make|can't make|cannot make|cant make|not free|not going to work|isn't going to work|cancel|cancelled|canceled|retract|scratch|rule out)\b/i

const GENERAL_REJECTION_RE =
  /\b(none of (?:those|these|them)(?:\s+(?:times?|slots?|options?))?\s+(?:work|works|fit|fits|will work)|neither\b.*?\b(?:work|works|fit|fits|available|good)|can't make any|cannot make any|cant make any|no longer (?:available|free|works?)|have to reschedule|need to reschedule|let'?s reschedule|cancel(?:led|ed)?\s+(?:the\s+)?(?:meeting|call|hold|holds))\b/i

function zonedPartsFor(ms: number, timeZone: string): SlotZonedParts {
  const validTz = isValidTimeZone(timeZone) ? timeZone : getLocalTimeZone()
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: validTz,
    weekday: 'short',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hourCycle: 'h23'
  })
  const parts = fmt.formatToParts(new Date(ms))
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? ''
  const wd = WEEKDAY_SHORT_TO_INDEX[get('weekday').slice(0, 3).toLowerCase()] ?? 0
  const year = get('year')
  const monthNum = Math.max(1, Math.min(12, parseInt(get('month'), 10) || 1))
  const dayNum = Math.max(1, Math.min(31, parseInt(get('day'), 10) || 1))
  const rawHour = parseInt(get('hour'), 10) || 0
  const hour24 = rawHour === 24 ? 0 : rawHour
  const minute = parseInt(get('minute'), 10) || 0
  return {
    weekdayIndex: wd,
    monthIndex: monthNum - 1,
    dayOfMonth: dayNum,
    hour24,
    minute,
    dayKey: `${year}-${String(monthNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`
  }
}

/** DST-invariant calendar day arithmetic on a YYYY-MM-DD dayKey. */
export function addCalendarDaysToDayKey(dayKey: string, deltaDays: number): string {
  const m = dayKey.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return dayKey
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays))
  const y = dt.getUTCFullYear()
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const d = String(dt.getUTCDate()).padStart(2, '0')
  return `${y}-${mo}-${d}`
}

interface ParsedClockTime {
  hour24: number
  minute: number
  explicitMeridiem: boolean
}

function normalizeTimeTokens(text: string): string {
  return text
    // Normalize tight and spaced dotted meridiem ('2:30p.m.', '2:30 p.m.', '2p.m.')
    .replace(/(\d)\s*([ap])\.\s*m\.?(?=$|[^a-z])/gi, '$1 $2m')
    .replace(/\b([ap])\.\s*m\.(?=$|[^a-z])/gi, '$1m')
    // Protect em/en dashes inside time ranges ('2:00 — 2:30pm', '2pm—3pm', '14:00—14:30')
    .replace(
      /(\b(?:1[0-2]|0?[1-9]|[01]?\d|2[0-3])(?::[0-5]\d)?\s*(?:am|pm)?)\s*(?:–|—)\s*((?:1[0-2]|0?[1-9]|[01]?\d|2[0-3])(?::[0-5]\d)?\s*(?:am|pm)?)(?=$|[^a-z0-9])/gi,
      (full, left: string, right: string) => {
        if (/(:|am|pm)/i.test(left) || /(:|am|pm)/i.test(right)) {
          return `${left} - ${right}`
        }
        return full
      }
    )
}

function extractClockTimes(clause: string): ParsedClockTime[] {
  const times: ParsedClockTime[] = []
  const normalized = normalizeTimeTokens(clause)
  if (/\bnoon\b/i.test(normalized)) {
    times.push({ hour24: 12, minute: 0, explicitMeridiem: true })
  }

  // Strip parsed ranges so the end time of '2-2:30pm' or '2:00 – 2:30 PM' does not falsely match a later slot
  let remaining = normalized
  const reRange =
    /\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)?\s*(?:–|—|-|to)\s*(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)(?=$|[^a-z0-9])/gi
  let m: RegExpExecArray | null
  while ((m = reRange.exec(normalized)) !== null) {
    const startH12 = parseInt(m[1], 10)
    const startMin = m[2] ? parseInt(m[2], 10) : 0
    const endH12 = parseInt(m[4], 10)
    const endIsPm = m[6].toLowerCase().startsWith('p')
    let startIsPm: boolean
    if (m[3]) {
      startIsPm = m[3].toLowerCase().startsWith('p')
    } else if (endIsPm && startH12 <= 11 && endH12 === 12) {
      // e.g. '11:30 - 12:00 PM' starts in AM
      startIsPm = false
    } else if (endIsPm && startH12 > endH12 && startH12 !== 12) {
      // e.g. '11:30 - 1:00 PM' starts in AM
      startIsPm = false
    } else {
      startIsPm = endIsPm
    }
    const hour24 = startIsPm ? (startH12 === 12 ? 12 : startH12 + 12) : startH12 === 12 ? 0 : startH12
    times.push({ hour24, minute: startMin, explicitMeridiem: true })
  }
  remaining = remaining.replace(reRange, ' ')

  // Strip 24-hour ranges ('14:00 - 14:30', '09:30 to 10:00') so end times do not falsely match adjacent holds
  const reRange24 = /\b([01]?\d|2[0-3]):([0-5]\d)\s*(?:–|—|-|to)\s*([01]?\d|2[0-3]):([0-5]\d)(?!\s*(?:a\.?m\.?|p\.?m\.?))(?=$|[^a-z0-9])/gi
  while ((m = reRange24.exec(remaining)) !== null) {
    const h = parseInt(m[1], 10)
    const min = parseInt(m[2], 10)
    times.push({ hour24: h, minute: min, explicitMeridiem: h >= 13 || h === 0 })
  }
  remaining = remaining.replace(reRange24, ' ')

  // 12-hour times: 2pm, 2:30 pm, 10:00am, 2:30p.m.
  const re12 = /\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)(?=$|[^a-z0-9])/gi
  while ((m = re12.exec(remaining)) !== null) {
    const h12 = parseInt(m[1], 10)
    const min = m[2] ? parseInt(m[2], 10) : 0
    const isPm = m[3].toLowerCase().startsWith('p')
    const hour24 = isPm ? (h12 === 12 ? 12 : h12 + 12) : h12 === 12 ? 0 : h12
    times.push({ hour24, minute: min, explicitMeridiem: true })
  }

  // 24-hour times with colon: 14:00, 09:30, 15:45 (skip if immediately followed by am/pm already parsed)
  const re24 = /\b([01]?\d|2[0-3]):([0-5]\d)(?!\s*(?:a\.?m\.?|p\.?m\.?))\b/gi
  while ((m = re24.exec(remaining)) !== null) {
    const h = parseInt(m[1], 10)
    const min = parseInt(m[2], 10)
    times.push({ hour24: h, minute: min, explicitMeridiem: h >= 13 || h === 0 })
  }

  // Bare 'at 2' / 'at 10' (without colon or am/pm)
  const reBare = /\bat\s+(1[0-2]|[1-9])(?!\s*[:\d]|\s*(?:a\.?m\.?|p\.?m\.?))\b/gi
  while ((m = reBare.exec(remaining)) !== null) {
    const h = parseInt(m[1], 10)
    times.push({ hour24: h, minute: 0, explicitMeridiem: false })
  }

  return times
}

function splitReplyClauses(text: string): string[] {
  // Normalize dotted time/date abbreviations and protect time-range em-dashes before splitting
  let normalized = normalizeTimeTokens(text).replace(
    /\b(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\./gi,
    '$1'
  )
  // Protect commas inside date expressions ('Tue, Jan 5' or 'January 5, 2027') and ', or' lists
  const COMMA_KEEP = '\u0001'
  normalized = normalized
    .replace(
      /\b(sunday|sun|monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat),\s+(?=(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\d))/gi,
      `$1${COMMA_KEEP} `
    )
    .replace(
      /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2}(?:st|nd|rd|th)?),\s+(\d{4})\b/gi,
      `$1 $2${COMMA_KEEP} $3`
    )
    .replace(/,\s+or\b/gi, `${COMMA_KEEP} or`)

  return normalized
    .split(/(?:[.!?\n;]+|—|\s--\s|,\s+(?:but|however|though|instead)\b|\bbut\b|\bhowever\b|,)/i)
    .map((c) => c.replace(/\u0001/g, ',').trim())
    .filter(Boolean)
}

function clockMatchesSlot(parsed: ParsedClockTime, slot: SlotZonedParts): boolean {
  if (parsed.minute !== slot.minute) return false
  if (parsed.explicitMeridiem) {
    return parsed.hour24 === slot.hour24
  }
  // Ambiguous 1..12 without am/pm matches either AM or PM equivalent
  const slot12 = slot.hour24 % 12 || 12
  const parsed12 = parsed.hour24 % 12 || 12
  return slot12 === parsed12
}

type DayHitKind = 'date' | 'weekday' | null

function clauseMentionsSlotDay(
  clause: string,
  slot: SlotZonedParts,
  msgDayKey: string,
  tomorrowDayKey: string
): DayHitKind {
  // Relative today / tomorrow anchored to message date (DST-safe calendar day)
  if (/\btoday\b/i.test(clause) && slot.dayKey === msgDayKey) return 'date'
  if (/\btomorrow\b/i.test(clause) && slot.dayKey === tomorrowDayKey) return 'date'

  // Month + Day ('Jan 5', 'January 5th')
  const mdRe = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/gi
  let m: RegExpExecArray | null
  while ((m = mdRe.exec(clause)) !== null) {
    const mon = MONTH_MAP[m[1].toLowerCase()]
    const day = parseInt(m[2], 10)
    if (mon === slot.monthIndex && day === slot.dayOfMonth) return 'date'
  }

  // Day + Month ('5 Jan', '5th January')
  const dmRe = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/gi
  while ((m = dmRe.exec(clause)) !== null) {
    const day = parseInt(m[1], 10)
    const mon = MONTH_MAP[m[2].toLowerCase()]
    if (mon === slot.monthIndex && day === slot.dayOfMonth) return 'date'
  }

  // Numeric M/D ('1/5', '01/05')
  const slashRe = /\b(1[0-2]|0?[1-9])\/([0-3]?\d)\b/g
  while ((m = slashRe.exec(clause)) !== null) {
    const mon = parseInt(m[1], 10) - 1
    const day = parseInt(m[2], 10)
    if (mon === slot.monthIndex && day === slot.dayOfMonth) return 'date'
  }

  // Weekday match (less specific than a calendar date on multi-week batches)
  for (const [idx, re] of WEEKDAY_TOKENS) {
    if (idx === slot.weekdayIndex && re.test(clause)) return 'weekday'
  }

  return null
}

const WORD_CHAR_RE = /\w/
// What may stand right before a timezone code: a clock time ('2', '10:30', '2 p.m.') or 'noon'
const ENDS_WITH_CLOCK_TIME_RE = /(?:\d\s*(?:[ap]\.?m\.?)?|\bnoon)$/i

/** True when `code` stands in the clause as a whole word, in exactly this case unless `ignoreCase`. */
function hasWholeWord(clause: string, code: string, ignoreCase = false): boolean {
  const wanted = ignoreCase ? code.toLowerCase() : code
  for (let at = 0; at + code.length <= clause.length; at += 1) {
    const found = clause.slice(at, at + code.length)
    if ((ignoreCase ? found.toLowerCase() : found) !== wanted) continue
    if (!WORD_CHAR_RE.test(clause.charAt(at - 1)) && !WORD_CHAR_RE.test(clause.charAt(at + code.length))) return true
  }
  return false
}

/** True when `code`, in any case, directly follows a clock time ('2pm est', '10:30 CT', 'noon IST'). */
function followsClockTime(clause: string, code: string): boolean {
  const wanted = code.toLowerCase()
  for (let at = 0; at + code.length <= clause.length; at += 1) {
    if (clause.slice(at, at + code.length).toLowerCase() !== wanted) continue
    if (WORD_CHAR_RE.test(clause.charAt(at + code.length))) continue
    // A clock time is short, so only the text just before the code is looked at
    if (ENDS_WITH_CLOCK_TIME_RE.test(clause.slice(0, at).trimEnd().slice(-32))) return true
  }
  return false
}

function clauseMatchesShortTzCode(clause: string, shortCode: string, hasClockTime: boolean): boolean {
  // Adjacent to a clock time is always unambiguous
  if (followsClockTime(clause, shortCode)) return true
  // Longer codes (e.g. CEST, AEDT, AEST, NZDT) do not collide with prose
  if (shortCode.length >= 4) return hasWholeWord(clause, shortCode, true)
  const upperCode = shortCode.toUpperCase()
  // 3-letter codes (EST, IST, CET, BST, CST, MST, PST, JST) require exact uppercase to avoid 'est'/'ist'
  if (shortCode.length === 3) return hasWholeWord(clause, upperCode)
  // 2-letter codes (ET, CT, MT, PT) require uppercase AND either parentheses or a clock time in the clause
  if (clause.includes(`(${upperCode})`)) return true
  return hasClockTime && hasWholeWord(clause, upperCode)
}

function detectExplicitClauseTimeZone(
  clause: string,
  primaryTz: string,
  secondaryTz: string | null,
  slotTimestamps: ReadonlyArray<number>,
  hasClockTime: boolean
): string | null {
  // Match batch's own primary/secondary short names across ALL active slot timestamps (handles DST splits)
  const batchTzs = secondaryTz ? [secondaryTz, primaryTz] : [primaryTz]
  for (const tz of batchTzs) {
    const seenShorts = new Set<string>()
    for (const ts of slotTimestamps) {
      const short = shortTimeZoneName(ts, tz).trim()
      if (!short || !/^[A-Za-z]{2,5}$/.test(short) || seenShorts.has(short)) continue
      seenShorts.add(short)
      if (clauseMatchesShortTzCode(clause, short, hasClockTime)) return tz
    }
  }
  for (const [re, iana] of EXPLICIT_TZ_UNAMBIGUOUS_HINTS) {
    if (re.test(clause)) return iana
  }
  for (const [re, iana] of EXPLICIT_TZ_UPPERCASE_HINTS) {
    if (re.test(clause)) return iana
  }
  for (const rule of EXPLICIT_TZ_CONTEXTUAL_HINTS) {
    if (rule.requireClockTime && !hasClockTime) continue
    const m = clause.match(rule.re)
    if (!m) continue
    if (rule.iana) return rule.iana
    const token = (m[1] || '').toLowerCase()
    const resolved = SHORT_CODE_TO_IANA[token]
    if (resolved) return resolved
  }
  return null
}

interface PreparedTzContext {
  tz: string
  slotParts: Array<{ slot: SchedulingHoldSlot; parts: SlotZonedParts }>
  dayCounts: Map<string, number>
  weekdayCounts: Map<number, number>
  clockCounts: Map<string, number>
}

function prepareTzContext(activeSlots: SchedulingHoldSlot[], tz: string): PreparedTzContext {
  const slotParts = activeSlots.map((slot) => ({
    slot,
    parts: zonedPartsFor(slot.startAt, tz)
  }))
  const dayCounts = new Map<string, number>()
  const weekdayCounts = new Map<number, number>()
  const clockCounts = new Map<string, number>()
  for (const { parts } of slotParts) {
    dayCounts.set(parts.dayKey, (dayCounts.get(parts.dayKey) ?? 0) + 1)
    weekdayCounts.set(parts.weekdayIndex, (weekdayCounts.get(parts.weekdayIndex) ?? 0) + 1)
    const clockKey = `${parts.hour24 % 12 || 12}:${parts.minute}`
    clockCounts.set(clockKey, (clockCounts.get(clockKey) ?? 0) + 1)
  }
  return { tz, slotParts, dayCounts, weekdayCounts, clockCounts }
}

/**
 * Deterministic, zero-cloud reply scanner: checks incoming non-self replies after the holds were created
 * to highlight which proposed slot the recipient picked. Supports dual-timezone batches (primary +
 * secondaryTimeZone + explicit timezone abbreviations), stops when a newer reply cancels/retracts
 * prior slots, and returns null on ties or ambiguity.
 */
export function detectMentionedHoldSlots(
  batch: SchedulingHoldBatch,
  messages: ReadonlyArray<HoldMessageInput>,
  ownAccountEmails: Iterable<string>,
  fallbackTimeZone?: string
): HoldReplyMatch | null {
  const activeSlots = batch.slots.filter((s) => s.status === 'held')
  if (activeSlots.length === 0) return null

  const ownSet = new Set<string>()
  for (const raw of ownAccountEmails) {
    const clean = normalizeEmail(raw)
    if (clean) ownSet.add(clean)
  }

  const externalReplies = [...messages]
    .filter((m) => {
      if (m.isDraft) return false
      if (m.date < batch.createdAt - 60_000) return false
      const sender = normalizeEmail(m.fromEmail)
      if (!sender || ownSet.has(sender)) return false
      return true
    })
    .sort((a, b) => b.date - a.date)
    .slice(0, 3)

  if (externalReplies.length === 0) return null

  const primaryTz = isValidTimeZone(batch.timeZone)
    ? batch.timeZone
    : isValidTimeZone(fallbackTimeZone)
      ? fallbackTimeZone!
      : getLocalTimeZone()
  const secondaryTz =
    batch.secondaryTimeZone && isValidTimeZone(batch.secondaryTimeZone) && batch.secondaryTimeZone !== primaryTz
      ? batch.secondaryTimeZone
      : null

  const tzCache = new Map<string, PreparedTzContext>()
  const getTzCtx = (tz: string): PreparedTzContext => {
    let existing = tzCache.get(tz)
    if (!existing) {
      existing = prepareTzContext(activeSlots, tz)
      tzCache.set(tz, existing)
    }
    return existing
  }
  const primaryCtx = getTzCtx(primaryTz)
  const secondaryCtx = secondaryTz ? getTzCtx(secondaryTz) : null
  const slotTimestamps = activeSlots.map((s) => s.startAt)

  for (const reply of externalReplies) {
    const freshText = stripQuotedReplyText(reply.bodyText || reply.snippet || '')
      .replace(/[\u2018\u2019\u02BC]/g, "'")
    if (!freshText) continue

    const clauses = splitReplyClauses(freshText)
    const scores = new Map<string, { score: number; confidence: 'high' | 'medium'; excerpt: string }>()
    let sawNegatedSlot = false

    for (const clause of clauses) {
      const isNegated = NEGATION_RE.test(clause)
      const parsedTimes = extractClockTimes(clause)
      const explicitTz = detectExplicitClauseTimeZone(
        clause,
        primaryTz,
        secondaryTz,
        slotTimestamps,
        parsedTimes.length > 0
      )

      const candidateContexts: PreparedTzContext[] = explicitTz
        ? [getTzCtx(explicitTz)]
        : secondaryCtx
          ? [primaryCtx, secondaryCtx]
          : [primaryCtx]

      // Evaluate per-slot best delta across candidate timezones so one slot is not double-counted
      const clauseSlotDeltas = new Map<string, { delta: number; conf: 'high' | 'medium' }>()

      for (const ctx of candidateContexts) {
        const msgDayKey = zonedPartsFor(reply.date, ctx.tz).dayKey
        const tomorrowDayKey = addCalendarDaysToDayKey(msgDayKey, 1)

        for (const { slot, parts } of ctx.slotParts) {
          const dayHit = clauseMentionsSlotDay(clause, parts, msgDayKey, tomorrowDayKey)
          const timeHit = parsedTimes.some((pt) => clockMatchesSlot(pt, parts))
          if (!dayHit && !timeHit) continue

          let delta = 0
          let conf: 'high' | 'medium' = 'medium'
          if (dayHit && timeHit) {
            delta = isNegated ? -90 : 100
            conf = 'high'
          } else if (timeHit) {
            const clockKey = `${parts.hour24 % 12 || 12}:${parts.minute}`
            const isUniqueTime = (ctx.clockCounts.get(clockKey) ?? 0) === 1
            delta = isNegated ? -70 : isUniqueTime ? 65 : 25
            conf = 'medium'
          } else if (dayHit) {
            const isUniqueDay =
              dayHit === 'date'
                ? (ctx.dayCounts.get(parts.dayKey) ?? 0) === 1
                : (ctx.weekdayCounts.get(parts.weekdayIndex) ?? 0) === 1
            delta = isNegated ? -70 : isUniqueDay ? 55 : 20
            conf = 'medium'
          }

          const prev = clauseSlotDeltas.get(slot.eventId)
          if (!prev || Math.abs(delta) > Math.abs(prev.delta) || (delta < 0 && prev.delta > 0)) {
            clauseSlotDeltas.set(slot.eventId, { delta, conf })
          }
        }
      }

      for (const [eventId, { delta, conf }] of clauseSlotDeltas.entries()) {
        if (delta < 0) sawNegatedSlot = true
        const prev = scores.get(eventId)
        const nextScore = (prev?.score ?? 0) + delta
        const nextConf =
          prev?.confidence === 'high' || (!isNegated && conf === 'high') ? 'high' : 'medium'
        const excerpt = !isNegated ? clause.slice(0, 96) : prev?.excerpt || ''
        scores.set(eventId, { score: nextScore, confidence: nextConf, excerpt })
      }
    }

    const ranked = Array.from(scores.entries())
      .filter(([, v]) => v.score >= 50)
      .sort((a, b) => b[1].score - a[1].score)

    if (ranked.length === 0) {
      // A newer reply that rejects/cancels slots supersedes any older acceptance message
      if (sawNegatedSlot || GENERAL_REJECTION_RE.test(freshText)) {
        return null
      }
      continue
    }
    if (ranked.length > 1 && ranked[0][1].score === ranked[1][1].score) {
      // Ambiguous tie — do not guess
      return null
    }

    const [bestEventId, best] = ranked[0]
    return {
      eventId: bestEventId,
      confidence: best.confidence,
      sourceMessageId: reply.id,
      excerpt: best.excerpt
    }
  }

  return null
}

/**
 * Builds the clean confirmed meeting title from a hold batch (removing `[Hold]`).
 */
export function buildConfirmedHoldTitle(batch: Pick<SchedulingHoldBatch, 'title' | 'subject'>, fallbackSubject?: string): string {
  const fromTitle = stripHoldPrefix(batch.title)
  if (fromTitle && fromTitle !== 'Meeting') return fromTitle
  const cleanSubj = (fallbackSubject || batch.subject || '')
    .replace(/^\s*((re|fwd|fw)\s*:\s*)+/i, '')
    .trim()
  return cleanSubj ? cleanSubj.slice(0, 80) : fromTitle || 'Meeting'
}

/**
 * Collects deduplicated external attendee emails for confirming a held slot into a real meeting.
 */
export function collectHoldConfirmAttendees(
  batch: Pick<SchedulingHoldBatch, 'recipients'>,
  threadParticipants: ReadonlyArray<string>,
  ownAccountEmails: Iterable<string>
): string[] {
  const ownSet = new Set<string>()
  for (const raw of ownAccountEmails) {
    const clean = normalizeEmail(raw)
    if (clean) ownSet.add(clean)
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of [...batch.recipients, ...threadParticipants]) {
    const email = normalizeEmail(raw)
    if (!email || !email.includes('@')) continue
    if (ownSet.has(email) || seen.has(email) || CALENDAR_RESOURCE_RE.test(email)) continue
    seen.add(email)
    result.push(email)
  }
  return result
}

/**
 * Validates persisted JSON scheduling hold batches safely (used by mobile KV storage and Companion sync).
 */
export function parseSchedulingHoldBatches(raw: unknown): SchedulingHoldBatch[] {
  if (!Array.isArray(raw)) return []
  const out: SchedulingHoldBatch[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    if (typeof r.id !== 'string' || !r.id || typeof r.accountId !== 'string' || !r.accountId) continue
    const slots: SchedulingHoldSlot[] = Array.isArray(r.slots)
      ? r.slots
          .filter(
            (s): s is Record<string, unknown> =>
              Boolean(s && typeof s === 'object' && typeof (s as Record<string, unknown>).eventId === 'string')
          )
          .slice(0, MAX_SCHEDULING_HOLD_SLOTS)
          .map((s) => ({
            eventId: String(s.eventId),
            startAt: Number(s.startAt),
            endAt: Number(s.endAt),
            status:
              s.status === 'confirmed' || s.status === 'released'
                ? (s.status as SchedulingHoldSlotStatus)
                : ('held' as const)
          }))
          .filter((s) => Number.isFinite(s.startAt) && Number.isFinite(s.endAt) && s.endAt > s.startAt)
      : []
    const status: SchedulingHoldBatchStatus =
      r.status === 'confirmed' || r.status === 'released' ? r.status : 'active'
    const secondaryTimeZone =
      typeof r.secondaryTimeZone === 'string' && isValidTimeZone(r.secondaryTimeZone)
        ? r.secondaryTimeZone.trim()
        : null
    const sentAt = typeof r.sentAt === 'number' && Number.isFinite(r.sentAt) ? r.sentAt : null
    out.push({
      id: r.id,
      accountId: r.accountId,
      threadId: typeof r.threadId === 'string' && r.threadId ? r.threadId : null,
      draftKey: typeof r.draftKey === 'string' && r.draftKey ? r.draftKey : null,
      sentAt,
      subject: typeof r.subject === 'string' ? r.subject : '',
      recipients: Array.isArray(r.recipients)
        ? r.recipients.filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
        : [],
      title: typeof r.title === 'string' && r.title ? r.title : '[Hold] Proposed meeting',
      timeZone: typeof r.timeZone === 'string' && isValidTimeZone(r.timeZone) ? r.timeZone : getLocalTimeZone(),
      secondaryTimeZone,
      status,
      confirmedEventId: typeof r.confirmedEventId === 'string' && r.confirmedEventId ? r.confirmedEventId : null,
      slots,
      createdAt: Number.isFinite(Number(r.createdAt)) ? Number(r.createdAt) : Date.now(),
      updatedAt: Number.isFinite(Number(r.updatedAt)) ? Number(r.updatedAt) : Date.now(),
      ...(r.origin === 'desktop' || r.origin === 'device' ? { origin: r.origin } : {})
    })
  }
  return out
}
