export type EventAnswer = 'accepted' | 'tentative' | 'declined'

/** What the person answered to a meeting, by their line in its guest list. Undefined for one they organize or have not answered. */
export function eventAnswer(
  attendees: ReadonlyArray<{ email: string; status?: string; organizer?: boolean }>,
  ownEmail: string
): EventAnswer | undefined {
  const own = ownEmail.trim().toLowerCase()
  const mine = attendees.find((a) => !a.organizer && own && a.email.trim().toLowerCase() === own)
  const status = mine?.status?.toLowerCase()
  return status === 'accepted' || status === 'tentative' || status === 'declined' ? status : undefined
}

/** The few fields of a calendar entry that deciding a time clash needs. */
export interface ConflictCandidate {
  id: string
  title: string
  startAt: number
  endAt: number
  allDay?: boolean
  status?: string
  accountId?: string
  attendees?: ReadonlyArray<{ email: string; status?: string; organizer?: boolean }>
  accountEmail?: string
}

export interface ConflictWindow {
  startAt: number
  endAt: number
  allDay?: boolean
  /** Entries that are this same meeting already on the calendar, by id. */
  excludeEventIds?: string[]
  /**
   * The meeting's own title: an entry with this title at this same time (within five minutes) is
   * the meeting itself, stored under another account or before it was linked, not a clash.
   */
  summary?: string
}

const SAME_MEETING_SLACK_MS = 5 * 60_000

function normalizeTitle(title: string | undefined): string {
  return (title || '').trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * The timed calendar entries, without cancelled and declined ones, that overlap a time window, earliest first. All-day
 * entries never clash, and an all-day or malformed window has no clashes. One rule for the desktop
 * bridge and the phone, so both warn about the same meetings.
 */
export function findTimeConflicts<T extends ConflictCandidate>(window: ConflictWindow, events: T[]): T[] {
  if (
    window.allDay ||
    !Number.isFinite(window.startAt) ||
    !Number.isFinite(window.endAt) ||
    window.endAt <= window.startAt
  ) {
    return []
  }
  const excluded = new Set(window.excludeEventIds || [])
  const ownTitle = normalizeTitle(window.summary)
  const seen = new Set<string>()
  return events
    .filter((ev) => {
      if (ev.allDay || ev.status === 'cancelled') return false
      if (ev.attendees && eventAnswer(ev.attendees, ev.accountEmail || '') === 'declined') return false
      if (excluded.has(ev.id)) return false
      if (!(ev.startAt < window.endAt && ev.endAt > window.startAt)) return false
      if (
        ownTitle &&
        normalizeTitle(ev.title) === ownTitle &&
        Math.abs(ev.startAt - window.startAt) <= SAME_MEETING_SLACK_MS &&
        Math.abs(ev.endAt - window.endAt) <= SAME_MEETING_SLACK_MS
      ) {
        return false
      }
      // The same meeting stored once per account counts once
      const key = `${normalizeTitle(ev.title)}|${ev.startAt}|${ev.endAt}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .sort((a, b) => a.startAt - b.startAt)
}
