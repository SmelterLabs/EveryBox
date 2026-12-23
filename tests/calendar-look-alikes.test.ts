// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventDetailContent } from '../src/renderer/src/components/calendar/EventDetailContent'
import { extractMeetingUrl, mergeDuplicateEvents, type RichCalendarEvent } from '../src/renderer/src/components/calendar/eventUtils'
import { extractEventDraftFromSelection } from '../src/renderer/src/components/calendar/selectionEventParser'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const START = Date.UTC(2026, 11, 15, 10)
const HOUR = 3_600_000
const BOB = { name: 'Bob', email: 'bob@corp.example' }
let count = 0
const event = (more: Partial<RichCalendarEvent> = {}): RichCalendarEvent => {
  count += 1
  return {
    id: `ev-${count}`, accountId: 'work', accountColor: '#3b82f6', accountEmail: 'me@work.example', calendarId: 'primary',
    calendarName: 'Work', remoteId: 'weekly', title: 'Weekly Sync', startAt: START, endAt: START + HOUR, allDay: false,
    attendees: [], status: 'confirmed', source: 'google', readOnly: false, organizer: BOB, ...more
  }
}
const priority = new Map([['work', 0], ['home', 1]])
const merge = (...list: RichCalendarEvent[]) => mergeDuplicateEvents(list, priority)
const home = { accountId: 'home', accountEmail: 'me@home.example' }

describe('two events are shown as one only when they are the same meeting', () => {
  const lookalike = {
    remoteId: 'other', organizer: { name: 'Bob', email: 'bob@else.example' }, startAt: START - 60_000,
    meetingUrl: 'https://join.else.example/x', description: 'Join here', attendees: [{ email: 'a@else.example' }, { email: 'b@else.example' }]
  }
  it.each([
    ['from a stranger in the same account', lookalike],
    ['from a stranger in another account', { ...lookalike, ...home }],
    ['that borrows the organizer', { ...lookalike, organizer: BOB }],
    ['that borrows the organizer, in another account', { ...lookalike, organizer: BOB, ...home }]
  ])('not a look-alike %s', (_label, more) => {
    for (const merged of [merge(event(more), event()), merge(event(), event(more))]) {
      expect(merged).toHaveLength(2)
      const real = merged.find((m) => m.primary.remoteId === 'weekly')!
      expect(extractMeetingUrl(real.primary)).toBeUndefined()
      expect(real.primary.attendees).toEqual([])
      expect(real.occurrences).toHaveLength(1)
    }
  })

  it('merges the copies of one meeting in several accounts, and fills in what one of them lacks', () => {
    const [merged, ...rest] = merge(event(), event({ ...home, meetingUrl: 'https://meet.example/x' }))
    expect(rest).toEqual([])
    expect(merged.occurrences).toHaveLength(2)
    expect(merged.primary).toMatchObject({ accountId: 'work', meetingUrl: 'https://meet.example/x' })
  })

  it('merges copies kept by different calendar services, whose ids differ', () => {
    expect(merge(event(), event({ ...home, source: 'caldav', remoteId: 'weekly@corp.example' }))).toHaveLength(1)
  })

  // One meeting id as each service writes it: Outlook's own, and Google's inside Outlook's wrapping
  const EXCHANGE = '040000008200E00074C5B7101A82E00800000000'
  const REST = `D0C6B1F2A3B4DA01${'0'.repeat(16)}100000005A6B7C8D9EAFB0C1D2E3F405162738`
  const ofDate = EXCHANGE.slice(0, 32) + '07EA0C0F' + REST
  const base32hex = (text: string): string => {
    const bits = Array.from(text, (c) => c.charCodeAt(0).toString(2).padStart(8, '0')).join('')
    return (bits.match(/.{1,5}/g) ?? []).map((b) => parseInt(b.padEnd(5, '0'), 2).toString(32)).join('')
  }
  const hex = (text: string): string => Array.from(text, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('').toUpperCase()
  const outlook = (more: Partial<RichCalendarEvent>) => event({ ...home, source: 'local', calendarId: 'outlook:\\\\Me\\Calendar', readOnly: true, ...more })

  it('merges a meeting added from mail with the copy another calendar holds', () => {
    const added = { ...home, source: 'local' as const, remoteId: 'weekly@corp.example' }
    expect(merge(event(added), event())).toHaveLength(1)
    expect(merge(event(added), outlook({ remoteId: ofDate }))).toHaveLength(1)
    expect(merge(event(added), event({ ...added, remoteId: 'another@corp.example' }))).toHaveLength(2)
    expect(merge(outlook({ remoteId: 'a' }), outlook({ remoteId: 'b' }))).toHaveLength(2)
  })

  it.each([
    ['only a name', { name: 'Bob', email: '' }],
    ['another address of the same domain', { name: 'Bob', email: 'robert.stone@corp.example' }]
  ])('knows a meeting by its id when one copy has %s for its organizer', (_label, organizer) => {
    const fromExchange = { remoteId: `_${base32hex(EXCHANGE + REST)}_20261215T100000Z` }
    const inOutlook = { organizer, remoteId: ofDate }
    expect(merge(event(fromExchange), outlook(inOutlook))).toHaveLength(1)
    expect(merge(outlook(inOutlook), event({ source: 'caldav', remoteId: EXCHANGE + REST }))).toHaveLength(1)
    const wrapped = `${EXCHANGE}${'0'.repeat(32)}2A000000${hex('vCal-Uid')}01000000${hex('weekly@google.com')}00`
    expect(merge(event({ remoteId: 'weekly_20261215T100000Z' }), outlook({ organizer, remoteId: wrapped }))).toHaveLength(1)
    expect(merge(event({ remoteId: 'else' }), outlook({ organizer, remoteId: wrapped }))).toHaveLength(2)
    // Neither the right id nor the right name is enough from a stranger
    expect(merge(event(fromExchange), outlook({ ...inOutlook, organizer: { name: 'Bob', email: 'bob@else.example' } }))).toHaveLength(2)
    expect(merge(event(), outlook({ organizer, remoteId: 'x' }))).toHaveLength(2)
  })

  it('merges time the person blocked in each of their own calendars', () => {
    const mine = event({ remoteId: 'a', organizer: { email: 'ME@work.example' } })
    expect(merge(mine, event({ ...home, remoteId: 'b', organizer: { email: 'me@home.example' } }))).toHaveLength(1)
    expect(merge(mine, event({ ...home, remoteId: 'c', organizer: undefined }))).toHaveLength(1)
    const shared = 'abc@group.calendar.google.com'
    expect(merge(mine, event({ ...home, remoteId: 'd', calendarId: shared, organizer: { email: shared } }))).toHaveLength(1)
  })

  it('takes nothing from a subscribed feed, which anyone may write', () => {
    const feed = event({ ...lookalike, organizer: undefined, source: 'ics', readOnly: true })
    const [merged, ...rest] = merge(feed, event({ ...home, organizer: undefined }))
    expect(rest).toEqual([])
    expect(merged.primary).toMatchObject({ accountId: 'home', attendees: [] })
    expect(merged.primary.meetingUrl).toBeUndefined()
    expect(merged.primary.description).toBeUndefined()
    expect(merged.occurrences).toHaveLength(2)
  })
})

describe('links in an event', () => {
  let container: HTMLDivElement
  let root: Root
  const open = vi.fn()
  beforeEach(() => {
    open.mockClear()
    container = document.createElement('div')
    root = createRoot(container)
  })
  afterEach(async () => act(async () => root.unmount()))
  async function show(more: Partial<RichCalendarEvent>): Promise<HTMLButtonElement[]> {
    const item = merge(event(more))[0]
    await act(async () => root.render(React.createElement(EventDetailContent, { item, variant: 'pane', onCopy: vi.fn(), onOpenExternal: open })))
    return Array.from(container.querySelectorAll('button'))
  }
  const deceptive = 'https://drive.google.com@else.example/agenda'

  it('do not open when they pretend to go somewhere else', async () => {
    const buttons = await show({
      description: `<a href="${deceptive}">Agenda</a> or ${deceptive} or <a href="https://fine.example/a">Notes</a>`,
      location: deceptive,
      attachments: [{ title: 'Agenda.pdf', fileUrl: deceptive }, { title: 'Notes.pdf', fileUrl: 'https://fine.example/n' }],
      htmlLink: deceptive
    })
    for (const b of buttons) await act(async () => b.click())
    expect(open.mock.calls.flat()).toEqual(['https://fine.example/a', 'https://fine.example/n'])
    expect(container.textContent).toContain('Agenda.pdf')
    expect(container.querySelector('[title*="Deceptive link"]')?.getAttribute('title')).toContain('else.example')
    expect(buttons.find((b) => b.textContent === 'Notes')?.title).toBe('Opens fine.example')
    expect(extractMeetingUrl(event({ meetingUrl: deceptive }))).toBeUndefined()
  })

  it('name the calendar service only when they go there', async () => {
    const link = async (more: Partial<RichCalendarEvent>) =>
      (await show(more)).map((b) => b.textContent?.trim()).filter((label) => /provider|else/.test(label || ''))
    expect(await link({ htmlLink: 'https://www.google.com/calendar/event?eid=x' })).toEqual(['Open in provider'])
    expect(await link({ htmlLink: 'https://login.else.example/', source: 'caldav' })).toEqual(['Open login.else.example'])
    expect(await link({ htmlLink: 'https://login.else.example/' })).toEqual(['Open login.else.example'])
  })
})

describe('an event made from selected text', () => {
  const now = Date.UTC(2026, 11, 1, 12)
  it.each([
    ['a digit and spaces', `1${'\u00a0'.repeat(200_000)}x`],
    ['a link and dots', `https://zoom.us/j/${'.'.repeat(200_000)}a`],
    ['many digits and spaces', `1${' '.repeat(400)}`.repeat(400)],
    ['many months', 'may '.repeat(60_000)]
  ])('is quick with %s', (_label, text) => {
    const started = performance.now()
    extractEventDraftFromSelection(text, now, now)
    expect(performance.now() - started).toBeLessThan(500)
  })

  it('still reads dates, times and links', () => {
    expect(extractEventDraftFromSelection('Dec 15, 2026 \u00a0 2:30  PM   -  3:45 pm\nhttps://zoom.us/j/123?pwd=a.).', now, now)).toMatchObject({
      dateStr: '2026-12-15', startTime: '14:30', endTime: '15:45', location: 'https://zoom.us/j/123?pwd=a'
    })
    expect(extractEventDraftFromSelection('tomorrow 11 to 1pm', now, now)).toMatchObject({ startTime: '11:00', endTime: '13:00' })
  })
})
