import type { CreateCalendarEventPayload } from '../../shared/types'

export interface Repeat {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY'
  timeZone: string
}

/** Whether a calendar file describes a meeting with more than one date. Time zones have repeat rules of their own. */
export function isSeries(ics: string | undefined): boolean {
  const [, meeting = ''] = (ics || '').split(/^(?:BEGIN|END):VEVENT/im, 2)
  return /^R(RULE|DATE)\b/im.test(meeting)
}

const LOCAL_ZONE = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone

/** How often a new event repeats, and on whose clock: 9 AM stays 9 AM when daylight saving time changes. */
export function repeatOf(payload: Pick<CreateCalendarEventPayload, 'recurrence' | 'timeZone'>): Repeat | null {
  const freq = /^FREQ=(DAILY|WEEKLY|MONTHLY)$/.exec(payload.recurrence || '')?.[1] as Repeat['freq'] | undefined
  if (!freq) return null
  return { freq, timeZone: payload.timeZone || LOCAL_ZONE() }
}

const clocks = new Map<string, Intl.DateTimeFormat>()

/** The clock of a zone at a moment, as 2027-03-10T09:00:00 */
export function clockIn(ms: number, timeZone: string): string {
  let clock = clocks.get(timeZone)
  if (!clock) {
    clock = new Intl.DateTimeFormat('en-CA', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
    })
    clocks.set(timeZone, clock)
  }
  const parts = clock.formatToParts(ms)
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`
}

const offsetMinutes = (ms: number, timeZone: string): number => Math.round((Date.parse(`${clockIn(ms, timeZone)}Z`) - ms) / 60_000)
const icsOffset = (min: number): string => {
  const abs = Math.abs(min)
  return `${min < 0 ? '-' : '+'}${String(Math.floor(abs / 60)).padStart(2, '0')}${String(abs % 60).padStart(2, '0')}`
}
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

interface ClockChange {
  /** The clock as it stood when it changed */
  at: Date
  before: number
  after: number
}

function clockChangesIn(year: number, timeZone: string): ClockChange[] {
  const changes: ClockChange[] = []
  const end = Date.UTC(year + 1, 0, 1)
  for (let from = Date.UTC(year, 0, 1); from < end; from += 7 * 86_400_000) {
    let low = from
    let high = Math.min(from + 7 * 86_400_000, end)
    const [before, after] = [offsetMinutes(low, timeZone), offsetMinutes(high, timeZone)]
    if (before === after) continue
    while (high - low > 60_000) {
      const mid = low + Math.floor((high - low) / 120_000) * 60_000
      if (offsetMinutes(mid, timeZone) === before) low = mid
      else high = mid
    }
    changes.push({ at: new Date(high + before * 60_000), before, after })
  }
  return changes
}

function changeLines({ at, before, after }: ClockChange, start: string, rule?: string): string[] {
  const kind = after > before ? 'DAYLIGHT' : 'STANDARD'
  return [
    `BEGIN:${kind}`,
    `DTSTART:${start.replace(/[-:]/g, '')}`,
    ...(rule ? [`RRULE:${rule}`] : []),
    `TZOFFSETFROM:${icsOffset(before)}`,
    `TZOFFSETTO:${icsOffset(after)}`,
    `END:${kind}`
  ]
}

/** A clock change as one that comes every year, such as the second Sunday of March. */
function yearlyChangeLines(change: ClockChange): string[] {
  const { at } = change
  const last = at.getUTCDate() + 7 > new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0)).getUTCDate()
  const nth = last ? -1 : Math.ceil(at.getUTCDate() / 7)
  // Dated well before the event, so that every date of the series falls under a rule
  const back = new Date(Date.UTC(1970, at.getUTCMonth() + (last ? 1 : 0), last ? 0 : 1))
  const shift = last ? -((back.getUTCDay() - at.getUTCDay() + 7) % 7) : ((at.getUTCDay() - back.getUTCDay() + 7) % 7) + (nth - 1) * 7
  const start = new Date(back.getTime() + shift * 86_400_000).toISOString().slice(0, 10) + at.toISOString().slice(10, 19)
  return changeLines(change, start, `FREQ=YEARLY;BYMONTH=${at.getUTCMonth() + 1};BYDAY=${nth}${DAYS[at.getUTCDay()]}`)
}

/** An iCalendar description of the zone's clock changes from the year of `startMs` on. */
export function zoneLines(startMs: number, timeZone: string): string[] {
  const year = new Date(startMs).getUTCFullYear()
  const yearly = (y: number): string[] => clockChangesIn(y, timeZone).flatMap(yearlyChangeLines)
  let lines = yearly(year)
  if (lines.length === 0 || [1, 2, 3, 4, 5].some((n) => yearly(year + n).join() !== lines.join())) {
    // The changes follow no yearly rule, or there are none: each one of the next twenty years is listed
    const first = icsOffset(offsetMinutes(Date.UTC(year, 0, 1), timeZone))
    lines = ['BEGIN:STANDARD', 'DTSTART:19700101T000000', `TZOFFSETFROM:${first}`, `TZOFFSETTO:${first}`, 'END:STANDARD']
    for (let y = year; y < year + 20; y++) {
      for (const change of clockChangesIn(y, timeZone)) lines.push(...changeLines(change, change.at.toISOString().slice(0, 19)))
    }
  }
  return ['BEGIN:VTIMEZONE', `TZID:${timeZone}`, ...lines, 'END:VTIMEZONE']
}
