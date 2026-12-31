// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, CalendarEvent, CalendarInvite, ThreadAIMeta, ThreadDetail } from '../src/shared/types'
import {
  buildCancelledInviteRemovePrompt,
  buildRemoteCalendarBatchDeletePrompt,
  buildRemoteCalendarDeletePrompt
} from '../src/main/security/calendar-confirm'
import { extractEventDraftFromSelection } from '../src/renderer/src/components/calendar/selectionEventParser'
import { TodayBrief } from '../src/renderer/src/components/TodayBrief'
import { ThreadReader } from '../src/renderer/src/components/ThreadReader'
import { useAppStore } from '../src/renderer/src/store/useAppStore'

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

function makeCalendarEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  const startAt = new Date(2026, 11, 15, 14, 0, 0, 0).getTime()
  const endAt = new Date(2026, 11, 15, 15, 0, 0, 0).getTime()
  return {
    id: 'ev-1',
    accountId: 'acc-work',
    accountColor: '#3b82f6',
    accountEmail: 'alex@acme.co',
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

describe('Remote calendar delete confirmations', () => {
  it('requires confirmation for non-demo Google Calendar deletes', () => {
    const account = makeAccount({ provider: 'gmail', email: 'alex@acme.co', isDemo: false })
    const event = makeCalendarEvent({ source: 'google', title: 'Quarterly Planning' })
    const prompt = buildRemoteCalendarDeletePrompt({ event, account })
    expect(prompt).not.toBeNull()
    expect(prompt?.message).toContain('Quarterly Planning')
    expect(prompt?.message).toContain('Google Calendar')
    expect(prompt?.detail).toContain('alex@acme.co')
    expect(prompt?.confirmLabel).toBe('Delete event')
  })

  it('warns explicitly when deleting a recurring CalDAV series', () => {
    const account = makeAccount({ id: 'acc-imap', provider: 'imap', email: 'alex@studio.io' })
    const event = makeCalendarEvent({
      accountId: 'acc-imap',
      source: 'caldav',
      title: 'Weekly Standup',
      caldavObjectUrl: 'https://caldav.studio.io/calendars/alex/standup.ics'
    })
    const prompt = buildRemoteCalendarDeletePrompt({ event, account, caldavSeriesCount: 12 })
    expect(prompt).not.toBeNull()
    expect(prompt?.message).toContain('entire recurring series')
    expect(prompt?.detail).toContain('12 occurrences')
    expect(prompt?.confirmLabel).toBe('Delete series')
    const one = buildRemoteCalendarDeletePrompt({ event, account, caldavSeriesCount: 5, onlyThisDate: true })
    expect(one).toMatchObject({ confirmLabel: 'Delete this date', detail: expect.stringContaining('The other dates stay') })
  })

  it('skips main-process confirmation for local, read-only, or demo events', () => {
    const realAccount = makeAccount()
    const demoAccount = makeAccount({ isDemo: true })
    expect(
      buildRemoteCalendarDeletePrompt({
        event: makeCalendarEvent({ source: 'local' }),
        account: realAccount
      })
    ).toBeNull()
    expect(
      buildRemoteCalendarDeletePrompt({
        event: makeCalendarEvent({ source: 'google', readOnly: true }),
        account: realAccount
      })
    ).toBeNull()
    expect(
      buildRemoteCalendarDeletePrompt({
        event: makeCalendarEvent({ source: 'google' }),
        account: demoAccount
      })
    ).toBeNull()
  })

  it('requires confirmation for cancelled remote/Outlook invites and skips mismatches', () => {
    const cancelledInvite: CalendarInvite = {
      uid: 'uid-1',
      summary: 'Cancelled Sync',
      startIso: '2026-12-15T14:00:00Z',
      endIso: '2026-12-15T15:00:00Z',
      method: 'CANCEL',
      status: 'CANCELLED',
      rawIcs: 'BEGIN:VCALENDAR\nEND:VCALENDAR'
    }

    const googlePrompt = buildCancelledInviteRemovePrompt({
      invite: cancelledInvite,
      account: makeAccount({ provider: 'gmail' }),
      storedEvent: makeCalendarEvent({ source: 'google', title: 'Cancelled Sync' })
    })
    expect(googlePrompt).not.toBeNull()
    expect(googlePrompt?.message).toContain('Google Calendar')

    const outlookPrompt = buildCancelledInviteRemovePrompt({
      invite: cancelledInvite,
      account: makeAccount({ provider: 'outlook-local', email: 'alex@corp.example' }),
      storedEvent: null
    })
    expect(outlookPrompt).not.toBeNull()
    expect(outlookPrompt?.message).toContain('Classic Outlook')

    expect(
      buildCancelledInviteRemovePrompt({
        invite: { ...cancelledInvite, calendarMismatch: true },
        account: makeAccount({ provider: 'gmail' }),
        storedEvent: makeCalendarEvent({ source: 'google' })
      })
    ).toBeNull()
  })

  it('builds one combined prompt for multi-account remote deletes and aborts queueCalendarEventDelete when declined', async () => {
    const workAcc = makeAccount({ id: 'acc-work', provider: 'gmail', email: 'alex@acme.co' })
    const caldavAcc = makeAccount({ id: 'acc-imap', provider: 'imap', email: 'alex@studio.io' })
    const batchPrompt = buildRemoteCalendarBatchDeletePrompt([
      { event: makeCalendarEvent({ id: 'ev-g', accountId: 'acc-work', source: 'google', title: 'All Hands' }), account: workAcc },
      {
        event: makeCalendarEvent({
          id: 'ev-c',
          accountId: 'acc-imap',
          source: 'caldav',
          title: 'All Hands',
          caldavObjectUrl: 'https://caldav.studio.io/all-hands.ics'
        }),
        account: caldavAcc,
        caldavSeriesCount: 5
      }
    ])
    expect(batchPrompt).not.toBeNull()
    expect(batchPrompt?.message).toContain('2 remote calendars')
    expect(batchPrompt?.detail).toContain('alex@acme.co (Google Calendar)')
    expect(batchPrompt?.detail).toContain('alex@studio.io (CalDAV)')
    expect(batchPrompt?.detail).toContain('recurring CalDAV')

    const confirmCalendarDelete = vi.fn().mockResolvedValue({ ok: false, error: 'Deleting was not confirmed.' })
    const deleteCalendarEvent = vi.fn().mockResolvedValue({ ok: true })
    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      confirmCalendarDelete,
      deleteCalendarEvent
    }

    const prevState = useAppStore.getState()
    useAppStore.setState({ pendingDeletedCalendarEventIds: [] })
    useAppStore.getState().queueCalendarEventDelete({
      eventIds: ['ev-g', 'ev-c'],
      label: 'Deleted event',
      delayMs: 10
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(confirmCalendarDelete).toHaveBeenCalledTimes(1)
    expect(confirmCalendarDelete).toHaveBeenCalledWith(['ev-g', 'ev-c'], undefined)
    expect(deleteCalendarEvent).not.toHaveBeenCalled()
    expect(useAppStore.getState().pendingDeletedCalendarEventIds).toEqual([])
    useAppStore.setState(prevState, true)
  })
})

describe('Selection-to-event date/time extraction', () => {
  const refMs = new Date(2026, 4, 11, 13, 25, 0, 0).getTime() // Mon May 11, 2026 1:25 PM local

  it('extracts named month date and 12-hour time range', () => {
    const res = extractEventDraftFromSelection(
      'Let us meet on May 14, 2026 from 2:30 PM - 3:45 PM via https://zoom.us/j/123456789.',
      refMs
    )
    expect(res.matchedDate).toBe(true)
    expect(res.matchedTime).toBe(true)
    expect(res.dateStr).toBe('2026-05-14')
    expect(res.startTime).toBe('14:30')
    expect(res.endTime).toBe('15:45')
    expect(res.location).toBe('https://zoom.us/j/123456789')
  })

  it('extracts relative tomorrow and shorthand 2-3pm range', () => {
    const res = extractEventDraftFromSelection('Can we sync tomorrow 2-3pm?', refMs)
    expect(res.matchedDate).toBe(true)
    expect(res.matchedTime).toBe(true)
    expect(res.dateStr).toBe('2026-05-12')
    expect(res.startTime).toBe('14:00')
    expect(res.endTime).toBe('15:00')
  })

  it('extracts ISO date and 24-hour time', () => {
    const res = extractEventDraftFromSelection('Deployment window 2026-06-02 at 16:15', refMs)
    expect(res.dateStr).toBe('2026-06-02')
    expect(res.startTime).toBe('16:15')
    expect(res.endTime).toBe('17:15')
  })

  it('falls back to today and next rounded hour from now instead of an old email date', () => {
    const oldEmailMs = new Date(2026, 3, 2, 9, 10, 0, 0).getTime() // Weeks-old email: Apr 2, 2026
    const todayMs = new Date(2026, 4, 11, 13, 25, 0, 0).getTime() // Today: May 11, 2026 1:25 PM

    const noDateOrTime = extractEventDraftFromSelection('Discuss project roadmap', oldEmailMs, todayMs)
    expect(noDateOrTime.matchedDate).toBe(false)
    expect(noDateOrTime.matchedTime).toBe(false)
    expect(noDateOrTime.dateStr).toBe('2026-05-11')
    expect(noDateOrTime.startTime).toBe('14:00')
    expect(noDateOrTime.endTime).toBe('15:00')

    const timeOnly = extractEventDraftFromSelection('Let us sync on the budget at 3pm', oldEmailMs, todayMs)
    expect(timeOnly.matchedDate).toBe(false)
    expect(timeOnly.matchedTime).toBe(true)
    expect(timeOnly.dateStr).toBe('2026-05-11')
    expect(timeOnly.startTime).toBe('15:00')
    expect(timeOnly.endTime).toBe('16:00')
  })
})

describe('TodayBrief deduplication and all-day formatting', () => {
  let container: HTMLDivElement
  let root: Root
  const initialStoreState = useAppStore.getState()

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      getWaitingOnYou: vi.fn().mockResolvedValue([]),
      openExternal: vi.fn().mockResolvedValue({ ok: true }),
      copyText: vi.fn().mockResolvedValue({ ok: true })
    }
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState(initialStoreState, true)
  })

  it('merges cross-account duplicate events and renders all-day events as "All day"', async () => {
    const workAccount = makeAccount({ id: 'acc-work', name: 'Work', email: 'alex@acme.co', color: '#3b82f6' })
    const personalAccount = makeAccount({
      id: 'acc-personal',
      name: 'Personal',
      email: 'alex@personal.example',
      color: '#2dd4bf'
    })

    const today = new Date()
    const timedStart = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 15, 0, 0, 0).getTime()
    const timedEnd = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 16, 0, 0, 0).getTime()
    const allDayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 0, 0, 0, 0).getTime()
    const allDayEnd = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1, 0, 0, 0, 0).getTime()

    useAppStore.setState({
      accounts: [workAccount, personalAccount],
      activeAccountIds: [],
      threads: [],
      counts: { inbox: 0, people: 0, updates: 0 },
      pendingDeletedCalendarEventIds: [],
      todayEvents: [
        makeCalendarEvent({
          id: 'ev-work-dup',
          accountId: 'acc-work',
          accountColor: '#3b82f6',
          accountEmail: 'alex@acme.co',
          title: 'Product Sync',
          startAt: timedStart,
          endAt: timedEnd,
          allDay: false
        }),
        makeCalendarEvent({
          id: 'ev-personal-dup',
          accountId: 'acc-personal',
          accountColor: '#2dd4bf',
          accountEmail: 'alex@personal.example',
          title: 'Invitation: Product Sync',
          startAt: timedStart,
          endAt: timedEnd,
          allDay: false
        }),
        makeCalendarEvent({
          id: 'ev-allday',
          accountId: 'acc-personal',
          accountColor: '#2dd4bf',
          accountEmail: 'alex@personal.example',
          title: 'Company Offsite',
          startAt: allDayStart,
          endAt: allDayEnd,
          allDay: true
        })
      ]
    })

    await act(async () => {
      root.render(React.createElement(TodayBrief))
      await Promise.resolve()
    })

    const text = container.textContent || ''
    // 3 raw events -> 2 merged events (Product Sync deduplicated + Company Offsite)
    expect(text).toContain('Today & upcoming schedule (2)')
    expect(text).toContain('Product Sync')
    expect(text).toContain('Company Offsite')
    expect(text).toContain('All day')
    expect(text).not.toContain('12:00 AM – 12:00 AM')
  })
})

describe('ThreadReader RSVP bridge, conflict warnings, and implicit-event review', () => {
  let container: HTMLDivElement
  let root: Root
  const initialStoreState = useAppStore.getState()

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    Element.prototype.scrollIntoView = vi.fn()
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState(initialStoreState, true)
  })

  it('wires Accept/Maybe/Decline RSVPs, checks res.ok, reloads thread, and displays cross-account conflicts', async () => {
    const workAccount = makeAccount({ id: 'acc-work', name: 'Work', email: 'alex@acme.co', color: '#3b82f6' })
    const personalAccount = makeAccount({
      id: 'acc-personal',
      name: 'Personal',
      email: 'alex@personal.example',
      color: '#2dd4bf'
    })

    const startIso = '2026-12-16T15:00:00.000Z'
    const endIso = '2026-12-16T16:00:00.000Z'
    const conflictEvent = makeCalendarEvent({
      id: 'ev-personal-conflict',
      accountId: 'acc-personal',
      accountColor: '#2dd4bf',
      accountEmail: 'alex@personal.example',
      calendarName: 'Personal',
      title: 'Dentist Appointment',
      startAt: Date.parse('2026-12-16T15:15:00.000Z'),
      endAt: Date.parse('2026-12-16T16:15:00.000Z')
    })

    const respondToInvite = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: 'Calendar server unavailable' })
      .mockResolvedValueOnce({ ok: true, eventId: 'ev-work-accepted' })
    const selectThread = vi.fn().mockResolvedValue(undefined)
    const refreshTodayEvents = vi.fn().mockResolvedValue(undefined)
    const showToast = vi.fn()

    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      listCalendarEvents: vi.fn().mockResolvedValue([conflictEvent]),
      respondToInvite,
      addInviteToCalendar: vi.fn().mockResolvedValue({ ok: true, id: 'ev-added' }),
      openExternal: vi.fn().mockResolvedValue({ ok: true }),
      copyText: vi.fn().mockResolvedValue({ ok: true })
    }

    const thread: ThreadDetail = {
      id: 'thread-1',
      accountId: 'acc-work',
      accountColor: '#3b82f6',
      accountEmail: 'alex@acme.co',
      subject: 'Architecture Review',
      snippet: 'You have been invited',
      participants: [{ name: 'Jordan', email: 'jordan@acme.co' }],
      lastMessageAt: Date.parse('2026-12-15T12:00:00.000Z'),
      messageCount: 1,
      isRead: true,
      isStarred: false,
      hasAttachments: false,
      category: 'people',
      folderRole: 'inbox',
      labels: ['INBOX'],
      trackersBlocked: 0,
      latestFrom: { name: 'Jordan', email: 'jordan@acme.co' },
      messages: [
        {
          id: 'msg-1',
          accountId: 'acc-work',
          threadId: 'thread-1',
          remoteId: 'r-1',
          from: { name: 'Jordan', email: 'jordan@acme.co' },
          to: [{ name: 'Alex', email: 'alex@acme.co' }],
          cc: [],
          bcc: [],
          subject: 'Architecture Review',
          snippet: 'Join us for Architecture Review',
          bodyText: 'Join us for Architecture Review',
          bodyHtml: '<p>Join us for Architecture Review</p>',
          date: Date.parse('2026-12-15T12:00:00.000Z'),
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
            uid: 'invite-uid-1',
            summary: 'Architecture Review',
            startIso,
            endIso,
            organizerName: 'Jordan',
            organizerEmail: 'jordan@acme.co',
            rawIcs: 'BEGIN:VCALENDAR\nEND:VCALENDAR'
          }
        }
      ]
    }

    useAppStore.setState({
      accounts: [workAccount, personalAccount],
      selectedThreadId: thread.id,
      selectedThread: thread,
      preDrafts: [],
      threadAiMeta: {},
      voiceProfiles: [],
      selectThread,
      refreshTodayEvents,
      showToast
    })

    await act(async () => {
      root.render(React.createElement(ThreadReader))
      await Promise.resolve()
      await Promise.resolve()
    })

    // Cross-account conflict banner should appear on the invite card
    expect(container.textContent).toContain('Cross-account conflict:')
    expect(container.textContent).toContain('Dentist Appointment')

    const findButton = (label: string) =>
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)

    const acceptBtn = findButton('Accept')
    const maybeBtn = findButton('Maybe')
    const declineBtn = findButton('Decline')
    expect(acceptBtn).toBeTruthy()
    expect(maybeBtn).toBeTruthy()
    expect(declineBtn).toBeTruthy()

    // First click returns ok: false -> error toast, no thread reload
    await act(async () => {
      acceptBtn!.click()
      await Promise.resolve()
    })
    expect(respondToInvite).toHaveBeenCalledWith('thread-1', 'msg-1', 'accepted')
    expect(showToast).toHaveBeenCalledWith('Calendar server unavailable', undefined, 10_000)
    expect(selectThread).not.toHaveBeenCalled()

    // Second click (Decline) returns ok: true -> reloads thread and shows Declined toast
    await act(async () => {
      declineBtn!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(respondToInvite).toHaveBeenCalledWith('thread-1', 'msg-1', 'declined')
    expect(selectThread).toHaveBeenCalledWith('thread-1')
    expect(refreshTodayEvents).toHaveBeenCalled()
    expect(showToast).toHaveBeenCalledWith('Declined invite', undefined, 3000)
  })

  it('reads persisted addedEventId and opens pre-filled EventEditorModal on Review & Add', async () => {
    const workAccount = makeAccount({ id: 'acc-work', name: 'Work', email: 'alex@acme.co' })
    const personalAccount = makeAccount({ id: 'acc-personal', name: 'Personal', email: 'alex@personal.example' })

    const createCalendarEvent = vi.fn().mockResolvedValue({ ok: true, id: 'ev-reviewed-1' })
    const markImplicitEventAdded = vi.fn().mockResolvedValue({ ok: true })
    const loadThreadAiMetaBatch = vi.fn().mockResolvedValue(undefined)
    const refreshTodayEvents = vi.fn().mockResolvedValue(undefined)
    const showToast = vi.fn()

    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      listCalendarEvents: vi.fn().mockResolvedValue([]),
      createCalendarEvent,
      markImplicitEventAdded,
      openExternal: vi.fn().mockResolvedValue({ ok: true }),
      copyText: vi.fn().mockResolvedValue({ ok: true })
    }

    const thread: ThreadDetail = {
      id: 'thread-implicit',
      accountId: 'acc-work',
      accountColor: '#3b82f6',
      accountEmail: 'alex@acme.co',
      subject: 'Coffee next week',
      snippet: 'Let us grab coffee Thursday at 2pm',
      participants: [{ name: 'Sam', email: 'sam@partner.example' }],
      lastMessageAt: Date.parse('2026-12-15T12:00:00.000Z'),
      messageCount: 1,
      isRead: true,
      isStarred: false,
      hasAttachments: false,
      category: 'people',
      folderRole: 'inbox',
      labels: ['INBOX'],
      trackersBlocked: 0,
      latestFrom: { name: 'Sam', email: 'sam@partner.example' },
      messages: [
        {
          id: 'msg-imp-1',
          accountId: 'acc-work',
          threadId: 'thread-implicit',
          remoteId: 'r-imp-1',
          from: { name: 'Sam', email: 'sam@partner.example' },
          to: [{ name: 'Alex', email: 'alex@acme.co' }],
          cc: [],
          bcc: [],
          subject: 'Coffee next week',
          snippet: 'Let us grab coffee Thursday at 2pm',
          bodyText: 'Let us grab coffee Thursday at 2pm',
          bodyHtml: '<p>Let us grab coffee Thursday at 2pm</p>',
          date: Date.parse('2026-12-15T12:00:00.000Z'),
          isRead: true,
          isStarred: false,
          isDraft: false,
          isSent: false,
          folderRole: 'inbox',
          labels: ['INBOX'],
          category: 'people',
          hasAttachments: false,
          attachments: [],
          trackersBlocked: 0
        }
      ]
    }

    const metaWithAdded: ThreadAIMeta = {
      threadId: thread.id,
      classifiedMsgAt: thread.lastMessageAt,
      bundle: 'action',
      urgency: 1,
      needsReply: false,
      replyConfidence: 0.2,
      autoDraftWorthy: false,
      aiReason: 'Meeting mentioned',
      hasImplicitEvent: true,
      implicitEvent: {
        title: 'Coffee with Sam',
        startIso: '2026-12-17T14:00:00-06:00',
        endIso: '2026-12-17T15:00:00-06:00',
        location: 'Downtown Roasters',
        confidence: 0.9,
        addedEventId: 'ev-already-persisted'
      },
      phishingRisk: 0,
      modelLabel: 'local',
      updatedAt: Date.now()
    }

    useAppStore.setState({
      accounts: [workAccount, personalAccount],
      selectedThreadId: thread.id,
      selectedThread: thread,
      preDrafts: [],
      threadAiMeta: { [thread.id]: metaWithAdded },
      voiceProfiles: [],
      loadThreadAiMetaBatch,
      refreshTodayEvents,
      showToast
    })

    await act(async () => {
      root.render(React.createElement(ThreadReader))
      await Promise.resolve()
    })

    // Persisted addedEventId shows "Added to Calendar" without Review & Add / Add buttons
    expect(container.textContent).toContain('Added to Calendar')
    expect(container.textContent).not.toContain('Review & Add')

    // Now clear addedEventId -> Review & Add button appears and opens pre-filled EventEditorModal
    useAppStore.setState({
      threadAiMeta: {
        [thread.id]: {
          ...metaWithAdded,
          implicitEvent: { ...metaWithAdded.implicitEvent!, addedEventId: undefined }
        }
      }
    })

    await act(async () => {
      root.render(React.createElement(ThreadReader))
      await Promise.resolve()
    })

    const reviewBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Review & Add'
    )
    expect(reviewBtn).toBeTruthy()

    await act(async () => {
      reviewBtn!.click()
      await Promise.resolve()
    })

    // EventEditorModal should be open with pre-filled title & account picker
    const titleInput = container.querySelector('#event-editor-title') as HTMLInputElement | null
    expect(titleInput?.value).toBe('Coffee with Sam')
    const accountSelect = container.querySelector('#event-editor-account') as HTMLSelectElement | null
    expect(accountSelect).toBeTruthy()
    expect(accountSelect?.options.length).toBeGreaterThanOrEqual(2)

    // Submit the pre-filled EventEditorModal -> creates event & persists addedEventId
    const form = container.querySelector('form') as HTMLFormElement | null
    expect(form).toBeTruthy()
    await act(async () => {
      form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(createCalendarEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acc-work',
        title: 'Coffee with Sam',
        location: 'Downtown Roasters'
      })
    )
    expect(markImplicitEventAdded).toHaveBeenCalledWith('thread-implicit', 'ev-reviewed-1')
    expect(loadThreadAiMetaBatch).toHaveBeenCalledWith(['thread-implicit'])
    expect(refreshTodayEvents).toHaveBeenCalled()
    expect(container.querySelector('#event-editor-title')).toBeNull()
  })

  it('hides RSVP buttons for account types that cannot answer invites while keeping Add to calendar and Reply', async () => {
    const outlookAccount = makeAccount({
      id: 'acc-outlook',
      provider: 'companion',
      name: 'Outlook',
      email: 'alex@corp.example'
    })

    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      listCalendarEvents: vi.fn().mockResolvedValue([]),
      openExternal: vi.fn().mockResolvedValue({ ok: true }),
      copyText: vi.fn().mockResolvedValue({ ok: true })
    }

    const thread: ThreadDetail = {
      id: 'thread-outlook',
      accountId: 'acc-outlook',
      accountColor: '#3b82f6',
      accountEmail: 'alex@corp.example',
      subject: 'Town Hall',
      snippet: 'You are invited',
      participants: [{ name: 'Host', email: 'host@corp.example' }],
      lastMessageAt: Date.parse('2026-12-15T12:00:00.000Z'),
      messageCount: 1,
      isRead: true,
      isStarred: false,
      hasAttachments: false,
      category: 'people',
      folderRole: 'inbox',
      labels: ['INBOX'],
      trackersBlocked: 0,
      latestFrom: { name: 'Host', email: 'host@corp.example' },
      messages: [
        {
          id: 'msg-outlook-1',
          accountId: 'acc-outlook',
          threadId: 'thread-outlook',
          remoteId: 'r-o-1',
          from: { name: 'Host', email: 'host@corp.example' },
          to: [{ name: 'Alex', email: 'alex@corp.example' }],
          cc: [],
          bcc: [],
          subject: 'Town Hall',
          snippet: 'Town Hall invite',
          bodyText: 'Town Hall invite',
          bodyHtml: '<p>Town Hall invite</p>',
          date: Date.parse('2026-12-15T12:00:00.000Z'),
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
            uid: 'uid-townhall',
            summary: 'Town Hall',
            startIso: '2026-12-18T18:00:00.000Z',
            endIso: '2026-12-18T19:00:00.000Z',
            organizerName: 'Host',
            organizerEmail: 'host@corp.example',
            rawIcs: 'BEGIN:VCALENDAR\nEND:VCALENDAR'
          }
        }
      ]
    }

    useAppStore.setState({
      accounts: [outlookAccount],
      selectedThreadId: thread.id,
      selectedThread: thread,
      preDrafts: [],
      threadAiMeta: {},
      voiceProfiles: []
    })

    await act(async () => {
      root.render(React.createElement(ThreadReader))
      await Promise.resolve()
    })

    const buttonLabels = Array.from(container.querySelectorAll('button')).map((b) => b.textContent?.trim())
    expect(buttonLabels).not.toContain('Accept')
    expect(buttonLabels).not.toContain('Maybe')
    expect(buttonLabels).not.toContain('Decline')
    expect(buttonLabels).toContain('Add to calendar')
    expect(buttonLabels.some((l) => l?.includes('Reply'))).toBe(true)
  })
})
