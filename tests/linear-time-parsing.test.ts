import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import ICAL from 'ical.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { htmlToText } from '../packages/shared/src/html-text'
import { exportEventsToIcs, ingestIcsText, syncImapAccountCalendars } from '../src/main/calendar/caldav-sync'
import {
  cleanExtractedUrl,
  extractHrefUrls,
  htmlToPlainTextWithLinks,
  looksLikeHtml,
  normalizeEventDescription
} from '../src/main/calendar/calendar-utils'
import { GlassmailDB } from '../src/main/db/database'
import { parseIcsInvite } from '../src/main/mail/classifier'
import { hasTruncatedDataImageTag } from '../src/main/mail/inline-cid'
import type { SecretStore } from '../src/main/security/secrets'
import { extractMeetingUrl, parseRichDescription } from '../src/renderer/src/components/calendar/eventUtils'
import type { Account, CalendarEvent } from '../src/shared/types'

const DAY = 24 * 60 * 60 * 1000
const MB = 1024 * 1024
const icsDate = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'

// Fails when `run` takes longer than `limitMs`, and hands back its result
function finishesWithin<T>(limitMs: number, run: () => T): T {
  const started = performance.now()
  const result = run()
  expect(performance.now() - started).toBeLessThan(limitMs)
  return result
}

function calendarText(events: string[]): string {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', ...events, 'END:VCALENDAR'].join('\r\n')
}

function vevent(uid: string, startMs: number, extra: string[] = []): string {
  return [
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${icsDate(startMs)}`,
    `DTSTART:${icsDate(startMs)}`,
    `DTEND:${icsDate(startMs + 3600_000)}`,
    'SUMMARY:Planning',
    ...extra,
    'END:VEVENT'
  ].join('\r\n')
}

const account = {
  id: 'acc-1',
  provider: 'imap',
  name: 'Test',
  email: 'me@example.com',
  color: '#888888',
  isEnabled: true
} as Account

function recordingDb() {
  const rows: Omit<CalendarEvent, 'accountColor' | 'accountEmail'>[] = []
  const db = {
    upsertCalendarEvent: (row: (typeof rows)[number]) => rows.push(row),
    replaceCalendarEvents: (_account: string, _calendar: string, _since: number, write: () => void) => write()
  } as unknown as GlassmailDB
  return { rows, db }
}

const ingest = (ics: string, db: GlassmailDB) => ingestIcsText(ics, account, 'cal', 'Cal', 'ics', true, db)

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('html to text during mail sync', () => {
  it('stays linear on 2 MB of unclosed tags, style and script openings', () => {
    for (const unit of ['<x', '<style', '<script', '<style>', '<script>']) {
      finishesWithin(1000, () => htmlToText(unit.repeat(Math.ceil((2 * MB) / unit.length))))
    }
  })

  it('keeps the text of ordinary mail and drops style and script content', () => {
    const html =
      '<html><head><title>T</title><style>p { color: red }</style></head><body>' +
      '<p>Hello&nbsp;<b>there</b></p><script>alert(1)</script><div>Total: 3 &lt; 5</div></body></html>'
    expect(htmlToText(html)).toBe('Hello there\n\nTotal: 3 < 5')
    expect(htmlToText('a < b and c')).toBe('a < b and c')
    expect(htmlToText('<p>kept</p><style>unclosed')).toBe('kept\n\nunclosed')
  })
})

describe('invite and feed text', () => {
  it('strips trailing punctuation from a URL in linear time and refuses overlong values', () => {
    expect(cleanExtractedUrl('<https://zoom.us/j/123>.')).toBe('https://zoom.us/j/123')
    expect(cleanExtractedUrl('https://example.com/a?b=1),;')).toBe('https://example.com/a?b=1')
    finishesWithin(200, () => cleanExtractedUrl('https://example.com/' + '.'.repeat(4000) + 'x'))
    expect(finishesWithin(200, () => cleanExtractedUrl('https://example.com/' + '.'.repeat(MB) + 'x'))).toBe('')
  })

  it('stays linear on long space and punctuation runs, unclosed links, style, list and bold tags', () => {
    const inputs = [
      '<b>a</b>' + ' '.repeat(MB) + 'b',
      '<b>a</b>' + '\t '.repeat(MB / 2) + 'b',
      '<b>a</b>' + '.,;!?'.repeat(MB / 5) + 'x',
      '<b>x</b>' + '<a href=x>'.repeat(MB / 10),
      '<b>x</b><a href=' + 'x'.repeat(MB),
      '<b>x</b>' + '<a href="'.repeat(MB / 9),
      '<b>x</b>' + '<style>'.repeat(MB / 7),
      '<b>x</b>' + '<li'.repeat(MB / 3),
      '<b>x</b>' + '<hr'.repeat(MB / 3),
      '<b '.repeat(MB / 3)
    ]
    for (const input of inputs) {
      finishesWithin(1000, () => {
        looksLikeHtml(input)
        htmlToPlainTextWithLinks(input)
        extractHrefUrls(input)
        normalizeEventDescription(input, input)
      })
    }
    finishesWithin(1000, () => looksLikeHtml('<b '.repeat(330_000)))
    finishesWithin(1000, () => extractHrefUrls('<a '.repeat(MB / 3)))
  })

  it('keeps links, lines and bullets of a normal HTML description', () => {
    const html =
      '<html><head><style>.x{}</style></head><body><p>Agenda:</p><ul><li>Intro</li><li>Plan &amp; next</li></ul>' +
      '<p><a href="https://teams.microsoft.com/l/meetup-join/abc">Join the meeting now</a></p>' +
      '<p>Docs: <a href="https://example.com/doc">https://example.com/doc</a><br>Phone: <a href="tel:+1555">call</a></p>' +
      '<hr><p>Footer   </p></body></html>'
    expect(htmlToPlainTextWithLinks(html)).toBe(
      'Agenda:\n• Intro\n• Plan & next\nJoin the meeting now (https://teams.microsoft.com/l/meetup-join/abc)\n' +
        'Docs: https://example.com/doc\nPhone: call\n\n---\nFooter'
    )
    expect(extractHrefUrls(html)).toEqual(['https://teams.microsoft.com/l/meetup-join/abc', 'https://example.com/doc'])
    expect(looksLikeHtml('plain text with a < b')).toBe(false)
    expect(looksLikeHtml('<p class="x">hi</p>')).toBe(true)
  })

  it('caps an emailed invite description and keeps its meeting link', () => {
    const start = Date.now() + DAY
    const hostile = calendarText([
      vevent('big@example.com', start, [
        'X-ALT-DESC;FMTTYPE=text/html:<b>x</b>' + '<a href=x>'.repeat(55_000),
        'DESCRIPTION:' + ' '.repeat(100_000) + 'b',
        'ATTACH:https://example.com/' + '.'.repeat(150_000) + 'x',
        'LOCATION:' + 'L'.repeat(100_000)
      ])
    ])
    const invite = finishesWithin(2000, () => parseIcsInvite(hostile))
    expect(invite).toBeDefined()
    expect(invite!.descriptionHtml!.length).toBeLessThanOrEqual(64 * 1024)
    expect(invite!.description!.length).toBeLessThanOrEqual(64 * 1024)
    expect(invite!.location!.length).toBeLessThanOrEqual(4096)
    expect(invite!.attachments).toBeUndefined()

    const normal = parseIcsInvite(
      calendarText([
        vevent('ok@example.com', start, [
          'DESCRIPTION:Weekly sync',
          'X-ALT-DESC;FMTTYPE=text/html:<p>Weekly sync</p><a href="https://zoom.us/j/123456?pwd=abc">Join Zoom</a>'
        ])
      ])
    )
    expect(normal!.meetingUrl).toBe('https://zoom.us/j/123456?pwd=abc')
    expect(normal!.description).toBe('Weekly sync\n\nhttps://zoom.us/j/123456?pwd=abc')
  })
})

describe('calendar grid links', () => {
  it('cleans trailing punctuation in linear time and ignores overlong links', () => {
    expect(extractMeetingUrl({ location: 'Join https://dialpad.com/abc.).' } as never)).toBe('https://dialpad.com/abc')
    const hostile = 'https://dialpad.com/' + '.'.repeat(MB) + 'x'
    expect(finishesWithin(1000, () => extractMeetingUrl({ location: hostile } as never))).toBeUndefined()
    const lines = finishesWithin(1000, () => parseRichDescription('see ' + hostile + ' and https://example.com/a.'))
    const links = lines.flatMap((line) => line.segments.filter((s) => s.type === 'link'))
    expect(links).toEqual([{ type: 'link', label: 'https://example.com/a', url: 'https://example.com/a' }])
    finishesWithin(1000, () => parseRichDescription('<a'.repeat(MB / 2)))
  })
})

describe('truncated inline image detection', () => {
  it('stays linear on repeated unterminated image tags and still finds a real one', () => {
    const hostile = '<img '.repeat(MB / 5) + 'src="data:image/png;base64,AAAA'
    expect(finishesWithin(1000, () => hasTruncatedDataImageTag(hostile))).toBe(false)
    expect(hasTruncatedDataImageTag('<p><img alt="a" src="data:image/png;base64,iVBORw0K<p>after</p>')).toBe(true)
  })
})

describe('repeat rules', () => {
  it('a repeat rule that can never match is skipped and the rest of the feed is stored', () => {
    const start = Date.now() + DAY
    // The first date of an event always counts, so a weekday rule is only testable from a weekday
    let weekday = start
    while (new Date(weekday).getUTCDay() % 6 === 0) weekday += DAY
    const impossible = [
      'RRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30',
      'RRULE:FREQ=HOURLY;BYMONTH=4;BYMONTHDAY=31',
      'RRULE:FREQ=SECONDLY;BYMONTH=2;BYMONTHDAY=30',
      'RRULE:FREQ=DAILY;BYMONTH=4;BYMONTHDAY=31',
      'RRULE:FREQ=WEEKLY;BYWEEKNO=30;BYMONTH=2',
      'RRULE:FREQ=DAILY;BYDAY=1MO'
    ]
    const { rows, db } = recordingDb()
    const ics = calendarText([
      ...impossible.flatMap((rule, i) => [vevent(`never-${i}@example.com`, start, [rule])]),
      vevent('weekday@example.com', weekday, ['RRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=10']),
      vevent('single@example.com', start + DAY)
    ])
    finishesWithin(3000, () => ingest(ics, db))
    expect(rows.filter((r) => r.remoteId.startsWith('never-'))).toEqual([])
    const weekdays = rows.filter((r) => r.remoteId === 'weekday@example.com')
    expect(weekdays).toHaveLength(10)
    expect(weekdays.every((r) => new Date(r.startAt).getUTCDay() % 6 !== 0)).toBe(true)
    expect(rows.filter((r) => r.remoteId === 'single@example.com')).toHaveLength(1)
  })

  it('an event whose repeat rule cannot be read is skipped and the rest of the feed is stored', () => {
    const start = Date.now() + DAY
    const { rows, db } = recordingDb()
    const ics = calendarText([
      vevent('unreadable@example.com', start, ['RRULE:FREQ=YEARLY;BYYEARDAY=366;BYMONTH=1']),
      vevent('single@example.com', start + DAY)
    ])
    ingest(ics, db)
    expect(rows.map((r) => r.remoteId)).toEqual(['single@example.com'])
  })

  it('rules whose every step is slow are bounded by the clock, not only by the step count', () => {
    const start = Date.now() + DAY
    const { rows, db } = recordingDb()
    const events = Array.from({ length: 40 }, (_, i) =>
      vevent(`slow-${i}@example.com`, start, ['RRULE:FREQ=YEARLY;BYDAY=5MO;BYMONTH=2;BYSETPOS=9'])
    )
    finishesWithin(4000, () => ingest(calendarText([...events, vevent('single@example.com', start + DAY)]), db))
    expect(rows.filter((r) => r.remoteId === 'single@example.com')).toHaveLength(1)
  })

  it('many impossible rules in one feed share one bounded budget', () => {
    const start = Date.now() + DAY
    const { db } = recordingDb()
    const events = Array.from({ length: 200 }, (_, i) =>
      vevent(`never-${i}@example.com`, start, ['RRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30'])
    )
    finishesWithin(5000, () => ingest(calendarText(events), db))
  })

  it('valid rules expand exactly as ical.js expands them', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.UTC(2027, 11, 1))
    const start = Date.UTC(2027, 11, 6, 15) // a Monday inside the sync window
    const rules = [
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=6',
      'RRULE:FREQ=MONTHLY;BYMONTHDAY=31;COUNT=4',
      'RRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=29;COUNT=2',
      'RRULE:FREQ=MINUTELY;BYHOUR=9;BYMINUTE=0;COUNT=3',
      'RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29;COUNT=2'
    ]
    const { rows, db } = recordingDb()
    const texts = rules.map((rule, i) => vevent(`rule-${i}@example.com`, start, [rule]))
    ingest(calendarText(texts), db)
    const windowEnd = Date.now() + 365 * DAY
    for (const [i, text] of texts.entries()) {
      const iter = new ICAL.Event(new ICAL.Component(ICAL.parse(calendarText([text]))).getFirstSubcomponent('vevent')!).iterator()
      const expected: number[] = []
      for (let next = iter.next(); next && next.toJSDate().getTime() <= windowEnd; next = iter.next()) {
        expected.push(next.toJSDate().getTime())
      }
      expect(expected.length).toBeGreaterThan(0)
      expect(rows.filter((r) => r.remoteId === `rule-${i}@example.com`).map((r) => r.startAt)).toEqual(expected)
    }
    vi.useRealTimers()
    const mwf = rows.filter((r) => r.remoteId === 'rule-0@example.com').map((r) => new Date(r.startAt).toISOString().slice(0, 10))
    expect(mwf).toEqual(['2027-12-06', '2027-12-08', '2027-12-10', '2027-12-13', '2027-12-15', '2027-12-17'])
  })
})

describe('stored calendar size', () => {
  it('an ingest stops writing once its text budget is spent', () => {
    const start = Date.now() + DAY
    const big = 'D'.repeat(60 * 1024)
    const { rows, db } = recordingDb()
    const events = [0, 1, 2].map((i) =>
      vevent(`big-${i}@example.com`, start, ['RRULE:FREQ=DAILY;COUNT=250', `DESCRIPTION:${big}`, `X-ALT-DESC;FMTTYPE=text/html:<p>${big}</p>`])
    )
    ingest(calendarText(events), db)
    const stored = rows.reduce((sum, r) => sum + r.description.length + (r.descriptionHtml?.length ?? 0), 0)
    expect(rows.length).toBeLessThan(750)
    expect(stored).toBeLessThan(33 * MB)
  })

  it('re-fetching a feed whose UIDs change every time replaces its rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'everybox-linear-'))
    const db = new GlassmailDB(dir)
    const feedAccount = { ...account, icsFeedUrl: 'https://calendar.example.com/team.ics' } as Account
    db.upsertAccount(feedAccount)
    let fetchNo = 0
    vi.stubGlobal('fetch', async () => {
      fetchNo += 1
      const start = Date.now() + DAY
      const body = calendarText([1, 2, 3].map((i) => vevent(`fetch-${fetchNo}-${i}@example.com`, start + i * DAY)))
      return new Response(body, { status: 200 })
    })
    const secrets = { get: () => null } as unknown as SecretStore
    const range = [Date.now() - 400 * DAY, Date.now() + 400 * DAY] as const
    await syncImapAccountCalendars(feedAccount, secrets, db)
    await syncImapAccountCalendars(feedAccount, secrets, db)
    await syncImapAccountCalendars(feedAccount, secrets, db)
    const stored = db.listCalendarEvents(range[0], range[1], [feedAccount.id])
    expect(stored.map((e) => e.remoteId).sort()).toEqual(['fetch-3-1@example.com', 'fetch-3-2@example.com', 'fetch-3-3@example.com'])

    // An answer that is not a calendar (a network sign-in page) leaves the stored feed alone
    vi.stubGlobal('fetch', async () => new Response('<html><body>Sign in to continue</body></html>', { status: 200 }))
    await syncImapAccountCalendars(feedAccount, secrets, db)
    expect(db.listCalendarEvents(range[0], range[1], [feedAccount.id])).toHaveLength(3)

    // Rows that start before the replaced range are kept, and a failed write leaves rows as they were
    const row = (id: string, startAt: number) =>
      db.upsertCalendarEvent({ ...stored[0], id, remoteId: id, calendarId: 'cal-x', startAt, endAt: startAt + 3600_000 })
    row('old', Date.now() - 100 * DAY)
    row('recent', Date.now() + DAY)
    db.replaceCalendarEvents(feedAccount.id, 'cal-x', Date.now() - 30 * DAY, () => row('fresh', Date.now() + 2 * DAY))
    expect(() =>
      db.replaceCalendarEvents(feedAccount.id, 'cal-x', 0, () => {
        throw new Error('write failed')
      })
    ).toThrow('write failed')
    const calX = db.listCalendarEvents(range[0], range[1], [feedAccount.id]).filter((e) => e.calendarId === 'cal-x')
    expect(calX.map((e) => e.id).sort()).toEqual(['fresh', 'old'])
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('calendar export stops at its text budget', () => {
    const event = (i: number) =>
      ({
        id: `e${i}`,
        remoteId: `e${i}@example.com`,
        title: 'T',
        description: 'D'.repeat(MB),
        startAt: Date.now(),
        endAt: Date.now() + 3600_000,
        allDay: false,
        attendees: [],
        status: 'confirmed'
      }) as unknown as CalendarEvent
    const { ics, count } = exportEventsToIcs(Array.from({ length: 100 }, (_, i) => event(i)))
    expect(count).toBeLessThan(100)
    expect(ics.length).toBeLessThan(34 * MB)
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true)
  })
})
