import { calendarLocale, daysIntoWeek, firstDayOfWeek, weekdayName } from '../../../shared/region'
import type { ThreadSummary } from '../../../shared/types'

const DAY_MS = 86_400_000

/** Changes when date headers have to be worked out again because a region setting changed. */
export function dateGroupsKey(): string {
  return `${calendarLocale()}|${firstDayOfWeek()}`
}

/**
 * Classic Outlook style day & date group bucket:
 * Today, Yesterday, <Weekday> (earlier in the current week),
 * Last Week, Two Weeks Ago, Three Weeks Ago, Earlier This Month, Last Month, Older.
 *
 * Lists order the groups by first appearance, so going back in time must never return to a label
 * already left: every date needs a label of its own period, and "Older" only fits what is past all others.
 */
export function getDateGroupLabel(ms: number, nowDate: Date = new Date()): string {
  const d = new Date(ms)
  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime()
  const msgDayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const diffDays = Math.round((todayStart - msgDayStart) / DAY_MS)

  if (diffDays <= 0) return 'Today'
  if (diffDays === 1) return 'Yesterday'

  const firstDay = firstDayOfWeek()
  const thisWeekStart = todayStart - daysIntoWeek(nowDate.getDay(), firstDay) * DAY_MS
  const msgWeekStart = msgDayStart - daysIntoWeek(d.getDay(), firstDay) * DAY_MS
  const diffWeeks = Math.round((thisWeekStart - msgWeekStart) / (7 * DAY_MS))

  if (diffWeeks === 0) return weekdayName(d.getDay(), calendarLocale(), 'long')
  if (diffWeeks === 1) return 'Last Week'
  if (diffWeeks === 2) return 'Two Weeks Ago'
  if (diffWeeks === 3) return 'Three Weeks Ago'

  // Four or more weeks back can still be this month (the 2nd seen from the 29th)
  if (d.getFullYear() === nowDate.getFullYear() && d.getMonth() === nowDate.getMonth()) {
    return 'Earlier This Month'
  }

  const prevMonthYear = nowDate.getMonth() === 0 ? nowDate.getFullYear() - 1 : nowDate.getFullYear()
  const prevMonth = nowDate.getMonth() === 0 ? 11 : nowDate.getMonth() - 1
  if (d.getFullYear() === prevMonthYear && d.getMonth() === prevMonth) {
    return 'Last Month'
  }

  return 'Older'
}

export function groupThreadsByDate(threads: ThreadSummary[]): [string, ThreadSummary[]][] {
  const now = new Date()
  const map = new Map<string, ThreadSummary[]>()
  for (const t of threads) {
    const label = getDateGroupLabel(t.lastMessageAt, now)
    const list = map.get(label)
    if (list) list.push(t)
    else map.set(label, [t])
  }
  return Array.from(map.entries())
}
