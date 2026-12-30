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

const DEFAULT_LOCALE_KEY = '__default__'
const MAX_CACHED_LOCALES = 32
// Fixed winter and summer UTC instants used to detect live OS/process timezone changes without constructing Intl formatters
const REF_WINTER_DATE = new Date(Date.UTC(2023, 0, 1))
const REF_SUMMER_DATE = new Date(Date.UTC(2023, 6, 1))

interface LocaleFormatCache {
  hourFormatter: Intl.DateTimeFormat
  minuteFormatter: Intl.DateTimeFormat
  hourLabels: (string | undefined)[]
  minuteLabels: (string | undefined)[]
  shortTimeLabels: (string | undefined)[]
  weekdayFormatters: Partial<Record<'long' | 'short', Intl.DateTimeFormat>>
  weekdayLabels: Partial<Record<'long' | 'short', (string | undefined)[]>>
  customFormatters: Map<string, Intl.DateTimeFormat>
}

const localeFormatCaches = new Map<string, LocaleFormatCache>()
const firstDayCache = new Map<string, number>()
let lastFormatLocaleKey: string | null = null
let lastFormatCache: LocaleFormatCache | null = null
let cachedTzSignature: number | null = null

function currentTzSignature(): number {
  return REF_WINTER_DATE.getTimezoneOffset() * 4096 + REF_SUMMER_DATE.getTimezoneOffset()
}

function clearFormatCaches(): void {
  localeFormatCaches.clear()
  firstDayCache.clear()
  lastFormatLocaleKey = null
  lastFormatCache = null
}

function getLocaleFormatCache(locale: string | undefined): LocaleFormatCache {
  const tzSig = currentTzSignature()
  if (cachedTzSignature !== tzSig) {
    clearFormatCaches()
    cachedTzSignature = tzSig
  }
  const key = locale === undefined ? DEFAULT_LOCALE_KEY : locale
  if (key === lastFormatLocaleKey && lastFormatCache !== null) {
    return lastFormatCache
  }
  let entry = localeFormatCaches.get(key)
  if (!entry) {
    if (localeFormatCaches.size >= MAX_CACHED_LOCALES) {
      localeFormatCaches.clear()
    }
    const minuteFormatter = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' })
    const hasDayPeriod = minuteFormatter
      .formatToParts(new Date(2023, 0, 1, 15))
      .some((part) => part.type === 'dayPeriod')
    const hourFormatter = hasDayPeriod
      ? new Intl.DateTimeFormat(locale, { hour: 'numeric' })
      : new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' })
    entry = {
      hourFormatter,
      minuteFormatter,
      hourLabels: new Array<string | undefined>(24),
      minuteLabels: new Array<string | undefined>(1440),
      shortTimeLabels: new Array<string | undefined>(1440),
      weekdayFormatters: {},
      weekdayLabels: {},
      customFormatters: new Map()
    }
    localeFormatCaches.set(key, entry)
  }
  lastFormatLocaleKey = key
  lastFormatCache = entry
  return entry
}

/** Reuses a cached `Intl.DateTimeFormat` for `(locale, cacheKey)` until region settings change. */
export function getCachedDateTimeFormat(
  locale: string | undefined,
  cacheKey: string,
  options: Intl.DateTimeFormatOptions
): Intl.DateTimeFormat {
  const entry = getLocaleFormatCache(locale)
  let fmt = entry.customFormatters.get(cacheKey)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, options)
    entry.customFormatters.set(cacheKey, fmt)
  }
  return fmt
}

/** `system` is the operating system's region format; leave it out to keep the one already set. */
export function configureRegion(settings: RegionSettings | null | undefined, system?: string): void {
  const prevSystemLocale = systemLocale
  const prevDateFormat = dateFormat
  const prevFirstDay = firstDaySetting
  if (system !== undefined) systemLocale = usableLocale(system)
  dateFormat = cleanDateFormat(settings?.dateFormat)
  firstDaySetting = cleanFirstDay(settings?.firstDayOfWeek)
  if (
    systemLocale !== prevSystemLocale ||
    dateFormat !== prevDateFormat ||
    firstDaySetting !== prevFirstDay
  ) {
    clearFormatCaches()
  }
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
  const key = locale === undefined ? DEFAULT_LOCALE_KEY : locale
  const cached = firstDayCache.get(key)
  if (cached !== undefined) return cached
  let resolved = 1
  try {
    const info = new Intl.Locale(locale || new Intl.DateTimeFormat().resolvedOptions().locale) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number }
      weekInfo?: { firstDay: number }
    }
    const day = (info.getWeekInfo?.() ?? info.weekInfo)?.firstDay
    if (typeof day === 'number') resolved = day % 7
  } catch {
    // No week data for this locale
  }
  if (firstDayCache.size >= MAX_CACHED_LOCALES) {
    firstDayCache.clear()
  }
  firstDayCache.set(key, resolved)
  return resolved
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
  if (!Number.isInteger(day)) {
    return new Date(2023, 0, 1 + day).toLocaleDateString(locale, { weekday: style })
  }
  const idx = ((day % 7) + 7) % 7
  const entry = getLocaleFormatCache(locale)
  let labels = entry.weekdayLabels[style]
  if (!labels) {
    labels = new Array<string | undefined>(7)
    entry.weekdayLabels[style] = labels
  }
  let label = labels[idx]
  if (label === undefined) {
    let fmt = entry.weekdayFormatters[style]
    if (!fmt) {
      fmt = new Intl.DateTimeFormat(locale, { weekday: style })
      entry.weekdayFormatters[style] = fmt
    }
    label = fmt.format(new Date(2023, 0, 1 + idx))
    labels[idx] = label
  }
  return label
}

/** An hour on a calendar's edge: "9 AM", or "09:00" where the clock has 24 hours. */
export function formatHourLabel(hour: number, locale: string | undefined): string {
  const entry = getLocaleFormatCache(locale)
  if (Number.isInteger(hour) && hour >= 0 && hour < 24) {
    let label = entry.hourLabels[hour]
    if (label === undefined) {
      label = entry.hourFormatter.format(new Date(2023, 0, 1, hour)).replace(/\u202f/g, ' ')
      entry.hourLabels[hour] = label
    }
    return label
  }
  if (!Number.isFinite(hour)) {
    return new Date(2023, 0, 1, hour).toLocaleTimeString(locale, { hour: 'numeric' }).replace(/\u202f/g, ' ')
  }
  return entry.hourFormatter.format(new Date(2023, 0, 1, hour)).replace(/\u202f/g, ' ')
}

/** A time of day given in minutes after midnight: "9:30 AM" or "09:30". */
export function formatMinuteOfDay(minute: number, locale: string | undefined): string {
  const entry = getLocaleFormatCache(locale)
  if (Number.isInteger(minute) && minute >= 0 && minute < 1440) {
    let label = entry.minuteLabels[minute]
    if (label === undefined) {
      label = entry.minuteFormatter.format(new Date(2023, 0, 1, 0, minute)).replace(/\u202f/g, ' ')
      entry.minuteLabels[minute] = label
    }
    return label
  }
  return new Date(2023, 0, 1, 0, minute)
    .toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })
    .replace(/\u202f/g, ' ')
}

/**
 * Formats a timestamp's local wall-clock time (`{ hour: 'numeric', minute: '2-digit' }`) using
 * cached `Intl.DateTimeFormat` instances and per-minute labels keyed by `(locale, hours * 60 + minutes)`.
 * Output is character-identical to `new Date(ts).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })`.
 */
export function formatShortTime(ts: number, locale: string | undefined): string {
  const d = new Date(ts)
  const hours = d.getHours()
  if (Number.isNaN(hours)) {
    return d.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })
  }
  const minuteOfDay = hours * 60 + d.getMinutes()
  const entry = getLocaleFormatCache(locale)
  let label = entry.shortTimeLabels[minuteOfDay]
  if (label === undefined) {
    label = entry.minuteFormatter.format(d)
    entry.shortTimeLabels[minuteOfDay] = label
  }
  return label
}

const MONTH_SHORT_DAY_OPTIONS: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }
const DATE_SHORT_NUMERIC_OPTIONS: Intl.DateTimeFormatOptions = { month: 'numeric', day: 'numeric', year: '2-digit' }
const WEEKDAY_SHORT_DATE_OPTIONS: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'numeric', day: 'numeric' }

function isSameCalendarDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

/**
 * Cached EveryBox thread-list row timestamp formatter.
 * Today: short time (`formatShortTime`), otherwise `{ month: 'short', day: 'numeric' }`.
 */
export function formatThreadListDate(ms: number, locale: string | undefined = regionLocale(), now = new Date()): string {
  const d = new Date(ms)
  if (isSameCalendarDay(d, now)) {
    return formatShortTime(ms, locale)
  }
  return getCachedDateTimeFormat(locale, 'row-month-short-day', MONTH_SHORT_DAY_OPTIONS).format(d)
}

/**
 * Cached Gmail-shell row timestamp formatter.
 * Today: short time, same year: `{ month: 'short', day: 'numeric' }`,
 * prior years: `{ month: 'numeric', day: 'numeric', year: '2-digit' }`.
 */
export function formatGmailRowDate(ms: number, locale: string | undefined = regionLocale(), now = new Date()): string {
  const d = new Date(ms)
  if (isSameCalendarDay(d, now)) {
    return formatShortTime(ms, locale)
  }
  if (d.getFullYear() === now.getFullYear()) {
    return getCachedDateTimeFormat(locale, 'row-month-short-day', MONTH_SHORT_DAY_OPTIONS).format(d)
  }
  return getCachedDateTimeFormat(locale, 'row-date-short-numeric', DATE_SHORT_NUMERIC_OPTIONS).format(d)
}

/**
 * Cached Outlook Classic row timestamp formatter.
 * Today: short time, within 7 days: `{ weekday: 'short', month: 'numeric', day: 'numeric' }`,
 * older: `{ month: 'numeric', day: 'numeric', year: '2-digit' }`.
 */
export function formatOutlookRowDate(ms: number, locale: string | undefined = regionLocale(), now = new Date()): string {
  const d = new Date(ms)
  if (isSameCalendarDay(d, now)) {
    return formatShortTime(ms, locale)
  }
  const diffDays = Math.floor((now.getTime() - d.getTime()) / 86400_000)
  if (diffDays < 7) {
    return getCachedDateTimeFormat(locale, 'row-weekday-short-date', WEEKDAY_SHORT_DATE_OPTIONS).format(d)
  }
  return getCachedDateTimeFormat(locale, 'row-date-short-numeric', DATE_SHORT_NUMERIC_OPTIONS).format(d)
}
