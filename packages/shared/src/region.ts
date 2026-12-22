import type { DateFormatSetting, FirstDaySetting, WorkingHours } from './types'

/**
 * How dates look, which day a week starts on and when the person works. The operating system's
 * region decides unless a setting says otherwise. Each process that formats dates calls
 * `configureRegion` once it knows both.
 */
export interface RegionSettings {
  dateFormat?: DateFormatSetting
  firstDayOfWeek?: FirstDaySetting
}

export const DEFAULT_WORKING_HOURS: WorkingHours = { days: [1, 2, 3, 4, 5], startMinute: 9 * 60, endMinute: 17 * 60 }

const FIRST_DAYS: Record<Exclude<FirstDaySetting, 'system'>, number> = { sunday: 0, monday: 1, saturday: 6 }

let systemLocale: string | undefined
let dateFormat: DateFormatSetting = 'system'
let firstDaySetting: FirstDaySetting = 'system'

export function cleanDateFormat(raw: unknown): DateFormatSetting {
  return raw === 'us' ? 'us' : 'system'
}

export function cleanFirstDay(raw: unknown): FirstDaySetting {
  return raw === 'sunday' || raw === 'monday' || raw === 'saturday' ? raw : 'system'
}

/** Working days and hours that can be used as they are; anything unusable becomes the default. */
export function cleanWorkingHours(raw: unknown): WorkingHours {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Partial<WorkingHours>
  const days = Array.isArray(value.days)
    ? [...new Set(value.days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b)
    : []
  const start = value.startMinute
  const end = value.endMinute
  const hoursOk =
    Number.isInteger(start) && Number.isInteger(end) && start! >= 0 && end! <= 24 * 60 && start! < end!
  return {
    days: days.length > 0 ? days : [...DEFAULT_WORKING_HOURS.days],
    startMinute: hoursOk ? start! : DEFAULT_WORKING_HOURS.startMinute,
    endMinute: hoursOk ? end! : DEFAULT_WORKING_HOURS.endMinute
  }
}

/** The locale when it can be used for formatting, otherwise undefined (the app's own language). */
function usableLocale(locale: string | undefined): string | undefined {
  if (!locale) return undefined
  try {
    return Intl.DateTimeFormat.supportedLocalesOf(locale).length > 0 ? locale : undefined
  } catch {
    return undefined
  }
}

/** `system` is the operating system's region format; leave it out to keep the one already set. */
export function configureRegion(settings: RegionSettings | null | undefined, system?: string): void {
  if (system !== undefined) systemLocale = usableLocale(system)
  dateFormat = cleanDateFormat(settings?.dateFormat)
  firstDaySetting = cleanFirstDay(settings?.firstDayOfWeek)
}

/** For dates and times in mail lists, messages and everything outside the calendar. */
export function regionLocale(): string | undefined {
  return dateFormat === 'us' ? undefined : systemLocale
}

/** For the calendar, Today, date groups and the assistant, which were US English before the setting existed. */
export function calendarLocale(): string | undefined {
  return dateFormat === 'us' ? 'en-US' : systemLocale
}

/** The day a region starts its week on, 0 (Sunday) to 6 (Saturday). Monday when the region is not known. */
export function firstDayForLocale(locale?: string): number {
  try {
    const info = new Intl.Locale(locale || new Intl.DateTimeFormat().resolvedOptions().locale) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number }
      weekInfo?: { firstDay: number }
    }
    const day = (info.getWeekInfo?.() ?? info.weekInfo)?.firstDay
    if (typeof day === 'number') return day % 7
  } catch {
    // No week data for this locale
  }
  return 1
}

export function resolveFirstDay(setting: FirstDaySetting, systemFirstDay: number): number {
  return setting === 'system' ? systemFirstDay : FIRST_DAYS[setting]
}

export function firstDayOfWeek(): number {
  return resolveFirstDay(firstDaySetting, firstDayForLocale(systemLocale))
}

/** How many days `day` (0 to 6) is after the start of its week. */
export function daysIntoWeek(day: number, firstDay: number): number {
  return (day - firstDay + 7) % 7
}

/** Weekday name; 1 January 2023 was a Sunday. */
export function weekdayName(day: number, locale: string | undefined, style: 'long' | 'short' = 'short'): string {
  return new Date(2023, 0, 1 + day).toLocaleDateString(locale, { weekday: style })
}

function usesDayPeriod(locale: string | undefined): boolean {
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' })
    .formatToParts(new Date(2023, 0, 1, 15))
    .some((part) => part.type === 'dayPeriod')
}

/** An hour on a calendar's edge: "9 AM", or "09:00" where the clock has 24 hours. */
export function formatHourLabel(hour: number, locale: string | undefined): string {
  const options: Intl.DateTimeFormatOptions = usesDayPeriod(locale)
    ? { hour: 'numeric' }
    : { hour: '2-digit', minute: '2-digit' }
  return new Date(2023, 0, 1, hour).toLocaleTimeString(locale, options).replace(/\u202f/g, ' ')
}

/** A time of day given in minutes after midnight: "9:30 AM" or "09:30". */
export function formatMinuteOfDay(minute: number, locale: string | undefined): string {
  return new Date(2023, 0, 1, 0, minute)
    .toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })
    .replace(/\u202f/g, ' ')
}
