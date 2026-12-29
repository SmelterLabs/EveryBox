import { afterEach, describe, expect, it } from 'vitest'
import { getDateGroupLabel } from '../src/renderer/src/utils/dateGroups'
import { configureRegion } from '../src/shared/region'

afterEach(() => {
  configureRegion({}, '')
})

/** The labels in the order a list shows them: one entry each time the label changes. */
function labelRuns(days: Date[], today: Date): string[] {
  const runs: string[] = []
  for (const day of days) {
    const label = getDateGroupLabel(day.getTime(), today)
    if (runs[runs.length - 1] !== label) runs.push(label)
  }
  return runs
}

describe('date headings in the message list', () => {
  it('keeps mail from the start of this month above last month', () => {
    configureRegion({ firstDayOfWeek: 'sunday' }, 'en-US')
    const today = new Date(2026, 11, 29, 12)
    const days = [new Date(2026, 11, 2, 9), new Date(2026, 10, 27, 9), new Date(2026, 9, 29, 9)]
    expect(labelRuns(days, today)).toEqual(['Earlier This Month', 'Last Month', 'Older'])
  })

  it('leaves the other headings where they were', () => {
    configureRegion({ firstDayOfWeek: 'sunday' }, 'en-US')
    const today = new Date(2026, 11, 29, 12)
    const label = (month: number, day: number): string => getDateGroupLabel(new Date(2026, month, day, 9).getTime(), today)
    expect(label(11, 29)).toBe('Today')
    expect(label(11, 28)).toBe('Yesterday')
    expect(label(11, 27)).toBe('Sunday')
    expect(label(11, 26)).toBe('Last Week')
    expect(label(11, 19)).toBe('Two Weeks Ago')
    expect([label(11, 12), label(11, 6)]).toEqual(['Three Weeks Ago', 'Three Weeks Ago'])
    expect([label(11, 5), label(11, 1)]).toEqual(['Earlier This Month', 'Earlier This Month'])
    expect([label(10, 30), label(10, 1)]).toEqual(['Last Month', 'Last Month'])
    expect(label(9, 31)).toBe('Older')
  })

  it.each(['sunday', 'monday'] as const)('never returns to a heading already left, weeks starting on %s', (firstDay) => {
    configureRegion({ firstDayOfWeek: firstDay }, 'en-US')
    const broken: string[] = []
    // 2027 and the leap year 2028, with every message day from today back past the month before
    for (let n = 1; n <= 731; n++) {
      const today = new Date(2027, 0, n, 12)
      const newestFirst = Array.from({ length: 70 }, (_, back) => new Date(2027, 0, n - back, 9))
      for (const days of [newestFirst, [...newestFirst].reverse()]) {
        const runs = labelRuns(days, today)
        if (new Set(runs).size !== runs.length) broken.push(`${today.toDateString()}: ${runs.join(' > ')}`)
      }
    }
    expect(broken).toEqual([])
  })
})
