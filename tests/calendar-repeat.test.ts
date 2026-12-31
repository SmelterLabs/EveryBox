import { describe, expect, it } from 'vitest'
import { clockIn, repeatOf, zoneLines } from '../src/main/calendar/repeat'
import { getIcal } from '../src/main/calendar/ical-loader'

const HOUR = 3600_000

describe('a repeated event', () => {
  it('reads only the rules the editor offers', () => {
    expect(repeatOf({ recurrence: 'FREQ=WEEKLY', timeZone: 'America/Chicago' })).toEqual({ freq: 'WEEKLY', timeZone: 'America/Chicago' })
    expect(repeatOf({ recurrence: undefined })).toBeNull()
    expect(repeatOf({ recurrence: 'FREQ=WEEKLY\r\nATTENDEE:mailto:x@example.com' })).toBeNull()
  })

  it.each([
    ['America/Chicago', Date.UTC(2027, 1, 25, 15), 9],
    ['Europe/Berlin', Date.UTC(2027, 2, 11, 8), 9],
    ['Australia/Sydney', Date.UTC(2027, 2, 17, 22), 9],
    ['Asia/Kolkata', Date.UTC(2027, 1, 25, 3, 30), 9]
  ])('stays at the same hour in %s when the clocks change', (zone, start, hour) => {
    const ICAL = getIcal()
    const at = clockIn(start, zone).replace(/[-:]/g, '')
    const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', ...zoneLines(start, zone), 'BEGIN:VEVENT', 'UID:x', `DTSTART;TZID=${zone}:${at}`, 'RRULE:FREQ=WEEKLY', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')
    const root = new ICAL.Component(ICAL.parse(ics))
    const event = new ICAL.Event(root.getFirstSubcomponent('vevent')!)
    const dates = event.iterator()
    const times: number[] = []
    for (let i = 0; i < 40; i++) times.push(dates.next().toJSDate().getTime())
    expect(times[0]).toBe(start)
    expect(new Set(times.map((ms) => Number(clockIn(ms, zone).slice(11, 13))))).toEqual(new Set([hour]))
    if (zone === 'Asia/Kolkata') expect(times[39] - times[0]).toBe(39 * 7 * 24 * HOUR)
    else expect(times.some((ms, i) => i > 0 && ms - times[i - 1] !== 7 * 24 * HOUR)).toBe(true)
  })
})
