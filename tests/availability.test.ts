import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildHoldTitle,
  calendarDayKeyInZone,
  collectBusyIntervals,
  computeAvailabilityDays,
  computeFreeWindows,
  formatAvailabilityBlock,
  localCalendarDaySpan,
  pickRecommendedSlots,
  shiftCalendarDayKey,
  type AvailabilityEventInput
} from '../packages/shared/src/availability'
import { GlassmailDB } from '../src/main/db/database'
import { seedDemoDataIfEmpty } from '../src/main/db/seed'
import { CalendarManager } from '../src/main/calendar/calendar-manager'
import { handleToolCall } from '../src/main/mcp/tools'
import { computeFreeSlots } from '../src/main/ai/assistant'
import type { WorkingHours } from '../packages/shared/src/types'

const HOUR = 3_600_000
const MIN = 60_000

function localTime(y: number, m0: number, d: number, h: number, min = 0): number {
  return new Date(y, m0, d, h, min, 0, 0).getTime()
}

describe('Multi-account Share Availability engine (packages/shared/src/availability)', () => {
  const workHours: WorkingHours = { days: [1, 2, 3, 4, 5], startMinute: 9 * 60, endMinute: 17 * 60 }
  // Monday Jan 4, 2027 08:00 local time
  const monStart = localTime(2027, 0, 4, 0, 0)
  const mon8am = localTime(2027, 0, 4, 8, 0)
  const friEnd = localTime(2027, 0, 8, 23, 59)

  it('merges busy intervals across multiple accounts and ignores cancelled, all-day, and declined events', () => {
    const events: AvailabilityEventInput[] = [
      // Work meeting 09:00-10:30
      { startAt: localTime(2027, 0, 4, 9, 0), endAt: localTime(2027, 0, 4, 10, 30), status: 'confirmed', accountId: 'acc-work' },
      // Personal dentist overlapping 10:00-11:30 on a different account
      { startAt: localTime(2027, 0, 4, 10, 0), endAt: localTime(2027, 0, 4, 11, 30), status: 'confirmed', accountId: 'acc-personal' },
      // Cancelled event at 13:00-14:00 must NOT block
      { startAt: localTime(2027, 0, 4, 13, 0), endAt: localTime(2027, 0, 4, 14, 0), status: 'cancelled' },
      // All-day holiday must NOT block by default
      { startAt: localTime(2027, 0, 4, 0, 0), endAt: localTime(2027, 0, 5, 0, 0), allDay: true, status: 'confirmed' },
      // Declined invite at 14:00-15:00 must NOT block
      {
        startAt: localTime(2027, 0, 4, 14, 0),
        endAt: localTime(2027, 0, 4, 15, 0),
        status: 'confirmed',
        accountEmail: 'alex@northwind.example.org',
        attendees: [
          { email: 'alex@northwind.example.org', status: 'declined' },
          { email: 'maya@northwind.example.org', status: 'accepted' }
        ]
      },
      // Multi-account invite declined on personal but accepted on work MUST still block 15:00-16:00
      {
        startAt: localTime(2027, 0, 4, 15, 0),
        endAt: localTime(2027, 0, 4, 16, 0),
        status: 'confirmed',
        accountEmail: 'alex.personal@example.net',
        attendees: [
          { email: 'alex.personal@example.net', status: 'declined' },
          { email: 'alex@northwind.example.org', status: 'accepted' }
        ]
      }
    ]

    const busy = collectBusyIntervals(events, {
      ownAccountEmails: ['alex@northwind.example.org', 'alex.personal@example.net']
    })
    expect(busy).toEqual([
      { start: localTime(2027, 0, 4, 9, 0), end: localTime(2027, 0, 4, 11, 30) },
      { start: localTime(2027, 0, 4, 15, 0), end: localTime(2027, 0, 4, 16, 0) }
    ])
  })

  it('enforces symmetric buffer minutes around meetings and preserves tight off-grid openings', () => {
    // Meeting 09:00-10:00 and 11:00-17:00 => with 15m buffer, free window is 10:15-10:45 (exact 30m!)
    const events: AvailabilityEventInput[] = [
      { startAt: localTime(2027, 0, 4, 9, 0), endAt: localTime(2027, 0, 4, 10, 0) },
      { startAt: localTime(2027, 0, 4, 11, 0), endAt: localTime(2027, 0, 4, 17, 0) }
    ]

    const days = computeAvailabilityDays(events, {
      rangeStartAt: monStart,
      rangeEndAt: localTime(2027, 0, 4, 23, 59),
      durationMinutes: 30,
      bufferMinutes: 15,
      nowMs: mon8am,
      workingHours: workHours
    })

    expect(days).toHaveLength(1)
    expect(days[0].slots).toHaveLength(1)
    expect(days[0].slots[0].startAt).toBe(localTime(2027, 0, 4, 10, 15))
    expect(days[0].slots[0].endAt).toBe(localTime(2027, 0, 4, 10, 45))
  })

  it('respects working hours and supports includeDaysOff fallback when workdays are booked', () => {
    // Saturday Jan 2 & Sunday Jan 3 2027 (days off) + Monday Jan 4 completely booked
    const satStart = localTime(2027, 0, 2, 0, 0)
    const monEnd = localTime(2027, 0, 4, 23, 59)
    const events: AvailabilityEventInput[] = [
      { startAt: localTime(2027, 0, 4, 8, 0), endAt: localTime(2027, 0, 4, 18, 0) }
    ]

    const workdaysOnly = computeAvailabilityDays(events, {
      rangeStartAt: satStart,
      rangeEndAt: monEnd,
      durationMinutes: 30,
      nowMs: satStart,
      workingHours: workHours,
      maxDays: 5
    })
    expect(workdaysOnly).toHaveLength(0)

    const withDaysOff = computeAvailabilityDays(events, {
      rangeStartAt: satStart,
      rangeEndAt: monEnd,
      durationMinutes: 30,
      nowMs: satStart,
      workingHours: workHours,
      maxDays: 5,
      includeDaysOff: true
    })
    expect(withDaysOff.length).toBe(2)
    expect(withDaysOff.map((d) => d.dayKey)).toEqual(['2027-01-02', '2027-01-03'])
  })

  it('picks 3 well-spaced recommended slots across distinct days and times of day', () => {
    const days = computeAvailabilityDays([], {
      rangeStartAt: monStart,
      rangeEndAt: friEnd,
      durationMinutes: 30,
      nowMs: mon8am,
      workingHours: workHours
    })
    const picked = pickRecommendedSlots(days, 3)
    expect(picked).toHaveLength(3)
    const uniqueDays = new Set(picked.map((s) => s.dayKey))
    expect(uniqueDays.size).toBe(3)
    // Alternates morning (>=10:00) and afternoon (>=13:00)
    expect(new Date(picked[0].startAt).getHours()).toBeGreaterThanOrEqual(10)
    expect(new Date(picked[1].startAt).getHours()).toBeGreaterThanOrEqual(13)
  })

  it('formats single-timezone grouped bullets and dual-timezone cross-midnight shifts safely', () => {
    // Two slots on Monday Jan 4 UTC (15:00-15:30 and 23:00-23:30 UTC => Tue Jan 5 08:00-08:30 in Asia/Tokyo!)
    const s1 = { startAt: Date.UTC(2027, 0, 4, 15, 0), endAt: Date.UTC(2027, 0, 4, 15, 30) }
    const s2 = { startAt: Date.UTC(2027, 0, 4, 23, 0), endAt: Date.UTC(2027, 0, 4, 23, 30) }
    const s3 = { startAt: Date.UTC(2027, 0, 5, 16, 0), endAt: Date.UTC(2027, 0, 5, 16, 30) }

    const single = formatAvailabilityBlock([s3, s1, s2], {
      primaryTimeZone: 'UTC',
      locale: 'en-US'
    })
    expect(single.slotCount).toBe(3)
    // Groups s1 and s2 on Monday's single bullet line, s3 on Tuesday's line
    const bulletLines = single.text.split('\n').filter((l) => l.startsWith('• '))
    expect(bulletLines).toHaveLength(2)
    expect(bulletLines[0]).toContain('Mon, Jan 4')
    expect(bulletLines[0]).toContain('3:00 PM')
    expect(bulletLines[0]).toContain('11:00 PM')
    expect(bulletLines[1]).toContain('Tue, Jan 5')
    expect(single.html).toContain('<ul><li>')
    expect(single.html).not.toContain('<script')

    // Dual timezone across midnight: 23:00 UTC Mon Jan 4 is 8:00 AM Tue Jan 5 in Asia/Tokyo
    const dual = formatAvailabilityBlock([s2], {
      primaryTimeZone: 'UTC',
      secondaryTimeZone: 'Asia/Tokyo',
      locale: 'en-US'
    })
    expect(dual.text).toContain('This time works on my end')
    expect(dual.text).toContain('Mon, Jan 4')
    expect(dual.text).toContain('Tue, Jan 5')
    expect(dual.text).toContain('8:00 AM')
  })

  it('builds clean hold titles by stripping Re:/Fwd: prefixes and falling back to recipient', () => {
    expect(buildHoldTitle('Re: Fwd: Q1 Architecture Review', ['maya@northwind.example.org'])).toBe(
      '[Hold] Q1 Architecture Review'
    )
    expect(buildHoldTitle('', ['maya@northwind.example.org'])).toBe('[Hold] Meeting with maya')
    expect(buildHoldTitle('', [])).toBe('[Hold] Proposed meeting')
  })

  it('keeps AI assistant computeFreeSlots backward compatible via shared engine', () => {
    const dayStart = localTime(2027, 0, 4, 9, 0)
    const slots = computeFreeSlots(
      [{ startAt: dayStart, endAt: dayStart + 2 * HOUR, allDay: false, status: 'confirmed' }],
      localTime(2027, 0, 4, 0, 0),
      localTime(2027, 0, 4, 23, 59),
      30,
      mon8am,
      4,
      workHours
    )
    expect(slots.length).toBeGreaterThanOrEqual(1)
    expect(slots[0].startAt).toBe(localTime(2027, 0, 4, 11, 0))
    expect(slots[0].endAt).toBe(localTime(2027, 0, 4, 11, 30))
  })
})

describe('MCP find_free_slots privacy & CalendarManager rapid hold uniqueness', () => {
  let dir: string
  let db: GlassmailDB

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'everybox-avail-'))
    db = new GlassmailDB(join(dir, 'test.sqlite'))
    seedDemoDataIfEmpty(db)
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('returns conflict-free slots over MCP without leaking hidden accounts, hidden senders, or event titles', () => {
    const accounts = db.listAccounts()
    const workAcc = accounts[0]!
    const personalAcc = accounts[1]!

    // Pick a deterministic upcoming weekday noon slot inside default working hours (9-17)
    const base = new Date()
    base.setDate(base.getDate() + 1)
    while (base.getDay() === 0 || base.getDay() === 6) {
      base.setDate(base.getDate() + 1)
    }
    const targetStart = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 11, 0, 0, 0).getTime()
    const targetEnd = targetStart + HOUR

    // Clear existing calendar events in the next 14 days so the test window is deterministic
    for (const ev of db.listCalendarEvents(Date.now() - HOUR, Date.now() + 14 * 24 * HOUR)) {
      db.deleteCalendarEvent(ev.id)
    }

    // Visible work meeting at 10:00-11:00 with a sensitive title
    db.upsertCalendarEvent({
      id: 'ev-visible-work',
      accountId: workAcc.id,
      calendarId: 'primary',
      calendarName: 'Work',
      remoteId: 'r-vis',
      title: 'CONFIDENTIAL M&A VALUATION',
      description: 'Top secret notes',
      location: 'Boardroom Z',
      startAt: targetStart - HOUR,
      endAt: targetStart,
      allDay: false,
      status: 'confirmed',
      source: 'local',
      attendees: [{ name: 'Maya', email: 'maya@northwind.example.org', status: 'accepted' }]
    })

    // Hidden personal account event at 11:00-12:00
    db.upsertCalendarEvent({
      id: 'ev-hidden-account',
      accountId: personalAcc.id,
      calendarId: 'primary',
      calendarName: 'Personal',
      remoteId: 'r-hid-acc',
      title: 'Doctor Appointment',
      description: '',
      location: '',
      startAt: targetStart,
      endAt: targetEnd,
      allDay: false,
      status: 'confirmed',
      source: 'local',
      attendees: []
    })

    // Hidden sender event on visible work account at 13:00-14:00
    const hiddenSenderStart = targetStart + 2 * HOUR
    db.upsertCalendarEvent({
      id: 'ev-hidden-sender',
      accountId: workAcc.id,
      calendarId: 'primary',
      calendarName: 'Work',
      remoteId: 'r-hid-sender',
      title: 'Secret Counsel Sync',
      description: '',
      location: '',
      startAt: hiddenSenderStart,
      endAt: hiddenSenderStart + HOUR,
      allDay: false,
      status: 'confirmed',
      source: 'local',
      attendees: [{ name: 'Counsel', email: 'partner@secretlaw.example', status: 'accepted' }]
    })

    const s = db.getSettings()
    db.saveSettings({
      ...s,
      workingHours: { days: [1, 2, 3, 4, 5], startMinute: 9 * 60, endMinute: 17 * 60 },
      mcp: {
        ...s.mcp,
        enabled: true,
        hiddenAccountIds: [personalAcc.id],
        hiddenSenders: ['secretlaw.example'],
        hiddenFolders: []
      }
    })

    const res = handleToolCall(db, 'find_free_slots', {
      days: 7,
      duration_minutes: 60,
      timezone: 'Europe/London',
      max_slots: 20
    }) as {
      slots: Array<{ start: string; end: string; day: string }>
      recommended_text: string
      secondary_timezone: string | null
    }

    const serialized = JSON.stringify(res)
    // Zero title, attendee, or location leakage
    expect(serialized).not.toContain('CONFIDENTIAL')
    expect(serialized).not.toContain('Boardroom Z')
    expect(serialized).not.toContain('maya@northwind.example.org')
    expect(serialized).not.toContain('Doctor Appointment')
    expect(serialized).not.toContain('Secret Counsel')
    expect(res.secondary_timezone).toBe('Europe/London')
    expect(res.recommended_text.length).toBeGreaterThan(0)

    // 10:00-11:00 (visible work meeting) MUST be blocked
    const blockedStartIso = new Date(targetStart - HOUR).toISOString()
    expect(res.slots.some((slot) => slot.start === blockedStartIso)).toBe(false)

    // 11:00-12:00 (hidden account) and 13:00-14:00 (hidden sender) MUST NOT block visible free slots (no timing-channel leak!)
    expect(res.slots.some((slot) => slot.start === new Date(targetStart).toISOString())).toBe(true)
    expect(res.slots.some((slot) => slot.start === new Date(hiddenSenderStart).toISOString())).toBe(true)

    // Invalid timezone returns clean error
    expect(handleToolCall(db, 'find_free_slots', { timezone: 'Mars/Olympus_Mons' })).toEqual({
      error: 'Invalid IANA timezone: Mars/Olympus_Mons'
    })
  })

  it('creates distinct calendar event IDs when holding multiple local slots back-to-back', async () => {
    const workAcc = db.listAccounts()[0]!
    const mgr = new CalendarManager(db, {} as never)
    const base = Date.now() + 24 * HOUR
    const results = await Promise.all([
      mgr.createEvent({ accountId: workAcc.id, title: '[Hold] Sync', startAt: base, endAt: base + 30 * MIN, allDay: false, sendUpdates: 'none' }),
      mgr.createEvent({ accountId: workAcc.id, title: '[Hold] Sync', startAt: base + HOUR, endAt: base + 90 * MIN, allDay: false, sendUpdates: 'none' }),
      mgr.createEvent({ accountId: workAcc.id, title: '[Hold] Sync', startAt: base + 2 * HOUR, endAt: base + 150 * MIN, allDay: false, sendUpdates: 'none' })
    ])
    expect(results.every((r) => r.ok && r.id)).toBe(true)
    const ids = new Set(results.map((r) => r.id))
    expect(ids.size).toBe(3)
  })

  it('computes DST-invariant local calendar day spans and aligns slots to local working-hours anchor', () => {
    // Covers 23-hour spring-forward and 25-hour fall-back transitions without off-by-one drift
    const startDay = new Date(2026, 10, 1, 8, 0, 0).getTime() // Nov 1 (US fall-back Sunday)
    const nextDay = new Date(2026, 10, 2, 17, 0, 0).getTime() // Nov 2
    expect(localCalendarDaySpan(startDay, nextDay)).toBe(2)
    expect(localCalendarDaySpan(startDay, startDay)).toBe(1)
    expect(localCalendarDaySpan(nextDay, startDay)).toBe(0)

    // Non-standard working-hours start (09:15) anchors candidate slots cleanly to local working hours
    const mon = new Date(2027, 0, 4, 8, 0, 0).getTime() // Mon Jan 4 2027
    const monEnd = new Date(2027, 0, 4, 17, 0, 0).getTime()
    const days = computeAvailabilityDays([], {
      rangeStartAt: mon,
      rangeEndAt: monEnd,
      nowMs: mon,
      durationMinutes: 30,
      workingHours: { days: [1, 2, 3, 4, 5], startMinute: 9 * 60 + 15, endMinute: 12 * 60 }
    })
    expect(days).toHaveLength(1)
    const firstStart = new Date(days[0].slots[0].startAt)
    expect(firstStart.getHours()).toBe(9)
    expect(firstStart.getMinutes()).toBe(15)
    expect(new Date(days[0].slots[1].startAt).getMinutes()).toBe(45)
  })

  it('hardens MCP find_free_slots against buffer boundaries, calendarEnabled=false accounts, and days<=2 working-hours bypass', () => {
    // Add a disabled-calendar account whose event must NOT block free slots
    const mailOnlyAcc = {
      id: 'acc-mail-only',
      provider: 'imap' as const,
      name: 'Mail Only',
      email: 'mailonly@example.com',
      color: '#f59e0b',
      isEnabled: true,
      calendarEnabled: false,
      syncStatus: 'idle' as const
    }
    db.upsertAccount(mailOnlyAcc)

    // Pick next weekday at 10:00 local
    const d = new Date()
    d.setDate(d.getDate() + 1)
    while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1)
    const slot10 = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 10, 0, 0, 0).getTime()
    const slot11 = slot10 + HOUR

    db.upsertCalendarEvent({
      id: 'ev-mail-only-cal',
      accountId: mailOnlyAcc.id,
      calendarId: 'primary',
      calendarName: 'Mail Only',
      remoteId: 'r-mo',
      title: 'Mail Only Block',
      description: '',
      location: '',
      startAt: slot10,
      endAt: slot11,
      allDay: false,
      status: 'confirmed',
      source: 'local',
      attendees: []
    })

    // Configure working hours to exclude ALL days of week -> days: 1 must return 0 slots (no <=2 day bypass!)
    const s = db.getSettings()
    db.saveSettings({
      ...s,
      workingHours: { days: [1, 2, 3, 4, 5], startMinute: 9 * 60, endMinute: 17 * 60 },
      mcp: { ...s.mcp, enabled: true, hiddenAccountIds: [], hiddenSenders: [], hiddenFolders: [] }
    })

    const res = handleToolCall(db, 'find_free_slots', {
      days: 7,
      duration_minutes: 60,
      max_slots: 20
    }) as { slots: Array<{ start: string; end: string; day: string }> }
    // 10:00 must remain free because mailOnlyAcc has calendarEnabled: false
    expect(res.slots.some((slot) => slot.start === new Date(slot10).toISOString())).toBe(true)

    // Verify days<=2 does NOT bypass configured working hours (e.g. only Sundays enabled -> non-Sunday days return empty)
    const nonTodayDay = (new Date().getDay() + 3) % 7
    db.saveSettings({
      ...db.getSettings(),
      workingHours: { days: [nonTodayDay], startMinute: 9 * 60, endMinute: 17 * 60 }
    })
    const twoDayRes = handleToolCall(db, 'find_free_slots', {
      days: 2,
      duration_minutes: 30,
      max_slots: 10
    }) as { slots: Array<{ start: string; end: string; day: string }> }
    expect(twoDayRes.slots).toHaveLength(0)

    // Verify buffer_minutes fetches boundary events that ended just before rangeStartAt (nowMs)
    const now = Date.now()
    const boundaryEvEnd = now - 5 * MIN
    const visibleAcc = db.listAccounts().find((a) => a.isEnabled && a.calendarEnabled !== false)!
    db.upsertCalendarEvent({
      id: 'ev-buffer-boundary',
      accountId: visibleAcc.id,
      calendarId: 'primary',
      calendarName: visibleAcc.name,
      remoteId: 'r-buf-boundary',
      title: 'Just Ended Meeting',
      description: '',
      location: '',
      startAt: boundaryEvEnd - 45 * MIN,
      endAt: boundaryEvEnd,
      allDay: false,
      status: 'confirmed',
      source: 'local',
      attendees: []
    })
    db.saveSettings({
      ...db.getSettings(),
      workingHours: { days: [0, 1, 2, 3, 4, 5, 6], startMinute: 0, endMinute: 24 * 60 }
    })
    const bufferedRes = handleToolCall(db, 'find_free_slots', {
      days: 1,
      duration_minutes: 30,
      buffer_minutes: 60,
      max_slots: 5
    }) as { slots: Array<{ start: string; end: string; day: string }> }
    expect(bufferedRes.slots.length).toBeGreaterThan(0)
    expect(new Date(bufferedRes.slots[0].start).getTime()).toBeGreaterThanOrEqual(boundaryEvEnd + 60 * MIN)
  })

  it('supports explicit IANA timeZone and DST-safe shiftCalendarDayKey across spring-forward and fall-back transitions', () => {
    expect(shiftCalendarDayKey('2026-03-07', 1)).toBe('2026-03-08')
    expect(shiftCalendarDayKey('2026-03-08', 1)).toBe('2026-03-09')
    expect(shiftCalendarDayKey('2026-11-01', 1)).toBe('2026-11-02')
    expect(shiftCalendarDayKey('2026-12-31', 1)).toBe('2027-01-01')

    // Compute free windows in America/New_York across US spring-forward (2026-03-08 -> 2026-03-09)
    // 2026-03-09 is Monday: 09:00 EDT = 13:00 UTC, 17:00 EDT = 21:00 UTC
    const rangeStartAt = Date.UTC(2026, 2, 7, 12, 0)
    const rangeEndAt = Date.UTC(2026, 2, 10, 0, 0)
    const days = computeFreeWindows([], {
      rangeStartAt,
      rangeEndAt,
      durationMinutes: 60,
      nowMs: rangeStartAt,
      workingHours: { days: [1], startMinute: 9 * 60, endMinute: 17 * 60 },
      timeZone: 'America/New_York',
      includeDaysOff: false
    })
    expect(days).toHaveLength(1)
    expect(days[0].dayKey).toBe('2026-03-09')
    expect(calendarDayKeyInZone(days[0].windows[0].startAt, 'America/New_York')).toBe('2026-03-09')
    expect(days[0].windows[0].startAt).toBe(Date.UTC(2026, 2, 9, 13, 0))
    expect(days[0].windows[0].endAt).toBe(Date.UTC(2026, 2, 9, 21, 0))
  })
})
