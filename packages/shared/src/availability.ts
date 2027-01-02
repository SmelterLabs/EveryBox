import { eventAnswer } from './calendar-conflicts'
import { cleanWorkingHours, DEFAULT_WORKING_HOURS } from './region'
import type { WorkingHours } from './types'

export interface AvailabilityEventInput {
  startAt: number
  endAt: number
  allDay?: boolean
  status?: string
  accountId?: string
  accountEmail?: string
  attendees?: ReadonlyArray<{ email: string; status?: string; organizer?: boolean }>
}

export interface BusyInterval {
  start: number
  end: number
}

export interface AvailabilityWindow {
  startAt: number
  endAt: number
}

export interface AvailabilitySlot {
  id: string
  startAt: number
  endAt: number
  dayKey: string
}

export interface AvailabilityDayGroup {
  dayKey: string
  dayStartAt: number
  dateLabel: string
  weekdayShort: string
  slots: AvailabilitySlot[]
  windows: AvailabilityWindow[]
  busyCount: number
}

export interface BusyCollectionOptions {
  bufferMinutes?: number
  ignoreDeclined?: boolean
  includeAllDayAsBusy?: boolean
  ownAccountEmails?: Iterable<string>
}

export interface AvailabilityOptions extends BusyCollectionOptions {
  rangeStartAt: number
  rangeEndAt: number
  durationMinutes: number
  nowMs: number
  workingHours?: WorkingHours
  stepMinutes?: number
  maxSlotsPerDay?: number
  maxDays?: number
  includeDaysOff?: boolean
  timeZone?: string
  locale?: string
}

export interface TimeZonePreset {
  iana: string
  label: string
}

export const COMMON_TIMEZONES: ReadonlyArray<TimeZonePreset> = [
  { iana: 'America/Los_Angeles', label: 'Pacific (PT)' },
  { iana: 'America/Denver', label: 'Mountain (MT)' },
  { iana: 'America/Chicago', label: 'Central (CT)' },
  { iana: 'America/New_York', label: 'Eastern (ET)' },
  { iana: 'Europe/London', label: 'London (UK)' },
  { iana: 'Europe/Berlin', label: 'Central Europe (CET)' },
  { iana: 'Asia/Dubai', label: 'Dubai (GST)' },
  { iana: 'Asia/Kolkata', label: 'India (IST)' },
  { iana: 'Asia/Singapore', label: 'Singapore (SGT)' },
  { iana: 'Asia/Tokyo', label: 'Tokyo (JST)' },
  { iana: 'Australia/Sydney', label: 'Sydney (AET)' },
  { iana: 'UTC', label: 'UTC' }
]

const MINUTE_MS = 60_000
const DAY_MS = 86_400_000

function localDayStart(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime()
}

function localDayEnd(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime()
}

function localDayKey(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/**
 * Counts inclusive local calendar days spanned between two timestamps,
 * invariant across 23-hour spring-forward and 25-hour fall-back DST days.
 */
export function localCalendarDaySpan(startMs: number, endMs: number): number {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return 0
  const startDay = new Date(startMs)
  const endDay = new Date(endMs)
  const utcA = Date.UTC(startDay.getFullYear(), startDay.getMonth(), startDay.getDate())
  const utcB = Date.UTC(endDay.getFullYear(), endDay.getMonth(), endDay.getDate())
  return Math.max(1, Math.round((utcB - utcA) / DAY_MS) + 1)
}

export function calendarDayKeyInZone(ms: number, timeZone?: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      ...(timeZone ? { timeZone } : {})
    }).formatToParts(new Date(ms))
    const y = parts.find((p) => p.type === 'year')?.value ?? ''
    const m = parts.find((p) => p.type === 'month')?.value ?? ''
    const d = parts.find((p) => p.type === 'day')?.value ?? ''
    if (y && m && d) return `${y}-${m}-${d}`
  } catch {
    // fall back to local date
  }
  return localDayKey(new Date(ms))
}

/**
 * Increments a YYYY-MM-DD calendar day key by `deltaDays` (default 1) without
 * drifting across 23-hour spring-forward or 25-hour fall-back DST transitions.
 */
export function shiftCalendarDayKey(dayKey: string, deltaDays = 1): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey.trim())
  if (!match) return dayKey
  const utc = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + deltaDays))
  const y = utc.getUTCFullYear()
  const m = String(utc.getUTCMonth() + 1).padStart(2, '0')
  const d = String(utc.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function parseDayKeyParts(dayKey: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey)
  if (!match) return null
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) }
}

function zonedOffsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date(utcMs))
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0)
  const h = get('hour') === 24 ? 0 : get('hour')
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), h, get('minute'), get('second'))
  return asUtc - utcMs
}

function zonedWallClockToUtcMs(
  year: number,
  month: number,
  day: number,
  minuteOfDay: number,
  timeZone: string
): number {
  const clamped = Math.max(0, Math.min(24 * 60, Math.round(minuteOfDay)))
  const extraDays = clamped >= 24 * 60 ? 1 : 0
  const rem = clamped >= 24 * 60 ? 0 : clamped
  const hour = Math.floor(rem / 60)
  const minute = rem % 60
  const naiveUtc = Date.UTC(year, month - 1, day + extraDays, hour, minute, 0, 0)
  const off1 = zonedOffsetMs(naiveUtc, timeZone)
  const guess1 = naiveUtc - off1
  const off2 = zonedOffsetMs(guess1, timeZone)
  return naiveUtc - off2
}

export function getLocalTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (tz && isValidTimeZone(tz)) return tz
  } catch {
    // fall back below
  }
  return 'UTC'
}

export function isValidTimeZone(tz: string | undefined): boolean {
  if (!tz || typeof tz !== 'string') return false
  const trimmed = tz.trim()
  if (!trimmed) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).format(new Date(0))
    return true
  } catch {
    return false
  }
}

export function shortTimeZoneName(ms: number, timeZone?: string, locale?: string): string {
  const validTz = isValidTimeZone(timeZone) ? timeZone!.trim() : undefined
  try {
    const parts = new Intl.DateTimeFormat(locale || undefined, {
      timeZoneName: 'short',
      ...(validTz ? { timeZone: validTz } : {})
    }).formatToParts(new Date(ms))
    const tzPart = parts.find((p) => p.type === 'timeZoneName')?.value?.trim()
    if (tzPart) return tzPart
  } catch {
    // fall through
  }
  return validTz || getLocalTimeZone()
}

function isDeclinedByOwner(
  event: AvailabilityEventInput,
  ownEmails: ReadonlySet<string>
): boolean {
  if (!event.attendees || event.attendees.length === 0) return false
  const candidateEmails: string[] = []
  if (event.accountEmail && event.accountEmail.trim()) {
    candidateEmails.push(event.accountEmail.trim().toLowerCase())
  }
  for (const e of ownEmails) {
    if (!candidateEmails.includes(e)) candidateEmails.push(e)
  }
  if (candidateEmails.length === 0) return false

  let sawDeclined = false
  for (const own of candidateEmails) {
    const ans = eventAnswer(event.attendees, own)
    if (ans === 'accepted' || ans === 'tentative') return false
    if (ans === 'declined') sawDeclined = true
  }
  return sawDeclined
}

/**
 * Converts multi-account calendar events into sorted, merged busy intervals.
 * Skips cancelled events, declined invites, and (by default) all-day entries.
 */
export function collectBusyIntervals(
  events: ReadonlyArray<AvailabilityEventInput>,
  options: BusyCollectionOptions = {}
): BusyInterval[] {
  const bufferMinutes = Math.max(0, Math.min(60, Math.round(options.bufferMinutes ?? 0)))
  const bufferMs = bufferMinutes * MINUTE_MS
  const ignoreDeclined = options.ignoreDeclined !== false
  const includeAllDayAsBusy = options.includeAllDayAsBusy === true
  const ownEmails = new Set<string>()
  if (options.ownAccountEmails) {
    for (const raw of options.ownAccountEmails) {
      const cleaned = raw.trim().toLowerCase()
      if (cleaned) ownEmails.add(cleaned)
    }
  }

  const rawBusy: BusyInterval[] = []
  for (const ev of events) {
    if (ev.status === 'cancelled') continue
    if (ev.allDay && !includeAllDayAsBusy) continue
    if (typeof ev.startAt !== 'number' || typeof ev.endAt !== 'number') continue
    if (!Number.isFinite(ev.startAt) || !Number.isFinite(ev.endAt) || ev.endAt <= ev.startAt) continue
    if (ignoreDeclined && isDeclinedByOwner(ev, ownEmails)) continue
    rawBusy.push({
      start: ev.startAt - bufferMs,
      end: ev.endAt + bufferMs
    })
  }

  rawBusy.sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: BusyInterval[] = []
  for (const b of rawBusy) {
    const last = merged[merged.length - 1]
    if (last && b.start <= last.end) {
      last.end = Math.max(last.end, b.end)
    } else {
      merged.push({ start: b.start, end: b.end })
    }
  }
  return merged
}

export interface DayFreeWindows {
  dayKey: string
  dayStartAt: number
  gridAnchorMs: number
  dayDate: Date
  windows: AvailabilityWindow[]
  busyCount: number
}

/**
 * Computes continuous free windows per day inside working hours across all calendars.
 */
export function computeFreeWindows(
  events: ReadonlyArray<AvailabilityEventInput>,
  options: AvailabilityOptions
): DayFreeWindows[] {
  const durationMinutes = Math.max(15, Math.min(480, Math.round(options.durationMinutes)))
  const durationMs = durationMinutes * MINUTE_MS
  const workingHours = cleanWorkingHours(options.workingHours ?? DEFAULT_WORKING_HOURS)
  const effectiveStart = Math.max(
    options.rangeStartAt,
    Math.ceil(options.nowMs / (15 * MINUTE_MS)) * (15 * MINUTE_MS)
  )
  if (!Number.isFinite(effectiveStart) || !Number.isFinite(options.rangeEndAt) || effectiveStart + durationMs > options.rangeEndAt) {
    return []
  }

  const busy = collectBusyIntervals(events, options)
  // Count raw timed non-cancelled non-declined meetings per day for the subtle busy indicator
  const rawActiveTimed = collectBusyIntervals(events, {
    ...options,
    bufferMinutes: 0
  })

  const validTz = isValidTimeZone(options.timeZone) ? options.timeZone!.trim() : undefined
  const startDay = new Date(effectiveStart)
  const maxDays = Math.max(1, Math.min(31, Math.round(options.maxDays ?? 31)))
  const zonedStartParts = validTz ? parseDayKeyParts(calendarDayKeyInZone(effectiveStart, validTz)) : null
  const zonedEndParts = validTz ? parseDayKeyParts(calendarDayKeyInZone(options.rangeEndAt, validTz)) : null
  const rawSpan =
    validTz && zonedStartParts && zonedEndParts
      ? Math.max(
          1,
          Math.round(
            (Date.UTC(zonedEndParts.year, zonedEndParts.month - 1, zonedEndParts.day) -
              Date.UTC(zonedStartParts.year, zonedStartParts.month - 1, zonedStartParts.day)) /
              DAY_MS
          ) + 1
        )
      : localCalendarDaySpan(effectiveStart, options.rangeEndAt)
  const scanLimit = Math.min(31, rawSpan)
  const allowDaysOff = options.includeDaysOff ?? rawSpan <= 2

  const results: DayFreeWindows[] = []
  for (let d = 0; d < scanLimit && results.length < maxDays; d++) {
    let dayDate: Date
    let weekday: number
    let gridAnchorMs: number
    let workEndLimit: number
    let dayStartMs: number
    let dayEndMs: number
    let dayKey: string

    if (validTz && zonedStartParts) {
      const utcDay = new Date(Date.UTC(zonedStartParts.year, zonedStartParts.month - 1, zonedStartParts.day + d))
      const y = utcDay.getUTCFullYear()
      const m = utcDay.getUTCMonth() + 1
      const day = utcDay.getUTCDate()
      weekday = utcDay.getUTCDay()
      dayKey = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`
      gridAnchorMs = zonedWallClockToUtcMs(y, m, day, workingHours.startMinute, validTz)
      workEndLimit = zonedWallClockToUtcMs(y, m, day, workingHours.endMinute, validTz)
      dayStartMs = zonedWallClockToUtcMs(y, m, day, 0, validTz)
      dayEndMs = zonedWallClockToUtcMs(y, m, day, 24 * 60, validTz) - 1
      dayDate = new Date(gridAnchorMs)
    } else {
      dayDate = new Date(startDay.getFullYear(), startDay.getMonth(), startDay.getDate() + d)
      weekday = dayDate.getDay()
      dayKey = localDayKey(dayDate)
      gridAnchorMs = new Date(
        dayDate.getFullYear(),
        dayDate.getMonth(),
        dayDate.getDate(),
        0,
        workingHours.startMinute
      ).getTime()
      workEndLimit = new Date(
        dayDate.getFullYear(),
        dayDate.getMonth(),
        dayDate.getDate(),
        0,
        workingHours.endMinute
      ).getTime()
      dayStartMs = localDayStart(dayDate)
      dayEndMs = localDayEnd(dayDate)
    }
    if (!allowDaysOff && !workingHours.days.includes(weekday)) continue

    const workStart = Math.max(effectiveStart, gridAnchorMs)
    const workEnd = Math.min(options.rangeEndAt, workEndLimit)
    if (workStart + durationMs > workEnd) continue

    const windows: AvailabilityWindow[] = []
    let cursor = workStart
    for (const b of busy) {
      if (b.end <= cursor) continue
      if (b.start >= workEnd) break
      if (b.start - cursor >= durationMs) {
        windows.push({ startAt: cursor, endAt: b.start })
      }
      cursor = Math.max(cursor, b.end)
    }
    if (workEnd - cursor >= durationMs) {
      windows.push({ startAt: cursor, endAt: workEnd })
    }
    if (windows.length === 0) continue

    let busyCount = 0
    for (const b of rawActiveTimed) {
      if (b.end > dayStartMs && b.start < dayEndMs) busyCount += 1
    }

    results.push({
      dayKey,
      dayStartAt: dayStartMs,
      gridAnchorMs,
      dayDate,
      windows,
      busyCount
    })
  }

  return results
}

function buildCandidateSlotsInWindow(
  window: AvailabilityWindow,
  dayKey: string,
  gridAnchorMs: number,
  durationMs: number,
  stepMs: number,
  limit: number
): AvailabilitySlot[] {
  const slots: AvailabilitySlot[] = []
  if (window.endAt - window.startAt < durationMs || limit <= 0) return slots

  const pushSlot = (startAt: number) => {
    const endAt = startAt + durationMs
    if (endAt > window.endAt) return
    const id = `${startAt}-${endAt}`
    if (slots.length > 0 && slots[slots.length - 1].startAt === startAt) return
    slots.push({ id, startAt, endAt, dayKey })
  }

  // Align relative to local working-hours start so 30/45-minute offset timezones stay on clean local clock boundaries
  const alignMs = Math.min(stepMs, 30 * MINUTE_MS)
  const offsetFromAnchor = window.startAt - gridAnchorMs
  const snapped = gridAnchorMs + Math.ceil(offsetFromAnchor / alignMs) * alignMs
  let cursor = snapped + durationMs <= window.endAt ? snapped : window.startAt
  // If a non-grid start has enough room before the snapped boundary, keep the early start too
  if (window.startAt < snapped && snapped - window.startAt >= 15 * MINUTE_MS && window.startAt + durationMs <= window.endAt) {
    pushSlot(window.startAt)
  }

  while (cursor + durationMs <= window.endAt && slots.length < limit) {
    pushSlot(cursor)
    cursor += stepMs
  }

  return slots
}

/**
 * Computes day-grouped selectable availability slots across all connected calendars.
 */
export function computeAvailabilityDays(
  events: ReadonlyArray<AvailabilityEventInput>,
  options: AvailabilityOptions
): AvailabilityDayGroup[] {
  const durationMinutes = Math.max(15, Math.min(480, Math.round(options.durationMinutes)))
  const durationMs = durationMinutes * MINUTE_MS
  const defaultStep = durationMinutes >= 60 ? 60 : 30
  const stepMinutes = Math.max(15, Math.min(120, Math.round(options.stepMinutes ?? defaultStep)))
  const stepMs = stepMinutes * MINUTE_MS
  const maxSlotsPerDay = Math.max(1, Math.min(24, Math.round(options.maxSlotsPerDay ?? 12)))
  const locale = options.locale || undefined

  const dayWindows = computeFreeWindows(events, options)
  const groups: AvailabilityDayGroup[] = []

  for (const dw of dayWindows) {
    const slots: AvailabilitySlot[] = []
    for (const w of dw.windows) {
      if (slots.length >= maxSlotsPerDay) break
      const remaining = maxSlotsPerDay - slots.length
      slots.push(...buildCandidateSlotsInWindow(w, dw.dayKey, dw.gridAnchorMs, durationMs, stepMs, remaining))
    }
    if (slots.length === 0) continue

    const validTz = isValidTimeZone(options.timeZone) ? options.timeZone!.trim() : undefined
    const dateLabel = new Intl.DateTimeFormat(locale, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      ...(validTz ? { timeZone: validTz } : {})
    }).format(dw.dayDate)
    const weekdayShort = new Intl.DateTimeFormat(locale, {
      weekday: 'short',
      ...(validTz ? { timeZone: validTz } : {})
    }).format(dw.dayDate)

    groups.push({
      dayKey: dw.dayKey,
      dayStartAt: dw.dayStartAt,
      dateLabel,
      weekdayShort,
      slots,
      windows: dw.windows,
      busyCount: dw.busyCount
    })
  }

  return groups
}

/**
 * Picks up to `count` well-spaced recommended slots across different days and morning/afternoon periods.
 */
export function pickRecommendedSlots(
  days: ReadonlyArray<AvailabilityDayGroup>,
  count = 3
): AvailabilitySlot[] {
  const target = Math.max(1, Math.min(10, Math.round(count)))
  const nonEmptyDays = days.filter((d) => d.slots.length > 0)
  if (nonEmptyDays.length === 0) return []

  const picked: AvailabilitySlot[] = []
  const pickedIds = new Set<string>()
  const add = (slot: AvailabilitySlot | undefined): boolean => {
    if (!slot || pickedIds.has(slot.id)) return false
    pickedIds.add(slot.id)
    picked.push(slot)
    return true
  }

  // Pass 1: one slot per day, alternating morning (prefer >= 10:00) and afternoon (prefer >= 13:30)
  for (let i = 0; i < nonEmptyDays.length && picked.length < target; i++) {
    const day = nonEmptyDays[i]
    const preferAfternoon = i % 2 === 1
    const chosen = preferAfternoon
      ? day.slots.find((s) => new Date(s.startAt).getHours() >= 13) ?? day.slots[day.slots.length - 1]
      : day.slots.find((s) => new Date(s.startAt).getHours() >= 10) ?? day.slots[0]
    add(chosen)
  }

  // Pass 2: fill remaining slots from distinct gaps (>= 90 min apart)
  for (let i = 0; i < nonEmptyDays.length && picked.length < target; i++) {
    const day = nonEmptyDays[i]
    for (const slot of day.slots) {
      if (picked.length >= target) break
      if (pickedIds.has(slot.id)) continue
      const wellSpaced = picked.every((p) => Math.abs(p.startAt - slot.startAt) >= 90 * MINUTE_MS)
      if (wellSpaced) add(slot)
    }
  }

  // Pass 3: fallback to any remaining slots
  for (const day of nonEmptyDays) {
    for (const slot of day.slots) {
      if (picked.length >= target) break
      add(slot)
    }
  }

  return picked.sort((a, b) => a.startAt - b.startAt)
}

export function formatSlotTimeOnly(ms: number, timeZone?: string, locale?: string): string {
  const validTz = isValidTimeZone(timeZone) ? timeZone!.trim() : undefined
  try {
    return new Intl.DateTimeFormat(locale || undefined, {
      hour: 'numeric',
      minute: '2-digit',
      ...(validTz ? { timeZone: validTz } : {})
    }).format(new Date(ms))
  } catch {
    return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  }
}

export function formatSlotDateLabel(ms: number, timeZone?: string, locale?: string): string {
  const validTz = isValidTimeZone(timeZone) ? timeZone!.trim() : undefined
  try {
    return new Intl.DateTimeFormat(locale || undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      ...(validTz ? { timeZone: validTz } : {})
    }).format(new Date(ms))
  } catch {
    return new Date(ms).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })
  }
}

export function formatSlotRangeLabel(
  slot: Pick<AvailabilitySlot, 'startAt' | 'endAt'>,
  timeZone?: string,
  locale?: string
): string {
  return `${formatSlotTimeOnly(slot.startAt, timeZone, locale)} – ${formatSlotTimeOnly(slot.endAt, timeZone, locale)}`
}

export function escapeAvailabilityHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export interface FormatAvailabilityOptions {
  primaryTimeZone?: string
  secondaryTimeZone?: string
  locale?: string
  includeIntro?: boolean
}

export interface FormattedAvailabilityBlock {
  text: string
  html: string
  slotCount: number
  primaryTzLabel: string
  secondaryTzLabel?: string
}

/**
 * Formats selected time slots into crisp, email-client-safe plain text and HTML.
 * Supports dual timezones, including accurate day labels when the second zone crosses midnight.
 */
export function formatAvailabilityBlock(
  slots: ReadonlyArray<Pick<AvailabilitySlot, 'startAt' | 'endAt'>>,
  options: FormatAvailabilityOptions = {}
): FormattedAvailabilityBlock {
  const sorted = [...slots]
    .filter((s) => Number.isFinite(s.startAt) && Number.isFinite(s.endAt) && s.endAt > s.startAt)
    .sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt)

  const deduped: Array<Pick<AvailabilitySlot, 'startAt' | 'endAt'>> = []
  for (const s of sorted) {
    const prev = deduped[deduped.length - 1]
    if (prev && prev.startAt === s.startAt && prev.endAt === s.endAt) continue
    deduped.push(s)
  }

  const primaryTz = isValidTimeZone(options.primaryTimeZone)
    ? options.primaryTimeZone!.trim()
    : getLocalTimeZone()
  const rawSecondary = isValidTimeZone(options.secondaryTimeZone)
    ? options.secondaryTimeZone!.trim()
    : undefined
  const secondaryTz = rawSecondary && rawSecondary !== primaryTz ? rawSecondary : undefined

  if (deduped.length === 0) {
    return {
      text: '',
      html: '',
      slotCount: 0,
      primaryTzLabel: shortTimeZoneName(Date.now(), primaryTz, options.locale),
      secondaryTzLabel: secondaryTz ? shortTimeZoneName(Date.now(), secondaryTz, options.locale) : undefined
    }
  }

  const includeIntro = options.includeIntro !== false
  const locale = options.locale
  const primaryTzSet = new Set(deduped.map((s) => shortTimeZoneName(s.startAt, primaryTz, locale)))
  const dstSpansPrimary = primaryTzSet.size > 1
  const primaryTzLabel = Array.from(primaryTzSet).join(' / ')
  const secondaryTzSet = secondaryTz
    ? new Set(deduped.map((s) => shortTimeZoneName(s.startAt, secondaryTz, locale)))
    : null
  const secondaryTzLabel = secondaryTzSet ? Array.from(secondaryTzSet).join(' / ') : undefined

  const intro =
    deduped.length === 1
      ? `This time works on my end (${secondaryTzLabel ? `${primaryTzLabel} / ${secondaryTzLabel}` : primaryTzLabel}):`
      : `Here are a few times that work on my end (${secondaryTzLabel ? `${primaryTzLabel} / ${secondaryTzLabel}` : primaryTzLabel}):`

  const bulletItems: string[] = []

  if (!secondaryTz) {
    // Group same-day slots into one calm line per day
    const byDay = new Map<string, { label: string; ranges: string[] }>()
    for (const s of deduped) {
      const dayKey = calendarDayKeyInZone(s.startAt, primaryTz)
      const dateLabel = formatSlotDateLabel(s.startAt, primaryTz, locale)
      const slotTz = dstSpansPrimary ? ` ${shortTimeZoneName(s.startAt, primaryTz, locale)}` : ''
      const range = `${formatSlotRangeLabel(s, primaryTz, locale)}${slotTz}`
      const existing = byDay.get(dayKey)
      if (existing) {
        existing.ranges.push(range)
      } else {
        byDay.set(dayKey, { label: dateLabel, ranges: [range] })
      }
    }
    for (const entry of byDay.values()) {
      bulletItems.push(`${entry.label}: ${entry.ranges.join(', ')}`)
    }
  } else {
    // Dual-timezone mode: one clear line per slot, noting cross-midnight day shifts
    for (const s of deduped) {
      const pDayKey = calendarDayKeyInZone(s.startAt, primaryTz)
      const sDayKey = calendarDayKeyInZone(s.startAt, secondaryTz)
      const pDate = formatSlotDateLabel(s.startAt, primaryTz, locale)
      const pRange = formatSlotRangeLabel(s, primaryTz, locale)
      const pTz = shortTimeZoneName(s.startAt, primaryTz, locale)
      const sRange = formatSlotRangeLabel(s, secondaryTz, locale)
      const sTz = shortTimeZoneName(s.startAt, secondaryTz, locale)
      const sPrefix = sDayKey !== pDayKey ? `${formatSlotDateLabel(s.startAt, secondaryTz, locale)}, ` : ''
      bulletItems.push(`${pDate}, ${pRange} ${pTz} (${sPrefix}${sRange} ${sTz})`)
    }
  }

  const textLines: string[] = []
  if (includeIntro) textLines.push(intro)
  for (const item of bulletItems) {
    textLines.push(`• ${item}`)
  }
  const text = textLines.join('\n')

  const htmlParts: string[] = []
  if (includeIntro) {
    htmlParts.push(`<p>${escapeAvailabilityHtml(intro)}</p>`)
  }
  htmlParts.push(
    `<ul>${bulletItems.map((item) => `<li>${escapeAvailabilityHtml(item)}</li>`).join('')}</ul>`
  )
  const html = htmlParts.join('')

  return {
    text,
    html,
    slotCount: deduped.length,
    primaryTzLabel,
    secondaryTzLabel
  }
}

/**
 * Builds a clean title for an optional tentative calendar hold created while proposing times.
 */
export function buildHoldTitle(subject?: string, recipients?: ReadonlyArray<string>): string {
  const cleanSubject = (subject || '')
    .replace(/^\s*((re|fwd|fw)\s*:\s*)+/i, '')
    .trim()
  if (cleanSubject) {
    return `[Hold] ${cleanSubject.slice(0, 72)}`
  }
  const first = (recipients || []).map((r) => r.trim()).find(Boolean)
  if (first) {
    const localPart = first.includes('@') ? first.split('@')[0] : first
    return `[Hold] Meeting with ${localPart.slice(0, 48)}`
  }
  return '[Hold] Proposed meeting'
}

/** Strips a leading `[Hold]` marker when confirming a tentative calendar hold. */
export function stripHoldPrefix(title: string): string {
  const cleaned = title.replace(/^\s*\[hold\]\s*/i, '').trim()
  return cleaned || 'Meeting'
}

/** True when a calendar title carries EveryBox's tentative hold prefix. */
export function isHoldTitle(title?: string): boolean {
  return /^\s*\[hold\](?:\s|$)/i.test(title || '')
}
