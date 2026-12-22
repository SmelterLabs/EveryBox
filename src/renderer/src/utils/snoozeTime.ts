import { regionLocale } from '../../../shared/region'

export interface SnoozePreset {
  id: 'later_today' | 'tomorrow_morning' | 'next_week'
  label: string
  sublabel: string
  untilMs: number
}

function toDate(now?: Date | number): Date {
  if (now instanceof Date) return new Date(now.getTime())
  if (typeof now === 'number') return new Date(now)
  return new Date()
}

/**
 * Returns tomorrow at 9:00 AM local time (or custom local hour/minute).
 * Avoids naive +24h math so Snooze/Remind/Schedule consistently land at morning start.
 */
export function getTomorrowMorningTime(now?: Date | number, hour = 9, minute = 0): number {
  const d = toDate(now)
  d.setDate(d.getDate() + 1)
  d.setHours(hour, minute, 0, 0)
  return d.getTime()
}

/**
 * Returns a "Later today" timestamp (default +3 hours, seconds/ms zeroed).
 * If adding `hoursAhead` crosses midnight into the next day, falls back to tomorrow morning at 9:00 AM local.
 */
export function getLaterTodayTime(now?: Date | number, hoursAhead = 3): number {
  const base = toDate(now)
  const target = new Date(base.getTime() + hoursAhead * 3_600_000)
  target.setSeconds(0, 0)
  if (target.getDate() !== base.getDate() || target.getMonth() !== base.getMonth() || target.getFullYear() !== base.getFullYear()) {
    return getTomorrowMorningTime(base)
  }
  return target.getTime()
}

/**
 * Returns next Monday at 9:00 AM local time (or custom local hour/minute).
 * If `now` is already Monday, advances 7 days to the following Monday.
 */
export function getNextWeekTime(now?: Date | number, hour = 9, minute = 0): number {
  const d = toDate(now)
  const day = d.getDay() // 0 = Sun, 1 = Mon, ..., 6 = Sat
  const daysUntilMonday = ((8 - day) % 7) || 7
  d.setDate(d.getDate() + daysUntilMonday)
  d.setHours(hour, minute, 0, 0)
  return d.getTime()
}

/**
 * Returns this coming Saturday at 9:00 AM local time (or next Saturday if already Saturday >= hour:minute or Sunday).
 */
export function getThisWeekendTime(now?: Date | number, hour = 9, minute = 0): number {
  const base = toDate(now)
  const d = new Date(base.getTime())
  const day = d.getDay()
  const daysUntilSaturday = (6 - day + 7) % 7
  d.setDate(d.getDate() + daysUntilSaturday)
  d.setHours(hour, minute, 0, 0)
  if (d.getTime() <= base.getTime()) {
    d.setDate(d.getDate() + 7)
  }
  return d.getTime()
}

/**
 * Parses a local date string (`YYYY-MM-DD`) and 24-hour time string (`HH:MM`, default `09:00`)
 * into a local epoch timestamp in milliseconds. Returns `null` if invalid.
 */
export function getCustomSnoozeTime(dateStr: string, timeStr = '09:00'): number | null {
  const dateMatch = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/)
  const timeMatch = timeStr.trim().match(/^(\d{1,2}):(\d{2})$/)
  if (!dateMatch || !timeMatch) return null
  const year = Number(dateMatch[1])
  const month = Number(dateMatch[2])
  const day = Number(dateMatch[3])
  const hour = Number(timeMatch[1])
  const minute = Number(timeMatch[2])
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null
  }
  const d = new Date(year, month - 1, day, hour, minute, 0, 0)
  // Reject calendar rollovers like 2026-02-31
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
    return null
  }
  return d.getTime()
}

/**
 * Formats a snooze/remind/schedule timestamp into a concise local label (e.g. "Tomorrow, 9:00 AM").
 */
export function formatSnoozeLabel(timestampMs: number, now?: Date | number): string {
  const base = toDate(now)
  const target = new Date(timestampMs)
  const timePart = target.toLocaleTimeString(regionLocale(), { hour: 'numeric', minute: '2-digit' })

  const sameDay = (a: Date, b: Date): boolean =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()

  if (sameDay(target, base)) {
    return `Today, ${timePart}`
  }

  const tomorrow = new Date(base.getTime())
  tomorrow.setDate(tomorrow.getDate() + 1)
  if (sameDay(target, tomorrow)) {
    return `Tomorrow, ${timePart}`
  }

  const datePart = target.toLocaleDateString(regionLocale(), { weekday: 'short', month: 'short', day: 'numeric' })
  return `${datePart}, ${timePart}`
}

/**
 * Standard presets for Snooze, Remind, and Schedule Send menus.
 */
export function getDefaultSnoozePresets(now?: Date | number): SnoozePreset[] {
  const base = toDate(now)
  const laterTodayMs = getLaterTodayTime(base)
  const tomorrowMs = getTomorrowMorningTime(base)
  const nextWeekMs = getNextWeekTime(base)
  return [
    {
      id: 'later_today',
      label: 'Later today',
      sublabel: formatSnoozeLabel(laterTodayMs, base),
      untilMs: laterTodayMs
    },
    {
      id: 'tomorrow_morning',
      label: 'Tomorrow morning',
      sublabel: formatSnoozeLabel(tomorrowMs, base),
      untilMs: tomorrowMs
    },
    {
      id: 'next_week',
      label: 'Next week',
      sublabel: formatSnoozeLabel(nextWeekMs, base),
      untilMs: nextWeekMs
    }
  ]
}
