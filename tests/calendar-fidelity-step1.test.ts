import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, CalendarInvite, Message, ThreadAIMeta } from '../src/shared/types'
import type { SecretStore } from '../src/main/security/secrets'

const mockGoogleList = vi.fn()
const mockGoogleGet = vi.fn()
const mockGooglePatch = vi.fn()
const mockGoogleInsert = vi.fn()
const mockGoogleDelete = vi.fn()
const mockGoogleCalendarList = vi.fn()

vi.mock('../src/main/mail/google-apis', () => ({
  createCalendarClient: () => ({
    events: {
      list: mockGoogleList,
      get: mockGoogleGet,
      patch: mockGooglePatch,
      insert: mockGoogleInsert,
      delete: mockGoogleDelete
    },
    calendarList: {
      list: mockGoogleCalendarList
    }
  })
}))

vi.mock('../src/main/mail/gmail-oauth', () => ({
  getAuthorizedGoogleClient: vi.fn(() => ({ credentials: { access_token: 'tok' } }))
}))

vi.mock('../src/main/security/secrets', () => ({
  GOOGLE_OAUTH_SECRET_KEY: 'google_oauth_client_secret'
}))

const mockCalDavFetchCalendars = vi.fn()
const mockCalDavFetchObjects = vi.fn()
const mockCalDavUpdateObject = vi.fn()
const mockCalDavCreateObject = vi.fn()
const mockCalDavDeleteObject = vi.fn()
const mockCreateDAVClient = vi.fn(async () => ({
  fetchCalendars: mockCalDavFetchCalendars,
  fetchCalendarObjects: mockCalDavFetchObjects,
  updateCalendarObject: mockCalDavUpdateObject,
  createCalendarObject: mockCalDavCreateObject,
  deleteCalendarObject: mockCalDavDeleteObject
}))

vi.mock('tsdav', () => ({
  createDAVClient: (...args: unknown[]) => mockCreateDAVClient(...(args as []))
}))

const mockSendMail = vi.fn(async () => ({ messageId: '<reply@example.com>' }))
vi.mock('nodemailer', () => ({
  default: {
    createTransport: vi.fn(() => ({
      sendMail: mockSendMail
    }))
  }
}))

const { GlassmailDB } = await import('../src/main/db/database')
const { CalendarManager } = await import('../src/main/calendar/calendar-manager')
const {
  buildItipReplyIcs,
  exportEventsToIcs,
  patchCalDavVEventIcs,
  updateCalDavEvent
} = await import('../src/main/calendar/caldav-sync')
const { isSameRegistrableDomain, registrableDomain } = await import('../packages/shared/src/domains')
const { normalizeExtractedEventDates } = await import('../src/main/ai/extract-event')

function createTempDb(): { db: InstanceType<typeof GlassmailDB>; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'everybox-cal-step1-'))
  const db = new GlassmailDB(dir)
  return {
    db,
    cleanup: () => {
      const raw = (db as unknown as { db: { close(): void; isOpen?: boolean } }).db
      if (raw.isOpen !== false) raw.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function makeAccount(over: Partial<Account> = {}): Account {
  return {
    id: 'acc-1',
    provider: 'gmail',
    name: 'Alex Morgan',
    email: 'alex@example.com',
    color: '#4d8eff',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    ...over
  }
}

const secretsWith = (map: Record<string, string>) =>
  ({ get: (k: string) => map[k] ?? null }) as unknown as SecretStore

const START = Date.parse('2026-12-18T16:00:00Z')

function makeInvite(over: Partial<CalendarInvite> = {}): CalendarInvite {
  return {
    uid: 'meeting-uid-1@example.com',
    summary: 'Product Review',
    description: 'Quarterly roadmap',
    location: 'Room A',
    meetingUrl: 'https://meet.example.com/abc-defg-hij',
    startIso: new Date(START).toISOString(),
    endIso: new Date(START + 3600_000).toISOString(),
    organizerEmail: 'organizer@example.com',
    organizerName: 'Jordan Lee',
    attendees: [
      { email: 'organizer@example.com', organizer: true, status: 'accepted' },
      { email: 'alex@example.com', status: 'needsAction' }
    ],
    rawIcs: '',
    ...over
  }
}

function storeInviteMessage(
  db: InstanceType<typeof GlassmailDB>,
  inv: CalendarInvite,
  opts: { accountId?: string; messageId?: string; fromEmail?: string; senderVerified?: boolean } = {}
): Message {
  const accountId = opts.accountId ?? 'acc-1'
  const msgSuffix = opts.messageId ?? 'msg-1'
  const msg = {
    id: `${accountId}|${msgSuffix}`,
    accountId,
    threadId: `${accountId}|thread-1`,
    remoteId: msgSuffix,
    from: { name: 'Jordan Lee', email: opts.fromEmail ?? 'organizer@example.com' },
    to: [{ name: 'Alex Morgan', email: 'alex@example.com' }],
    cc: [],
    bcc: [],
    subject: 'Invitation: Product Review',
    snippet: 'Invitation',
    bodyText: 'Invitation',
    bodyHtml: '',
    date: START - 86_400_000,
    isRead: false,
    isStarred: false,
    isDraft: false,
    isSent: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: ['Inbox'],
    category: 'people',
    hasAttachments: false,
    attachments: [],
    trackersBlocked: 0,
    senderVerified: opts.senderVerified ?? false,
    calendarInvite: inv
  } as Message
  db.upsertMessageAndThread(msg, 'thread-1')
  return msg
}

describe('Step 1a: Real Google & CalDAV/SMTP RSVPs', () => {
  let tmp: ReturnType<typeof createTempDb>

  beforeEach(() => {
    tmp = createTempDb()
    tmp.db.saveSettings({ ...tmp.db.getSettings(), googleOAuthClientId: 'google-client-id' })
    mockGoogleList.mockReset()
    mockGoogleGet.mockReset()
    mockGooglePatch.mockReset()
    mockGoogleInsert.mockReset()
    mockGoogleDelete.mockReset()
    mockGoogleCalendarList.mockReset()
    mockCalDavFetchCalendars.mockReset()
    mockCalDavFetchObjects.mockReset()
    mockCalDavUpdateObject.mockReset()
    mockCalDavCreateObject.mockReset()
    mockCalDavDeleteObject.mockReset()
    mockCreateDAVClient.mockClear()
    mockSendMail.mockReset()
  })

  afterEach(() => {
    tmp.cleanup()
  })

  it('responds to a Google Calendar event by patching attendees[].responseStatus with sendUpdates: all', async () => {
    const acc = makeAccount()
    tmp.db.upsertAccount(acc)
    tmp.db.upsertCalendarEvent({
      id: 'acc-1|gcal|primary|ev-100',
      accountId: acc.id,
      calendarId: 'primary',
      calendarName: 'Alex Morgan',
      remoteId: 'ev-100',
      title: 'Product Review',
      startAt: START,
      endAt: START + 3600_000,
      allDay: false,
      attendees: [
        { email: 'organizer@example.com', organizer: true, status: 'accepted' },
        { email: 'alex@example.com', status: 'needsAction' }
      ],
      status: 'confirmed',
      source: 'google',
      readOnly: false
    })

    mockGoogleGet.mockResolvedValue({
      data: {
        id: 'ev-100',
        attendees: [
          { email: 'organizer@example.com', organizer: true, responseStatus: 'accepted' },
          { email: 'alex@example.com', self: true, responseStatus: 'needsAction' },
          { email: 'teammate@example.com', responseStatus: 'tentative' }
        ]
      }
    })
    mockGooglePatch.mockResolvedValue({
      data: {
        id: 'ev-100',
        attendees: [
          { email: 'organizer@example.com', organizer: true, responseStatus: 'accepted' },
          { email: 'alex@example.com', self: true, responseStatus: 'accepted' },
          { email: 'teammate@example.com', responseStatus: 'tentative' }
        ]
      }
    })

    const manager = new CalendarManager(tmp.db, secretsWith({}))
    const res = await manager.respondToEvent('acc-1|gcal|primary|ev-100', 'accepted')

    expect(res).toEqual({ ok: true, eventId: 'acc-1|gcal|primary|ev-100' })
    expect(mockGoogleInsert).not.toHaveBeenCalled()
    expect(mockGooglePatch).toHaveBeenCalledWith(
      expect.objectContaining({
        calendarId: 'primary',
        eventId: 'ev-100',
        sendUpdates: 'all',
        requestBody: {
          attendees: [
            { email: 'organizer@example.com', organizer: true, responseStatus: 'accepted' },
            { email: 'alex@example.com', self: true, responseStatus: 'accepted' },
            { email: 'teammate@example.com', responseStatus: 'tentative' }
          ]
        }
      })
    )
    const updated = tmp.db.getCalendarEventById('acc-1|gcal|primary|ev-100')!
    expect(updated.attendees.find((a) => a.email === 'alex@example.com')?.status).toBe('accepted')
    expect(updated.attendees).toHaveLength(3)
  })

  it('responds to an unlinked Google invite by looking up iCalUID and never creates a duplicate copy when missing', async () => {
    const acc = makeAccount()
    tmp.db.upsertAccount(acc)
    storeInviteMessage(tmp.db, makeInvite({ uid: 'missing-uid@example.com' }))

    mockGoogleList.mockResolvedValue({ data: { items: [] } })
    const manager = new CalendarManager(tmp.db, secretsWith({}))
    const missingRes = await manager.respondToInvite('acc-1|thread-1', 'acc-1|msg-1', 'declined')

    expect(missingRes.ok).toBe(false)
    expect(missingRes.error).toMatch(/not found/i)
    expect(mockGoogleInsert).not.toHaveBeenCalled()

    // Now simulate finding the event by iCalUID on Google Calendar
    mockGoogleList.mockResolvedValue({
      data: {
        summary: 'Alex Morgan',
        items: [
          {
            id: 'remote-found-1',
            summary: 'Product Review',
            start: { dateTime: new Date(START).toISOString() },
            end: { dateTime: new Date(START + 3600_000).toISOString() },
            attendees: [
              { email: 'organizer@example.com', organizer: true, responseStatus: 'accepted' },
              { email: 'alex@example.com', self: true, responseStatus: 'needsAction' }
            ]
          }
        ]
      }
    })
    mockGoogleGet.mockResolvedValue({
      data: {
        id: 'remote-found-1',
        attendees: [
          { email: 'organizer@example.com', organizer: true, responseStatus: 'accepted' },
          { email: 'alex@example.com', self: true, responseStatus: 'needsAction' }
        ]
      }
    })
    mockGooglePatch.mockResolvedValue({
      data: {
        id: 'remote-found-1',
        attendees: [
          { email: 'organizer@example.com', organizer: true, responseStatus: 'accepted' },
          { email: 'alex@example.com', self: true, responseStatus: 'tentative' }
        ]
      }
    })

    const okRes = await manager.respondToInvite('acc-1|thread-1', 'acc-1|msg-1', 'tentative')
    expect(okRes).toEqual({ ok: true, eventId: 'acc-1|gcal|primary|remote-found-1' })
    expect(mockGoogleInsert).not.toHaveBeenCalled()
    expect(tmp.db.getThreadDetail('acc-1|thread-1')!.messages[0].calendarInvite?.status).toBe('TENTATIVE')
  })

  it('responds to an IMAP invite by sending an iTIP METHOD:REPLY over SMTP with PARTSTAT', async () => {
    const acc = makeAccount({
      id: 'acc-imap',
      provider: 'imap',
      smtpHost: 'smtp.example.com',
      smtpPort: 465,
      smtpSecure: true
    })
    tmp.db.upsertAccount(acc)
    storeInviteMessage(tmp.db, makeInvite(), { accountId: 'acc-imap' })

    const manager = new CalendarManager(tmp.db, secretsWith({ 'imap_pass:acc-imap': 'pw' }))
    const res = await manager.respondToInvite('acc-imap|thread-1', 'acc-imap|msg-1', 'accepted')

    // Accepting also puts the meeting on the calendar; nothing else would
    expect(res).toEqual({ ok: true, eventId: expect.any(String), calendarError: undefined })
    expect(tmp.db.getCalendarEventById(res.eventId!)).toMatchObject({ title: makeInvite().summary, source: 'local' })
    expect(mockSendMail).toHaveBeenCalledTimes(1)
    const sent = mockSendMail.mock.calls[0][0] as {
      to: { address: string }
      subject: string
      alternatives: Array<{ contentType: string; content: string }>
    }
    expect(sent.to.address).toBe('organizer@example.com')
    expect(sent.subject).toContain('Accepted:')
    expect(sent.alternatives[0].contentType).toContain('method=REPLY')
    expect(sent.alternatives[0].content).toContain('METHOD:REPLY')
    expect(sent.alternatives[0].content).toContain('PARTSTAT=ACCEPTED')
    expect(tmp.db.getThreadDetail('acc-imap|thread-1')!.messages[0].calendarInvite?.status).toBe('ACCEPTED')
  })

  it('responds to a CalDAV event by patching PARTSTAT in-place while preserving RRULE and VALARM', async () => {
    const acc = makeAccount({
      id: 'acc-dav',
      provider: 'imap',
      email: 'alex@example.com',
      caldavUrl: 'https://caldav.example.com/dav/'
    })
    tmp.db.upsertAccount(acc)
    const objectUrl = 'https://caldav.example.com/dav/cal/uid-rsvp.ics'
    tmp.db.upsertCalendarEvent({
      id: 'acc-dav|caldav|https://caldav.example.com/dav/cal/|uid-rsvp',
      accountId: acc.id,
      calendarId: 'https://caldav.example.com/dav/cal/',
      calendarName: 'Work',
      remoteId: 'uid-rsvp',
      title: 'Weekly Standup',
      startAt: START,
      endAt: START + 1800_000,
      allDay: false,
      attendees: [{ email: 'alex@example.com', status: 'needsAction' }],
      status: 'confirmed',
      source: 'caldav',
      readOnly: false,
      caldavObjectUrl: objectUrl,
      caldavEtag: '"etag-rsvp"'
    })

    const richIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Test//EN',
      'BEGIN:VEVENT',
      'UID:uid-rsvp',
      'DTSTART:20261218T160000Z',
      'DTEND:20261218T163000Z',
      'RRULE:FREQ=WEEKLY;BYDAY=FR',
      'SUMMARY:Weekly Standup',
      'ORGANIZER;CN=Jordan:mailto:organizer@example.com',
      'ATTENDEE;CN=Alex;PARTSTAT=NEEDS-ACTION:mailto:alex@example.com',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER:-PT10M',
      'DESCRIPTION:Reminder',
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n')

    mockCalDavFetchCalendars.mockResolvedValue([{ url: 'https://caldav.example.com/dav/cal/', displayName: 'Work' }])
    mockCalDavFetchObjects.mockResolvedValue([{ url: objectUrl, etag: '"etag-rsvp"', data: richIcs }])
    mockCalDavUpdateObject.mockResolvedValue({ ok: true })

    const manager = new CalendarManager(tmp.db, secretsWith({ 'caldav_pass:acc-dav': 'secret' }))
    const res = await manager.respondToEvent(
      'acc-dav|caldav|https://caldav.example.com/dav/cal/|uid-rsvp',
      'declined'
    )

    expect(res).toEqual({ ok: true, eventId: 'acc-dav|caldav|https://caldav.example.com/dav/cal/|uid-rsvp' })
    expect(mockCalDavFetchObjects).toHaveBeenCalledWith(
      expect.objectContaining({ objectUrls: [objectUrl] })
    )
    const updatedIcs = mockCalDavUpdateObject.mock.calls[0][0].calendarObject.data as string
    expect(updatedIcs).toContain('PARTSTAT=DECLINED')
    expect(updatedIcs).toContain('RRULE:FREQ=WEEKLY;BYDAY=FR')
    expect(updatedIcs).toContain('BEGIN:VALARM')
    expect(updatedIcs).toContain('ORGANIZER;CN=Jordan:mailto:organizer@example.com')
  })

  it('builds valid iTIP METHOD:REPLY ICS payloads', () => {
    const ics = buildItipReplyIcs({
      uid: 'uid-1',
      summary: 'Design Sync',
      startAt: START,
      endAt: START + 3600_000,
      allDay: false,
      organizerEmail: 'organizer@example.com',
      organizerName: 'Jordan',
      attendeeEmail: 'alex@example.com',
      attendeeName: 'Alex',
      response: 'tentative'
    })
    expect(ics).toContain('METHOD:REPLY')
    expect(ics).toContain('UID:uid-1')
    expect(ics).toContain('PARTSTAT=TENTATIVE')
    expect(ics).toContain('mailto:alex@example.com')
  })
})

describe('Step 1a: CalDAV in-place patching, ICS local dates, PSL domain check & Google options', () => {
  let tmp: ReturnType<typeof createTempDb>

  beforeEach(() => {
    tmp = createTempDb()
    tmp.db.saveSettings({ ...tmp.db.getSettings(), googleOAuthClientId: 'google-client-id' })
    mockGoogleList.mockReset()
    mockGoogleInsert.mockReset()
    mockGooglePatch.mockReset()
    mockGoogleCalendarList.mockReset()
    mockCalDavFetchCalendars.mockReset()
    mockCalDavFetchObjects.mockReset()
    mockCalDavUpdateObject.mockReset()
    mockCreateDAVClient.mockClear()
  })

  afterEach(() => {
    tmp.cleanup()
  })

  it('patches CalDAV VEVENT in-place via ical.js preserving RRULE, EXDATE, VALARM, ORGANIZER, PARTSTAT, ATTACH, CONFERENCE', async () => {
    const acc = makeAccount({
      id: 'acc-dav',
      provider: 'imap',
      caldavUrl: 'https://caldav.example.com/dav/'
    })
    tmp.db.upsertAccount(acc)
    const objectUrl = 'https://caldav.example.com/dav/cal/rich-1.ics'
    const existing = {
      id: 'acc-dav|caldav|https://caldav.example.com/dav/cal/|rich-1',
      accountId: acc.id,
      calendarId: 'https://caldav.example.com/dav/cal/',
      calendarName: 'Work',
      remoteId: 'rich-1',
      title: 'Old Title',
      startAt: START,
      endAt: START + 3600_000,
      allDay: false,
      attendees: [{ name: 'Maya', email: 'maya@example.com', status: 'accepted' }],
      status: 'confirmed' as const,
      source: 'caldav' as const,
      readOnly: false,
      caldavObjectUrl: objectUrl,
      caldavEtag: '"etag-1"'
    }
    tmp.db.upsertCalendarEvent(existing)

    const richIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Test//EN',
      'BEGIN:VEVENT',
      'UID:rich-1',
      'SEQUENCE:2',
      'DTSTART:20261218T160000Z',
      'DTEND:20261218T170000Z',
      'RRULE:FREQ=WEEKLY;COUNT=10',
      'EXDATE:20261225T160000Z',
      'SUMMARY:Old Title',
      'ORGANIZER;CN=Lead:mailto:lead@example.com',
      'ATTENDEE;CN=Maya;PARTSTAT=ACCEPTED;ROLE=REQ-PARTICIPANT:mailto:maya@example.com',
      'ATTACH;FILENAME=slides.pdf:https://files.example.com/slides.pdf',
      'CONFERENCE;VALUE=URI:https://meet.example.com/room-1',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER:-PT15M',
      'DESCRIPTION:Alert',
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n')

    mockCalDavFetchCalendars.mockResolvedValue([{ url: 'https://caldav.example.com/dav/cal/', displayName: 'Work' }])
    mockCalDavFetchObjects.mockResolvedValue([{ url: objectUrl, etag: '"etag-1"', data: richIcs }])
    mockCalDavUpdateObject.mockResolvedValue({ ok: true })

    const res = await updateCalDavEvent(
      acc,
      secretsWith({ 'caldav_pass:acc-dav': 'secret' }),
      { ...existing, accountColor: acc.color, accountEmail: acc.email },
      {
        eventId: existing.id,
        title: 'New Title',
        location: 'Room B',
        description: 'Updated notes',
        startAt: START + 1800_000,
        endAt: START + 5400_000,
        allDay: false,
        attendees: ['maya@example.com', 'liam@example.com']
      },
      tmp.db
    )

    expect(res).toEqual({ ok: true })
    // Must fetch ONLY the target object URL (calendar-multiget)
    expect(mockCalDavFetchObjects).toHaveBeenCalledTimes(1)
    expect(mockCalDavFetchObjects).toHaveBeenCalledWith(
      expect.objectContaining({ objectUrls: [objectUrl] })
    )

    const patched = mockCalDavUpdateObject.mock.calls[0][0].calendarObject.data as string
    expect(patched).toContain('SUMMARY:New Title')
    expect(patched).toContain('LOCATION:Room B')
    expect(patched).toContain('DESCRIPTION:Updated notes')
    // Someone else organizes it: the count of their changes is theirs
    expect(patched).toContain('SEQUENCE:2')
    expect(patched).toContain('RRULE:FREQ=WEEKLY;COUNT=10')
    expect(patched).toContain('EXDATE:20261225T160000Z')
    expect(patched).toContain('ORGANIZER;CN=Lead:mailto:lead@example.com')
    expect(patched).toContain('PARTSTAT=ACCEPTED')
    expect(patched).toContain('ATTACH;FILENAME=slides.pdf:https://files.example.com/slides.pdf')
    expect(patched).toContain('CONFERENCE;VALUE=URI:https://meet.example.com/room-1')
    expect(patched).toContain('BEGIN:VALARM')
    expect(patched).toContain('mailto:liam@example.com')

    // Direct helper test: omits ATTENDEE changes when attendees is undefined
    const untouchedAttendees = patchCalDavVEventIcs(richIcs, 'rich-1', {
      title: 'Title Only',
      startAt: START,
      endAt: START + 3600_000,
      allDay: false
    })
    expect(untouchedAttendees).toContain('PARTSTAT=ACCEPTED')
  })

  it('formats all-day DTSTART/DTEND in local YYYYMMDD in exportEventsToIcs', () => {
    const localStart = new Date(2026, 11, 16, 0, 0, 0).getTime()
    const localEnd = new Date(2026, 11, 17, 0, 0, 0).getTime()
    const { ics, count } = exportEventsToIcs([
      {
        id: 'allday-1',
        accountId: 'acc-1',
        accountColor: '#000',
        accountEmail: 'alex@example.com',
        calendarId: 'primary',
        calendarName: 'Primary',
        remoteId: 'allday-1',
        title: 'Company Holiday',
        startAt: localStart,
        endAt: localEnd,
        allDay: true,
        attendees: [],
        status: 'confirmed',
        source: 'local',
        readOnly: false
      }
    ])
    expect(count).toBe(1)
    expect(ics).toContain('DTSTART;VALUE=DATE:20261216')
    expect(ics).toContain('DTEND;VALUE=DATE:20261217')
  })

  it('uses public-suffix-aware domain matching so *.co.uk tenants never share credentials', () => {
    expect(registrableDomain('mail.company-a.co.uk')).toBe('company-a.co.uk')
    expect(registrableDomain('caldav.company-b.co.uk')).toBe('company-b.co.uk')
    expect(isSameRegistrableDomain('mail.company-a.co.uk', 'caldav.company-b.co.uk')).toBe(false)
    expect(isSameRegistrableDomain('mail.company-a.co.uk', 'caldav.company-a.co.uk')).toBe(true)
    expect(registrableDomain('co.uk')).toBeNull()
    expect(isSameRegistrableDomain('co.uk', 'co.uk')).toBe(false)
    expect(isSameRegistrableDomain('a.com.au', 'b.com.au')).toBe(false)
    expect(isSameRegistrableDomain('app1.github.io', 'app2.github.io')).toBe(false)
    expect(isSameRegistrableDomain('imap.fastmail.com', 'caldav.fastmail.com')).toBe(true)
    expect(isSameRegistrableDomain('127.0.0.1', '127.0.0.1')).toBe(true)
    expect(isSameRegistrableDomain('localhost', 'localhost')).toBe(true)
  })

  it('supports explicit sendUpdates, opted-in secondary Google calendars, and future range syncs', async () => {
    const acc = makeAccount({
      googleCalendarIds: ['team-secondary@group.calendar.google.com']
    })
    tmp.db.upsertAccount(acc)
    expect(tmp.db.getAccount(acc.id)?.googleCalendarIds).toEqual(['team-secondary@group.calendar.google.com'])

    // 1. Explicit sendUpdates: 'all' on createEvent & updateEvent
    mockGoogleInsert.mockResolvedValue({ data: { id: 'g-1' } })
    const manager = new CalendarManager(tmp.db, secretsWith({}))
    await manager.createEvent({
      accountId: acc.id,
      title: 'Client Call',
      startAt: START,
      endAt: START + 3600_000,
      allDay: false,
      attendees: ['client@example.com'],
      sendUpdates: 'all'
    })
    expect(mockGoogleInsert).toHaveBeenCalledWith(expect.objectContaining({ sendUpdates: 'all' }))

    mockGooglePatch.mockResolvedValue({ data: { id: 'g-1' } })
    await manager.updateEvent({
      eventId: 'acc-1|gcal|primary|g-1',
      title: 'Client Call (Moved)',
      startAt: START + 3600_000,
      endAt: START + 7200_000,
      allDay: false,
      sendUpdates: 'all'
    })
    expect(mockGooglePatch).toHaveBeenCalledWith(expect.objectContaining({ sendUpdates: 'all' }))

    // 2. Listing user-owned Google calendars excludes read-only subscriptions
    mockGoogleCalendarList.mockResolvedValue({
      data: {
        items: [
          { id: 'alex@example.com', summary: 'Primary', primary: true, accessRole: 'owner' },
          { id: 'team-secondary@group.calendar.google.com', summary: 'Team', accessRole: 'writer' },
          { id: 'holidays@group.v.calendar.google.com', summary: 'Holidays', accessRole: 'reader' }
        ]
      }
    })
    const calList = await manager.listGoogleCalendars(acc.id)
    expect(calList.ok).toBe(true)
    expect(calList.calendars.map((c) => c.id)).toEqual([
      'primary',
      'team-secondary@group.calendar.google.com'
    ])

    // 3. syncAllCalendars syncs primary + opted-in secondary calendar
    mockGoogleList.mockImplementation(async (params: { calendarId: string }) => {
      if (params.calendarId === 'primary') {
        return {
          data: {
            summary: 'Primary',
            items: [
              {
                id: 'p-1',
                summary: 'Near Event',
                start: { dateTime: new Date(START).toISOString() },
                end: { dateTime: new Date(START + 3600_000).toISOString() }
              }
            ]
          }
        }
      }
      return {
        data: {
          summary: 'Team',
          items: [
            {
              id: 's-1',
              summary: 'Secondary Event',
              start: { dateTime: new Date(START + 7200_000).toISOString() },
              end: { dateTime: new Date(START + 10800_000).toISOString() }
            }
          ]
        }
      }
    })
    const syncRes = await manager.syncAllCalendars()
    expect(syncRes.synced).toBe(2)
    expect(tmp.db.getCalendarEventById('acc-1|gcal|primary|p-1')).not.toBeNull()
    expect(tmp.db.getCalendarEventById('acc-1|gcal|team-secondary@group.calendar.google.com|s-1')).not.toBeNull()

    // 4. syncRange fetches events beyond +90d WITHOUT wiping existing events in the default window
    const farStart = Date.parse('2027-08-15T14:00:00Z')
    const farEnd = Date.parse('2027-09-15T14:00:00Z')
    mockGoogleList.mockImplementation(async (params: { calendarId: string }) => {
      if (params.calendarId === 'primary') {
        return {
          data: {
            summary: 'Primary',
            items: [
              {
                id: 'far-1',
                summary: 'Annual Summit',
                start: { dateTime: '2027-08-20T15:00:00Z' },
                end: { dateTime: '2027-08-20T16:00:00Z' }
              }
            ]
          }
        }
      }
      return { data: { summary: 'Team', items: [] } }
    })
    const rangeRes = await manager.syncRange(farStart, farEnd)
    expect(rangeRes.synced).toBe(1)
    expect(tmp.db.getCalendarEventById('acc-1|gcal|primary|far-1')).not.toBeNull()
    // Earlier event outside the navigated range is preserved!
    expect(tmp.db.getCalendarEventById('acc-1|gcal|primary|p-1')).not.toBeNull()
  })
})

describe('Step 1a: Implicit event extraction validation & addedEventId persistence', () => {
  let tmp: ReturnType<typeof createTempDb>

  beforeEach(() => {
    tmp = createTempDb()
  })

  afterEach(() => {
    tmp.cleanup()
  })

  it('rejects bogus past dates and rolled-over dates like Feb 30', () => {
    const refMs = Date.parse('2026-12-15T18:00:00Z')
    expect(
      normalizeExtractedEventDates({
        startIso: '2024-05-10T14:00:00Z',
        referenceDateMs: refMs,
        timezone: 'America/Chicago',
        emailText: 'Let us meet tomorrow at 2pm'
      })
    ).toBeNull()

    expect(
      normalizeExtractedEventDates({
        startIso: '2026-02-30T14:00:00Z',
        referenceDateMs: Date.parse('2026-02-20T12:00:00Z'),
        timezone: 'UTC',
        emailText: 'Meet at 2pm'
      })
    ).toBeNull()
  })

  it('detects and fixes mis-offset bare Z timestamps from local models while honoring explicit UTC', () => {
    const refMs = Date.parse('2026-12-15T18:00:00Z')

    // Local model slapped Z onto "2pm" in America/Chicago (UTC-6 in December)
    const fixed = normalizeExtractedEventDates({
      startIso: '2026-12-16T14:00:00Z',
      endIso: '2026-12-16T15:00:00Z',
      referenceDateMs: refMs,
      timezone: 'America/Chicago',
      emailText: 'Can we meet tomorrow at 2pm to review the deck?'
    })
    expect(fixed).toEqual({
      startIso: '2026-12-16T14:00:00-06:00',
      endIso: '2026-12-16T15:00:00-06:00'
    })

    // When email explicitly specifies UTC, keep Z untouched
    const explicitUtc = normalizeExtractedEventDates({
      startIso: '2026-12-16T14:00:00Z',
      referenceDateMs: refMs,
      timezone: 'America/Chicago',
      emailText: 'Deploy window is tomorrow at 14:00 UTC.'
    })
    expect(explicitUtc).toEqual({
      startIso: '2026-12-16T14:00:00Z',
      endIso: undefined
    })
  })

  it('persists addedEventId in thread_ai_meta so implicit events are never duplicated', async () => {
    const acc = makeAccount({ id: 'acc-local', provider: 'imap', isDemo: true })
    tmp.db.upsertAccount(acc)
    const meta: ThreadAIMeta = {
      threadId: 'acc-local|thread-42',
      classifiedMsgAt: START - 1000,
      bundle: 'action',
      urgency: 2,
      needsReply: false,
      replyConfidence: 0.2,
      autoDraftWorthy: false,
      aiReason: 'Scheduled dinner',
      hasImplicitEvent: true,
      implicitEvent: {
        title: 'Team Dinner',
        startIso: new Date(START).toISOString(),
        endIso: new Date(START + 7200_000).toISOString(),
        confidence: 0.92
      },
      phishingRisk: 0,
      modelLabel: 'local',
      updatedAt: Date.now()
    }
    tmp.db.upsertThreadAiMeta(meta)

    const manager = new CalendarManager(tmp.db, secretsWith({}))
    const first = await manager.createEventFromImplicit({
      accountId: acc.id,
      threadId: meta.threadId,
      event: meta.implicitEvent!
    })
    expect(first.ok).toBe(true)
    expect(first.id).toBeTruthy()

    // Persisted in thread_ai_meta
    expect(tmp.db.getThreadAiMeta(meta.threadId)?.implicitEvent?.addedEventId).toBe(first.id)

    // Calling again after thread switch / restart returns the same ID without creating a duplicate
    const second = await manager.createEventFromImplicit({
      accountId: acc.id,
      threadId: meta.threadId,
      event: meta.implicitEvent!
    })
    expect(second).toEqual({ ok: true, id: first.id })
    expect(tmp.db.listCalendarEvents(START - 3600_000, START + 10_000_000, [acc.id])).toHaveLength(1)

    // Re-upserting thread_ai_meta without addedEventId preserves the persisted addedEventId
    tmp.db.upsertThreadAiMeta({ ...meta, updatedAt: Date.now() + 1000 })
    expect(tmp.db.getThreadAiMeta(meta.threadId)?.implicitEvent?.addedEventId).toBe(first.id)
  })
})

describe('Step 1a: Security fix for spoofed METHOD:CANCEL invites', () => {
  let tmp: ReturnType<typeof createTempDb>

  beforeEach(() => {
    tmp = createTempDb()
  })

  afterEach(() => {
    tmp.cleanup()
  })

  it('refuses to link or remove a cancellation when sender is unverified or from.email does not match organizer', async () => {
    const acc = makeAccount({ id: 'acc-1', provider: 'imap' })
    tmp.db.upsertAccount(acc)
    tmp.db.upsertCalendarEvent({
      id: 'acc-1|local|primary|real-ev',
      accountId: acc.id,
      calendarId: 'primary',
      calendarName: 'Work',
      remoteId: 'meeting-uid-1@example.com',
      title: 'Product Review',
      location: 'Room A',
      meetingUrl: 'https://meet.example.com/abc-defg-hij',
      organizer: { name: 'Jordan Lee', email: 'organizer@example.com' },
      startAt: START,
      endAt: START + 3600_000,
      allDay: false,
      attendees: [],
      status: 'confirmed',
      source: 'local',
      readOnly: false
    })

    const manager = new CalendarManager(tmp.db, secretsWith({}))

    // Case 1: Attacker spoofs .ics ORGANIZER:organizer@example.com with verified attacker From address
    storeInviteMessage(
      tmp.db,
      makeInvite({
        method: 'CANCEL',
        status: 'CANCELLED',
        organizerEmail: 'organizer@example.com'
      }),
      { messageId: 'msg-1', fromEmail: 'attacker@evil.invalid', senderVerified: true }
    )
    const getInvite = (msgId: string) =>
      tmp.db.getThreadDetail('acc-1|thread-1')!.messages.find((m) => m.id === msgId)!.calendarInvite!
    const spoofed = getInvite('acc-1|msg-1')
    expect(spoofed.calendarEventId).toBeUndefined()
    const spoofedRes = await manager.removeCancelledInvite('acc-1|thread-1', 'acc-1|msg-1')
    expect(spoofedRes.ok).toBe(false)
    expect(tmp.db.getCalendarEventById('acc-1|local|primary|real-ev')).not.toBeNull()

    // Case 2: Unverified sender pretending to be organizer@example.com
    storeInviteMessage(
      tmp.db,
      makeInvite({
        method: 'CANCEL',
        status: 'CANCELLED',
        organizerEmail: 'organizer@example.com'
      }),
      { messageId: 'msg-2', fromEmail: 'organizer@example.com', senderVerified: false }
    )
    const unverified = getInvite('acc-1|msg-2')
    expect(unverified.calendarEventId).toBeUndefined()
    const unverifiedRes = await manager.removeCancelledInvite('acc-1|thread-1', 'acc-1|msg-2')
    expect(unverifiedRes.ok).toBe(false)
    expect(tmp.db.getCalendarEventById('acc-1|local|primary|real-ev')).not.toBeNull()

    // Case 3: Verified organizer, but calendarMismatch is true (mismatched meetingUrl) -> refuse removal
    storeInviteMessage(
      tmp.db,
      makeInvite({
        method: 'CANCEL',
        status: 'CANCELLED',
        organizerEmail: 'organizer@example.com',
        meetingUrl: 'https://phish.example.invalid/join'
      }),
      { messageId: 'msg-3', fromEmail: 'organizer@example.com', senderVerified: true }
    )
    const mismatched = getInvite('acc-1|msg-3')
    expect(mismatched.calendarMismatch).toBe(true)
    const mismatchRes = await manager.removeCancelledInvite('acc-1|thread-1', 'acc-1|msg-3')
    expect(mismatchRes.ok).toBe(false)
    expect(tmp.db.getCalendarEventById('acc-1|local|primary|real-ev')).not.toBeNull()

    // Case 4: Legitimate verified organizer cancellation with no mismatch -> linked & removed
    storeInviteMessage(
      tmp.db,
      makeInvite({
        method: 'CANCEL',
        status: 'CANCELLED',
        organizerEmail: 'organizer@example.com'
      }),
      { messageId: 'msg-4', fromEmail: 'organizer@example.com', senderVerified: true }
    )
    const legit = getInvite('acc-1|msg-4')
    expect(legit.calendarEventId).toBe('acc-1|local|primary|real-ev')
    expect(legit.calendarMismatch).toBeUndefined()
    const legitRes = await manager.removeCancelledInvite('acc-1|thread-1', 'acc-1|msg-4')
    expect(legitRes).toEqual({ ok: true })
    expect(tmp.db.getCalendarEventById('acc-1|local|primary|real-ev')).toBeNull()
  })
})
