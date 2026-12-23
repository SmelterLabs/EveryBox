import type { CalendarEvent, CalendarInvite } from '../../shared/types'

const lower = (s?: string): string => (s || '').trim().toLowerCase()

/** The email an invite came in, as far as it says who speaks for the meeting. */
export interface InviteSender {
  email?: string
  folderRole?: string
}

/** Whether the email carries the event organizer's address. Mail in Junk or Trash never speaks for them. */
export function isFromOrganizer(sender: InviteSender, event: Pick<CalendarEvent, 'organizer'>): boolean {
  if (sender.folderRole === 'junk' || sender.folderRole === 'trash') return false
  return Boolean(lower(event.organizer?.email)) && lower(sender.email) === lower(event.organizer?.email)
}

type MatchedEvent = Pick<CalendarEvent, 'id' | 'remoteId' | 'organizer' | 'startAt' | 'endAt' | 'allDay'>

const MINUTE = 60_000
const DAY = 86_400_000
// Every calendar keeps at least the last 30 days of a series
const STORED_DAYS = 29

/**
 * An invite to a repeating meeting gives the first date of the series, which the calendar no longer holds once
 * the meeting has run for a while. Then only the time of day can be compared with the date it does hold.
 */
function beganBeforeStoredDates(invite: CalendarInvite, event: MatchedEvent): boolean {
  // One date of a series ends in its start, in Google's id of it or in the id it is stored under
  const stamp = event.id.slice(event.id.lastIndexOf('|') + 1)
  const isDateOfSeries =
    /_\d{8}(T\d{6}Z)?$/.test(event.remoteId) || (/^\d+$/.test(stamp) && event.id.endsWith(`|${event.remoteId}|${stamp}`))
  // Its time zone has repeat rules too. Outlook hands over no calendar file, so there nothing says whether it repeats.
  const [, meeting = ''] = (invite.rawIcs || '').split(/^(?:BEGIN|END):VEVENT/im, 2)
  const repeats = !invite.rawIcs || /^R(RULE|DATE)\b/im.test(meeting)
  return isDateOfSeries && repeats && Date.parse(invite.startIso) < Date.now() - STORED_DAYS * DAY
}

/** Whether two times are the same time of day, also when one is in summer time and the other is not. */
function isSameTimeOfDay(a: number, b: number): boolean {
  return [-60, 0, 60].some((shift) => {
    const apart = (((a - b + shift * MINUTE) % DAY) + DAY) % DAY
    return Math.min(apart, DAY - apart) <= 5 * MINUTE
  })
}

/**
 * Whether an emailed invite describes another meeting than the event it names. Whoever knows a meeting's
 * id can write an invite with it, so only its organizer may give it a new time.
 */
export function inviteDiffersFromEvent(
  invite: CalendarInvite,
  event: MatchedEvent,
  sender: InviteSender
): boolean {
  const organizer = lower(event.organizer?.email)
  const claimed = lower(invite.organizerEmail)
  if (claimed && organizer && claimed !== organizer) return true
  if (isFromOrganizer(sender, event)) return false
  if (organizer && !claimed) return true
  // All-day dates are stored in the time zone they were read in
  const allDay = invite.allDay || event.allDay
  const slack = allDay ? DAY : 5 * MINUTE
  const [start, end] = [Date.parse(invite.startIso), Date.parse(invite.endIso)]
  const near = (a: number, b: number): boolean => Math.abs(a - b) <= slack
  if (beganBeforeStoredDates(invite, event)) {
    return !near(end - start, event.endAt - event.startAt) || !(allDay || isSameTimeOfDay(start, event.startAt))
  }
  return !near(start, event.startAt) || !near(end, event.endAt)
}
