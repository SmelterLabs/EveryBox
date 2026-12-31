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

/** The clock of a zone at a moment, as 2027-03-10T09:00:00 */
export function clockIn(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(ms)
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`
}

const offsetMinutes = (ms: number, timeZone: string): number => Math.round((Date.parse(`${clockIn(ms, timeZone)}Z`) - ms) / 60_000)
const icsOffset = (min: number): string => {
  const abs = Math.abs(min)
  return `${min < 0 ? '-' : '+'}${String(Math.floor(abs / 60)).padStart(2, '0')}${String(abs % 60).padStart(2, '0')}`
}
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

/** The zone's clock changes in the year from `startMs`, as an iCalendar description that repeats every year. */
export function zoneLines(startMs: number, timeZone: string): string[] {
  const year = new Date(startMs).getUTCFullYear()
  const changes: string[] = []
  let before = offsetMinutes(Date.UTC(year, 0, 1), timeZone)
  const first = before
  for (let day = 0; day < 366; day++) {
    let low = Date.UTC(year, 0, 1 + day)
    let high = low + 86_400_000
    const after = offsetMinutes(high, timeZone)
    if (after === before) continue
    while (high - low > 60_000) {
      const mid = low + Math.floor((high - low) / 120_000) * 60_000
      if (offsetMinutes(mid, timeZone) === before) low = mid
      else high = mid
    }
    // The clock as it stood when it changed
    const at = new Date(high + before * 60_000)
    const last = at.getUTCDate() + 7 > new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0)).getUTCDate()
    const nth = last ? -1 : Math.ceil(at.getUTCDate() / 7)
    const kind = after > before ? 'DAYLIGHT' : 'STANDARD'
    // Dated well before the event, so that every date of the series falls under a rule
    const from = new Date(Date.UTC(1970, at.getUTCMonth(), 1))
    const back = nth === -1 ? new Date(Date.UTC(1970, at.getUTCMonth() + 1, 0)) : from
    const shift = nth === -1 ? -((back.getUTCDay() - at.getUTCDay() + 7) % 7) : ((at.getUTCDay() - back.getUTCDay() + 7) % 7) + (nth - 1) * 7
    const start = new Date(back.getTime() + shift * 86_400_000).toISOString().slice(0, 10) + at.toISOString().slice(10, 19)
    changes.push(
      `BEGIN:${kind}`,
      `DTSTART:${start.replace(/[-:]/g, '')}`,
      `RRULE:FREQ=YEARLY;BYMONTH=${at.getUTCMonth() + 1};BYDAY=${nth}${DAYS[at.getUTCDay()]}`,
      `TZOFFSETFROM:${icsOffset(before)}`,
      `TZOFFSETTO:${icsOffset(after)}`,
      `END:${kind}`
    )
    before = after
  }
  const fixed = ['BEGIN:STANDARD', 'DTSTART:19700101T000000', `TZOFFSETFROM:${icsOffset(first)}`, `TZOFFSETTO:${icsOffset(first)}`, 'END:STANDARD']
  return ['BEGIN:VTIMEZONE', `TZID:${timeZone}`, ...(changes.length ? changes : fixed), 'END:VTIMEZONE']
}
