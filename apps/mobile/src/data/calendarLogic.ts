import { daysIntoWeek, eventAnswer, findTimeConflicts, type CalendarEvent } from '@everybox/shared'
import { recipientParts } from './composeLogic'
import type { MobileInvite } from './demoData'

/**
 * A meeting address as it may be offered to join: the address to open and the host it leads to, read from
 * the same match so the button can never name another one. Null for anything but a plain https address:
 * browsers take the host after the last "@" and read a backslash as "/", so an address with either is refused.
 */
export function meetingLink(url: string | undefined): { url: string; host: string } | null {
  const match = url?.match(/^https:\/\/([a-z0-9.-]+)(?::\d{1,5})?(?:[/?#][\x21-\x5b\x5d-\x7e]*)?$/i)
  return match ? { url: match[0], host: match[1].toLowerCase() } : null
}

/** The fields of a calendar entry the layout and clash rules read. */
export interface TimedItem {
  id: string
  title: string
  startAt: number
  endAt: number
  allDay: boolean
  accountId?: string
  status?: string
}

export type CalendarViewMode = 'agenda' | '3day' | 'week' | 'month'

export function startOfDay(ms: number): number {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

/** The start of the day `days` after (or before) the day holding `ms`; daylight-saving changes are followed. */
export function addDays(ms: number, days: number): number {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime()
}

/** The start of the week holding `ms`, for weeks that start on `firstDay` (0 is Sunday). */
export function startOfWeek(ms: number, firstDay: number): number {
  return addDays(ms, -daysIntoWeek(new Date(ms).getDay(), firstDay))
}

/** The seven day-starts of the week holding `ms`. */
export function weekDays(ms: number, firstDay: number): number[] {
  const first = startOfWeek(ms, firstDay)
  return [0, 1, 2, 3, 4, 5, 6].map((i) => addDays(first, i))
}

/** The first of the month `months` after (or before) the month holding `ms`. */
export function addMonths(ms: number, months: number): number {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth() + months, 1).getTime()
}

/**
 * The day-starts a month view shows: whole weeks covering the month holding `ms`.
 * Five weeks when the month fits, six when it does not.
 */
export function monthGridDays(ms: number, firstDay: number): number[] {
  const d = new Date(ms)
  const first = new Date(d.getFullYear(), d.getMonth(), 1)
  const daysInMonth = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()
  const lead = daysIntoWeek(first.getDay(), firstDay)
  const cells = lead + daysInMonth > 35 ? 42 : lead + daysInMonth > 28 ? 35 : 28
  const gridStart = addDays(first.getTime(), -lead)
  return Array.from({ length: cells }, (_, i) => addDays(gridStart, i))
}

export function isSameMonth(a: number, b: number): boolean {
  const da = new Date(a)
  const db = new Date(b)
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth()
}

/** Whether an entry falls on the day starting at `dayStart`. An entry ending at midnight is not on the next day. */
export function isOnDay(item: { startAt: number; endAt: number }, dayStart: number): boolean {
  const dayEnd = addDays(dayStart, 1)
  return item.startAt < dayEnd && item.endAt > dayStart
}

export interface DayBlock<T> {
  item: T
  /** Minutes after midnight where the block starts and ends, clipped to this day. */
  startMin: number
  endMin: number
  /** The block's column among the entries it overlaps, and how many columns that group needs. */
  column: number
  columns: number
}

const MIN_BLOCK_MINUTES = 30

/**
 * Places one day's timed entries side by side where they overlap, as a day or week grid draws them.
 * Entries that do not overlap anything take the full width.
 */
export function layoutDayBlocks<T extends TimedItem>(items: T[], dayStart: number): DayBlock<T>[] {
  const dayEnd = addDays(dayStart, 1)
  const dayMinutes = Math.round((dayEnd - dayStart) / 60_000)
  const blocks: DayBlock<T>[] = items
    .filter((it) => !it.allDay && isOnDay(it, dayStart))
    .sort((a, b) => a.startAt - b.startAt || b.endAt - a.endAt)
    .map((item) => {
      const startMin = Math.max(0, Math.round((item.startAt - dayStart) / 60_000))
      const rawEnd = Math.min(dayMinutes, Math.round((item.endAt - dayStart) / 60_000))
      // A very short entry is drawn tall enough to read and tap
      const endMin = Math.min(dayMinutes, Math.max(rawEnd, startMin + MIN_BLOCK_MINUTES))
      return { item, startMin, endMin, column: 0, columns: 1 }
    })

  let group: DayBlock<T>[] = []
  let groupEnd = -1
  const closeGroup = (): void => {
    const columns = group.reduce((max, b) => Math.max(max, b.column + 1), 1)
    for (const b of group) b.columns = columns
    group = []
  }
  for (const block of blocks) {
    if (group.length > 0 && block.startMin >= groupEnd) closeGroup()
    const taken = new Set(group.filter((b) => b.endMin > block.startMin).map((b) => b.column))
    let column = 0
    while (taken.has(column)) column += 1
    block.column = column
    group.push(block)
    groupEnd = Math.max(groupEnd, block.endMin)
  }
  if (group.length > 0) closeGroup()
  return blocks
}

/** The first hour a day or week grid should scroll to: an hour before the earliest entry, 8 AM when empty. */
export function firstBusyHour(blocksByDay: Array<Array<{ startMin: number }>>): number {
  let earliest = Infinity
  for (const day of blocksByDay) for (const b of day) earliest = Math.min(earliest, b.startMin)
  if (!Number.isFinite(earliest)) return 8
  return Math.max(0, Math.min(8, Math.floor(earliest / 60) - 1))
}

export function inviteWindow(invite: Pick<MobileInvite, 'startIso' | 'endIso'>): { startAt: number; endAt: number } {
  const startAt = Date.parse(invite.startIso)
  const parsedEnd = Date.parse(invite.endIso)
  return { startAt, endAt: Number.isFinite(parsedEnd) && parsedEnd > startAt ? parsedEnd : startAt + 3_600_000 }
}

export function isInviteCancelled(invite: Pick<MobileInvite, 'status' | 'method'>): boolean {
  return invite.status === 'CANCELLED' || (invite.method || '').toUpperCase() === 'CANCEL'
}

/**
 * What the calendar says beside a meeting: that it is off (cancelled, or declined by this account), or
 * only a maybe. Null for one that simply takes place.
 */
export function meetingState(
  event: Pick<CalendarEvent, 'status' | 'attendees' | 'accountEmail'>
): { label: 'Cancelled' | 'Declined' | 'Maybe' | 'Tentative'; off: boolean } | null {
  const answer = eventAnswer(event.attendees, event.accountEmail)
  if (event.status === 'cancelled') return { label: 'Cancelled', off: true }
  if (answer === 'declined') return { label: 'Declined', off: true }
  if (answer === 'tentative') return { label: 'Maybe', off: false }
  return event.status === 'tentative' ? { label: 'Tentative', off: false } : null
}

export type InviteResponse = 'accepted' | 'tentative' | 'declined'

const RESPONSE_BY_STATUS: Record<string, InviteResponse> = {
  ACCEPTED: 'accepted',
  TENTATIVE: 'tentative',
  DECLINED: 'declined'
}

/**
 * What this account has answered: the answer recorded on the invite (the desktop stores it there),
 * else this account's attendee line.
 */
export function myInviteResponse(invite: MobileInvite, accountEmail: string): InviteResponse | null {
  if (invite.myResponse) return invite.myResponse
  const recorded = RESPONSE_BY_STATUS[(invite.status || '').toUpperCase()]
  if (recorded) return recorded
  const mine = accountEmail.trim().toLowerCase()
  const status = (invite.attendees.find((a) => a.email.trim().toLowerCase() === mine)?.status || '').toUpperCase()
  if (status === 'ACCEPTED') return 'accepted'
  if (status === 'TENTATIVE') return 'tentative'
  if (status === 'DECLINED') return 'declined'
  return null
}

/**
 * The calendar entries on this device that clash with a time window. The invite's own entry is left
 * out, whether it is named by the desktop's event id or stored under the same title and time.
 */
export function localConflicts<T extends TimedItem>(
  window: { startAt: number; endAt: number; allDay?: boolean },
  events: T[],
  own?: { summary?: string; calendarEventId?: string }
): T[] {
  const ownId = own?.calendarEventId
  const excludeEventIds = ownId
    ? events.filter((ev) => ev.id === ownId || ev.id.endsWith(`|${ownId}`)).map((ev) => ev.id)
    : []
  return findTimeConflicts({ ...window, excludeEventIds, summary: own?.summary }, events)
}

const EMAIL_PATTERN = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]{2,}$/

/** Splits what was typed in a recipients box into usable addresses and the entries that are not addresses. */
export function parseRecipients(raw: string): { valid: string[]; invalid: string[] } {
  const valid: string[] = []
  const invalid: string[] = []
  const seen = new Set<string>()
  for (const entry of recipientParts(raw)) {
    if (!EMAIL_PATTERN.test(entry)) {
      invalid.push(entry)
      continue
    }
    const key = entry.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    valid.push(entry)
  }
  return { valid, invalid }
}

export function formatTimeRange(startAt: number, endAt: number, allDay: boolean): string {
  const day = new Date(startAt).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })
  if (allDay) return `${day} · All day`
  const time = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (startOfDay(startAt) === startOfDay(endAt)) return `${day} · ${time(startAt)} – ${time(endAt)}`
  const endDay = new Date(endAt).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })
  return `${day}, ${time(startAt)} – ${endDay}, ${time(endAt)}`
}
