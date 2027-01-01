export interface Repeat {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY'
  timeZone: string
}

const LOCAL_ZONE = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone

/** How often a new event repeats, and on whose clock: 9 AM stays 9 AM when daylight saving time changes. */
export function repeatOf(payload: { recurrence?: string; timeZone?: string }): Repeat | null {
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

/** The repeat rule of a new Outlook event whose first date is `startDate` (YYYY-MM-DD). */
export function graphRecurrence(freq: Repeat['freq'], startDate: string): object {
  const weekday = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][
    new Date(`${startDate}T00:00:00Z`).getUTCDay()
  ]
  const pattern = {
    DAILY: { type: 'daily' },
    WEEKLY: { type: 'weekly', daysOfWeek: [weekday] },
    MONTHLY: { type: 'absoluteMonthly', dayOfMonth: Number(startDate.slice(8)) }
  }[freq]
  return { pattern: { ...pattern, interval: 1 }, range: { type: 'noEnd', startDate } }
}

export const RECURRENCE_OPTIONS: { value: string; label: string }[] = [
  { value: '', label: 'Does not repeat' },
  { value: 'FREQ=DAILY', label: 'Daily' },
  { value: 'FREQ=WEEKLY', label: 'Weekly' },
  { value: 'FREQ=MONTHLY', label: 'Monthly' }
]
