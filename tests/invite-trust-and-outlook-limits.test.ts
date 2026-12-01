import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, CalendarInvite, Message } from '../src/shared/types'

const insert = vi.fn(async (_params: unknown) => ({ data: { id: 'created-1', htmlLink: 'https://calendar.example.com/e' } }))
vi.mock('googleapis', () => ({ google: { calendar: () => ({ events: { insert } }) } }))
vi.mock('../src/main/mail/gmail-oauth', () => ({ getAuthorizedGoogleClient: () => ({}) }))
vi.mock('../src/main/security/secrets', () => ({ getGoogleOAuthClientSecret: () => 'client-secret' }))

const { GlassmailDB } = await import('../src/main/db/database')
const { CalendarManager } = await import('../src/main/calendar/calendar-manager')

let dir: string
let db: InstanceType<typeof GlassmailDB>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-invites-'))
  db = new GlassmailDB(dir)
  insert.mockClear()
})

afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})

const START = Date.parse('2026-12-07T16:00:00Z')

const account = (over: Partial<Account> = {}): Account => ({
  id: 'acc-1',
  provider: 'gmail',
  name: 'Me',
  email: 'me@example.com',
  color: '#000000',
  signatureHtml: '',
  isEnabled: true,
  calendarEnabled: true,
  syncStatus: 'idle',
  ...over
})

const invite = (over: Partial<CalendarInvite> = {}): CalendarInvite => ({
  uid: 'invite-uid@example.invalid',
  summary: 'Weekly sync',
  description: 'Agenda',
  location: 'Room 1',
  meetingUrl: 'https://meet.example.com/abc-defg-hij',
  startIso: new Date(START).toISOString(),
  endIso: new Date(START + 30 * 60_000).toISOString(),
  organizerEmail: 'boss@example.com',
  organizerName: 'Boss',
  attendees: [
    { email: 'colleague1@example.invalid' },
    { email: 'colleague2@example.invalid' }
  ],
  rawIcs: '',
  ...over
})

const storeInviteMessage = (inv: CalendarInvite, fromEmail = 'boss@example.com'): Message => {
  const msg = {
    id: 'acc-1|msg-1',
    accountId: 'acc-1',
    threadId: 'acc-1|thread-1',
    remoteId: 'msg-1',
    from: { name: 'Sender', email: fromEmail },
    to: [{ name: 'Me', email: 'me@example.com' }],
    cc: [],
    bcc: [],
    subject: 'Invitation: Weekly sync',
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
    calendarInvite: inv
  } as Message
  db.upsertMessageAndThread(msg, 'thread-1')
  return msg
}

const storeCalendarEvent = (over: { remoteId?: string; organizerEmail?: string; meetingUrl?: string } = {}) =>
  db.upsertCalendarEvent({
    id: 'acc-1|gcal|primary|real-event',
    accountId: 'acc-1',
    calendarId: 'primary',
    calendarName: 'Me',
    remoteId: over.remoteId ?? 'real-event',
    title: 'Weekly sync',
    description: 'Real agenda',
    location: 'Real room',
    meetingUrl: over.meetingUrl ?? 'https://meet.example.com/abc-defg-hij',
    organizer: { name: 'Real Boss', email: over.organizerEmail ?? 'boss@example.com' },
    startAt: START,
    endAt: START + 30 * 60_000,
    allDay: false,
    attendees: [],
    status: 'confirmed',
    source: 'google',
    readOnly: false
  })

const shownInvite = () => db.getThreadDetail('acc-1|thread-1')!.messages[0].calendarInvite!

describe('adding a received invite to the calendar', () => {
  it('creates the Google event with no guests and no notifications', async () => {
    db.upsertAccount(account())
    storeInviteMessage(invite())
    const manager = new CalendarManager(db, {} as never)

    const res = await manager.addInvite('acc-1|thread-1', 'acc-1|msg-1')

    expect(res.ok).toBe(true)
    expect(insert).toHaveBeenCalledTimes(1)
    const params = insert.mock.calls[0][0] as { sendUpdates?: string; requestBody: { attendees: unknown[]; summary: string } }
    expect(params.sendUpdates).toBe('none')
    expect(params.requestBody.attendees).toEqual([])
    expect(params.requestBody.summary).toBe('Weekly sync')
    const stored = db.getCalendarEventById(res.id!)!
    expect(stored.attendees).toEqual([])
  })

  it('does nothing for a message that has no invite', async () => {
    db.upsertAccount(account())
    storeInviteMessage(undefined as unknown as CalendarInvite)
    const res = await new CalendarManager(db, {} as never).addInvite('acc-1|thread-1', 'acc-1|msg-1')
    expect(res.ok).toBe(false)
    expect(insert).not.toHaveBeenCalled()
  })

  it('still sends the guests the person typed in the event editor, without Google emailing them', async () => {
    db.upsertAccount(account())
    const res = await new CalendarManager(db, {} as never).createEvent({
      accountId: 'acc-1',
      title: 'Planning',
      startAt: START,
      endAt: START + 3_600_000,
      allDay: false,
      attendees: ['guest@example.invalid']
    })
    expect(res.ok).toBe(true)
    const params = insert.mock.calls[0][0] as { sendUpdates?: string; requestBody: { attendees: unknown[] } }
    expect(params.requestBody.attendees).toEqual([{ email: 'guest@example.invalid' }])
    expect(params.sendUpdates).toBe('none')
  })
})

describe('invite card matched to a calendar event', () => {
  it("shows the calendar's link, location and organizer when the event matches by id", () => {
    db.upsertAccount(account())
    storeCalendarEvent({ remoteId: 'invite-uid@example.invalid' })
    storeInviteMessage(invite({ location: 'Somewhere else' }))
    const inv = shownInvite()
    expect(inv.calendarEventId).toBe('acc-1|gcal|primary|real-event')
    expect(inv.calendarMismatch).toBeUndefined()
    expect(inv.meetingUrl).toBe('https://meet.example.com/abc-defg-hij')
    expect(inv.location).toBe('Real room')
    expect(inv.organizerName).toBe('Real Boss')
  })

  it("never shows the email's own link and flags it when it differs from the calendar's", () => {
    db.upsertAccount(account())
    storeCalendarEvent({ remoteId: 'invite-uid@example.invalid' })
    storeInviteMessage(invite({ meetingUrl: 'https://login.example.invalid/join', organizerEmail: 'boss@example.com' }))
    const inv = shownInvite()
    expect(inv.meetingUrl).toBe('https://meet.example.com/abc-defg-hij')
    expect(inv.calendarEventId).toBeTruthy()
    expect(inv.calendarMismatch).toBe(true)
  })

  it('flags an invite whose organizer differs from the calendar event organizer', () => {
    db.upsertAccount(account())
    storeCalendarEvent({ remoteId: 'invite-uid@example.invalid' })
    storeInviteMessage(invite({ organizerEmail: 'someone@example.invalid', organizerName: 'Someone' }), 'someone@example.invalid')
    const inv = shownInvite()
    expect(inv.calendarMismatch).toBe(true)
    expect(inv.organizerEmail).toBe('boss@example.com')
    expect(inv.organizerName).toBe('Real Boss')
  })

  it('does not match on title and time alone when neither the sender nor the organizer is the event organizer', () => {
    db.upsertAccount(account())
    storeCalendarEvent()
    storeInviteMessage(
      invite({ uid: 'other-uid@example.invalid', organizerEmail: 'outsider@example.invalid', meetingUrl: 'https://login.example.invalid/join' }),
      'outsider@example.invalid'
    )
    const inv = shownInvite()
    expect(inv.calendarEventId).toBeUndefined()
    expect(inv.meetingUrl).toBe('https://login.example.invalid/join')
  })

  it('matches on title and time when the sender is the event organizer', () => {
    db.upsertAccount(account())
    storeCalendarEvent()
    storeInviteMessage(invite({ uid: 'other-uid@example.invalid', organizerEmail: undefined }), 'Boss@Example.com')
    const inv = shownInvite()
    expect(inv.calendarEventId).toBe('acc-1|gcal|primary|real-event')
    expect(inv.calendarMismatch).toBeUndefined()
  })
})
