// @vitest-environment jsdom
import React, { act } from 'react'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, CalendarEvent, CalendarInvite, Message, ThreadDetail } from '../src/shared/types'

const com = vi.hoisted(() => ({
  respond: vi.fn(async (_entryId: string, _response: string) => ({ ok: true }) as { ok: boolean; error?: string }),
  remove: vi.fn(async (_entryId: string, _self?: string) => ({ ok: true }) as { ok: boolean; error?: string }),
  importCalendar: vi.fn(async () => ({ ok: true, imported: 0 })),
  sendItip: vi.fn(async () => ({ ok: true }) as { ok: boolean; error?: string }),
  findGoogle: vi.fn(),
  respondGoogle: vi.fn()
}))
vi.mock('../src/main/mail/outlook-com-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/mail/outlook-com-sync')>()),
  respondOutlookMeeting: com.respond,
  removeOutlookCancelledMeeting: com.remove
}))
vi.mock('../src/main/calendar/outlook-import', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/calendar/outlook-import')>()),
  importOutlookCalendar: com.importCalendar
}))
vi.mock('../src/main/calendar/caldav-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/calendar/caldav-sync')>()),
  sendItipReplyEmail: com.sendItip
}))
vi.mock('../src/main/calendar/google-calendar', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/calendar/google-calendar')>()),
  findGoogleEventByICalUid: com.findGoogle,
  respondGoogleCalendarEvent: com.respondGoogle
}))
vi.mock('../src/main/mail/gmail-oauth', () => ({ getAuthorizedGoogleClient: () => ({}) }))
vi.mock('../src/main/security/secrets', () => ({ GOOGLE_OAUTH_SECRET_KEY: 'google_oauth_client_secret' }))

const { GlassmailDB } = await import('../src/main/db/database')
const { CalendarManager } = await import('../src/main/calendar/calendar-manager')
const { findOwnAnswerInThread, getInviteCardActions, isRemovedFromMeeting } = await import(
  '../packages/shared/src/invite-actions'
)
const { ThreadReader } = await import('../src/renderer/src/components/ThreadReader')
const { useAppStore } = await import('../src/renderer/src/store/useAppStore')

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const START = Date.parse('2027-03-10T15:00:00Z')
const ME = 'me@example.invalid'
const ORGANIZER = 'host@example.invalid'

const account = (over: Partial<Account> = {}): Account => ({
  id: 'acc-1',
  provider: 'outlook-local',
  name: 'Me',
  email: ME,
  color: '#000000',
  signatureHtml: '',
  isEnabled: true,
  calendarEnabled: true,
  syncStatus: 'idle',
  ...over
})

const invite = (over: Partial<CalendarInvite> = {}): CalendarInvite => ({
  uid: 'meeting-uid-1',
  summary: 'Project review',
  startIso: new Date(START).toISOString(),
  endIso: new Date(START + 30 * 60_000).toISOString(),
  organizerEmail: ORGANIZER,
  organizerName: 'Host',
  attendees: [{ email: ME }, { email: 'teammate@example.invalid' }],
  method: 'REQUEST',
  status: 'NEEDS-ACTION',
  rawIcs: '',
  ...over
})

const message = (inv: CalendarInvite | undefined, over: Partial<Message> = {}): Message =>
  ({
    id: 'acc-1|msg-1',
    accountId: 'acc-1',
    threadId: 'acc-1|thread-1',
    remoteId: 'entry-1',
    from: { name: 'Host', email: ORGANIZER },
    to: [{ name: 'Me', email: ME }],
    cc: [],
    bcc: [],
    subject: 'Invitation: Project review',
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
    senderVerified: true,
    calendarInvite: inv,
    ...over
  }) as Message

const calendarEvent = (over: Partial<CalendarEvent> = {}): Omit<CalendarEvent, 'accountColor' | 'accountEmail'> => ({
  id: 'acc-1|cal|meeting',
  accountId: 'acc-1',
  calendarId: 'primary',
  calendarName: 'Me',
  remoteId: 'meeting-uid-1',
  title: 'Project review',
  organizer: { name: 'Host', email: ORGANIZER },
  startAt: START,
  endAt: START + 30 * 60_000,
  allDay: false,
  attendees: [{ email: ORGANIZER, organizer: true }, { email: ME }, { email: 'teammate@example.invalid' }],
  status: 'confirmed',
  source: 'google',
  readOnly: false,
  ...over
})

describe('answering an invite, per account type', () => {
  let dir: string
  let db: InstanceType<typeof GlassmailDB>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'everybox-rsvp-'))
    db = new GlassmailDB(dir)
    for (const fn of Object.values(com)) fn.mockClear()
  })
  afterEach(() => {
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const store = (acc: Account, inv: CalendarInvite) => {
    db.upsertAccount(acc)
    db.upsertMessageAndThread(message(inv), 'thread-1')
    return new CalendarManager(db, {} as never)
  }
  const shown = () => db.getThreadDetail('acc-1|thread-1')!.messages[0].calendarInvite!

  it('answers a Classic Outlook invite through Outlook and remembers the answer', async () => {
    const manager = store(account({ caldavUrl: '\\\\Mailbox\\Calendar' }), invite())
    expect(await manager.respondToInvite('acc-1|thread-1', 'acc-1|msg-1', 'tentative')).toMatchObject({ ok: true })
    expect(com.respond).toHaveBeenCalledWith('entry-1', 'tentative')
    expect(com.importCalendar).toHaveBeenCalledTimes(1)
    expect(com.sendItip).not.toHaveBeenCalled()
    expect(shown().status).toBe('TENTATIVE')
  })

  it('routes a Classic Outlook invite to Outlook even when it is matched to the imported calendar', async () => {
    const manager = store(account(), invite())
    db.upsertCalendarEvent(calendarEvent({ source: 'local', readOnly: true }))
    expect(shown().calendarEventId).toBe('acc-1|cal|meeting')
    expect((await manager.respondToInvite('acc-1|thread-1', 'acc-1|msg-1', 'declined')).ok).toBe(true)
    expect(com.respond).toHaveBeenCalledWith('entry-1', 'declined')
    // Declined meetings leave EveryBox's calendar too, even with no Outlook calendar re-import
    expect(db.getCalendarEventById('acc-1|cal|meeting')).toBeNull()
    expect(shown().status).toBe('DECLINED')
  })

  it('on Classic Outlook, only an update from the organizer can mark the user removed', () => {
    db.upsertAccount(account())
    db.upsertCalendarEvent(calendarEvent({ source: 'local', readOnly: true }))
    const dropped = invite({ attendees: [{ email: 'teammate@example.invalid' }] })
    db.upsertMessageAndThread(
      message(dropped, { id: 'acc-1|fwd', senderVerified: false, from: { name: 'Teammate', email: 'teammate@example.invalid' } }),
      'thread-1'
    )
    db.upsertMessageAndThread(message(dropped, { id: 'acc-1|org', senderVerified: undefined }), 'thread-1')
    const byId = (id: string) => db.getThreadDetail('acc-1|thread-1')!.messages.find((m) => m.id === id)!.calendarInvite!
    expect(byId('acc-1|fwd').removedFromMeeting).toBeUndefined()
    expect(byId('acc-1|org')).toMatchObject({ removedFromMeeting: true, status: 'CANCELLED' })
  })

  it('reports an Outlook failure and leaves the stored answer alone', async () => {
    com.respond.mockResolvedValueOnce({ ok: false, error: 'This invite is no longer in Outlook.' })
    const manager = store(account(), invite())
    expect(await manager.respondToInvite('acc-1|thread-1', 'acc-1|msg-1', 'accepted')).toEqual({
      ok: false,
      error: 'This invite is no longer in Outlook.'
    })
    expect(shown().status).toBe('NEEDS-ACTION')
  })

  it('sends an IMAP answer as an iCalendar reply to the organizer', async () => {
    const manager = store(account({ provider: 'imap' }), invite())
    expect((await manager.respondToInvite('acc-1|thread-1', 'acc-1|msg-1', 'accepted')).ok).toBe(true)
    expect(com.sendItip).toHaveBeenCalledTimes(1)
    expect(com.respond).not.toHaveBeenCalled()
    expect(shown().status).toBe('ACCEPTED')
  })

  it('still tells the organizer when the invite was added to the calendar first', async () => {
    const manager = store(account({ provider: 'imap' }), invite())
    expect((await manager.addInvite('acc-1|thread-1', 'acc-1|msg-1')).ok).toBe(true)
    expect((await manager.respondToInvite('acc-1|thread-1', 'acc-1|msg-1', 'accepted')).ok).toBe(true)
    expect(com.sendItip).toHaveBeenCalledTimes(1)
    const reply = (com.sendItip.mock.calls[0] as unknown[])[2] as { toEmail: string; icsContent: string }
    expect(reply.toEmail).toBe(ORGANIZER)
    expect(reply.icsContent).toContain('UID:meeting-uid-1')
    expect(shown().status).toBe('ACCEPTED')
  })

  it('answers a Gmail invite on the matching Google Calendar event', async () => {
    com.findGoogle.mockResolvedValueOnce(calendarEvent({ id: 'acc-1|gcal|primary|ev' }))
    com.respondGoogle.mockResolvedValueOnce({ ok: true, eventId: 'acc-1|gcal|primary|ev' })
    const manager = store(account({ provider: 'gmail' }), invite())
    expect((await manager.respondToInvite('acc-1|thread-1', 'acc-1|msg-1', 'declined')).ok).toBe(true)
    expect(com.respondGoogle).toHaveBeenCalledTimes(1)
    expect(com.respond).not.toHaveBeenCalled()
  })

  it('refuses a cancelled meeting and a meeting the user organized', async () => {
    db.upsertAccount(account())
    const cases: Array<[string, CalendarInvite]> = [
      ['cancelled', invite({ method: 'CANCEL', status: 'CANCELLED' })],
      ['mine', invite({ organizerEmail: ME })]
    ]
    for (const [id, inv] of cases) db.upsertMessageAndThread(message(inv, { id: `acc-1|${id}` }), 'thread-1')
    const manager = new CalendarManager(db, {} as never)
    expect((await manager.respondToInvite('acc-1|thread-1', 'acc-1|cancelled', 'accepted')).ok).toBe(false)
    expect((await manager.respondToInvite('acc-1|thread-1', 'acc-1|mine', 'accepted')).ok).toBe(false)
    expect(com.respond).not.toHaveBeenCalled()
  })

  it('refuses an account type that cannot answer invites', async () => {
    const manager = store(account({ provider: 'companion' }), invite())
    expect(await manager.respondToInvite('acc-1|thread-1', 'acc-1|msg-1', 'accepted')).toEqual({
      ok: false,
      error: 'RSVP is not supported for this account type.'
    })
  })

  it("shows the calendar's record of the user's answer instead of a plain match", () => {
    store(account({ provider: 'gmail' }), invite())
    db.upsertCalendarEvent(
      calendarEvent({ attendees: [{ email: ORGANIZER, organizer: true }, { email: ME, status: 'declined' }] })
    )
    expect(shown().status).toBe('DECLINED')
  })

  it('treats an update that no longer lists the user as a cancellation and removes it from both calendars', async () => {
    const manager = store(account({ provider: 'imap' }), invite({ attendees: [{ email: 'teammate@example.invalid' }] }))
    const eventId = (
      await manager.createEvent({ accountId: 'acc-1', title: 'Project review', startAt: START, endAt: START + 30 * 60_000, allDay: false })
    ).id!
    const ev = db.getCalendarEventById(eventId)!
    db.upsertCalendarEvent({
      ...ev,
      remoteId: 'meeting-uid-1',
      organizer: { email: ORGANIZER },
      attendees: [{ email: ME }, { email: 'teammate@example.invalid' }]
    })
    expect(shown()).toMatchObject({ status: 'CANCELLED', removedFromMeeting: true, calendarEventId: eventId })

    expect(await manager.removeCancelledInvite('acc-1|thread-1', 'acc-1|msg-1')).toEqual({ ok: true })
    expect(db.getCalendarEventById(eventId)).toBeNull()
    expect(shown()).toMatchObject({ status: 'CANCELLED', removedFromCalendar: true })
  })

  it('does not call a group invite a removal when the calendar never listed the user', () => {
    store(account({ provider: 'gmail' }), invite({ attendees: [{ email: 'team@example.invalid' }] }))
    db.upsertCalendarEvent(calendarEvent({ attendees: [{ email: 'team@example.invalid' }] }))
    expect(shown().removedFromMeeting).toBeUndefined()
    expect(shown().status).toBe('NEEDS-ACTION')
  })

  it('never reaches Outlook from a demo account', async () => {
    db.upsertAccount(account({ isDemo: true }))
    db.upsertMessageAndThread(message(invite()), 'thread-1')
    db.upsertMessageAndThread(message(invite({ method: 'CANCEL', status: 'CANCELLED' }), { id: 'acc-1|msg-2' }), 'thread-1')
    const manager = new CalendarManager(db, {} as never)
    expect((await manager.respondToInvite('acc-1|thread-1', 'acc-1|msg-1', 'accepted')).ok).toBe(true)
    expect(await manager.removeCancelledInvite('acc-1|thread-1', 'acc-1|msg-2')).toEqual({ ok: true })
    expect(com.respond).not.toHaveBeenCalled()
    expect(com.remove).not.toHaveBeenCalled()
  })

  it('removes a Classic Outlook cancellation from Outlook and from EveryBox', async () => {
    const manager = store(account(), invite({ method: 'CANCEL', status: 'CANCELLED' }))
    db.upsertCalendarEvent(calendarEvent({ source: 'local', readOnly: true }))
    expect(await manager.removeCancelledInvite('acc-1|thread-1', 'acc-1|msg-1')).toEqual({ ok: true })
    expect(com.remove).toHaveBeenCalledWith('entry-1', ME)
    expect(shown().removedFromCalendar).toBe(true)
  })
})

describe('cancellation and removed-attendee detection', () => {
  const ev = { organizer: { email: ORGANIZER }, attendees: [{ email: ME }] }

  it('flags a request that drops the user only when their calendar copy still lists them', () => {
    expect(isRemovedFromMeeting(invite({ attendees: [{ email: 'x@example.invalid' }] }), ev, ME)).toBe(true)
    expect(isRemovedFromMeeting(invite(), ev, ME)).toBe(false)
    expect(isRemovedFromMeeting(invite({ attendees: [{ email: 'x@example.invalid' }] }), { ...ev, attendees: [] }, ME)).toBe(false)
    expect(isRemovedFromMeeting(invite({ attendees: [] }), ev, ME)).toBe(false)
    expect(isRemovedFromMeeting(invite({ attendees: [{ email: 'x@example.invalid' }], method: 'REPLY' }), ev, ME)).toBe(false)
    expect(isRemovedFromMeeting(invite({ attendees: [{ email: 'x@example.invalid' }], organizerEmail: ME }), ev, ME)).toBe(false)
  })

  it("finds the user's own later answer in the conversation", () => {
    const base = { from: { name: 'Me', email: ME }, isSent: true, calendarInvite: undefined }
    expect(
      findOwnAnswerInThread([{ ...base, date: 10, subject: 'Declined: Project review' }], invite(), 5, ME)
    ).toBe('DECLINED')
    expect(
      findOwnAnswerInThread(
        [
          { ...base, date: 10, subject: 'Accepted: Project review' },
          { ...base, date: 20, subject: 'Tentatively accepted: Project review' }
        ],
        invite(),
        5,
        ME
      )
    ).toBe('TENTATIVE')
    // Someone else's answer, or one older than the invite, does not count
    expect(
      findOwnAnswerInThread(
        [
          { ...base, isSent: false, from: { name: 'T', email: 'teammate@example.invalid' }, date: 10, subject: 'Accepted: Project review' },
          { ...base, date: 1, subject: 'Accepted: Project review' }
        ],
        invite(),
        5,
        ME
      )
    ).toBeUndefined()
  })

  it('decides the card actions per account type and state', () => {
    const acts = (inv: CalendarInvite, acc: Partial<Account> = {}, extra = {}) =>
      getInviteCardActions({ invite: inv, account: account(acc), ...extra })
    for (const provider of ['outlook-local', 'gmail', 'imap', 'microsoft'] as const) {
      expect(acts(invite(), { provider }).canRsvp).toBe(true)
    }
    expect(acts(invite(), { provider: 'companion' }).canRsvp).toBe(false)
    expect(acts(invite({ organizerEmail: ME })).canRsvp).toBe(false)
    expect(acts(invite({ method: 'REPLY' })).canRsvp).toBe(false)
    expect(acts(invite({ calendarMismatch: true })).canRsvp).toBe(false)

    const cancelled = acts(invite({ method: 'CANCEL', status: 'CANCELLED' }))
    expect(cancelled).toMatchObject({ canRsvp: false, canRemove: true, cancelled: true })
    expect(acts(invite({ method: 'CANCEL', status: 'CANCELLED' }), { provider: 'gmail' }).canRemove).toBe(false)
    expect(acts(invite({ status: 'CANCELLED', calendarEventId: 'e1' }), { provider: 'gmail' }).canRemove).toBe(true)
    expect(acts(invite({ removedFromMeeting: true, calendarEventId: 'e1' }), { provider: 'imap' }).canRemove).toBe(true)
    expect(acts(invite({ status: 'CANCELLED', removedFromCalendar: true })).canRemove).toBe(false)

    const answered = acts(invite({ calendarEventId: 'e1', status: 'ACCEPTED' }))
    expect(answered).toMatchObject({ answer: 'ACCEPTED', showOnCalendar: false, canRsvp: true })
    expect(acts(invite({ calendarEventId: 'e1' })).showOnCalendar).toBe(true)
    expect(acts(invite(), {}, { threadAnswer: 'DECLINED' }).answer).toBe('DECLINED')
  })
})

describe('invite card buttons', () => {
  let container: HTMLDivElement
  let root: Root
  const initial = useAppStore.getState()

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    Element.prototype.scrollIntoView = vi.fn()
  })
  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    useAppStore.setState(initial, true)
  })

  const render = async (acc: Account, inv: CalendarInvite, extra: Partial<Record<string, unknown>> = {}) => {
    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      listCalendarEvents: vi.fn().mockResolvedValue([]),
      openExternal: vi.fn().mockResolvedValue({ ok: true }),
      copyText: vi.fn().mockResolvedValue({ ok: true }),
      moveThreads: vi.fn().mockResolvedValue({ ok: true }),
      ...extra
    }
    const msg = message(inv, { id: 'msg-1', threadId: 'thread-1', accountId: acc.id })
    const thread: ThreadDetail = {
      id: 'thread-1',
      accountId: acc.id,
      accountColor: '#3b82f6',
      accountEmail: acc.email,
      subject: msg.subject,
      snippet: msg.snippet,
      participants: [msg.from],
      lastMessageAt: msg.date,
      messageCount: 1,
      isRead: true,
      isStarred: false,
      hasAttachments: false,
      category: 'people',
      folderRole: 'inbox',
      labels: ['Inbox'],
      trackersBlocked: 0,
      latestFrom: msg.from,
      messages: [msg]
    }
    useAppStore.setState({
      accounts: [acc],
      selectedThreadId: thread.id,
      selectedThread: thread,
      preDrafts: [],
      threadAiMeta: {},
      voiceProfiles: [],
      selectThread: vi.fn().mockResolvedValue(undefined),
      refreshTodayEvents: vi.fn().mockResolvedValue(undefined),
      showToast: vi.fn()
    })
    await act(async () => {
      root.render(React.createElement(ThreadReader))
      await Promise.resolve()
    })
    return Array.from(container.querySelectorAll('button')).map((b) => b.textContent?.trim())
  }

  it('offers Accept / Maybe / Decline on a Classic Outlook invite and sends the answer', async () => {
    const respondToInvite = vi.fn().mockResolvedValue({ ok: true })
    const labels = await render(account(), invite(), { respondToInvite })
    expect(labels).toEqual(expect.arrayContaining(['Accept', 'Maybe', 'Decline']))
    const accept = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Accept')!
    await act(async () => {
      accept.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(respondToInvite).toHaveBeenCalledWith('thread-1', 'msg-1', 'accepted')
    expect(useAppStore.getState().showToast).toHaveBeenCalledWith('Accepted invite', undefined, 3000)
  })

  it('shows the existing answer instead of "On your calendar" and keeps the buttons to change it', async () => {
    const labels = await render(account(), invite({ status: 'DECLINED', calendarEventId: 'e1' }))
    expect(container.textContent).not.toContain('On your calendar')
    expect(container.textContent).toContain('Declined')
    const decline = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Decline')!
    expect(decline.getAttribute('aria-pressed')).toBe('true')
    expect(labels).toContain('Accept')
  })

  it('shows the meeting description once when the email body already carries it', async () => {
    const description = 'Join the online meeting\nMeeting ID: 123 456 789'
    await render(account(), invite({ description }))
    // The message body here is "Invitation", so the card shows the description
    expect(container.textContent).toContain('Meeting ID: 123 456 789')
    act(() => root.unmount())
    root = createRoot(container)
    const thread = useAppStore.getState().selectedThread!
    useAppStore.setState({
      selectedThread: { ...thread, messages: [{ ...thread.messages[0], bodyText: `Hello\n\n${description}` }] }
    })
    await act(async () => {
      root.render(React.createElement(ThreadReader))
      await Promise.resolve()
    })
    const preview = Array.from(container.querySelectorAll('div.max-h-28')).find((d) => d.textContent?.includes('Meeting ID'))
    expect(preview).toBeUndefined()
  })

  it('never offers RSVP to the organizer', async () => {
    const labels = await render(account(), invite({ organizerEmail: ME }))
    expect(labels).not.toContain('Accept')
    expect(labels).not.toContain('Decline')
  })

  it('offers Remove from calendar on a cancellation and says so once removed', async () => {
    const removeCancelledInvite = vi.fn().mockResolvedValue({ ok: true })
    const labels = await render(account(), invite({ method: 'CANCEL', status: 'CANCELLED' }), { removeCancelledInvite })
    expect(labels).not.toContain('Accept')
    expect(labels).toContain('Remove from calendar')
    const remove = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Remove from calendar')!
    await act(async () => {
      remove.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(removeCancelledInvite).toHaveBeenCalledWith('thread-1', 'msg-1')
    expect(container.textContent).toContain('Removed from your calendar')
  })

  it('names a removed attendee and offers to remove the meeting', async () => {
    const labels = await render(account({ provider: 'imap' }), invite({ removedFromMeeting: true, calendarEventId: 'e1', status: 'CANCELLED' }))
    expect(container.textContent).toContain('You were removed from this meeting')
    expect(labels).toContain('Remove from calendar')
  })
})
