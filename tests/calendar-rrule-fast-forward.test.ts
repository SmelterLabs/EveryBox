import ICAL from 'ical.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computeFastForwardIterStart, ingestIcsText } from '../src/main/calendar/caldav-sync'
import type { GlassmailDB } from '../src/main/db/database'
import type { Account, CalendarEvent } from '../src/shared/types'

const DAY_MS = 24 * 3600 * 1000
const HOUR_MS = 3600 * 1000

const AMERICA_CHICAGO_VTIMEZONE = [
  'BEGIN:VTIMEZONE',
  'TZID:America/Chicago',
  'BEGIN:DAYLIGHT',
  'TZOFFSETFROM:-0600',
  'TZOFFSETTO:-0500',
  'TZNAME:CDT',
  'DTSTART:19700308T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU',
  'END:DAYLIGHT',
  'BEGIN:STANDARD',
  'TZOFFSETFROM:-0500',
  'TZOFFSETTO:-0600',
  'TZNAME:CST',
  'DTSTART:19701101T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU',
  'END:STANDARD',
  'END:VTIMEZONE'
].join('\r\n')

const TEST_ACCOUNT = {
  id: 'acc-caldav',
  provider: 'imap',
  name: 'Work',
  email: 'alex@example.com',
  color: '#3b82f6',
  isEnabled: true,
  calendarEnabled: true
} as Account

function wrapCalendar(vevents: string[], includeVTimezone = true): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//EveryBox Test//EN',
    ...(includeVTimezone ? [AMERICA_CHICAGO_VTIMEZONE] : []),
    ...vevents,
    'END:VCALENDAR'
  ].join('\r\n')
}

function makeVEvent(uid: string, lines: string[]): string {
  return ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:Series ${uid}`, ...lines, 'END:VEVENT'].join('\r\n')
}

function recordingDb() {
  const rows: Omit<CalendarEvent, 'accountColor' | 'accountEmail'>[] = []
  const db = {
    upsertCalendarEvent: (ev: Omit<CalendarEvent, 'accountColor' | 'accountEmail'>) => rows.push(ev),
    upsertCalendarEventsBatch: (batch: Omit<CalendarEvent, 'accountColor' | 'accountEmail'>[]) => rows.push(...batch)
  } as unknown as GlassmailDB
  return { rows, db }
}

/**
 * Reference unaccelerated expansion using raw ical.js directly from DTSTART
 * with the exact same windowing and past/upcoming caps as `readIcsRows`.
 */
function referenceExpandStarts(icsText: string, nowMs: number, maxOccurrencesPerSeries = 250): number[] {
  const comp = new ICAL.Component(ICAL.parse(icsText))
  const vevent = comp.getFirstSubcomponent('vevent')!
  const ev = new ICAL.Event(vevent, { exceptions: [] })
  const durationMs = Math.max(ev.endDate.toJSDate().getTime() - ev.startDate.toJSDate().getTime(), 15 * 60_000)
  const windowStart = nowMs - 180 * DAY_MS
  const windowEnd = nowMs + 365 * DAY_MS
  const iter = ev.iterator()
  const upcoming: number[] = []
  const past: number[] = []
  for (let next = iter.next(); next && upcoming.length < maxOccurrencesPerSeries; next = iter.next()) {
    const occStart = next.toJSDate().getTime()
    if (occStart > windowEnd) break
    if (occStart + durationMs >= nowMs) {
      upcoming.push(occStart)
    } else if (occStart >= windowStart) {
      past.push(occStart)
      if (past.length > maxOccurrencesPerSeries) past.shift()
    }
  }
  return [...upcoming, ...past].sort((a, b) => a - b)
}

describe('computeFastForwardIterStart eligibility guards', () => {
  const windowStart = Date.UTC(2026, 6, 1, 0, 0, 0)

  function parseVEvent(lines: string[]) {
    const comp = new ICAL.Component(ICAL.parse(wrapCalendar([makeVEvent('guard-test', lines)])))
    const vevent = comp.getFirstSubcomponent('vevent')!
    const ev = new ICAL.Event(vevent, { exceptions: [] })
    return { vevent, ev }
  }

  it('returns a phase-aligned iterStart ~14d before windowStart for unbounded historical DAILY/WEEKLY rules', () => {
    const { vevent, ev } = parseVEvent([
      'DTSTART;TZID=America/Chicago:20120103T090000',
      'DTEND;TZID=America/Chicago:20120103T100000',
      'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR'
    ])
    const startMs = ev.startDate.toJSDate().getTime()
    const iterStart = computeFastForwardIterStart(vevent, ev.startDate, startMs, windowStart)
    expect(iterStart).toBeDefined()
    // Preserves wall-clock time, zone, and day of week (Tuesday = 3 in ICAL Sunday=1)
    expect(iterStart!.hour).toBe(9)
    expect(iterStart!.minute).toBe(0)
    expect(iterStart!.zone.tzid).toBe('America/Chicago')
    expect(iterStart!.dayOfWeek()).toBe(ev.startDate.dayOfWeek())
    // Lands at or before windowStart - 14d (within 1 interval of it)
    const iterMs = iterStart!.toJSDate().getTime()
    expect(iterMs).toBeLessThanOrEqual(windowStart - 13 * DAY_MS)
    expect(iterMs).toBeGreaterThan(windowStart - 30 * DAY_MS)
  })

  it('returns undefined when COUNT, RDATE, BYSETPOS/BYYEARDAY/BYWEEKNO, multiple RRULEs, non-DAILY/WEEKLY, or recent DTSTART', () => {
    const cases: [string, string[]][] = [
      [
        'COUNT-bounded',
        [
          'DTSTART:20120103T090000Z',
          'DTEND:20120103T100000Z',
          'RRULE:FREQ=WEEKLY;COUNT=900'
        ]
      ],
      [
        'RDATE present',
        [
          'DTSTART:20120103T090000Z',
          'DTEND:20120103T100000Z',
          'RRULE:FREQ=WEEKLY',
          'RDATE:20260815T090000Z'
        ]
      ],
      [
        'BYSETPOS present',
        [
          'DTSTART:20120103T090000Z',
          'DTEND:20120103T100000Z',
          'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;BYSETPOS=1'
        ]
      ],
      [
        'BYWEEKNO present',
        [
          'DTSTART:20120103T090000Z',
          'DTEND:20120103T100000Z',
          'RRULE:FREQ=WEEKLY;BYWEEKNO=10'
        ]
      ],
      [
        'MONTHLY frequency',
        [
          'DTSTART:20120103T090000Z',
          'DTEND:20120103T100000Z',
          'RRULE:FREQ=MONTHLY'
        ]
      ],
      [
        'YEARLY frequency',
        [
          'DTSTART:20120103T090000Z',
          'DTEND:20120103T100000Z',
          'RRULE:FREQ=YEARLY'
        ]
      ],
      [
        'multiple RRULE properties',
        [
          'DTSTART:20120103T090000Z',
          'DTEND:20120103T100000Z',
          'RRULE:FREQ=WEEKLY;BYDAY=MO',
          'RRULE:FREQ=WEEKLY;BYDAY=FR'
        ]
      ],
      [
        'DTSTART within 21 days of windowStart',
        [
          'DTSTART:20260620T090000Z',
          'DTEND:20260620T100000Z',
          'RRULE:FREQ=DAILY'
        ]
      ]
    ]

    for (const [label, lines] of cases) {
      const { vevent, ev } = parseVEvent(lines)
      const iterStart = computeFastForwardIterStart(vevent, ev.startDate, ev.startDate.toJSDate().getTime(), windowStart)
      expect(iterStart, `expected undefined for ${label}`).toBeUndefined()
    }
  })
})

describe('Historical RRULE fast-forward parity across 2012-2027 DST boundaries', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each<[string, string[]]>([
    [
      'DAILY INTERVAL=1 (TZID America/Chicago across spring/fall DST)',
      [
        'DTSTART;TZID=America/Chicago:20120103T090000',
        'DTEND;TZID=America/Chicago:20120103T093000',
        'RRULE:FREQ=DAILY'
      ]
    ],
    [
      'DAILY INTERVAL=2 (TZID America/Chicago)',
      [
        'DTSTART;TZID=America/Chicago:20120103T090000',
        'DTEND;TZID=America/Chicago:20120103T093000',
        'RRULE:FREQ=DAILY;INTERVAL=2'
      ]
    ],
    [
      'DAILY INTERVAL=3 with BYDAY=MO,WE,FR (TZID America/Chicago)',
      [
        'DTSTART;TZID=America/Chicago:20120102T143000',
        'DTEND;TZID=America/Chicago:20120102T153000',
        'RRULE:FREQ=DAILY;INTERVAL=3;BYDAY=MO,WE,FR'
      ]
    ],
    [
      'WEEKLY INTERVAL=1 with BYDAY (DTSTART Tuesday not in BYDAY)',
      [
        'DTSTART;TZID=America/Chicago:20120103T100000',
        'DTEND;TZID=America/Chicago:20120103T110000',
        'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR'
      ]
    ],
    [
      'WEEKLY INTERVAL=2 with WKST=MO and BYDAY=SU,MO',
      [
        'DTSTART;TZID=America/Chicago:20120101T110000',
        'DTEND;TZID=America/Chicago:20120101T120000',
        'RRULE:FREQ=WEEKLY;INTERVAL=2;WKST=MO;BYDAY=SU,MO'
      ]
    ],
    [
      'WEEKLY INTERVAL=3 with WKST=SU and BYDAY=MO,WE,FR',
      [
        'DTSTART;TZID=America/Chicago:20120104T083000',
        'DTEND;TZID=America/Chicago:20120104T093000',
        'RRULE:FREQ=WEEKLY;INTERVAL=3;WKST=SU;BYDAY=MO,WE,FR'
      ]
    ],
    [
      'WEEKLY with pre-window and in-window TZID EXDATEs',
      [
        'DTSTART;TZID=America/Chicago:20120104T090000',
        'DTEND;TZID=America/Chicago:20120104T100000',
        'RRULE:FREQ=WEEKLY',
        'EXDATE;TZID=America/Chicago:20150708T090000',
        'EXDATE;TZID=America/Chicago:20261104T090000',
        'EXDATE;TZID=America/Chicago:20270317T090000'
      ]
    ],
    [
      'WEEKLY with DATE-format EXDATE',
      [
        'DTSTART;TZID=America/Chicago:20120104T090000',
        'DTEND;TZID=America/Chicago:20120104T100000',
        'RRULE:FREQ=WEEKLY',
        'EXDATE;VALUE=DATE:20261111'
      ]
    ],
    [
      'WEEKLY with UNTIL inside sync window',
      [
        'DTSTART;TZID=America/Chicago:20120104T090000',
        'DTEND;TZID=America/Chicago:20120104T100000',
        'RRULE:FREQ=WEEKLY;UNTIL=20270215T235959Z'
      ]
    ],
    [
      'WEEKLY with UNTIL before sync window (expired historical series)',
      [
        'DTSTART;TZID=America/Chicago:20120104T090000',
        'DTEND;TZID=America/Chicago:20120104T100000',
        'RRULE:FREQ=WEEKLY;UNTIL=20180101T000000Z'
      ]
    ],
    [
      'WEEKLY with COUNT=790 ending inside 2027 (must not fast-forward)',
      [
        'DTSTART;TZID=America/Chicago:20120104T090000',
        'DTEND;TZID=America/Chicago:20120104T100000',
        'RRULE:FREQ=WEEKLY;COUNT=790'
      ]
    ],
    [
      'WEEKLY with RDATE (must not fast-forward and preserves extra RDATE)',
      [
        'DTSTART;TZID=America/Chicago:20120104T090000',
        'DTEND;TZID=America/Chicago:20120104T100000',
        'RRULE:FREQ=WEEKLY;INTERVAL=2',
        'RDATE;TZID=America/Chicago:20261220T150000'
      ]
    ],
    [
      'All-day VALUE=DATE WEEKLY INTERVAL=2 from 2012',
      [
        'DTSTART;VALUE=DATE:20120102',
        'DTEND;VALUE=DATE:20120103',
        'RRULE:FREQ=WEEKLY;INTERVAL=2'
      ]
    ],
    [
      'MONTHLY from 2012 (uses integer year/month pre-check before toJSDate)',
      [
        'DTSTART;TZID=America/Chicago:20120115T130000',
        'DTEND;TZID=America/Chicago:20120115T140000',
        'RRULE:FREQ=MONTHLY'
      ]
    ],
    [
      'YEARLY from 2012 (uses integer year/month pre-check before toJSDate)',
      [
        'DTSTART;TZID=America/Chicago:20120310T100000',
        'DTEND;TZID=America/Chicago:20120310T110000',
        'RRULE:FREQ=YEARLY'
      ]
    ]
  ])('matches unaccelerated ical.js timestamp-for-timestamp: %s', (_label, lines) => {
    const nowMs = Date.UTC(2026, 11, 15, 18, 0, 0) // Dec 15, 2026 -> window spans Jun 2026 .. Dec 2027 (crosses Nov 2026, Mar 2027, Nov 2027 DST!)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(nowMs)

    const ics = wrapCalendar([makeVEvent('parity-uid', lines)])
    const expected = referenceExpandStarts(ics, nowMs)

    const { rows, db } = recordingDb()
    ingestIcsText(ics, TEST_ACCOUNT, 'cal-parity', 'Parity', 'caldav', false, db)
    const actual = rows.map((r) => r.startAt).sort((a, b) => a - b)

    expect(actual).toEqual(expected)

    // Verify DST wall-clock preservation explicitly on TZID=America/Chicago series with occurrences in both CDT and CST
    if (lines[0].includes('TZID=America/Chicago') && actual.length > 0 && !lines.some((l) => l.startsWith('RDATE'))) {
      const uniqueUtcHours = new Set(actual.map((ts) => new Date(ts).getUTCHours()))
      // When occurrences span both summer (CDT, UTC-5) and winter (CST, UTC-6), UTC hour shifts by 1 across DST
      const hasSummer = actual.some((ts) => {
        const mo = new Date(ts).getUTCMonth()
        return mo >= 4 && mo <= 9
      })
      const hasWinter = actual.some((ts) => {
        const mo = new Date(ts).getUTCMonth()
        return mo <= 1 || mo === 11
      })
      if (hasSummer && hasWinter) {
        expect(uniqueUtcHours.size).toBe(2)
      }
    }
  })

  it('expands 45 historical 2012 recurring series with TZID=America/Chicago without hitting the 1.5s budget or dropping any series', () => {
    const nowMs = Date.UTC(2026, 11, 15, 18, 0, 0)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(nowMs)

    const vevents = Array.from({ length: 45 }, (_, i) => {
      const hour = String(8 + (i % 10)).padStart(2, '0')
      const day = String(2 + (i % 7)).padStart(2, '0')
      const rule =
        i % 3 === 0
          ? 'RRULE:FREQ=WEEKLY;INTERVAL=1'
          : i % 3 === 1
            ? 'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR'
            : 'RRULE:FREQ=DAILY;INTERVAL=3'
      return makeVEvent(`hist-2012-${i}@example.com`, [
        `DTSTART;TZID=America/Chicago:201201${day}T${hour}0000`,
        `DTEND;TZID=America/Chicago:201201${day}T${hour}3000`,
        rule
      ])
    })
    const ics = wrapCalendar(vevents)

    const { rows, db } = recordingDb()
    const t0 = performance.now()
    ingestIcsText(ics, TEST_ACCOUNT, 'cal-hist', 'Historical', 'caldav', false, db)
    const elapsedMs = performance.now() - t0

    // Every single one of the 45 series must have occurrences stored (0 dropped!)
    const distinctSeries = new Set(rows.map((r) => r.remoteId))
    expect(distinctSeries.size).toBe(45)
    expect(rows.length).toBeGreaterThan(45 * 20)
    expect(elapsedMs).toBeLessThan(1200)
  })
})
