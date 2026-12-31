// @vitest-environment jsdom
import React, { act } from 'react'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account } from '../src/shared/types'
import {
  computeEventBounds,
  detectDayConflicts,
  eventStatusLabel,
  findConflictingEvents,
  formatEventSchedule,
  getUserRsvpInfo,
  isClassicOutlookEvent,
  layoutDayTimedEvents,
  mergeDuplicateEvents,
  normalizeEventTitleForMerge,
  startOfDay,
  type MergedCalendarEvent,
  type RichCalendarEvent
} from '../src/renderer/src/components/calendar/eventUtils'
import { EventDetailContent } from '../src/renderer/src/components/calendar/EventDetailContent'
import { EventDetailModal } from '../src/renderer/src/components/calendar/EventDetailModal'
import { EventDetailPane } from '../src/renderer/src/components/calendar/EventDetailPane'
import {
  EventEditorModal,
  type EventEditorInitialValues,
  type EventEditorSubmitData
} from '../src/renderer/src/components/calendar/EventEditorModal'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 'acc-work',
    provider: 'gmail',
    name: 'Work',
    email: 'alex@acme.co',
    color: '#3b82f6',
    isEnabled: true,
    calendarEnabled: true,
    isDemo: false,
    ...overrides
  } as Account
}

function makeEvent(overrides: Partial<RichCalendarEvent> = {}): RichCalendarEvent {
  const startAt = new Date(2026, 11, 15, 10, 0, 0, 0).getTime()
  const endAt = new Date(2026, 11, 15, 11, 0, 0, 0).getTime()
  return {
    id: 'ev-1',
    accountId: 'acc-work',
    accountColor: '#3b82f6',
    accountEmail: 'alex@acme.co',
    calendarId: 'primary',
    calendarName: 'Work',
    remoteId: 'remote-1',
    title: 'Weekly Sync',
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

function makeMerged(
  primaryOverrides: Partial<RichCalendarEvent> = {},
  extraOccurrences: MergedCalendarEvent['occurrences'] = []
): MergedCalendarEvent {
  const primary = makeEvent(primaryOverrides)
  return {
    primary,
    occurrences: [
      {
        eventId: primary.id,
        accountId: primary.accountId,
        email: primary.accountEmail,
        color: primary.accountColor,
        calendarName: primary.calendarName,
        icon: primary.accountIcon,
        readOnly: primary.readOnly
      },
      ...extraOccurrences
    ]
  }
}

describe('DST day-bucketing and layout', () => {
  it('uses addDays instead of fixed 86_400_000 in CalendarView and eventUtils', () => {
    const calendarViewSrc = readFileSync(
      resolve(__dirname, '../src/renderer/src/components/CalendarView.tsx'),
      'utf8'
    )
    const eventUtilsSrc = readFileSync(
      resolve(__dirname, '../src/renderer/src/components/calendar/eventUtils.ts'),
      'utf8'
    )
    expect(calendarViewSrc).not.toContain('dayStart + 86_400_000')
    expect(eventUtilsSrc).not.toContain('dayStartMs + 86_400_000')
  })

  it('positions late-night events cleanly across DST boundary days', () => {
    // Nov 1, 2026 is fall-back day in US timezones (25 hours)
    const fallBackDay = startOfDay(new Date(2026, 10, 1))
    const lateStart = new Date(2026, 10, 1, 23, 0, 0, 0).getTime()
    const lateEnd = new Date(2026, 10, 1, 23, 45, 0, 0).getTime()
    const item = makeMerged({ id: 'ev-dst', title: 'Late Deploy', startAt: lateStart, endAt: lateEnd })

    const positioned = layoutDayTimedEvents([item], fallBackDay.getTime(), 56)
    expect(positioned).toHaveLength(1)
    expect(positioned[0].heightPx).toBeGreaterThanOrEqual(24)
    expect(positioned[0].topPx).toBeGreaterThan(0)
  })
})

describe('Multi-account duplicate merging & conflict detection', () => {
  it('normalizes FW:, Accepted:, and Tentative: prefixes and merges small timestamp skew', () => {
    expect(normalizeEventTitleForMerge('FW: Accepted:   Q4 Roadmap  ')).toBe('q4 roadmap')
    expect(normalizeEventTitleForMerge('Tentative: Design Sync')).toBe('design sync')

    const baseStart = new Date(2026, 11, 15, 14, 0, 0, 0).getTime()
    const baseEnd = new Date(2026, 11, 15, 15, 0, 0, 0).getTime()

    const workCopy = makeEvent({
      id: 'ev-work',
      accountId: 'acc-work',
      accountEmail: 'alex@acme.co',
      title: 'Accepted: Product Review',
      startAt: baseStart,
      endAt: baseEnd
    })
    const personalCopy = makeEvent({
      id: 'ev-personal',
      accountId: 'acc-personal',
      accountEmail: 'alex@example.com',
      accountColor: '#2dd4bf',
      calendarName: 'Personal',
      title: 'Product Review',
      startAt: baseStart + 2 * 60_000, // 2-min skew
      endAt: baseEnd + 2 * 60_000
    })
    const forwardedCopy = makeEvent({
      id: 'ev-fwd',
      accountId: 'acc-other',
      accountEmail: 'team@example.org',
      accountColor: '#a78bfa',
      calendarName: 'Team',
      title: 'FW: Tentative: Product Review',
      startAt: baseStart - 60_000,
      endAt: baseEnd - 60_000
    })
    const separateMeeting = makeEvent({
      id: 'ev-later',
      accountId: 'acc-work',
      title: 'Product Review',
      startAt: baseStart + 30 * 60_000, // 30-min shift -> distinct meeting
      endAt: baseEnd + 30 * 60_000
    })

    const merged = mergeDuplicateEvents(
      [workCopy, personalCopy, forwardedCopy, separateMeeting],
      new Map([
        ['acc-work', 0],
        ['acc-personal', 1],
        ['acc-other', 2]
      ])
    )

    expect(merged).toHaveLength(2)
    const combined = merged.find((m) => m.occurrences.length === 3)
    expect(combined).toBeDefined()
    expect(combined!.primary.title).toBe('Product Review')
  })

  it('labels a meeting with the person\'s own answer, and gives the time of a declined one back', () => {
    const answered = (status: string) =>
      makeMerged({
        organizer: { email: 'jordan@example.org' },
        attendees: [{ email: 'alex@acme.co', status }] as RichCalendarEvent['attendees']
      })
    const label = (status: string) => eventStatusLabel(answered(status)).text
    expect(['accepted', 'tentative', 'declined', 'needsAction'].map(label)).toEqual(['Confirmed', 'Maybe', 'Declined', 'Not answered'])
    expect(eventStatusLabel(makeMerged()).text).toBe('Confirmed')
    expect(eventStatusLabel(makeMerged({ status: 'cancelled' })).text).toBe('Cancelled')
    const { startAt, endAt } = makeEvent()
    const other = makeMerged({ id: 'ev-other' })
    for (const [status, count] of [['accepted', 1], ['tentative', 1], ['declined', 0]] as const) {
      expect(findConflictingEvents({ startAt, endAt }, [answered(status)])).toHaveLength(count)
      expect(detectDayConflicts([answered(status), other]).conflictPairCount).toBe(count)
    }
  })

  it('detects cross-account overlaps via findConflictingEvents and detectDayConflicts', () => {
    const evA = makeMerged({
      id: 'ev-a',
      accountId: 'acc-work',
      accountEmail: 'alex@acme.co',
      title: 'Client Call',
      startAt: new Date(2026, 11, 15, 10, 0).getTime(),
      endAt: new Date(2026, 11, 15, 11, 0).getTime()
    })
    const evB = makeMerged({
      id: 'ev-b',
      accountId: 'acc-personal',
      accountEmail: 'alex@example.com',
      accountColor: '#2dd4bf',
      title: 'Dentist',
      startAt: new Date(2026, 11, 15, 10, 30).getTime(),
      endAt: new Date(2026, 11, 15, 11, 30).getTime()
    })
    const evCancelled = makeMerged({
      id: 'ev-c',
      accountId: 'acc-personal',
      title: 'Cancelled Sync',
      status: 'cancelled',
      startAt: new Date(2026, 11, 15, 10, 15).getTime(),
      endAt: new Date(2026, 11, 15, 10, 45).getTime()
    })
    const evAllDay = makeMerged({
      id: 'ev-allday',
      accountId: 'acc-personal',
      title: 'Conference',
      allDay: true,
      startAt: new Date(2026, 11, 15, 0, 0).getTime(),
      endAt: new Date(2026, 11, 16, 0, 0).getTime()
    })

    const conflicts = findConflictingEvents(
      {
        startAt: new Date(2026, 11, 15, 10, 45).getTime(),
        endAt: new Date(2026, 11, 15, 11, 15).getTime(),
        excludeEventIds: ['ev-a']
      },
      [evA, evB, evCancelled, evAllDay]
    )
    expect(conflicts.map((c) => c.primary.id)).toEqual(['ev-b'])

    const summary = detectDayConflicts([evA, evB, evCancelled, evAllDay])
    expect(summary.conflictPairCount).toBe(1)
    expect(summary.crossAccountPairCount).toBe(1)
    expect(summary.crossAccountEventIds.has('ev-a')).toBe(true)
    expect(summary.crossAccountEventIds.has('ev-b')).toBe(true)
    expect(summary.conflictingEventIds.has('ev-c')).toBe(false)
  })
})

describe('Overnight timed events & RSVP detection helpers', () => {
  it('computes overnight timed event bounds across independent start and end dates', () => {
    const res = computeEventBounds({
      allDay: false,
      dateStr: '2026-12-15',
      endDateStr: '2026-12-16',
      startTime: '23:00',
      endTime: '01:30'
    })
    expect('error' in res).toBe(false)
    if (!('error' in res)) {
      expect(res.endAt - res.startAt).toBe(150 * 60_000)
      const schedule = formatEventSchedule(
        makeEvent({ startAt: res.startAt, endAt: res.endAt, allDay: false })
      )
      expect(schedule.durationLabel).toBe('2 hr 30 min')
      expect(schedule.timeLabel).toContain('Dec 16')
    }
  })

  it('distinguishes invited events from self-organized events and ICS feeds', () => {
    const invited = makeMerged({
      accountEmail: 'alex@acme.co',
      organizer: { name: 'Maya', email: 'maya@acme.co' },
      attendees: [
        { name: 'Maya', email: 'maya@acme.co', organizer: true, status: 'accepted' },
        { name: 'Alex', email: 'alex@acme.co', status: 'needsAction' }
      ]
    })
    expect(getUserRsvpInfo(invited)).toEqual({
      isInvited: true,
      canRespond: true,
      currentStatus: 'needsAction',
      userEmail: 'alex@acme.co'
    })

    const selfOrganized = makeMerged({
      accountEmail: 'alex@acme.co',
      organizer: { name: 'Alex', email: 'alex@acme.co' },
      attendees: [{ name: 'Maya', email: 'maya@acme.co', status: 'accepted' }]
    })
    expect(getUserRsvpInfo(selfOrganized).isInvited).toBe(false)

    const outlookEv = makeEvent({ calendarId: 'outlook:\\\\Work\\Calendar' })
    expect(isClassicOutlookEvent(outlookEv)).toBe(true)
  })
})

describe('DOM tests: RSVP controls and EventEditorModal upgrades', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
  })

  function setNativeValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
    setter?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }

  it('renders interactive Yes / Maybe / No RSVP buttons in EventDetailPane, EventDetailModal, and EventDetailContent', () => {
    const onRsvp = vi.fn()
    const invitedItem = makeMerged({
      accountEmail: 'alex@acme.co',
      organizer: { name: 'Maya', email: 'maya@acme.co' },
      attendees: [
        { name: 'Maya', email: 'maya@acme.co', organizer: true, status: 'accepted' },
        { name: 'Alex', email: 'alex@acme.co', status: 'tentative' }
      ]
    })

    const findButton = (label: string) =>
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)

    // 1. EventDetailContent directly
    act(() => {
      root.render(
        React.createElement(EventDetailContent, {
          item: invitedItem,
          variant: 'pane',
          onCopy: vi.fn(),
          onOpenExternal: vi.fn(),
          onRsvp
        })
      )
    })
    expect(findButton('Yes')?.getAttribute('aria-pressed')).toBe('false')
    expect(findButton('Maybe')?.getAttribute('aria-pressed')).toBe('true')
    expect(findButton('No')?.getAttribute('aria-pressed')).toBe('false')

    act(() => {
      findButton('Yes')?.click()
    })
    expect(onRsvp).toHaveBeenCalledWith(invitedItem, 'accepted')

    // 2. EventDetailPane
    onRsvp.mockClear()
    act(() => {
      root.render(
        React.createElement(EventDetailPane, {
          item: invitedItem,
          heightPercent: 44,
          isResizing: false,
          onStartResize: vi.fn(),
          onResetResize: vi.fn(),
          onExpandModal: vi.fn(),
          onEdit: vi.fn(),
          onDuplicate: vi.fn(),
          onDelete: vi.fn(),
          onRsvp,
          onClose: vi.fn(),
          onCopy: vi.fn(),
          onOpenExternal: vi.fn()
        })
      )
    })
    act(() => {
      findButton('No')?.click()
    })
    expect(onRsvp).toHaveBeenCalledWith(invitedItem, 'declined')

    // 3. EventDetailModal
    onRsvp.mockClear()
    act(() => {
      root.render(
        React.createElement(EventDetailModal, {
          item: invitedItem,
          onClose: vi.fn(),
          onEdit: vi.fn(),
          onDuplicate: vi.fn(),
          onDelete: vi.fn(),
          onRsvp,
          onCopy: vi.fn(),
          onOpenExternal: vi.fn()
        })
      )
    })
    act(() => {
      findButton('Maybe')?.click()
    })
    expect(onRsvp).toHaveBeenCalledWith(invitedItem, 'tentative')
  })

  it('supports send-invites toggle, overnight timed events, recurrence, timezone, and live conflict notice in EventEditorModal', async () => {
    const accounts = [makeAccount(), makeAccount({ id: 'acc-personal', name: 'Personal', email: 'alex@example.com', color: '#2dd4bf' })]
    const existingConflict = makeMerged({
      id: 'ev-conflict',
      accountId: 'acc-personal',
      accountEmail: 'alex@example.com',
      accountColor: '#2dd4bf',
      title: 'Late Night Maintenance',
      startAt: new Date(2026, 11, 15, 23, 30).getTime(),
      endAt: new Date(2026, 11, 16, 0, 30).getTime()
    })

    const submitted: EventEditorSubmitData[] = []
    const initialValues: EventEditorInitialValues = {
      title: 'Overnight Release',
      accountId: 'acc-work',
      allDay: false,
      dateStr: '2026-12-15',
      endDateStr: '2026-12-16',
      startTime: '23:00',
      endTime: '01:00',
      attendees: ['maya@acme.co'],
      location: '',
      description: ''
    }

    act(() => {
      root.render(
        React.createElement(EventEditorModal, {
          mode: 'create',
          accounts,
          initialValues,
          existingEvents: [existingConflict],
          confirmDialogOpen: false,
          onRequestDiscard: vi.fn(),
          onSubmit: async (data) => {
            submitted.push(data)
            return { ok: true }
          },
          onClose: vi.fn()
        })
      )
    })

    // Live conflict banner should appear for the overlapping overnight window
    expect(container.textContent).toContain('Conflicts with 1 event')
    expect(container.textContent).toContain('Late Night Maintenance')

    // Send invites toggle defaults off with disclosure
    const sendToggle = container.querySelector(
      'button[role="switch"][aria-label="Send email invites/updates to guests"]'
    ) as HTMLButtonElement | null
    expect(sendToggle).not.toBeNull()
    expect(sendToggle?.getAttribute('aria-checked')).toBe('false')
    expect(container.textContent).toContain('no invitation or update emails will be sent')

    // Toggle send invites on, pick Weekly recurrence and UTC timezone
    act(() => {
      sendToggle?.click()
    })
    expect(sendToggle?.getAttribute('aria-checked')).toBe('true')

    const recurrenceSelect = container.querySelector('#event-editor-recurrence') as HTMLSelectElement
    const tzSelect = container.querySelector('#event-editor-timezone') as HTMLSelectElement
    act(() => {
      setNativeValue(recurrenceSelect, 'FREQ=WEEKLY')
      setNativeValue(tzSelect, 'UTC')
    })

    const form = container.querySelector('form') as HTMLFormElement
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    expect(submitted).toHaveLength(1)
    expect(submitted[0].sendUpdates).toBe('all')
    expect(submitted[0].recurrence).toBe('FREQ=WEEKLY')
    expect(submitted[0].timeZone).toBe('UTC')
    expect(submitted[0].endAt - submitted[0].startAt).toBe(120 * 60_000)
  })

  it('offers applying edits across all editable copies of a merged event', async () => {
    const accounts = [
      makeAccount({ id: 'acc-work', name: 'Work', email: 'alex@acme.co' }),
      makeAccount({ id: 'acc-personal', name: 'Personal', email: 'alex@example.com', color: '#2dd4bf' })
    ]
    const mergedItem = makeMerged(
      { id: 'ev-work', accountId: 'acc-work', accountEmail: 'alex@acme.co', title: 'Sync' },
      [
        {
          eventId: 'ev-personal',
          accountId: 'acc-personal',
          email: 'alex@example.com',
          color: '#2dd4bf',
          calendarName: 'Personal',
          readOnly: false
        }
      ]
    )

    const submitted: EventEditorSubmitData[] = []
    act(() => {
      root.render(
        React.createElement(EventEditorModal, {
          mode: 'edit',
          accounts,
          editingItem: mergedItem,
          initialValues: {
            title: 'Sync',
            accountId: 'acc-work',
            allDay: false,
            dateStr: '2026-12-15',
            endDateStr: '2026-12-15',
            startTime: '10:00',
            endTime: '11:00',
            attendees: [],
            location: '',
            description: ''
          },
          confirmDialogOpen: false,
          onRequestDiscard: vi.fn(),
          onSubmit: async (data) => {
            submitted.push(data)
            return { ok: true }
          },
          onClose: vi.fn()
        })
      )
    })

    expect(container.textContent).toContain('Apply changes to all 2 editable copies')

    const form = container.querySelector('form') as HTMLFormElement
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(submitted[0].targetEventIds).toEqual(['ev-work', 'ev-personal'])
  })

  it('shows Classic Outlook read-only badge and Duplicate to editable calendar action', () => {
    const accounts = [
      makeAccount({ id: 'acc-outlook', provider: 'outlook-local', name: 'Desktop Outlook', email: 'alex@corp.co' }),
      makeAccount({ id: 'acc-work', provider: 'gmail', name: 'Work', email: 'alex@acme.co' })
    ]
    const outlookItem = makeMerged({
      id: 'ev-outlook',
      accountId: 'acc-outlook',
      accountEmail: 'alex@corp.co',
      calendarId: 'outlook:\\\\Corp\\Calendar',
      calendarName: 'Desktop Outlook · Calendar',
      title: 'Quarterly Board',
      source: 'local',
      readOnly: false
    })
    const onDuplicateToEditable = vi.fn()

    act(() => {
      root.render(
        React.createElement(EventEditorModal, {
          mode: 'edit',
          accounts,
          editingItem: outlookItem,
          initialValues: {
            title: 'Quarterly Board',
            accountId: 'acc-outlook',
            allDay: false,
            dateStr: '2026-12-15',
            endDateStr: '2026-12-15',
            startTime: '10:00',
            endTime: '11:00',
            attendees: [],
            location: '',
            description: ''
          },
          confirmDialogOpen: false,
          onRequestDiscard: vi.fn(),
          onSubmit: async () => ({ ok: true }),
          onDuplicateToEditable,
          onClose: vi.fn()
        })
      )
    })

    expect(container.textContent).toContain('Classic Outlook · Read-only')
    const dupBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Duplicate to editable calendar')
    )
    expect(dupBtn).toBeDefined()
    act(() => {
      dupBtn?.click()
    })
    expect(onDuplicateToEditable).toHaveBeenCalledWith(outlookItem)
  })
})
