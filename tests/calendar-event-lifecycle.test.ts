import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { CalendarManager } from '../src/main/calendar/calendar-manager'
import type { SecretStore } from '../src/main/security/secrets'
import type { Account } from '../src/shared/types'
import {
  computeEventBounds,
  formatLocalDateInput,
  isValidAttendeeEmail,
  mergeDuplicateEvents,
  type RichCalendarEvent
} from '../src/renderer/src/components/calendar/eventUtils'

const mockGooglePatch = vi.fn()
const mockGoogleInsert = vi.fn()
const mockGoogleDelete = vi.fn()

vi.mock('../src/main/mail/google-apis', () => ({
  createCalendarClient: () => ({
    events: {
      patch: mockGooglePatch,
      insert: mockGoogleInsert,
      delete: mockGoogleDelete
    }
  })
}))

vi.mock('../src/main/mail/gmail-oauth', () => ({
  getAuthorizedGoogleClient: vi.fn(() => ({ credentials: { access_token: 'tok' } }))
}))

const mockCalDavFetchCalendars = vi.fn()
const mockCalDavFetchObjects = vi.fn()
const mockCalDavUpdateObject = vi.fn()
const mockCalDavCreateObject = vi.fn()
const mockCalDavDeleteObject = vi.fn()

vi.mock('tsdav', () => ({
  createDAVClient: vi.fn(async () => ({
    fetchCalendars: mockCalDavFetchCalendars,
    fetchCalendarObjects: mockCalDavFetchObjects,
    updateCalendarObject: mockCalDavUpdateObject,
    createCalendarObject: mockCalDavCreateObject,
    deleteCalendarObject: mockCalDavDeleteObject
  }))
}))

function createTempDb(): { db: GlassmailDB; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'everybox-cal-test-'))
  const db = new GlassmailDB(dir)
  return {
    db,
    cleanup: () => {
      const raw = (db as unknown as { db: { close(): void; isOpen?: boolean } }).db
      if (raw.isOpen !== false) {
        raw.close()
      }
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 'acc-local',
    provider: 'imap',
    name: 'Work',
    email: 'alex@acme.co',
    color: '#4d8eff',
    isEnabled: true,
    calendarEnabled: true,
    isDemo: false,
    ...overrides
  } as Account
}

const secretsWith = (map: Record<string, string>) =>
  ({ get: (k: string) => map[k] ?? null }) as unknown as SecretStore

describe('CalendarManager.updateEvent & deleteEvent', () => {
  let tmp: ReturnType<typeof createTempDb>

  beforeEach(() => {
    tmp = createTempDb()
    mockGooglePatch.mockReset()
    mockGoogleInsert.mockReset()
    mockGoogleDelete.mockReset()
    mockCalDavFetchCalendars.mockReset()
    mockCalDavFetchObjects.mockReset()
    mockCalDavUpdateObject.mockReset()
    mockCalDavCreateObject.mockReset()
    mockCalDavDeleteObject.mockReset()
  })

  afterEach(() => {
    tmp.cleanup()
  })

  it('updates a local SQLite event, preserves existing attendee RSVP metadata, and extracts meetingUrl', async () => {
    const acc = makeAccount({ id: 'acc-local', isDemo: true })
    tmp.db.upsertAccount(acc)

    const manager = new CalendarManager(tmp.db, secretsWith({}))
    const startAt = new Date(2026, 11, 9, 10, 0).getTime()
    const endAt = new Date(2026, 11, 9, 11, 0).getTime()

    tmp.db.upsertCalendarEvent({
      id: 'ev-local-1',
      accountId: acc.id,
      calendarId: 'primary',
      calendarName: 'Work',
      remoteId: 'ev-local-1',
      title: 'Original Sync',
      description: 'Old notes',
      location: 'Room 1',
      startAt,
      endAt,
      allDay: false,
      attendees: [{ name: 'Maya', email: 'maya@acme.co', status: 'accepted' }],
      status: 'confirmed',
      source: 'local',
      readOnly: false
    })

    const nextStart = new Date(2026, 11, 9, 10, 30).getTime()
    const nextEnd = new Date(2026, 11, 9, 11, 30).getTime()
    const res = await manager.updateEvent({
      eventId: 'ev-local-1',
      title: 'Q4 Roadmap Review',
      location: 'https://meet.google.com/abc-defg-hij',
      description: 'Updated agenda',
      startAt: nextStart,
      endAt: nextEnd,
      allDay: false,
      attendees: ['maya@acme.co', 'liam@acme.co']
    })

    expect(res).toEqual({ ok: true })
    const updated = tmp.db.getCalendarEventById('ev-local-1')
    expect(updated).not.toBeNull()
    expect(updated?.title).toBe('Q4 Roadmap Review')
    expect(updated?.startAt).toBe(nextStart)
    expect(updated?.endAt).toBe(nextEnd)
    expect(updated?.meetingUrl).toBe('https://meet.google.com/abc-defg-hij')
    expect(updated?.attendees).toEqual([
      { name: 'Maya', email: 'maya@acme.co', status: 'accepted' },
      { email: 'liam@acme.co' }
    ])
  })

  it('rejects editing or deleting read-only events and rejects invalid time ranges', async () => {
    const acc = makeAccount({ id: 'acc-ics' })
    tmp.db.upsertAccount(acc)
    tmp.db.upsertCalendarEvent({
      id: 'ev-ro',
      accountId: acc.id,
      calendarId: 'ics-feed',
      calendarName: 'Feed',
      remoteId: 'ro-1',
      title: 'Holiday',
      startAt: new Date(2026, 11, 25, 0, 0).getTime(),
      endAt: new Date(2026, 11, 26, 0, 0).getTime(),
      allDay: true,
      attendees: [],
      status: 'confirmed',
      source: 'ics',
      readOnly: true
    })

    const manager = new CalendarManager(tmp.db, secretsWith({}))
    const editRo = await manager.updateEvent({
      eventId: 'ev-ro',
      title: 'Changed',
      startAt: 1000,
      endAt: 2000,
      allDay: false
    })
    expect(editRo.ok).toBe(false)
    expect(editRo.error).toMatch(/read-only/i)

    const delRo = await manager.deleteEvent('ev-ro')
    expect(delRo.ok).toBe(false)
    expect(delRo.error).toMatch(/read-only/i)

    const badTime = await manager.updateEvent({
      eventId: 'ev-ro',
      title: 'Bad',
      startAt: 5000,
      endAt: 5000,
      allDay: false
    })
    expect(badTime.ok).toBe(false)
    expect(badTime.error).toMatch(/after start/i)
  })

  it('patches Google Calendar events with sendUpdates: none and supports all-day transitions', async () => {
    const acc = makeAccount({ id: 'acc-gcal', provider: 'gmail', email: 'alex@gmail.com' })
    tmp.db.upsertAccount(acc)
    tmp.db.upsertCalendarEvent({
      id: 'acc-gcal|gcal|primary|remote-123',
      accountId: acc.id,
      calendarId: 'primary',
      calendarName: 'Personal',
      remoteId: 'remote-123',
      title: 'Team Offsite',
      startAt: new Date(2026, 11, 10, 9, 0).getTime(),
      endAt: new Date(2026, 11, 10, 10, 0).getTime(),
      allDay: false,
      attendees: [],
      status: 'confirmed',
      source: 'google',
      readOnly: false
    })

    mockGooglePatch.mockResolvedValue({ data: { id: 'remote-123', description: 'All day offsite' } })
    const manager = new CalendarManager(tmp.db, secretsWith({}))

    const startAt = new Date(2026, 11, 10, 0, 0).getTime()
    const endAt = new Date(2026, 11, 12, 0, 0).getTime()
    const res = await manager.updateEvent({
      eventId: 'acc-gcal|gcal|primary|remote-123',
      title: 'Team Offsite (2 Days)',
      description: 'All day offsite',
      startAt,
      endAt,
      allDay: true,
      attendees: ['maya@acme.co']
    })

    expect(res).toEqual({ ok: true })
    expect(mockGooglePatch).toHaveBeenCalledTimes(1)
    expect(mockGooglePatch).toHaveBeenCalledWith(
      expect.objectContaining({
        calendarId: 'primary',
        eventId: 'remote-123',
        sendUpdates: 'none',
        requestBody: expect.objectContaining({
          summary: 'Team Offsite (2 Days)',
          start: { date: '2026-12-10', dateTime: null },
          end: { date: '2026-12-12', dateTime: null },
          attendees: [{ email: 'maya@acme.co' }]
        })
      })
    )

    const updated = tmp.db.getCalendarEventById('acc-gcal|gcal|primary|remote-123')
    expect(updated?.allDay).toBe(true)
    expect(updated?.attendees).toEqual([{ email: 'maya@acme.co' }])
  })

  it('updates CalDAV objects with all-day VALUE=DATE and ATTENDEE lines', async () => {
    const acc = makeAccount({
      id: 'acc-dav',
      provider: 'imap',
      email: 'alex@fastmail.com',
      caldavUrl: 'https://caldav.fastmail.com/dav/'
    })
    tmp.db.upsertAccount(acc)
    tmp.db.upsertCalendarEvent({
      id: 'acc-dav|caldav|https://caldav.fastmail.com/dav/cal/|uid-99',
      accountId: acc.id,
      calendarId: 'https://caldav.fastmail.com/dav/cal/',
      calendarName: 'Fastmail',
      remoteId: 'uid-99',
      title: 'Old Title',
      startAt: new Date(2026, 11, 15, 14, 0).getTime(),
      endAt: new Date(2026, 11, 15, 15, 0).getTime(),
      allDay: false,
      attendees: [],
      status: 'confirmed',
      source: 'caldav',
      readOnly: false
    })

    mockCalDavFetchCalendars.mockResolvedValue([
      { url: 'https://caldav.fastmail.com/dav/cal/', displayName: 'Fastmail' }
    ])
    mockCalDavFetchObjects.mockResolvedValue([
      {
        url: 'https://caldav.fastmail.com/dav/cal/uid-99.ics',
        etag: '"etag-1"',
        data: 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:uid-99\r\nSUMMARY:Old Title\r\nEND:VEVENT\r\nEND:VCALENDAR'
      }
    ])
    mockCalDavUpdateObject.mockResolvedValue({ ok: true })

    const manager = new CalendarManager(tmp.db, secretsWith({ 'caldav_pass:acc-dav': 'secret' }))
    const startAt = new Date(2026, 11, 16, 0, 0).getTime()
    const endAt = new Date(2026, 11, 17, 0, 0).getTime()

    const res = await manager.updateEvent({
      eventId: 'acc-dav|caldav|https://caldav.fastmail.com/dav/cal/|uid-99',
      title: 'Offsite Day',
      location: 'HQ',
      description: 'Bring badges',
      startAt,
      endAt,
      allDay: true,
      attendees: ['maya@acme.co', 'liam@acme.co']
    })

    expect(res).toEqual({ ok: true })
    expect(mockCalDavUpdateObject).toHaveBeenCalledTimes(1)
    const callArg = mockCalDavUpdateObject.mock.calls[0][0]
    expect(callArg.calendarObject.url).toBe('https://caldav.fastmail.com/dav/cal/uid-99.ics')
    expect(callArg.calendarObject.data).toContain('UID:uid-99')
    expect(callArg.calendarObject.data).toContain('DTSTART;VALUE=DATE:20261216')
    expect(callArg.calendarObject.data).toContain('DTEND;VALUE=DATE:20261217')
    expect(callArg.calendarObject.data).toContain('ATTENDEE:mailto:maya@acme.co')
    expect(callArg.calendarObject.data).toContain('ATTENDEE:mailto:liam@acme.co')
  })
})

describe('eventUtils helpers & merged EventOccurrence metadata', () => {
  it('populates eventId and readOnly on EventOccurrence when merging multi-account copies', () => {
    const startAt = new Date(2026, 11, 9, 10, 0).getTime()
    const endAt = new Date(2026, 11, 9, 11, 0).getTime()
    const events: RichCalendarEvent[] = [
      {
        id: 'ev-work',
        accountId: 'work',
        accountColor: '#4d8eff',
        accountEmail: 'alex@acme.co',
        calendarId: 'primary',
        calendarName: 'Work',
        remoteId: 'r1',
        title: 'Roadmap Review',
        startAt,
        endAt,
        allDay: false,
        attendees: [],
        status: 'confirmed',
        source: 'google',
        readOnly: false
      },
      {
        id: 'ev-personal',
        accountId: 'personal',
        accountColor: '#03c6b2',
        accountEmail: 'alex@gmail.com',
        calendarId: 'primary',
        calendarName: 'Personal',
        remoteId: 'r2',
        title: 'Roadmap Review',
        startAt,
        endAt,
        allDay: false,
        attendees: [],
        status: 'google' as never,
        readOnly: false
      },
      {
        id: 'ev-feed',
        accountId: 'feed',
        accountColor: '#999999',
        accountEmail: 'feed@acme.co',
        calendarId: 'ics-feed',
        calendarName: 'ICS Feed',
        remoteId: 'r3',
        title: 'Roadmap Review',
        startAt,
        endAt,
        allDay: false,
        attendees: [],
        status: 'confirmed',
        source: 'ics',
        readOnly: true
      }
    ]

    const merged = mergeDuplicateEvents(events, new Map([['work', 0], ['personal', 1], ['feed', 2]]))
    expect(merged).toHaveLength(1)
    expect(merged[0].occurrences).toEqual([
      expect.objectContaining({ eventId: 'ev-work', accountId: 'work', readOnly: false }),
      expect.objectContaining({ eventId: 'ev-personal', accountId: 'personal', readOnly: false }),
      expect.objectContaining({ eventId: 'ev-feed', accountId: 'feed', readOnly: true })
    ])
  })

  it('validates end-after-start for timed events and computes exclusive local midnight bounds for all-day', () => {
    const invalidTimed = computeEventBounds({
      allDay: false,
      dateStr: '2026-12-09',
      endDateStr: '2026-12-09',
      startTime: '11:00',
      endTime: '10:30'
    })
    expect('error' in invalidTimed).toBe(true)

    const equalTimed = computeEventBounds({
      allDay: false,
      dateStr: '2026-12-09',
      endDateStr: '2026-12-09',
      startTime: '10:00',
      endTime: '10:00'
    })
    expect('error' in equalTimed).toBe(true)

    const validAllDay = computeEventBounds({
      allDay: true,
      dateStr: '2026-12-09',
      endDateStr: '2026-12-10',
      startTime: '10:00',
      endTime: '11:00'
    })
    expect('error' in validAllDay).toBe(false)
    if (!('error' in validAllDay)) {
      expect(validAllDay.startAt).toBe(new Date(2026, 11, 9, 0, 0, 0, 0).getTime())
      expect(validAllDay.endAt).toBe(new Date(2026, 11, 11, 0, 0, 0, 0).getTime())
    }

    expect(formatLocalDateInput(new Date(2026, 11, 9, 23, 30))).toBe('2026-12-09')
    expect(isValidAttendeeEmail('maya@acme.co')).toBe(true)
    expect(isValidAttendeeEmail('not-an-email')).toBe(false)
  })
})

describe('useAppStore calendar deep-link & undoable delete', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    const deleteCalendarEvent = vi.fn(async () => ({ ok: true }))
    const listCalendarEvents = vi.fn(async () => [])
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      addEventListener: vi.fn(),
      localStorage: { getItem: () => null, setItem: () => {} },
      glassmail: {
        deleteCalendarEvent,
        listCalendarEvents
      }
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('deep-links via openCalendarEvent and supports undo, expiry commit, and beforeunload flush', async () => {
    const { useAppStore } = await import('../src/renderer/src/store/useAppStore')

    const startAt = new Date(2026, 11, 9, 10, 0).getTime()
    useAppStore.getState().openCalendarEvent('ev-1', startAt)
    expect(useAppStore.getState().activeView).toBe('calendar')
    expect(useAppStore.getState().pendingCalendarEvent).toEqual({ eventId: 'ev-1', startAt })

    // 1. Queue delete and undo before 5 seconds
    useAppStore.getState().queueCalendarEventDelete({
      eventIds: ['ev-work', 'ev-personal'],
      label: 'Deleted "Roadmap Review" from 2 accounts',
      delayMs: 5000
    })
    expect(useAppStore.getState().pendingDeletedCalendarEventIds).toEqual(['ev-work', 'ev-personal'])
    expect(window.glassmail.deleteCalendarEvent).not.toHaveBeenCalled()

    await useAppStore.getState().performUndo()
    expect(useAppStore.getState().pendingDeletedCalendarEventIds).toEqual([])
    await vi.advanceTimersByTimeAsync(6000)
    expect(window.glassmail.deleteCalendarEvent).not.toHaveBeenCalled()

    // 2. Queue delete and let 5-second fuse expire
    useAppStore.getState().queueCalendarEventDelete({
      eventIds: ['ev-work', 'ev-personal'],
      label: 'Deleted "Roadmap Review" from 2 accounts',
      delayMs: 5000
    })
    await vi.advanceTimersByTimeAsync(5000)
    expect(window.glassmail.deleteCalendarEvent).toHaveBeenCalledTimes(2)
    expect(window.glassmail.deleteCalendarEvent).toHaveBeenNthCalledWith(1, 'ev-work', undefined)
    expect(window.glassmail.deleteCalendarEvent).toHaveBeenNthCalledWith(2, 'ev-personal', undefined)

    // One date of a series: both the question and the deletion are about that date only
    useAppStore.getState().queueCalendarEventDelete({ eventIds: ['ev-date'], label: 'Deleted', onlyThisDate: true, delayMs: 10 })
    await vi.advanceTimersByTimeAsync(10)
    expect(window.glassmail.deleteCalendarEvent).toHaveBeenLastCalledWith('ev-date', true)

    // 3. Queue delete and flush immediately on app close
    vi.mocked(window.glassmail.deleteCalendarEvent).mockClear()
    useAppStore.getState().queueCalendarEventDelete({
      eventIds: ['ev-flush'],
      label: 'Deleted "Standup"',
      delayMs: 5000
    })
    expect(window.glassmail.deleteCalendarEvent).not.toHaveBeenCalled()
    await useAppStore.getState().flushPendingCalendarDeletes()
    expect(window.glassmail.deleteCalendarEvent).toHaveBeenCalledWith('ev-flush', undefined)
  })

  it('removes all native window.confirm calls from CalendarView.tsx', () => {
    const src = readFileSync(
      join(process.cwd(), 'src', 'renderer', 'src', 'components', 'CalendarView.tsx'),
      'utf8'
    )
    expect(src).not.toContain('window.confirm')
  })
})
