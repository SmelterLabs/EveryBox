// @vitest-environment jsdom
import React, { Profiler, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  calendarLocale,
  configureRegion,
  formatHourLabel,
  formatMinuteOfDay,
  getCachedDateTimeFormat,
  regionLocale,
  weekdayName
} from '../src/shared/region'
import * as eventUtils from '../src/renderer/src/components/calendar/eventUtils'
import {
  CONFLICT_WINDOW_PAD_MS,
  MAX_CONFLICT_QUERY_WINDOWS,
  deduplicateCalendarEventsById,
  extractMeetingUrl,
  formatTimeShort,
  mergeConflictQueryWindows,
  type RichCalendarEvent
} from '../src/renderer/src/components/calendar/eventUtils'
import {
  CALENDAR_PANE_HEIGHT_STORAGE_KEY,
  CalendarView,
  MAX_PANE_HEIGHT_PCT,
  MIN_PANE_HEIGHT_PCT
} from '../src/renderer/src/components/CalendarView'
import { ThreadReader } from '../src/renderer/src/components/ThreadReader'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, CalendarEvent, Message, ThreadDetail } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function baselineFormatHourLabel(hour: number, locale: string | undefined): string {
  const hasDayPeriod = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' })
    .formatToParts(new Date(2023, 0, 1, 15))
    .some((part) => part.type === 'dayPeriod')
  const options: Intl.DateTimeFormatOptions = hasDayPeriod
    ? { hour: 'numeric' }
    : { hour: '2-digit', minute: '2-digit' }
  return new Date(2023, 0, 1, hour).toLocaleTimeString(locale, options).replace(/\u202f/g, ' ')
}

function baselineFormatMinuteOfDay(minute: number, locale: string | undefined): string {
  return new Date(2023, 0, 1, 0, minute)
    .toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })
    .replace(/\u202f/g, ' ')
}

function baselineFormatTimeShort(ts: number, locale: string | undefined): string {
  return new Date(ts).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })
}

function makeRichEvent(overrides: Partial<RichCalendarEvent> = {}): RichCalendarEvent {
  const startAt = new Date(2026, 5, 10, 10, 0, 0, 0).getTime()
  const endAt = new Date(2026, 5, 10, 11, 0, 0, 0).getTime()
  return {
    id: 'ev-1',
    accountId: 'acc-1',
    accountColor: '#3b82f6',
    accountEmail: 'alex@example.com',
    calendarId: 'primary',
    calendarName: 'Work',
    remoteId: 'remote-1',
    title: 'Design Review',
    startAt,
    endAt,
    allDay: false,
    attendees: [],
    status: 'confirmed',
    source: 'google',
    readOnly: false,
    ...overrides
  }
}

describe('Cached Intl calendar formatters', () => {
  afterEach(() => {
    configureRegion({}, '')
    vi.restoreAllMocks()
  })

  it.each<[string, string | undefined]>([
    ['en-US', 'en-US'],
    ['en-GB', 'en-GB'],
    ['de-DE', 'de-DE'],
    ['ja-JP', 'ja-JP'],
    ['runtime default', undefined]
  ])('matches baseline character-for-character across all 24 hours and 1,440 minutes (%s)', (_label, loc) => {
    // Cold pass + warm cached pass for all 24 hours
    for (let pass = 0; pass < 2; pass += 1) {
      for (let h = 0; h < 24; h += 1) {
        expect(formatHourLabel(h, loc)).toBe(baselineFormatHourLabel(h, loc))
      }
    }

    // Cold pass + warm cached pass for all 1,440 minutes of the day
    for (let pass = 0; pass < 2; pass += 1) {
      for (let m = 0; m < 1440; m += 1) {
        expect(formatMinuteOfDay(m, loc)).toBe(baselineFormatMinuteOfDay(m, loc))
      }
    }

    // Weekdays short + long
    for (const style of ['short', 'long'] as const) {
      for (let d = 0; d < 7; d += 1) {
        const expected = new Date(2023, 0, 1 + d).toLocaleDateString(loc, { weekday: style })
        expect(weekdayName(d, loc, style)).toBe(expected)
        expect(weekdayName(d, loc, style)).toBe(expected)
      }
    }
  })

  it('matches baseline formatTimeShort across all 1,440 minutes including winter, summer, and DST transition dates', () => {
    const sampleDates: [number, number, number][] = [
      [2026, 0, 15], // Standard time (Jan 15)
      [2026, 2, 8], // US Spring-forward DST transition
      [2026, 6, 15], // Daylight saving time (Jul 15)
      [2026, 10, 1] // US Fall-back DST transition
    ]

    for (const localeSetting of ['en-US', 'en-GB', 'de-DE'] as const) {
      configureRegion({ dateFormat: 'system' }, localeSetting)
      const activeLocale = regionLocale()
      for (const [year, month, day] of sampleDates) {
        const baseMidnight = new Date(year, month, day, 0, 0, 0, 0).getTime()
        for (let m = 0; m < 1440; m += 1) {
          const ts = baseMidnight + m * 60_000
          expect(formatTimeShort(ts)).toBe(baselineFormatTimeShort(ts, activeLocale))
        }
      }
    }

    // Also validate Invalid Date fallback
    expect(formatTimeShort(Number.NaN)).toBe(baselineFormatTimeShort(Number.NaN, regionLocale()))
  })

  it('invalidates cached outputs when configureRegion changes locale or dateFormat', () => {
    const afternoon = new Date(2026, 5, 10, 15, 30, 0, 0).getTime()

    configureRegion({ dateFormat: 'system' }, 'en-GB')
    expect(formatHourLabel(15, calendarLocale())).toBe('15:00')
    expect(formatTimeShort(afternoon)).toBe(baselineFormatTimeShort(afternoon, 'en-GB'))
    expect(formatTimeShort(afternoon)).toContain('15:30')

    configureRegion({ dateFormat: 'us' }, 'en-GB')
    expect(calendarLocale()).toBe('en-US')
    expect(regionLocale()).toBeUndefined()
    expect(formatHourLabel(15, calendarLocale())).toBe('3 PM')
    expect(formatTimeShort(afternoon)).toBe(baselineFormatTimeShort(afternoon, undefined))

    configureRegion({ dateFormat: 'system' }, 'en-US')
    expect(formatHourLabel(15, calendarLocale())).toBe('3 PM')
    expect(formatTimeShort(afternoon)).toBe(baselineFormatTimeShort(afternoon, 'en-US'))

    configureRegion({ dateFormat: 'system' }, 'de-DE')
    expect(formatHourLabel(15, calendarLocale())).toBe(baselineFormatHourLabel(15, 'de-DE'))
    expect(formatTimeShort(afternoon)).toBe(baselineFormatTimeShort(afternoon, 'de-DE'))
  })

  it('reuses cached Intl.DateTimeFormat instances without re-constructing them on warm calls', () => {
    configureRegion({ dateFormat: 'system' }, 'en-US')

    // Prime all 24 hours and a few minutes
    const base = new Date(2026, 5, 10, 0, 0, 0, 0).getTime()
    for (let h = 0; h < 24; h += 1) {
      formatHourLabel(h, 'en-US')
    }
    for (let m = 0; m < 1440; m += 1) {
      formatMinuteOfDay(m, 'en-US')
      formatTimeShort(base + m * 60_000)
    }

    const dtfSpy = vi.spyOn(Intl, 'DateTimeFormat')

    for (let i = 0; i < 192; i += 1) {
      formatHourLabel(i % 24, 'en-US')
    }
    for (let i = 0; i < 3000; i += 1) {
      formatTimeShort(base + (i % 1440) * 60_000)
      formatMinuteOfDay(i % 1440, 'en-US')
    }

    expect(dtfSpy).not.toHaveBeenCalled()
  })

  it('invalidates cached formatters automatically when the runtime time zone changes', () => {
    const originalTz = process.env.TZ
    const utcTs = Date.UTC(2026, 6, 15, 22, 30, 0) // 22:30 UTC -> different local date/time across zones
    const headerOpts: Intl.DateTimeFormatOptions = {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
      year: 'numeric'
    }
    try {
      configureRegion({ dateFormat: 'system' }, 'en-US')

      process.env.TZ = 'America/Chicago'
      expect(formatTimeShort(utcTs)).toBe(baselineFormatTimeShort(utcTs, 'en-US'))
      expect(getCachedDateTimeFormat('en-US', 'tz-test-header', headerOpts).format(new Date(utcTs))).toBe(
        new Date(utcTs).toLocaleDateString('en-US', headerOpts)
      )

      // Move to Asia/Tokyo without calling configureRegion (crosses midnight to July 16, 07:30)
      process.env.TZ = 'Asia/Tokyo'
      expect(formatTimeShort(utcTs)).toBe(baselineFormatTimeShort(utcTs, 'en-US'))
      expect(getCachedDateTimeFormat('en-US', 'tz-test-header', headerOpts).format(new Date(utcTs))).toBe(
        new Date(utcTs).toLocaleDateString('en-US', headerOpts)
      )

      // Move to Europe/London without calling configureRegion (July 15, 23:30 BST)
      process.env.TZ = 'Europe/London'
      expect(formatTimeShort(utcTs)).toBe(baselineFormatTimeShort(utcTs, 'en-US'))
      expect(getCachedDateTimeFormat('en-US', 'tz-test-header', headerOpts).format(new Date(utcTs))).toBe(
        new Date(utcTs).toLocaleDateString('en-US', headerOpts)
      )
    } finally {
      if (originalTz === undefined) delete process.env.TZ
      else process.env.TZ = originalTz
    }
  })
})

describe('WeakMap meeting URL cache parity', () => {
  it('returns identical results across positive, negative, and distinct event objects while caching lookups', () => {
    const withZoom = makeRichEvent({
      id: 'ev-zoom',
      location: 'Join https://us02web.zoom.us/j/1234567890).'
    })
    const withDirectUrl = makeRichEvent({
      id: 'ev-direct',
      meetingUrl: 'https://meet.google.com/abc-defg-hij'
    })
    const withNoLink = makeRichEvent({
      id: 'ev-none',
      location: 'Conference Room B',
      description: 'Quarterly planning notes without a call link.'
    })

    // Cold and warm calls match identically
    expect(extractMeetingUrl(withZoom)).toBe('https://us02web.zoom.us/j/1234567890')
    expect(extractMeetingUrl(withZoom)).toBe('https://us02web.zoom.us/j/1234567890')

    expect(extractMeetingUrl(withDirectUrl)).toBe('https://meet.google.com/abc-defg-hij')
    expect(extractMeetingUrl(withDirectUrl)).toBe('https://meet.google.com/abc-defg-hij')

    expect(extractMeetingUrl(withNoLink)).toBeUndefined()
    expect(extractMeetingUrl(withNoLink)).toBeUndefined()

    // Confirm positive and negative WeakMap cache hits do not re-read description fields
    let positiveDescReads = 0
    const trackedPositive = makeRichEvent({ id: 'ev-tracked-pos' })
    Object.defineProperty(trackedPositive, 'description', {
      enumerable: true,
      get() {
        positiveDescReads += 1
        return 'Call link: https://teams.microsoft.com/l/meetup-join/room-42'
      }
    })
    expect(extractMeetingUrl(trackedPositive)).toBe('https://teams.microsoft.com/l/meetup-join/room-42')
    expect(extractMeetingUrl(trackedPositive)).toBe('https://teams.microsoft.com/l/meetup-join/room-42')
    expect(positiveDescReads).toBe(1)

    let negativeDescReads = 0
    const trackedNegative = makeRichEvent({ id: 'ev-tracked-neg' })
    Object.defineProperty(trackedNegative, 'description', {
      enumerable: true,
      get() {
        negativeDescReads += 1
        return 'No meeting link here'
      }
    })
    expect(extractMeetingUrl(trackedNegative)).toBeUndefined()
    expect(extractMeetingUrl(trackedNegative)).toBeUndefined()
    expect(negativeDescReads).toBe(1)
  })
})

describe('CalendarView selector isolation, memoization, clock ticks, and smooth pane resize', () => {
  const initialStoreState = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root
  let mockEvents: CalendarEvent[]

  function makeAccount(overrides: Partial<Account> = {}): Account {
    return {
      id: 'acc-1',
      provider: 'gmail',
      name: 'Work',
      email: 'alex@example.com',
      color: '#3b82f6',
      signatureHtml: '',
      isEnabled: true,
      calendarEnabled: true,
      syncStatus: 'idle',
      unreadCount: 0,
      totalCount: 0,
      ...overrides
    }
  }

  function makeSampleEvents(): CalendarEvent[] {
    const today = new Date()
    const y = today.getFullYear()
    const m = today.getMonth()
    const d = today.getDate()
    return [
      {
        id: 'ev-a',
        accountId: 'acc-1',
        accountColor: '#3b82f6',
        accountEmail: 'alex@example.com',
        calendarId: 'primary',
        calendarName: 'Work',
        remoteId: 'r-a',
        title: 'Morning Standup',
        startAt: new Date(y, m, d, 9, 0, 0, 0).getTime(),
        endAt: new Date(y, m, d, 9, 30, 0, 0).getTime(),
        allDay: false,
        attendees: [],
        status: 'confirmed',
        source: 'google',
        readOnly: false
      },
      {
        id: 'ev-b',
        accountId: 'acc-1',
        accountColor: '#3b82f6',
        accountEmail: 'alex@example.com',
        calendarId: 'primary',
        calendarName: 'Work',
        remoteId: 'r-b',
        title: 'Architecture Sync',
        startAt: new Date(y, m, d, 14, 0, 0, 0).getTime(),
        endAt: new Date(y, m, d, 15, 0, 0, 0).getTime(),
        allDay: false,
        attendees: [],
        status: 'confirmed',
        source: 'google',
        readOnly: false
      }
    ]
  }

  beforeEach(() => {
    window.localStorage.clear()
    mockEvents = makeSampleEvents()
    ;(window as unknown as { glassmail: unknown }).glassmail = {
      listCalendarEvents: vi.fn(async () => mockEvents),
      onDataUpdated: vi.fn(() => () => undefined),
      copyText: vi.fn(async () => undefined),
      openExternal: vi.fn(async () => undefined),
      syncCalendars: vi.fn(async () => ({ ok: true, synced: 0 })),
      createCalendarEvent: vi.fn(async () => ({ ok: true })),
      updateCalendarEvent: vi.fn(async () => ({ ok: true }))
    }
    useAppStore.setState({
      ...initialStoreState,
      accounts: [makeAccount()],
      activeAccountIds: [],
      pendingCalendarDraft: null,
      pendingCalendarEvent: null,
      pendingDeletedCalendarEventIds: [],
      confirmDialog: null
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    vi.useRealTimers()
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState(initialStoreState)
    window.localStorage.clear()
    vi.restoreAllMocks()
  })

  it('does not re-render CalendarView on unrelated Zustand store updates or 60-second clock ticks', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 10, 10, 15, 0, 0))
    mockEvents = makeSampleEvents()

    const onRender = vi.fn()
    await act(async () => {
      root.render(
        React.createElement(
          Profiler,
          { id: 'CalendarView', onRender },
          React.createElement(CalendarView)
        )
      )
    })

    const rendersAfterLoad = onRender.mock.calls.length

    // Unrelated mail / toast / composer / thread updates must NOT re-render CalendarView
    await act(async () => {
      useAppStore.setState({
        toast: { id: 42, message: 'Mail synced', durationMs: 3000 },
        selectedThreadId: 'thread-99',
        searchQuery: 'quarterly report',
        counts: { inbox: 99, unread: 12 } as never
      })
    })
    await act(async () => {
      useAppStore.setState((s) => ({
        composer: { ...s.composer, body: 'Typing in composer' }
      }))
    })
    expect(onRender.mock.calls.length).toBe(rendersAfterLoad)

    // Advancing the 60s current-time indicator within the same day must NOT invalidate dayBuckets
    const mergeSpy = vi.spyOn(eventUtils, 'mergeDuplicateEvents')
    const layoutSpy = vi.spyOn(eventUtils, 'layoutDayTimedEvents')
    await act(async () => {
      vi.advanceTimersByTime(120_000)
    })
    expect(mergeSpy).not.toHaveBeenCalled()
    expect(layoutSpy).not.toHaveBeenCalled()

    // In Month view (no time needle), advancing 120s causes zero React commits anywhere in CalendarView
    const monthTab = Array.from(container.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim().toLowerCase() === 'month'
    ) as HTMLButtonElement
    await act(async () => {
      monthTab.click()
    })
    const rendersInMonth = onRender.mock.calls.length
    await act(async () => {
      vi.advanceTimersByTime(120_000)
    })
    expect(onRender.mock.calls.length).toBe(rendersInMonth)
  })

  it('updates detail pane height directly in DOM during splitter drag and commits clamped value once on mouseup + localStorage', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 10, 10, 15, 0, 0))
    mockEvents = makeSampleEvents()

    const onRender = vi.fn()
    await act(async () => {
      root.render(
        React.createElement(
          Profiler,
          { id: 'CalendarView', onRender },
          React.createElement(CalendarView)
        )
      )
    })

    // Click an event chip to open the bottom EventDetailPane
    const standupBtn = Array.from(container.querySelectorAll('button.cal-event-chip')).find((b) =>
      b.textContent?.includes('Morning Standup')
    ) as HTMLButtonElement | undefined
    expect(standupBtn).toBeDefined()

    await act(async () => {
      standupBtn!.click()
      vi.advanceTimersByTime(220)
    })

    const detailPane = container.querySelector('section[aria-label="Event details"]') as HTMLElement | null
    const splitter = container.querySelector('[role="separator"]') as HTMLElement | null
    expect(detailPane).not.toBeNull()
    expect(splitter).not.toBeNull()
    expect(detailPane!.style.height).toBe('44%')

    // Mock parent split container height to 500px so deltaY maps cleanly to %
    const splitContainer = detailPane!.parentElement as HTMLElement
    vi.spyOn(splitContainer, 'getBoundingClientRect').mockReturnValue({
      width: 1000,
      height: 500,
      top: 0,
      left: 0,
      right: 1000,
      bottom: 500,
      x: 0,
      y: 0,
      toJSON: () => ({})
    } as DOMRect)

    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
    const rendersBeforeDrag = onRender.mock.calls.length

    // Start drag at y = 300
    await act(async () => {
      splitter!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientY: 300 }))
    })
    expect(splitter!.dataset.resizing).toBe('true')
    expect(onRender.mock.calls.length).toBe(rendersBeforeDrag)

    // Drag upward by 100px (+20% -> 64%), then way upward (+500px -> clamped to MAX_PANE_HEIGHT_PCT),
    // then way downward (-500px -> clamped to MIN_PANE_HEIGHT_PCT), then to +50px (54%)
    window.dispatchEvent(new MouseEvent('mousemove', { clientY: 200 }))
    expect(detailPane!.style.height).toBe('64%')

    window.dispatchEvent(new MouseEvent('mousemove', { clientY: -200 }))
    expect(detailPane!.style.height).toBe(`${MAX_PANE_HEIGHT_PCT}%`)

    window.dispatchEvent(new MouseEvent('mousemove', { clientY: 800 }))
    expect(detailPane!.style.height).toBe(`${MIN_PANE_HEIGHT_PCT}%`)

    window.dispatchEvent(new MouseEvent('mousemove', { clientY: 250 }))
    expect(detailPane!.style.height).toBe('54%')

    // Zero React renders and zero localStorage writes during mousemove
    expect(onRender.mock.calls.length).toBe(rendersBeforeDrag)
    expect(setItemSpy).not.toHaveBeenCalled()

    // Release mouse -> single commit to React state + localStorage
    await act(async () => {
      window.dispatchEvent(new MouseEvent('mouseup'))
    })
    expect(splitter!.dataset.resizing).toBe('false')
    expect(detailPane!.style.height).toBe('54%')
    expect(window.localStorage.getItem(CALENDAR_PANE_HEIGHT_STORAGE_KEY)).toBe('54')
    expect(setItemSpy).toHaveBeenCalledTimes(1)
    expect(onRender.mock.calls.length).toBe(rendersBeforeDrag + 1)

    // Double-click splitter resets to default 44% and persists
    await act(async () => {
      splitter!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    expect(detailPane!.style.height).toBe('44%')
    expect(window.localStorage.getItem(CALENDAR_PANE_HEIGHT_STORAGE_KEY)).toBe('44')
  })

  it('restores clamped detail pane height from localStorage on mount', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 10, 10, 15, 0, 0))
    mockEvents = makeSampleEvents()
    window.localStorage.setItem(CALENDAR_PANE_HEIGHT_STORAGE_KEY, '61')

    await act(async () => {
      root.render(React.createElement(CalendarView))
    })

    const standupBtn = Array.from(container.querySelectorAll('button.cal-event-chip')).find((b) =>
      b.textContent?.includes('Morning Standup')
    ) as HTMLButtonElement | undefined
    await act(async () => {
      standupBtn!.click()
      vi.advanceTimersByTime(220)
    })

    const detailPane = container.querySelector('section[aria-label="Event details"]') as HTMLElement | null
    expect(detailPane?.style.height).toBe('61%')
  })

  it('opens EventEditorModal in Month view without losing event chips and switches selected events cleanly', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 10, 10, 15, 0, 0))
    mockEvents = makeSampleEvents()

    await act(async () => {
      root.render(React.createElement(CalendarView))
    })

    // Switch to Month view
    const monthTab = Array.from(container.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim().toLowerCase() === 'month'
    ) as HTMLButtonElement | undefined
    expect(monthTab).toBeDefined()
    await act(async () => {
      monthTab!.click()
    })

    const chipsBefore = container.querySelectorAll('button.cal-event-chip')
    expect(chipsBefore.length).toBe(2)

    // Open EventEditorModal via "New event" button
    const newEventBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('New event')
    ) as HTMLButtonElement | undefined
    expect(newEventBtn).toBeDefined()
    await act(async () => {
      newEventBtn!.click()
    })

    // Modal renders and existing chips remain intact with identical DOM nodes
    expect(container.querySelector('form')).not.toBeNull()
    const chipsWhileModalOpen = container.querySelectorAll('button.cal-event-chip')
    expect(chipsWhileModalOpen.length).toBe(2)
    expect(chipsWhileModalOpen[0]).toBe(chipsBefore[0])
    expect(chipsWhileModalOpen[1]).toBe(chipsBefore[1])

    // Close modal via Cancel button
    const cancelBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Cancel'
    ) as HTMLButtonElement | undefined
    await act(async () => {
      cancelBtn?.click()
    })
    expect(container.querySelector('form')).toBeNull()

    // Click first event, then switch immediately to second event
    await act(async () => {
      ;(chipsBefore[0] as HTMLButtonElement).click()
      vi.advanceTimersByTime(220)
    })
    expect(container.querySelector('section[aria-label="Event details"]')?.textContent).toContain('Morning Standup')

    await act(async () => {
      ;(chipsBefore[1] as HTMLButtonElement).click()
    })
    expect(container.querySelector('section[aria-label="Event details"]')?.textContent).toContain('Architecture Sync')
  })
})

describe('ThreadReader invite conflict window merging & deduplication', () => {
  const HOUR = 3_600_000
  const DAY = 24 * HOUR

  it('merges single, overlapping, touching, nested, and unsorted invite windows', () => {
    expect(mergeConflictQueryWindows([])).toEqual([])

    const t0 = Date.UTC(2026, 2, 10, 14, 0, 0)
    expect(mergeConflictQueryWindows([{ startAt: t0, endAt: t0 + HOUR }])).toEqual([
      { start: t0 - CONFLICT_WINDOW_PAD_MS, end: t0 + HOUR + CONFLICT_WINDOW_PAD_MS }
    ])

    // Overlapping +/-24h buffers (30 hours apart -> padded intervals overlap by 19 hours)
    const tOverlap = t0 + 30 * HOUR
    expect(
      mergeConflictQueryWindows([
        { startAt: tOverlap, endAt: tOverlap + HOUR },
        { startAt: t0, endAt: t0 + HOUR }
      ])
    ).toEqual([{ start: t0 - DAY, end: tOverlap + HOUR + DAY }])

    // Touching at exact boundary (49 hours apart for a 1-hour event: (t0+1h+24h) === (t0+49h-24h))
    const tTouching = t0 + 49 * HOUR
    expect(
      mergeConflictQueryWindows([
        { startAt: t0, endAt: t0 + HOUR },
        { startAt: tTouching, endAt: tTouching + HOUR }
      ])
    ).toEqual([{ start: t0 - DAY, end: tTouching + HOUR + DAY }])

    // Nested inner event does not shrink outer end
    expect(
      mergeConflictQueryWindows([
        { startAt: t0, endAt: t0 + 72 * HOUR },
        { startAt: t0 + 10 * HOUR, endAt: t0 + 11 * HOUR }
      ])
    ).toEqual([{ start: t0 - DAY, end: t0 + 72 * HOUR + DAY }])
  })

  it('keeps disjoint multi-month invites separate and sorted instead of querying a 180-day span', () => {
    const jan = Date.UTC(2026, 0, 15, 15, 0, 0)
    const jul = jan + 180 * DAY

    const merged = mergeConflictQueryWindows([
      { startAt: jul, endAt: jul + HOUR },
      { startAt: jan, endAt: jan + HOUR }
    ])

    expect(merged).toEqual([
      { start: jan - DAY, end: jan + HOUR + DAY },
      { start: jul - DAY, end: jul + HOUR + DAY }
    ])
  })

  it('caps >20 disjoint merged windows to the bounding [minStart, maxEnd] span while allowing <=20', () => {
    const base = Date.UTC(2026, 0, 1, 10, 0, 0)

    // Exactly 20 disjoint intervals (10 days apart each) -> stays 20 narrow windows
    const twenty = Array.from({ length: MAX_CONFLICT_QUERY_WINDOWS }, (_, i) => ({
      startAt: base + i * 10 * DAY,
      endAt: base + i * 10 * DAY + HOUR
    }))
    const mergedTwenty = mergeConflictQueryWindows(twenty)
    expect(mergedTwenty).toHaveLength(MAX_CONFLICT_QUERY_WINDOWS)

    // 25 invites clustered into 3 disjoint groups -> merges to 3 windows (does NOT hit cap)
    const clustered = Array.from({ length: 25 }, (_, i) => {
      const group = i % 3
      const startAt = base + group * 30 * DAY + (i % 4) * HOUR
      return { startAt, endAt: startAt + HOUR }
    })
    expect(mergeConflictQueryWindows(clustered)).toHaveLength(3)

    // 21 disjoint intervals -> falls back to single bounding [minStart, maxEnd] span
    const twentyOne = Array.from({ length: MAX_CONFLICT_QUERY_WINDOWS + 1 }, (_, i) => ({
      startAt: base + i * 10 * DAY,
      endAt: base + i * 10 * DAY + HOUR
    }))
    const capped = mergeConflictQueryWindows(twentyOne)
    expect(capped).toEqual([
      {
        start: twentyOne[0].startAt - DAY,
        end: twentyOne[twentyOne.length - 1].endAt + DAY
      }
    ])
  })

  it('deduplicates calendar events returned across multiple window batches by ev.id', () => {
    const ev1 = makeRichEvent({ id: 'ev-shared', title: 'Multi-day Offsite' })
    const ev2 = makeRichEvent({ id: 'ev-jan', title: 'January Sync' })
    const ev3 = makeRichEvent({ id: 'ev-jul', title: 'July Sync' })
    const ev1Dup = makeRichEvent({ id: 'ev-shared', title: 'Multi-day Offsite (dup copy)' })

    const deduped = deduplicateCalendarEventsById([
      [ev1, ev2],
      [ev1Dup, ev3, ev2]
    ])
    expect(deduped.map((e) => e.id)).toEqual(['ev-shared', 'ev-jan', 'ev-jul'])
    expect(deduped[0].title).toBe('Multi-day Offsite')
  })

  describe('ThreadReader DOM integration', () => {
    const initialStoreState = useAppStore.getState()
    let container: HTMLDivElement
    let root: Root

    function makeInviteMessage(id: string, startIso: string, endIso: string, summary: string): Message {
      return {
        id,
        accountId: 'acc-work',
        threadId: 'thread-multi-invite',
        remoteId: `r-${id}`,
        from: { name: 'Jordan', email: 'jordan@example.org' },
        to: [{ name: 'Alex', email: 'alex@example.com' }],
        cc: [],
        bcc: [],
        subject: summary,
        snippet: `Invite: ${summary}`,
        bodyText: `Invite: ${summary}`,
        bodyHtml: `<p>Invite: ${summary}</p>`,
        date: Date.parse(startIso) - HOUR,
        isRead: true,
        isStarred: false,
        isDraft: false,
        isSent: false,
        folderRole: 'inbox',
        labels: ['INBOX'],
        category: 'people',
        hasAttachments: false,
        attachments: [],
        trackersBlocked: 0,
        calendarInvite: {
          uid: `uid-${id}`,
          summary,
          startIso,
          endIso,
          organizerName: 'Jordan',
          organizerEmail: 'jordan@example.org',
          attendees: [{ name: 'Alex', email: 'alex@example.com', status: 'needsAction' }],
          method: 'REQUEST',
          status: 'CONFIRMED',
          allDay: false
        }
      }
    }

    function makeThreadWithMessages(messages: Message[]): ThreadDetail {
      return {
        id: 'thread-multi-invite',
        accountId: 'acc-work',
        accountColor: '#3b82f6',
        accountEmail: 'alex@example.com',
        subject: 'Semi-Annual Planning',
        snippet: 'Invites attached',
        participants: [{ name: 'Jordan', email: 'jordan@example.org' }],
        lastMessageAt: messages[messages.length - 1]?.date ?? Date.now(),
        messageCount: messages.length,
        isRead: true,
        isStarred: false,
        hasAttachments: false,
        category: 'people',
        folderRole: 'inbox',
        labels: ['INBOX'],
        trackersBlocked: 0,
        latestFrom: { name: 'Jordan', email: 'jordan@example.org' },
        messages
      }
    }

    beforeEach(() => {
      container = document.createElement('div')
      document.body.appendChild(container)
      root = createRoot(container)
    })

    afterEach(async () => {
      await act(async () => {
        root.unmount()
      })
      container.remove()
      useAppStore.setState(initialStoreState)
      vi.restoreAllMocks()
    })

    it('queries two disjoint +/-24h windows via Promise.all for invites 180 days apart and deduplicates conflicts', async () => {
      const janStart = Date.UTC(2026, 0, 15, 15, 0, 0)
      const julStart = janStart + 180 * DAY
      const janIso = new Date(janStart).toISOString()
      const janEndIso = new Date(janStart + HOUR).toISOString()
      const julIso = new Date(julStart).toISOString()
      const julEndIso = new Date(julStart + HOUR).toISOString()

      const sharedEvent: CalendarEvent = makeRichEvent({
        id: 'ev-conflict-jan',
        accountId: 'acc-personal',
        accountEmail: 'alex@personal.example',
        calendarName: 'Personal',
        title: 'Dentist Visit',
        startAt: janStart + 15 * 60_000,
        endAt: janStart + 45 * 60_000
      })

      const listCalendarEvents = vi
        .fn()
        .mockResolvedValueOnce([sharedEvent])
        .mockResolvedValueOnce([sharedEvent])

      ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
        listCalendarEvents,
        openExternal: vi.fn(),
        copyText: vi.fn()
      }

      const thread = makeThreadWithMessages([
        makeInviteMessage('m-jul', julIso, julEndIso, 'July Kickoff'),
        makeInviteMessage('m-jan', janIso, janEndIso, 'January Kickoff')
      ])

      useAppStore.setState({
        ...initialStoreState,
        accounts: [
          {
            id: 'acc-work',
            provider: 'gmail',
            name: 'Work',
            email: 'alex@example.com',
            color: '#3b82f6',
            signatureHtml: '',
            isEnabled: true,
            calendarEnabled: true,
            syncStatus: 'idle',
            unreadCount: 0,
            totalCount: 0
          },
          {
            id: 'acc-personal',
            provider: 'gmail',
            name: 'Personal',
            email: 'alex@personal.example',
            color: '#2dd4bf',
            signatureHtml: '',
            isEnabled: true,
            calendarEnabled: true,
            syncStatus: 'idle',
            unreadCount: 0,
            totalCount: 0
          }
        ],
        selectedThreadId: thread.id,
        selectedThread: thread,
        threadAiMeta: {},
        preDrafts: []
      })

      await act(async () => {
        root.render(React.createElement(ThreadReader))
      })

      expect(listCalendarEvents).toHaveBeenCalledTimes(2)
      expect(listCalendarEvents).toHaveBeenNthCalledWith(1, janStart - DAY, janStart + HOUR + DAY)
      expect(listCalendarEvents).toHaveBeenNthCalledWith(2, julStart - DAY, julStart + HOUR + DAY)
      expect(container.textContent).toContain('Dentist Visit')
      // Deduplicated: conflict should not show "+1 more" from duplicate event id
      expect(container.textContent).not.toContain('+1 more')
    })

    it('falls back to a single bounding query when a thread has >20 disjoint invite windows', async () => {
      const base = Date.UTC(2026, 0, 1, 10, 0, 0)
      const messages = Array.from({ length: MAX_CONFLICT_QUERY_WINDOWS + 1 }, (_, i) => {
        const s = base + i * 10 * DAY
        return makeInviteMessage(
          `m-${i}`,
          new Date(s).toISOString(),
          new Date(s + HOUR).toISOString(),
          `Session ${i}`
        )
      })
      const listCalendarEvents = vi.fn().mockResolvedValue([])
      ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
        listCalendarEvents,
        openExternal: vi.fn(),
        copyText: vi.fn()
      }

      const thread = makeThreadWithMessages(messages)
      useAppStore.setState({
        ...initialStoreState,
        accounts: [
          {
            id: 'acc-work',
            provider: 'gmail',
            name: 'Work',
            email: 'alex@example.com',
            color: '#3b82f6',
            signatureHtml: '',
            isEnabled: true,
            calendarEnabled: true,
            syncStatus: 'idle',
            unreadCount: 0,
            totalCount: 0
          }
        ],
        selectedThreadId: thread.id,
        selectedThread: thread,
        threadAiMeta: {},
        preDrafts: []
      })

      await act(async () => {
        root.render(React.createElement(ThreadReader))
      })

      expect(listCalendarEvents).toHaveBeenCalledTimes(1)
      expect(listCalendarEvents).toHaveBeenCalledWith(
        base - DAY,
        base + MAX_CONFLICT_QUERY_WINDOWS * 10 * DAY + HOUR + DAY
      )
    })
  })
})
