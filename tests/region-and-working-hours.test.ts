import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { monthGridDays, weekDays } from '../apps/mobile/src/data/calendarLogic'
import { computeFreeSlots, resolveQuestionDateWindows } from '../src/main/ai/assistant'
import { GlassmailDB } from '../src/main/db/database'
import { getDateGroupLabel } from '../src/renderer/src/utils/dateGroups'
import {
  DEFAULT_WORKING_HOURS,
  calendarLocale,
  cleanWorkingHours,
  configureRegion,
  firstDayForLocale,
  firstDayOfWeek,
  formatHourLabel,
  formatMinuteOfDay,
  regionLocale,
  resolveFirstDay
} from '../src/shared/region'

const cleanups: (() => void)[] = []

afterEach(() => {
  configureRegion({}, '')
  while (cleanups.length > 0) cleanups.pop()!()
})

function openDb(savedSettings?: Record<string, unknown> | null): GlassmailDB {
  const dir = mkdtempSync(join(tmpdir(), 'everybox-region-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  if (savedSettings !== undefined) {
    const raw = new DatabaseSync(join(dir, 'glassmail.sqlite'))
    raw.exec('CREATE TABLE kv_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);')
    if (savedSettings) {
      raw.prepare('INSERT INTO kv_settings VALUES (?, ?)').run('app_settings', JSON.stringify(savedSettings))
    }
    raw.close()
  }
  return reopen(dir)
}

function reopen(dir: string): GlassmailDB {
  const db = new GlassmailDB(dir)
  cleanups.push(() => {
    try {
      db.db.close()
    } catch {
      // Already closed
    }
  })
  return db
}

describe('region formats', () => {
  it('follows the system region for dates, clock and week start', () => {
    configureRegion({ dateFormat: 'system', firstDayOfWeek: 'system' }, 'en-GB')
    expect(regionLocale()).toBe('en-GB')
    expect(calendarLocale()).toBe('en-GB')
    expect(firstDayOfWeek()).toBe(1)
    expect(formatHourLabel(9, calendarLocale())).toBe('09:00')
    expect(formatMinuteOfDay(14 * 60 + 30, 'en-GB')).toBe('14:30')
  })

  it('keeps US English calendar dates, and the app language elsewhere, for the saved earlier format', () => {
    configureRegion({ dateFormat: 'us', firstDayOfWeek: 'sunday' }, 'de-DE')
    expect(calendarLocale()).toBe('en-US')
    expect(regionLocale()).toBeUndefined()
    expect(firstDayOfWeek()).toBe(0)
    expect([0, 9, 12, 15].map((h) => formatHourLabel(h, calendarLocale()))).toEqual(['12 AM', '9 AM', '12 PM', '3 PM'])
  })

  it('keeps the known system region when only the settings change, and ignores one it cannot use', () => {
    configureRegion({}, 'fr-FR')
    configureRegion({ firstDayOfWeek: 'saturday' })
    expect(calendarLocale()).toBe('fr-FR')
    expect(firstDayOfWeek()).toBe(6)
    configureRegion({}, 'not a locale')
    expect(calendarLocale()).toBeUndefined()
  })

  it('knows where regions start their week', () => {
    expect(['en-US', 'de-DE', 'ar-EG'].map(firstDayForLocale)).toEqual([0, 1, 6])
    expect(resolveFirstDay('system', 6)).toBe(6)
    expect(resolveFirstDay('monday', 6)).toBe(1)
  })

  it('groups mail by the chosen week', () => {
    const wednesday = new Date(2026, 11, 23, 12)
    const sunday = new Date(2026, 11, 20, 12).getTime()
    configureRegion({ firstDayOfWeek: 'sunday' }, 'en-US')
    expect(getDateGroupLabel(sunday, wednesday)).toBe('Sunday')
    configureRegion({ firstDayOfWeek: 'monday' }, 'en-US')
    expect(getDateGroupLabel(sunday, wednesday)).toBe('Last Week')
  })

  it('reads "this week" in the assistant by the chosen week', () => {
    const sunday = new Date(2026, 11, 20, 12)
    configureRegion({ firstDayOfWeek: 'monday' }, 'en-US')
    expect(new Date(resolveQuestionDateWindows('mail this week', sunday)[0].startMs).getDate()).toBe(14)
    configureRegion({ firstDayOfWeek: 'sunday' }, 'en-US')
    expect(new Date(resolveQuestionDateWindows('mail this week', sunday)[0].startMs).getDate()).toBe(20)
  })

  it('lays out phone weeks and months from any first day', () => {
    const wednesday = new Date(2026, 11, 23).getTime()
    expect(weekDays(wednesday, 1).map((d) => new Date(d).getDate())).toEqual([21, 22, 23, 24, 25, 26, 27])
    expect(weekDays(wednesday, 6).map((d) => new Date(d).getDate())).toEqual([19, 20, 21, 22, 23, 24, 25])
    for (const firstDay of [0, 1, 6]) {
      const days = monthGridDays(new Date(2026, 1, 10).getTime(), firstDay)
      expect(days.length % 7).toBe(0)
      expect(new Date(days[0]).getDay()).toBe(firstDay)
      expect(days).toContain(new Date(2026, 1, 1).getTime())
      expect(days).toContain(new Date(2026, 1, 28).getTime())
    }
  })
})

describe('region settings on desktop installs', () => {
  it('follows the system on a new install, also after a restart', () => {
    const db = openDb()
    const expected = { dateFormat: 'system', firstDayOfWeek: 'system', workingHours: DEFAULT_WORKING_HOURS }
    expect(db.getSettings()).toMatchObject(expected)
    const dir = db.db.prepare('PRAGMA database_list').get() as { file: string }
    db.db.close()
    expect(reopen(join(dir.file, '..')).getSettings()).toMatchObject(expected)
  })

  it.each([
    ['with saved settings', { theme: 'paper', undoSendSeconds: 12 }],
    ['that never saved settings', null]
  ])('keeps the earlier formats on an existing install %s', (_, saved) => {
    const settings = openDb(saved).getSettings()
    expect(settings).toMatchObject({ dateFormat: 'us', firstDayOfWeek: 'sunday', workingHours: DEFAULT_WORKING_HOURS })
    if (saved) expect(settings).toMatchObject(saved)
  })

  it('does not undo a later choice to follow the system', () => {
    const db = openDb({ theme: 'paper' })
    db.saveSettings({ ...db.getSettings(), dateFormat: 'system', firstDayOfWeek: 'monday' })
    const dir = db.db.prepare('PRAGMA database_list').get() as { file: string }
    db.db.close()
    expect(reopen(join(dir.file, '..')).getSettings()).toMatchObject({ dateFormat: 'system', firstDayOfWeek: 'monday' })
  })
})

describe('working days and hours', () => {
  const HOUR = 3_600_000
  const monday = new Date(2026, 11, 21).getTime()
  const slots = (hours?: Parameters<typeof computeFreeSlots>[6], days = 7, minutes = 60): Date[] =>
    computeFreeSlots([], monday, monday + days * 24 * HOUR - 1, minutes, monday - HOUR, 10, hours).map(
      (s) => new Date(s.startAt)
    )

  it('offers Monday to Friday from 9 by default', () => {
    expect(slots().map((d) => [d.getDay(), d.getHours()])).toEqual([[1, 9], [2, 9], [3, 9], [4, 9], [5, 9]])
  })

  it('offers only the chosen days and hours', () => {
    const hours = { days: [0, 2, 6], startMinute: 13 * 60 + 30, endMinute: 24 * 60 }
    expect(slots(hours).map((d) => [d.getDay(), d.getHours(), d.getMinutes()])).toEqual([
      [2, 13, 30],
      [6, 13, 30],
      [0, 13, 30]
    ])
    expect(slots({ days: [1], startMinute: 480, endMinute: 510 })).toEqual([])
  })

  it('includes a day off when only that day is asked about', () => {
    expect(slots({ days: [3], startMinute: 480, endMinute: 960 }, 1).map((d) => [d.getDay(), d.getHours()])).toEqual([[1, 8]])
  })

  it('replaces unusable values with the default', () => {
    expect(cleanWorkingHours(undefined)).toEqual(DEFAULT_WORKING_HOURS)
    expect(cleanWorkingHours({ days: [], startMinute: 1020, endMinute: 540 })).toEqual(DEFAULT_WORKING_HOURS)
    expect(cleanWorkingHours({ days: [6, 9, 6, 'x', 0], startMinute: 0, endMinute: 1440 })).toEqual({
      days: [0, 6],
      startMinute: 0,
      endMinute: 1440
    })
  })
})
