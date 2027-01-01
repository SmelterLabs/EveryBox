import { afterEach, describe, expect, it, vi } from 'vitest'

const stored: Array<{ title: string; startAt: number; endAt: number }> = []
const db = vi.hoisted(() => ({ accounts: [] as unknown[] }))
vi.mock('../apps/mobile/src/db/mobileDatabase', () => ({
  upsertCalendarEvents: (rows: typeof stored) => void stored.push(...rows),
  updateCalendarEventFields: vi.fn(),
  pruneCalendarEvents: vi.fn(),
  listCalendarFeeds: () => [],
  listAccounts: () => db.accounts
}))
vi.mock('../apps/mobile/src/sync/oauthClients', () => ({ getValidOAuthAccessToken: async () => 'test-access-token' }))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({}))

const { createRemoteOrLocalEvent, syncAllCalendars, updateRemoteOrLocalEvent } = await import('../apps/mobile/src/sync/calendarSync')

const { meetingState } = await import('../apps/mobile/src/data/calendarLogic')
const { findTimeConflicts } = await import('../packages/shared/src/calendar-conflicts')

const systemZone = process.env.TZ
afterEach(() => {
  if (systemZone === undefined) delete process.env.TZ
  else process.env.TZ = systemZone
  vi.unstubAllGlobals()
  stored.length = 0
})

/** The start and end a service was sent for an all-day event. */
function capture(answer: unknown = { id: 'new' }) {
  const sent: Array<{ start: Record<string, string>; end: Record<string, string> }> = []
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
    if (init?.body) sent.push(JSON.parse(String(init.body)))
    return new Response(JSON.stringify(answer))
  })
  return sent
}
const account = (provider: string) => ({ id: 'a', provider, name: 'A', email: 'me@example.com', isEnabled: true }) as never
const midnight = (day: string) => new Date(`${day}T00:00:00`).getTime()

describe.each([
  ['ahead of UTC', 'Asia/Tokyo', '2030-05-14', '2030-05-15'],
  ['behind UTC', 'America/Los_Angeles', '2030-05-14', '2030-05-15'],
  ['on the day clocks go forward', 'Europe/Berlin', '2030-03-31', '2030-04-01'],
  ['on the day clocks go back', 'Europe/Berlin', '2030-10-27', '2030-10-28'],
  ['at the end of a year', 'Pacific/Auckland', '2030-12-31', '2031-01-01']
])('an all-day event %s', (_label, zone, day, next) => {
  it.each([
    ['gmail', 'google', (d: string) => ({ date: d })],
    ['microsoft', 'microsoft', (d: string) => ({ dateTime: `${d}T00:00:00`, timeZone: 'UTC' })]
  ])('is on its own day at %s, new or edited', async (provider, source, written) => {
    process.env.TZ = zone
    const sent = capture()
    const event = { title: 'Holiday', startAt: midnight(day), endAt: midnight(next), allDay: true, location: '', description: '' }
    await createRemoteOrLocalEvent({ ...event, account: account(provider) })
    // Some callers count a day as 24 hours, which ends before midnight when clocks go back
    await createRemoteOrLocalEvent({ ...event, endAt: event.startAt + 86_400_000, account: account(provider) })
    await updateRemoteOrLocalEvent(account(provider), { id: 'x', source, remoteId: 'x', calendarId: 'primary' } as never, event)
    expect(sent).toHaveLength(3)
    for (const s of sent) {
      expect(s.start).toMatchObject(written(day))
      expect(s.end).toMatchObject(written(next))
    }
  })

  it('is read back from Microsoft on the same day', async () => {
    process.env.TZ = zone
    capture({ value: [{ id: 'e', subject: 'Holiday', isAllDay: true, start: { dateTime: `${day}T00:00:00.0000000` }, end: { dateTime: `${next}T00:00:00.0000000` } }] })
    db.accounts = [account('microsoft')]
    expect((await syncAllCalendars()).errors).toEqual([])
    expect(stored).toMatchObject([{ title: 'Holiday', startAt: midnight(day), endAt: midnight(next) }])
  })
})

describe('a new event from the phone', () => {
  const lunch = { title: 'Lunch', startAt: Date.UTC(2030, 2, 6, 18), endAt: Date.UTC(2030, 2, 6, 19), allDay: false }

  it('repeats on the clock of the phone, and is left to the next sync to store', async () => {
    process.env.TZ = 'America/Chicago'
    const sent = capture() as unknown as Array<Record<string, unknown>>
    const weekly = { ...lunch, recurrence: 'FREQ=WEEKLY' }
    expect(await createRemoteOrLocalEvent({ ...weekly, account: account('gmail') })).toBeNull()
    expect(await createRemoteOrLocalEvent({ ...weekly, account: account('microsoft') })).toBeNull()
    expect(sent[0]).toMatchObject({ recurrence: ['RRULE:FREQ=WEEKLY'], start: { timeZone: 'America/Chicago' } })
    expect(sent[1]).toMatchObject({
      start: { dateTime: '2030-03-06T12:00:00', timeZone: 'America/Chicago' },
      recurrence: { pattern: { type: 'weekly', daysOfWeek: ['wednesday'], interval: 1 }, range: { type: 'noEnd', startDate: '2030-03-06' } }
    })
    expect(stored).toEqual([])
  })

  it.each(['gmail', 'microsoft'])('is not kept on the phone alone when %s refuses it', async (provider) => {
    vi.stubGlobal('fetch', async () => new Response('no', { status: 403 }))
    await expect(createRemoteOrLocalEvent({ ...lunch, account: account(provider) })).rejects.toThrow('did not save the event (error 403)')
    expect(stored).toEqual([])
  })
})

describe('what the person answered', () => {
  const event = (status: string, more: object = {}) =>
    ({ status: 'confirmed', accountEmail: 'Me@example.com', attendees: [{ email: 'me@example.com', status }], ...more }) as never

  it('is shown beside the meeting', () => {
    expect(meetingState(event('declined'))).toEqual({ label: 'Declined', off: true })
    expect(meetingState(event('tentative'))).toEqual({ label: 'Maybe', off: false })
    expect(meetingState(event('accepted'))).toBeNull()
    expect(meetingState(event('accepted', { status: 'cancelled' }))).toEqual({ label: 'Cancelled', off: true })
  })

  it('takes a declined meeting out of the clashes', () => {
    const at = { id: 'e', title: 'Review', startAt: 0, endAt: 10 }
    const of = (status: string) => ({ ...at, accountEmail: 'me@example.com', attendees: [{ email: 'me@example.com', status }] })
    expect(findTimeConflicts({ startAt: 5, endAt: 8 }, [of('declined')])).toEqual([])
    expect(findTimeConflicts({ startAt: 5, endAt: 8 }, [of('accepted')])).toHaveLength(1)
  })

  it('is read from Outlook, which keeps it beside the guest list', async () => {
    capture({
      value: [{
        id: 'e', subject: 'Review', responseStatus: { response: 'declined' },
        start: { dateTime: '2030-05-14T10:00:00' }, end: { dateTime: '2030-05-14T11:00:00' },
        attendees: [{ emailAddress: { address: 'me@example.com' }, status: { response: 'none' } }]
      }]
    })
    db.accounts = [account('microsoft')]
    await syncAllCalendars()
    expect(stored).toMatchObject([{ attendees: [{ email: 'me@example.com', status: 'declined' }], status: 'confirmed' }])
  })
})
