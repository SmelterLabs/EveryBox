import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB, extractFileExt } from '../src/main/db/database'
import { messagesFileNeedsUpdate, updateMessagesFile } from '../src/main/db/messages-layout'
import type { Account, Attachment, CalendarEvent, Message } from '../src/shared/types'

let dir: string
let db: GlassmailDB
let raw: DatabaseSync

function makeAccount(id: string, email: string, overrides: Partial<Account> = {}): Account {
  return {
    id,
    name: id,
    email,
    provider: 'imap',
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    ...overrides
  }
}

function makeMessage(
  overrides: Partial<Message> & { id: string; accountId: string; threadId: string; remoteId: string }
): Message {
  return {
    from: { name: 'Sender', email: 'sender@example.org' },
    to: [{ name: 'User', email: 'user@example.org' }],
    cc: [],
    bcc: [],
    subject: 'Test subject',
    snippet: 'Test snippet',
    bodyText: 'Test body',
    bodyHtml: '<p>Test body</p>',
    date: 1_700_000_000_000,
    isRead: true,
    isStarred: false,
    isDraft: false,
    isSent: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: [],
    category: 'people',
    hasAttachments: false,
    attachments: [],
    trackersBlocked: 0,
    ...overrides
  }
}

function makeEvent(overrides: Partial<CalendarEvent> & { id: string; accountId: string; remoteId: string }): CalendarEvent {
  return {
    accountColor: '',
    accountEmail: 'one@example.org',
    calendarId: 'cal-1',
    calendarName: 'Work',
    title: 'Team Sync',
    description: '',
    location: '',
    organizer: { name: 'Boss', email: 'boss@corp.example' },
    startAt: 1_800_000_000_000,
    endAt: 1_800_003_600_000,
    allDay: false,
    attendees: [],
    status: 'confirmed',
    source: 'google',
    readOnly: false,
    ...overrides
  }
}

interface CapturedQuery {
  sql: string
  params: unknown[]
  plan: string
}

function captureQueries<T>(fn: () => T): { result: T; queries: CapturedQuery[] } {
  const queries: CapturedQuery[] = []
  const origPrepare = raw.prepare.bind(raw)
  const spy = vi.spyOn(raw, 'prepare').mockImplementation(((sql: string) => {
    const stmt = origPrepare(sql)
    const origAll = stmt.all.bind(stmt)
    const origGet = stmt.get.bind(stmt)
    stmt.all = ((...args: unknown[]) => {
      if (!sql.trimStart().toUpperCase().startsWith('EXPLAIN')) {
        const plan = (origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as never[])) as { detail: string }[])
          .map((r) => r.detail)
          .join(' | ')
        queries.push({ sql, params: args, plan })
      }
      return origAll(...(args as never[]))
    }) as typeof stmt.all
    stmt.get = ((...args: unknown[]) => {
      if (!sql.trimStart().toUpperCase().startsWith('EXPLAIN')) {
        const plan = (origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as never[])) as { detail: string }[])
          .map((r) => r.detail)
          .join(' | ')
        queries.push({ sql, params: args, plan })
      }
      return origGet(...(args as never[]))
    }) as typeof stmt.get
    return stmt
  }) as typeof raw.prepare)
  try {
    const result = fn()
    return { result, queries }
  } finally {
    spy.mockRestore()
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-query-indexes-'))
  db = new GlassmailDB(dir)
  raw = db.db
  db.upsertAccount(makeAccount('acc-1', 'one@example.org'))
  db.upsertAccount(makeAccount('acc-2', 'two@example.org'))
  db.upsertAccount(makeAccount('acc-3', 'three@example.org'))
})

afterEach(() => {
  raw.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('calendar_events indexes and findCalendarEventForInvite', () => {
  it('creates idx_cal_events_account_remote and idx_cal_events_account_start', () => {
    const names = (raw.prepare("PRAGMA index_list('calendar_events')").all() as { name: string }[]).map((r) => r.name)
    expect(names).toContain('idx_cal_events_account_remote')
    expect(names).toContain('idx_cal_events_account_start')
  })

  it('uses indexed COLLATE NOCASE equality for non-Google UIDs without scanning calendar_events', () => {
    const base = 1_800_000_000_000
    db.upsertCalendarEvent(makeEvent({ id: 'e1', accountId: 'acc-1', remoteId: 'Cal-UID-99', startAt: base }))
    db.upsertCalendarEvent(makeEvent({ id: 'e2', accountId: 'acc-1', remoteId: 'Cal-UID-99_extra', startAt: base }))
    db.upsertCalendarEvent(makeEvent({ id: 'e3', accountId: 'acc-2', remoteId: 'cal-uid-99', startAt: base }))

    const { result, queries } = captureQueries(() => db.findCalendarEventForInvite('acc-1', 'cal-uid-99', base))
    expect(result?.id).toBe('e1')
    expect(queries).toHaveLength(1)
    expect(queries[0].plan).toContain('SEARCH e USING INDEX idx_cal_events_account_remote (account_id=? AND remote_id=?)')
    expect(queries[0].plan).not.toContain('SCAN e')
    expect(queries[0].plan).not.toContain('SCAN calendar_events')

    // Non-Google UID must never prefix-match a different remote_id
    expect(db.findCalendarEventForInvite('acc-1', 'Cal-UID', base)).toBeNull()

    // Local primary copy outside +-5 min window must not match
    db.upsertCalendarEvent(
      makeEvent({
        id: 'e-local',
        accountId: 'acc-1',
        calendarId: 'primary',
        source: 'local',
        remoteId: 'local-uid-1',
        startAt: base
      })
    )
    expect(db.findCalendarEventForInvite('acc-1', 'local-uid-1', base + 60_000)?.id).toBe('e-local')
    expect(db.findCalendarEventForInvite('acc-1', 'local-uid-1', base + 600_000)).toBeNull()
  })

  it('uses 3 indexed UNION ALL seeks for Google recurring UIDs and respects prefix boundaries', () => {
    const base = 1_800_000_000_000
    const DAY = 86_400_000
    db.upsertCalendarEvent(makeEvent({ id: 'g-prev', accountId: 'acc-1', remoteId: 'series123_20270105T160000Z', startAt: base - 7 * DAY }))
    db.upsertCalendarEvent(makeEvent({ id: 'g-match', accountId: 'acc-1', remoteId: 'SERIES123_20270112T160000Z', startAt: base }))
    db.upsertCalendarEvent(makeEvent({ id: 'g-next', accountId: 'acc-1', remoteId: 'series123_20270119T160000Z', startAt: base + 7 * DAY }))
    // Boundary decoys: 'a' is ASCII 97 (after backtick 96), '4' is before '_' (95)
    db.upsertCalendarEvent(makeEvent({ id: 'g-decoy-a', accountId: 'acc-1', remoteId: 'series123a', startAt: base }))
    db.upsertCalendarEvent(makeEvent({ id: 'g-decoy-b', accountId: 'acc-1', remoteId: 'series123`0', startAt: base }))
    db.upsertCalendarEvent(makeEvent({ id: 'g-decoy-c', accountId: 'acc-1', remoteId: 'series1234_20270112T160000Z', startAt: base }))

    const { result, queries } = captureQueries(() =>
      db.findCalendarEventForInvite('acc-1', 'series123@google.com', base + 60_000)
    )
    expect(result?.id).toBe('g-match')
    expect(queries).toHaveLength(1)
    expect(queries[0].plan).toContain('UNION ALL')
    expect(queries[0].plan).toContain('SEARCH calendar_events USING INDEX idx_cal_events_account_remote (account_id=? AND remote_id=?)')
    expect(queries[0].plan).toContain('SEARCH calendar_events USING INDEX idx_cal_events_account_remote (account_id=? AND remote_id>? AND remote_id<?)')
    expect(queries[0].plan).not.toContain('SCAN calendar_events')

    // Decoys must never match when no series123 / series123_* exists
    raw.prepare("DELETE FROM calendar_events WHERE id IN ('g-prev', 'g-match', 'g-next')").run()
    expect(db.findCalendarEventForInvite('acc-1', 'series123@google.com', base)).toBeNull()

    // Exact baseUid and exact full Google UID still match
    db.upsertCalendarEvent(makeEvent({ id: 'g-base', accountId: 'acc-1', remoteId: 'series123', startAt: base }))
    expect(db.findCalendarEventForInvite('acc-1', 'series123@google.com', base)?.id).toBe('g-base')

    raw.prepare("DELETE FROM calendar_events WHERE id = 'g-base'").run()
    db.upsertCalendarEvent(makeEvent({ id: 'g-full', accountId: 'acc-1', remoteId: 'series123@google.com', startAt: base }))
    expect(db.findCalendarEventForInvite('acc-1', 'series123@google.com', base)?.id).toBe('g-full')

    // Short Google baseUid (< 5 chars) must NOT use recurring prefix range
    db.upsertCalendarEvent(makeEvent({ id: 'g-short', accountId: 'acc-1', remoteId: 'abcd_20270112T160000Z', startAt: base }))
    expect(db.findCalendarEventForInvite('acc-1', 'abcd@google.com', base)).toBeNull()
  })

  it('uses idx_cal_events_account_start for the title + time-window fallback query', () => {
    const base = 1_800_000_000_000
    db.upsertCalendarEvent(
      makeEvent({
        id: 'fb-1',
        accountId: 'acc-1',
        remoteId: 'different-uid',
        title: 'Quarterly Review',
        startAt: base,
        organizer: { name: 'Lead', email: 'lead@corp.example' }
      })
    )

    const { result, queries } = captureQueries(() =>
      db.findCalendarEventForInvite('acc-1', undefined, base + 60_000, 'quarterly review', ['lead@corp.example'])
    )
    expect(result?.id).toBe('fb-1')
    expect(queries).toHaveLength(1)
    expect(queries[0].plan).toContain('SEARCH e USING INDEX idx_cal_events_account_start (account_id=? AND start_at>? AND start_at<?)')
  })
})

describe('getStoredSentRange partial covering index', () => {
  it('answers from COVERING INDEX idx_messages_sent_account_date and computes exact counts and oldest timestamps', () => {
    db.upsertMessageAndThread(
      makeMessage({ id: 'acc-1|s1', accountId: 'acc-1', threadId: 'acc-1|t1', remoteId: 's1', isSent: true, folderRole: 'sent', date: 2000 }),
      't1'
    )
    db.upsertMessageAndThread(
      makeMessage({ id: 'acc-1|s2', accountId: 'acc-1', threadId: 'acc-1|t2', remoteId: 's2', isSent: true, folderRole: 'sent', date: 1000 }),
      't2'
    )
    // Draft and received mail must be excluded
    db.upsertMessageAndThread(
      makeMessage({ id: 'acc-1|d1', accountId: 'acc-1', threadId: 'acc-1|t3', remoteId: 'd1', isSent: true, isDraft: true, folderRole: 'drafts', date: 500 }),
      't3'
    )
    db.upsertMessageAndThread(
      makeMessage({ id: 'acc-1|r1', accountId: 'acc-1', threadId: 'acc-1|t4', remoteId: 'r1', isSent: false, folderRole: 'inbox', date: 100 }),
      't4'
    )
    db.upsertMessageAndThread(
      makeMessage({ id: 'acc-2|s1', accountId: 'acc-2', threadId: 'acc-2|t1', remoteId: 's1', isSent: true, folderRole: 'sent', date: 3000 }),
      't1'
    )

    const allRes = captureQueries(() => db.getStoredSentRange())
    expect(allRes.result.sort((a, b) => a.email.localeCompare(b.email))).toEqual([
      { email: 'one@example.org', sentCount: 2, oldestSentAt: 1000 },
      { email: 'two@example.org', sentCount: 1, oldestSentAt: 3000 }
    ])
    expect(allRes.queries).toHaveLength(1)
    expect(allRes.queries[0].plan).toContain('USING COVERING INDEX idx_messages_sent_account_date')

    const filteredRes = captureQueries(() => db.getStoredSentRange(['acc-1']))
    expect(filteredRes.result).toEqual([{ email: 'one@example.org', sentCount: 2, oldestSentAt: 1000 }])
    expect(filteredRes.queries[0].plan).toContain('USING COVERING INDEX idx_messages_sent_account_date')
  })

  it('rebuilds idx_messages_sent_account_date and idx_messages_unsubscribe_cover via updateMessagesFile', () => {
    const file = join(dir, 'glassmail.sqlite')
    expect(messagesFileNeedsUpdate(file)).toBe(false)
    raw.exec('DROP INDEX idx_messages_sent_account_date; DROP INDEX idx_messages_unsubscribe_cover')
    expect(messagesFileNeedsUpdate(file)).toBe(true)
    expect(updateMessagesFile(file)).toBe(true)
    expect(messagesFileNeedsUpdate(file)).toBe(false)
  })
})

describe('listSubscriptions partial covering index', () => {
  it('uses COVERING INDEX idx_messages_unsubscribe_cover across all-accounts, single-account, and subset filters', () => {
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|sub1',
        accountId: 'acc-1',
        threadId: 'acc-1|t-sub1',
        remoteId: 'sub1',
        from: { name: 'Digest', email: 'digest@news.example' },
        unsubscribeUrl: 'https://news.example/unsub/1',
        date: 5000
      }),
      't-sub1'
    )
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|sub2',
        accountId: 'acc-1',
        threadId: 'acc-1|t-sub2',
        remoteId: 'sub2',
        from: { name: 'Digest', email: 'digest@news.example' },
        unsubscribeMailto: 'mailto:unsub@news.example',
        date: 6000
      }),
      't-sub2'
    )
    // Excluded: sent, trash, junk, and non-subscription mail
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|sent-sub',
        accountId: 'acc-1',
        threadId: 'acc-1|t-sent',
        remoteId: 'sent-sub',
        isSent: true,
        folderRole: 'sent',
        unsubscribeUrl: 'https://news.example/sent',
        date: 7000
      }),
      't-sent'
    )
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|trash-sub',
        accountId: 'acc-1',
        threadId: 'acc-1|t-trash',
        remoteId: 'trash-sub',
        folderRole: 'trash',
        folderName: 'Trash',
        unsubscribeUrl: 'https://news.example/trash',
        date: 7500
      }),
      't-trash'
    )
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-2|sub3',
        accountId: 'acc-2',
        threadId: 'acc-2|t-sub3',
        remoteId: 'sub3',
        from: { name: 'Alerts', email: 'alerts@vendor.example' },
        unsubscribeUrl: 'https://vendor.example/unsub',
        date: 8000
      }),
      't-sub3'
    )

    // All accounts
    const allSubs = captureQueries(() => db.listSubscriptions())
    expect(allSubs.result).toHaveLength(2)
    expect(allSubs.result[0]).toMatchObject({ senderEmail: 'digest@news.example', accountId: 'acc-1', count: 2, latestAt: 6000 })
    expect(allSubs.result[1]).toMatchObject({ senderEmail: 'alerts@vendor.example', accountId: 'acc-2', count: 1, latestAt: 8000 })
    expect(allSubs.queries[0].plan).toContain('COVERING INDEX idx_messages_unsubscribe_cover')

    // Single account
    const soloSubs = captureQueries(() => db.listSubscriptions(['acc-2']))
    expect(soloSubs.result).toHaveLength(1)
    expect(soloSubs.result[0].senderEmail).toBe('alerts@vendor.example')
    expect(soloSubs.queries[0].plan).toContain('SEARCH m USING COVERING INDEX idx_messages_unsubscribe_cover (is_sent=? AND account_id=?)')

    // Multi-account subset
    const subsetSubs = captureQueries(() => db.listSubscriptions(['acc-1', 'acc-2']))
    expect(subsetSubs.result).toHaveLength(2)
    const subQuery = subsetSubs.queries.find((q) => q.sql.includes('unsubscribe_mailto'))!
    expect(subQuery.plan).toContain('SEARCH m USING COVERING INDEX idx_messages_unsubscribe_cover (is_sent=? AND account_id=?)')
  })
})

describe('searchThreads(to:) FTS5 recipients pre-filter', () => {
  it('pre-filters to: queries via exact non-prefix messages_fts recipients match while leaving non-hidden from: off FTS5', () => {
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|m-to',
        accountId: 'acc-1',
        threadId: 'acc-1|t-to',
        remoteId: 'm-to',
        isSent: true,
        folderRole: 'sent',
        from: { name: 'One', email: 'one@example.org' },
        to: [{ name: 'Dana Whitfield', email: 'dwhitfield+work@corp.example' }],
        date: 1000
      }),
      't-to'
    )
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|m-cc',
        accountId: 'acc-1',
        threadId: 'acc-1|t-cc',
        remoteId: 'm-cc',
        from: { name: 'Colleague', email: 'colleague@corp.example' },
        to: [{ name: 'One', email: 'one@example.org' }],
        cc: [{ name: 'Dana Whitfield', email: 'dwhitfield+work@corp.example' }],
        date: 2000
      }),
      't-cc'
    )
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|m-other',
        accountId: 'acc-1',
        threadId: 'acc-1|t-other',
        remoteId: 'm-other',
        from: { name: 'Dana Whitfield', email: 'dwhitfield+work@corp.example' },
        to: [{ name: 'One', email: 'one@example.org' }],
        date: 3000
      }),
      't-other'
    )

    // to: hit (covers both to and cc, excludes mail where Dana is only sender)
    const toHit = captureQueries(() => db.searchThreads({ textQuery: '', to: 'Dana' }))
    expect(toHit.result.map((t) => t.id)).toEqual(['acc-1|t-cc', 'acc-1|t-to'])
    const toQuery = toHit.queries.find((q) => q.sql.includes('FROM threads t'))!
    expect(toQuery.plan).toContain('messages_fts VIRTUAL TABLE')
    expect(toQuery.sql).toContain('LOWER(m.to_json) LIKE ?')
    // Must use exact non-prefix token match (no wildcard '*' in FTS MATCH param)
    const matchParam = String(toQuery.params.find((p) => typeof p === 'string' && p.startsWith('recipients :')))
    expect(matchParam).toContain('recipients :')
    expect(matchParam).not.toContain('*')

    // to: with sentByMe
    expect(db.searchThreads({ textQuery: '', to: 'Dana', sentByMe: true }).map((t) => t.id)).toEqual(['acc-1|t-to'])

    // to: exact address with '+'
    expect(db.searchThreads({ textQuery: '', to: 'dwhitfield+work@corp.example' }).map((t) => t.id)).toEqual([
      'acc-1|t-cc',
      'acc-1|t-to'
    ])

    // to: miss
    const toMiss = captureQueries(() => db.searchThreads({ textQuery: '', to: 'Zebediah' }))
    expect(toMiss.result).toEqual([])
    const missQuery = toMiss.queries.find((q) => q.sql.includes('FROM threads t'))!
    expect(missQuery.plan).toContain('messages_fts VIRTUAL TABLE')

    // to: FTS operator word must be safely quoted and not throw
    expect(db.searchThreads({ textQuery: '', to: 'NOT' })).toEqual([])

    // to: respects hiddenFolders
    expect(db.searchThreads({ textQuery: '', to: 'Dana' }, ['acc-1'], false, ['sent']).map((t) => t.id)).toEqual([
      'acc-1|t-cc'
    ])

    // Non-hidden from: must NOT use messages_fts
    const fromQueryRun = captureQueries(() => db.searchThreads({ textQuery: '', from: 'Dana' }))
    expect(fromQueryRun.result.map((t) => t.id)).toContain('acc-1|t-other')
    const fromQuery = fromQueryRun.queries.find((q) => q.sql.includes('FROM threads t'))!
    expect(fromQuery.sql).not.toContain('messages_fts')
  })

  it('maintains 100% LIKE parity for partial-word non-contact recipients, 2-char terms, >12 contacts, and edge cases (RW & RO)', () => {
    // 1. Received mail where Dana Whitfield is ONLY a To/Cc (never a contact in contacts table)
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|m-noncontact',
        accountId: 'acc-1',
        threadId: 'acc-1|t-noncontact',
        remoteId: 'm-noncontact',
        from: { name: 'Sender One', email: 'sender1@partner.example' },
        to: [{ name: 'One', email: 'one@example.org' }],
        cc: [{ name: 'Dana Whitfield', email: 'dwhitfield+work@corp.example' }],
        date: 1000
      }),
      't-noncontact'
    )
    // Verify Dana is NOT in contacts table
    expect(db.db.prepare("SELECT 1 FROM contacts WHERE LOWER(email) LIKE '%whit%' OR LOWER(name) LIKE '%whit%'").get()).toBeUndefined()

    // 2. 2-character partial match ('jo' -> Jordan / Joseph, no exact token 'jo')
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|m-jordan',
        accountId: 'acc-1',
        threadId: 'acc-1|t-jordan',
        remoteId: 'm-jordan',
        from: { name: 'Sender Two', email: 'sender2@partner.example' },
        to: [{ name: 'Jordan Lee', email: 'jlee@partner.example' }],
        date: 2000
      }),
      't-jordan'
    )

    // 3. More than 12 matching contacts for 'micro' (15 sent recipients -> contacts has 15 matches, personPatterns caps at 12)
    for (let i = 1; i <= 15; i++) {
      const tag = String(i).padStart(2, '0')
      db.upsertMessageAndThread(
        makeMessage({
          id: `acc-1|m-micro-${tag}`,
          accountId: 'acc-1',
          threadId: `acc-1|t-micro-${tag}`,
          remoteId: `m-micro-${tag}`,
          isSent: true,
          folderRole: 'sent',
          from: { name: 'One', email: 'one@example.org' },
          to: [{ name: `Micro Team ${tag}`, email: `micro${tag}@vendor.example` }],
          date: 3000 + i
        }),
        `t-micro-${tag}`
      )
    }

    // 4. Underscore and non-ASCII edge cases
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|m-under',
        accountId: 'acc-1',
        threadId: 'acc-1|t-under',
        remoteId: 'm-under',
        to: [{ name: 'JohnxDoe', email: 'johnxdoe@partner.example' }],
        date: 4000
      }),
      't-under'
    )
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|m-accent',
        accountId: 'acc-1',
        threadId: 'acc-1|t-accent',
        remoteId: 'm-accent',
        to: [{ name: 'José García', email: 'jgarcia@partner.example' }],
        date: 5000
      }),
      't-accent'
    )

    const likeOracle = (term: string): string[] => {
      const pats = db.personPatterns(term)
      const clauses = pats.map(() => '(LOWER(m.to_json) LIKE ? OR LOWER(m.cc_json) LIKE ?)').join(' OR ')
      const params = pats.flatMap((p) => [`%${p}%`, `%${p}%`])
      return (
        db.db
          .prepare(
            `SELECT t.id FROM threads t
             WHERE EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND (${clauses}))
             ORDER BY t.last_message_at DESC`
          )
          .all(...params) as { id: string }[]
      ).map((r) => r.id)
    }

    // Partial non-contact recipient ('whit', 'dan', 'dana whit', 'field+work@corp') use exact-token FTS5 expansion
    // Note: 'dan' matches both 'Jordan' (suffix) and 'Dana' (prefix), matching LIKE semantics 100%.
    for (const [term, expectedIds] of [
      ['whit', ['acc-1|t-noncontact']],
      ['dan', ['acc-1|t-jordan', 'acc-1|t-noncontact']],
      ['dana whit', ['acc-1|t-noncontact']],
      ['field+work@corp', ['acc-1|t-noncontact']]
    ] as const) {
      const run = captureQueries(() => db.searchThreads({ textQuery: '', to: term }))
      expect(run.result.map((t) => t.id)).toEqual(expectedIds)
      expect(run.result.map((t) => t.id)).toEqual(likeOracle(term))
      const mainQuery = run.queries.find((q) => q.sql.includes('FROM threads t'))!
      expect(mainQuery.plan).toContain('messages_fts VIRTUAL TABLE')
      const matchParam = String(mainQuery.params.find((p) => typeof p === 'string' && p.startsWith('recipients :')))
      expect(matchParam).not.toContain('*')
    }

    // 2-character partial term 'jo' matches Jordan (plus JohnxDoe) via FTS5 expansion with exact LIKE parity
    const joRun = captureQueries(() => db.searchThreads({ textQuery: '', to: 'jo' }))
    expect(joRun.result.map((t) => t.id)).toEqual(likeOracle('jo'))
    expect(joRun.result.map((t) => t.id)).toContain('acc-1|t-jordan')
    const joQuery = joRun.queries.find((q) => q.sql.includes('FROM threads t'))!
    expect(joQuery.plan).toContain('messages_fts VIRTUAL TABLE')
    expect(String(joQuery.params.find((p) => typeof p === 'string' && p.startsWith('recipients :')))).not.toContain('*')

    // >12 contacts ('micro') returns all 15 threads, not truncated to 12
    const microRes = db.searchThreads({ textQuery: '', to: 'micro' })
    expect(microRes).toHaveLength(15)
    expect(microRes.map((t) => t.id)).toEqual(likeOracle('micro'))

    // Edge cases fall back cleanly to LIKE-only with 100% parity
    expect(db.searchThreads({ textQuery: '', to: 'john_doe' }).map((t) => t.id)).toEqual(likeOracle('john_doe'))
    expect(db.searchThreads({ textQuery: '', to: 'josé' }).map((t) => t.id)).toEqual(likeOracle('josé'))
    expect(db.searchThreads({ textQuery: '', to: 'em' }).map((t) => t.id)).toEqual(likeOracle('em'))

    // Read-only DB handle (MCP path) also works with recipient_tokens + TEMP fts5vocab point seeks and preserves exact parity
    const ro = new GlassmailDB(dir, { readOnly: true })
    try {
      expect(ro.searchThreads({ textQuery: '', to: 'whit' }).map((t) => t.id)).toEqual(['acc-1|t-noncontact'])
      expect(ro.searchThreads({ textQuery: '', to: 'jo' }).map((t) => t.id)).toEqual(likeOracle('jo'))
      expect(ro.searchThreads({ textQuery: '', to: 'micro' })).toHaveLength(15)
    } finally {
      ro.close()
    }
  })

  it('uses recipient_tokens without full messages_fts_vocab scans after writes, backfills pre-migration DBs, and handles deletes', () => {
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|m-rt1',
        accountId: 'acc-1',
        threadId: 'acc-1|t-rt1',
        remoteId: 'm-rt1',
        to: [{ name: 'Nadia Alvarez', email: 'nalvarez@studio.example' }],
        date: 1000
      }),
      't-rt1'
    )

    // Warm the cache, then perform another sync write (new recipient) and search
    expect(db.searchThreads({ textQuery: '', to: 'alvar' }).map((t) => t.id)).toEqual(['acc-1|t-rt1'])
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|m-rt2',
        accountId: 'acc-1',
        threadId: 'acc-1|t-rt2',
        remoteId: 'm-rt2',
        to: [{ name: 'Priya Subramanian', email: 'psubramanian@labs.example' }],
        date: 2000
      }),
      't-rt2'
    )

    const postWriteRun = captureQueries(() => db.searchThreads({ textQuery: '', to: 'subram' }))
    expect(postWriteRun.result.map((t) => t.id)).toEqual(['acc-1|t-rt2'])
    // Must NEVER run an unindexed full messages_fts_vocab scan (any vocab query must point-seek with term = ?)
    const fullVocabScans = postWriteRun.queries.filter(
      (q) => q.sql.includes('messages_fts_vocab') && !q.sql.includes('term = ?')
    )
    expect(fullVocabScans).toEqual([])
    const mainQ = postWriteRun.queries.find((q) => q.sql.includes('FROM threads t'))!
    expect(mainQ.plan).toContain('messages_fts VIRTUAL TABLE')

    // Deleting the thread leaves recipient_tokens monotonic, yet point-seek doc===0 prevents false hits
    db.deleteThreadsPermanently(['acc-1|t-rt2'])
    expect(db.searchThreads({ textQuery: '', to: 'subram' })).toEqual([])

    // Simulate a pre-migration DB (no recipient_tokens table or migration flag)
    raw.exec('DROP TABLE recipient_tokens')
    raw.exec("DELETE FROM kv_settings WHERE key = 'migration:recipient_tokens_v2'")

    // Pre-migration DB opened read-only falls back cleanly to LIKE-only with 100% parity
    const preMigRo = new GlassmailDB(dir, { readOnly: true })
    try {
      expect(preMigRo.searchThreads({ textQuery: '', to: 'alvar' }).map((t) => t.id)).toEqual(['acc-1|t-rt1'])
    } finally {
      preMigRo.close()
    }

    // Re-opening RW backfills recipient_tokens once from messages_fts_vocab
    db.close()
    db = new GlassmailDB(dir)
    raw = db.db
    const backfilled = raw.prepare("SELECT token FROM recipient_tokens WHERE token = 'alvarez'").get() as
      | { token: string }
      | undefined
    expect(backfilled?.token).toBe('alvarez')
    expect(db.searchThreads({ textQuery: '', to: 'alvar' }).map((t) => t.id)).toEqual(['acc-1|t-rt1'])
  })

  describe('recipient names with letters outside ASCII', () => {
    // Stored after the database is open, so recipient_tokens is filled by the sync path and not by the backfill
    const NAMES: [slug: string, name: string, email: string][] = [
      ['weiss', 'Jörg Weiß', 'jw@firm.example'],
      ['weinberg', 'Ana Weinberg', 'aw@firm.example'],
      ['lukasz', 'Łukasz Nowak', 'lnowak@firm.example'],
      ['soren', 'Søren Kjær', 'sk@firm.example'],
      ['dorde', 'Đorđe Æsir', 'da@firm.example'],
      ['decomposed', 'Ame\u0301lie Zo\u0308e', 'az@firm.example'],
      ['twoaccents', 'Tấén Phạm', 'tp@firm.example'],
      ['dotted', 'İpek Çağlar', 'ic@firm.example'],
      ['sigma', 'ΝΙΚΟΣ Παπαδόπουλος', 'np@firm.example'],
      ['fullwidth', 'Ｊｏｈｎ Smithｅ', 'js@firm.example'],
      ['cjk', '山田太郎 Taro', 'ty@firm.example'],
      ['astral', '𝒜lice b😀rt', 'ab@firm.example'],
      ['nbsp', 'Anna\u00a0Lena Vogt\u2019s', 'al@firm.example']
    ]
    const TERMS = [
      'wei', 'ukasz', 'ren', 'kj', 'sir', 'or', 'lie', 'zo', 'en', 'pek', 'lar', 'smith', 'taro', 'lice', 'rt',
      'anna', 'lena', 'vogt', 'jw@firm', 'firm.example', 'ukasz nowak', 'rg wei'
    ]

    const storeNames = (): void => {
      NAMES.forEach(([slug, name, email], i) => {
        db.upsertMessageAndThread(
          makeMessage({
            id: `acc-1|m-${slug}`,
            accountId: 'acc-1',
            threadId: `acc-1|t-${slug}`,
            remoteId: `m-${slug}`,
            from: { name: 'Sender One', email: 'sender1@partner.example' },
            to: i % 2 ? [{ name: 'One', email: 'one@example.org' }] : [{ name, email }],
            cc: i % 2 ? [{ name, email }] : [],
            date: 1000 + i
          }),
          `t-${slug}`
        )
      })
    }

    const likeOracle = (term: string): string[] => {
      const pats = db.personPatterns(term)
      const clauses = pats.map(() => '(LOWER(m.to_json) LIKE ? OR LOWER(m.cc_json) LIKE ?)').join(' OR ')
      return (
        raw
          .prepare(
            `SELECT t.id FROM threads t
             WHERE EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND (${clauses}))
             ORDER BY t.last_message_at DESC`
          )
          .all(...pats.flatMap((p) => [`%${p}%`, `%${p}%`])) as { id: string }[]
      ).map((r) => r.id)
    }

    const ids = (handle: GlassmailDB, term: string): string[] =>
      handle.searchThreads({ textQuery: '', to: term }).map((t) => t.id)

    it('finds ß, ł, ø and similar letters by a partial name with LIKE parity, through the search index (RW & RO)', () => {
      storeNames()
      expect(raw.prepare('SELECT 1 FROM contacts WHERE email LIKE ?').get('%@firm.example')).toBeUndefined()

      expect(ids(db, 'wei')).toEqual(['acc-1|t-weinberg', 'acc-1|t-weiss'])
      expect(ids(db, 'ukasz')).toEqual(['acc-1|t-lukasz'])
      expect(ids(db, 'ren')).toEqual(['acc-1|t-soren'])
      expect(ids(db, 'sir')).toEqual(['acc-1|t-dorde'])

      const ro = new GlassmailDB(dir, { readOnly: true })
      try {
        for (const term of TERMS) {
          const expected = likeOracle(term)
          expect(expected.length, term).toBeGreaterThan(0)
          const run = captureQueries(() => ids(db, term))
          expect(run.result, term).toEqual(expected)
          // Narrowed by the search index, not answered by the LIKE-only path
          const mainQuery = run.queries.find((q) => q.sql.includes('FROM threads t'))!
          expect(mainQuery.plan, term).toContain('messages_fts VIRTUAL TABLE')
          expect(ids(ro, term), term).toEqual(expected)
        }
      } finally {
        ro.close()
      }
    })

    it('holds every recipients term of the search index in recipient_tokens', () => {
      storeNames()
      raw.exec('CREATE VIRTUAL TABLE temp.vocab_check USING fts5vocab(main, messages_fts, col)')
      const indexed = (
        raw.prepare("SELECT term FROM temp.vocab_check WHERE col = 'recipients'").all() as { term: string }[]
      ).map((r) => r.term)
      const held = new Set((raw.prepare('SELECT token FROM recipient_tokens').all() as { token: string }[]).map((r) => r.token))
      expect(indexed).toEqual(expect.arrayContaining(['weiß', 'łukasz', 'søren', 'kjær', 'đorđe', 'æsir', 'amelie', 'zoe']))
      expect(indexed.filter((term) => !held.has(term))).toEqual([])
    })

    it('refills recipient_tokens on a database migrated before these letters were recorded', () => {
      storeNames()
      raw.exec("DELETE FROM recipient_tokens WHERE token IN ('weiß', 'łukasz')")
      raw.exec("INSERT INTO recipient_tokens (token) VALUES ('wei')")
      raw.exec("UPDATE kv_settings SET key = 'migration:recipient_tokens_v1' WHERE key = 'migration:recipient_tokens_v2'")

      // Until the app has refilled the table, a read-only handle answers with LIKE alone
      const ro = new GlassmailDB(dir, { readOnly: true })
      try {
        expect(ids(ro, 'wei')).toEqual(likeOracle('wei'))
        expect(ids(ro, 'ukasz')).toEqual(['acc-1|t-lukasz'])

        db.close()
        db = new GlassmailDB(dir)
        raw = db.db
        const tokens = (raw.prepare('SELECT token FROM recipient_tokens').all() as { token: string }[]).map((r) => r.token)
        expect(tokens).toEqual(expect.arrayContaining(['weiß', 'łukasz']))
        expect(tokens).not.toContain('wei')
        expect(raw.prepare("SELECT key FROM kv_settings WHERE key LIKE 'migration:recipient_tokens_%'").all()).toEqual([
          { key: 'migration:recipient_tokens_v2' }
        ])
        expect(ids(db, 'wei')).toEqual(likeOracle('wei'))
        // The handle opened before the refill sees it
        expect(ids(ro, 'ukasz')).toEqual(['acc-1|t-lukasz'])
      } finally {
        ro.close()
      }
    })

    it('records a recipient again when the write that first recorded it was rolled back', () => {
      const message = makeMessage({
        id: 'acc-1|m-rollback',
        accountId: 'acc-1',
        threadId: 'acc-1|t-rollback',
        remoteId: 'm-rollback',
        to: [{ name: 'Błażej Grüßner', email: 'bg@firm.example' }],
        date: 1000
      })
      expect(() =>
        db.runTransaction(() => {
          db.upsertMessageAndThread(message, 't-rollback')
          throw new Error('sync interrupted')
        })
      ).toThrow('sync interrupted')
      expect(ids(db, 'ej')).toEqual([])

      db.upsertMessageAndThread(message, 't-rollback')
      const held = (raw.prepare('SELECT token FROM recipient_tokens').all() as { token: string }[]).map((r) => r.token)
      expect(held).toEqual(expect.arrayContaining(['błazej', 'grußner', 'bg', 'firm', 'example']))
      const run = captureQueries(() => ids(db, 'ej'))
      expect(run.result).toEqual(['acc-1|t-rollback'])
      expect(run.queries.find((q) => q.sql.includes('FROM threads t'))!.plan).toContain('messages_fts VIRTUAL TABLE')
      expect(ids(db, 'ner')).toEqual(['acc-1|t-rollback'])
    })

    it('answers with LIKE alone, on every handle, once a recipient could not be tokenized', () => {
      const ro = new GlassmailDB(dir, { readOnly: true })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const broken = vi
        .spyOn(db as unknown as { searchIndexTokens(text: string): string[] }, 'searchIndexTokens')
        .mockImplementation(() => {
          throw new Error('no temporary storage')
        })
      try {
        expect(ids(ro, 'wei')).toEqual([])
        storeNames()
        expect(warn).toHaveBeenCalledTimes(1)
        broken.mockRestore()

        for (const handle of [db, ro]) {
          const run = captureQueries(() => ids(handle, 'wei'))
          expect(run.result).toEqual(['acc-1|t-weinberg', 'acc-1|t-weiss'])
          expect(ids(handle, 'ukasz')).toEqual(['acc-1|t-lukasz'])
        }
        const likeOnly = captureQueries(() => ids(db, 'wei')).queries.find((q) => q.sql.includes('FROM threads t'))!
        expect(likeOnly.sql).not.toContain('messages_fts')

        // The next start refills the table from the search index and uses it again
        db.close()
        db = new GlassmailDB(dir)
        raw = db.db
        const refilled = captureQueries(() => ids(db, 'wei'))
        expect(refilled.result).toEqual(['acc-1|t-weinberg', 'acc-1|t-weiss'])
        expect(refilled.queries.find((q) => q.sql.includes('FROM threads t'))!.plan).toContain('messages_fts VIRTUAL TABLE')
        expect(ids(ro, 'ukasz')).toEqual(['acc-1|t-lukasz'])
      } finally {
        warn.mockRestore()
        ro.close()
      }
    })
  })
})

describe('searchThreads(attachmentType:) file_ext column, backfill, and selectivity probe', () => {
  it('extracts lowercase file extensions matching LOWER(filename) LIKE %.ext semantics', () => {
    expect(extractFileExt('report.PDF')).toBe('pdf')
    expect(extractFileExt('Q1.2026.XLSX')).toBe('xlsx')
    expect(extractFileExt('.pdf')).toBe('pdf')
    expect(extractFileExt('trailing.')).toBe('')
    expect(extractFileExt('Makefile')).toBe('')
    expect(extractFileExt('')).toBe('')
  })

  it('backfills file_ext on existing DBs and supports read-only opens on pre-migration DBs', () => {
    const att: Attachment = {
      id: 'att-mig-1',
      messageId: 'acc-1|mig-1',
      filename: 'Budget.Q4.XLSX',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      size: 1200,
      isInline: false
    }
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|mig-1',
        accountId: 'acc-1',
        threadId: 'acc-1|t-mig',
        remoteId: 'mig-1',
        hasAttachments: true,
        attachments: [att]
      }),
      't-mig'
    )

    // Populated on insert
    expect(raw.prepare('SELECT file_ext FROM attachments WHERE id = ?').get('att-mig-1')).toEqual({ file_ext: 'xlsx' })

    // Simulate pre-migration DB (NULL file_ext and missing flag) -> re-open backfills
    raw.exec("UPDATE attachments SET file_ext = NULL; DELETE FROM kv_settings WHERE key = 'migration:attachments_file_ext_v1'")
    raw.close()

    db = new GlassmailDB(dir)
    raw = db.db
    expect(raw.prepare('SELECT file_ext FROM attachments WHERE id = ?').get('att-mig-1')).toEqual({ file_ext: 'xlsx' })
    expect(db.searchThreads({ textQuery: '', attachmentType: 'xlsx' }).map((t) => t.id)).toEqual(['acc-1|t-mig'])

    // Simulate read-only open against a DB that doesn't have the file_ext column yet
    raw.exec('DROP INDEX idx_attachments_ext_date_thread')
    raw.exec('ALTER TABLE attachments DROP COLUMN file_ext')
    raw.close()

    const roDb = new GlassmailDB(dir, { readOnly: true })
    try {
      expect(roDb.searchThreads({ textQuery: '', attachmentType: 'xlsx' }).map((t) => t.id)).toEqual(['acc-1|t-mig'])
    } finally {
      roDb.db.close()
    }

    // Reopen read-write so afterEach can close cleanly and re-migrate
    db = new GlassmailDB(dir)
    raw = db.db
    expect(raw.prepare('SELECT file_ext FROM attachments WHERE id = ?').get('att-mig-1')).toEqual({ file_ext: 'xlsx' })
  })

  it('uses idx_attachments_ext_date_thread for selective extensions and falls back cleanly for common extensions', () => {
    // Seed 520 PDF attachments (above 500 selectivity limit) + 2 XLSX attachments (selective)
    raw.exec('BEGIN')
    const insThread = raw.prepare(
      `INSERT INTO threads (id, account_id, remote_thread_id, subject, snippet, last_message_at, message_count, has_attachments, folder_role)
       VALUES (?, 'acc-1', ?, ?, '', ?, 1, 1, 'inbox')`
    )
    const insMsg = raw.prepare(
      `INSERT INTO messages (id, account_id, thread_id, remote_id, from_json, subject, date, has_attachments, folder_role)
       VALUES (?, 'acc-1', ?, ?, '{"name":"S","email":"s@example.org"}', ?, ?, 1, 'inbox')`
    )
    const insAtt = raw.prepare(
      `INSERT INTO attachments (id, message_id, filename, mime_type, size, file_ext)
       VALUES (?, ?, ?, ?, 100, ?)`
    )
    for (let i = 0; i < 520; i++) {
      const tid = `acc-1|t-pdf-${i}`
      const mid = `acc-1|m-pdf-${i}`
      insThread.run(tid, `t-pdf-${i}`, `PDF ${i}`, 1_700_000_000_000 + i)
      insMsg.run(mid, tid, `m-pdf-${i}`, `PDF ${i}`, 1_700_000_000_000 + i)
      insAtt.run(`att-pdf-${i}`, mid, `doc-${i}.PDF`, 'application/pdf', 'pdf')
    }
    for (let i = 0; i < 2; i++) {
      const tid = `acc-1|t-xlsx-${i}`
      const mid = `acc-1|m-xlsx-${i}`
      insThread.run(tid, `t-xlsx-${i}`, `Sheet ${i}`, 1_700_000_100_000 + i)
      insMsg.run(mid, tid, `m-xlsx-${i}`, `Sheet ${i}`, 1_700_000_100_000 + i)
      insAtt.run(`att-xlsx-${i}`, mid, `sheet-${i}.XLSX`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx')
    }
    raw.exec('COMMIT')

    // Selective extension (xlsx): probe + main query both use COVERING INDEX idx_attachments_ext_date_thread
    const xlsxRun = captureQueries(() => db.searchThreads({ textQuery: '', hasAttachment: true, attachmentType: 'xlsx' }))
    expect(xlsxRun.result.map((t) => t.id)).toEqual(['acc-1|t-xlsx-1', 'acc-1|t-xlsx-0'])
    const xlsxProbe = xlsxRun.queries.find((q) => q.sql.includes('FROM attachments WHERE file_ext'))!
    const xlsxMain = xlsxRun.queries.find((q) => q.sql.includes('FROM threads t'))!
    expect(xlsxProbe.plan).toContain('COVERING INDEX idx_attachments_ext_date_thread')
    expect(xlsxMain.plan).toContain('COVERING INDEX idx_attachments_ext_date_thread')
    expect(xlsxMain.plan).not.toContain('SCAN t')

    // Common extension (pdf): probe triggers fallback to date-ordered thread scan + idx_attachments_message_id (no TEMP B-TREE)
    const pdfRun = captureQueries(() => db.searchThreads({ textQuery: '', hasAttachment: true, attachmentType: 'pdf' }))
    expect(pdfRun.result).toHaveLength(150)
    expect(pdfRun.result[0].id).toBe('acc-1|t-pdf-519')
    expect(pdfRun.result[149].id).toBe('acc-1|t-pdf-370')
    const pdfMain = pdfRun.queries.find((q) => q.sql.includes('FROM threads t'))!
    expect(pdfMain.plan).toContain('SCAN t USING INDEX idx_threads_date')
    expect(pdfMain.plan).toContain('SEARCH att USING INDEX idx_attachments_message_id')
    expect(pdfMain.plan).not.toContain('idx_attachments_ext_date_thread')
    expect(pdfMain.plan).not.toContain('TEMP B-TREE')
  })
})

describe('multi-account IN(...) planner trap in listThreads and searchThreads', () => {
  it('omits filter for all accounts, uses unary +t.account_id IN for multi-account subsets, and keeps indexed = for solo view', () => {
    for (const [idx, accId] of ['acc-1', 'acc-2', 'acc-3'].entries()) {
      const tid = `${accId}|t-wait`
      db.upsertMessageAndThread(
        makeMessage({
          id: `${accId}|m-wait`,
          accountId: accId,
          threadId: tid,
          remoteId: 'w1',
          isSent: true,
          folderRole: 'sent',
          hasAttachments: true,
          date: 1_700_000_000_000 + idx * 1000
        }),
        't-wait'
      )
      raw.prepare('UPDATE threads SET waiting_since = ? WHERE id = ?').run(1_700_000_000_000 + idx * 1000, tid)
    }

    // 1. All accounts -> omits t.account_id completely, uses idx_threads_date with no TEMP B-TREE
    const waitAll = captureQueries(() => db.listThreads({ mailbox: 'waiting', accountIds: ['acc-1', 'acc-2', 'acc-3'] }))
    expect(waitAll.result.map((t) => t.id)).toEqual(['acc-3|t-wait', 'acc-2|t-wait', 'acc-1|t-wait'])
    const waitAllQ = waitAll.queries.find((q) => q.sql.includes('waiting_since'))!
    expect(waitAllQ.sql).not.toContain('t.account_id IN')
    expect(waitAllQ.sql).not.toContain('t.account_id =')
    expect(waitAllQ.plan).toContain('SCAN t USING INDEX idx_threads_date')
    expect(waitAllQ.plan).not.toContain('TEMP B-TREE')

    // 2. Multi-account subset -> uses unary +t.account_id IN (?, ?), avoids planner trap, excludes acc-3
    const waitSub = captureQueries(() => db.listThreads({ mailbox: 'waiting', accountIds: ['acc-1', 'acc-2'] }))
    expect(waitSub.result.map((t) => t.id)).toEqual(['acc-2|t-wait', 'acc-1|t-wait'])
    const waitSubQ = waitSub.queries.find((q) => q.sql.includes('waiting_since'))!
    expect(waitSubQ.sql).toContain('+t.account_id IN (?,?)')
    expect(waitSubQ.plan).toContain('SCAN t USING INDEX idx_threads_date')
    expect(waitSubQ.plan).not.toContain('TEMP B-TREE')

    // 3. Multi-account subset in listThreads(sent) uses unary +t.account_id IN (?, ?) and excludes acc-3
    const sentSub = captureQueries(() => db.listThreads({ mailbox: 'sent', accountIds: ['acc-1', 'acc-2'] }))
    expect(sentSub.result.map((t) => t.id)).toEqual(['acc-2|t-wait', 'acc-1|t-wait'])
    const sentSubQ = sentSub.queries.find((q) => q.sql.includes('sent_date'))!
    expect(sentSubQ.sql).toContain('+t.account_id IN (?,?)')

    // 4. Multi-account subset in searchThreads(hasAttachment) -> avoids TEMP B-TREE and excludes acc-3
    const searchSub = captureQueries(() => db.searchThreads({ textQuery: '', hasAttachment: true }, ['acc-1', 'acc-2']))
    expect(searchSub.result.map((t) => t.id)).toEqual(['acc-2|t-wait', 'acc-1|t-wait'])
    const searchSubQ = searchSub.queries.find((q) => q.sql.includes('FROM threads t'))!
    expect(searchSubQ.sql).toContain('+t.account_id IN (?,?)')
    expect(searchSubQ.plan).toContain('SCAN t USING INDEX idx_threads_date')
    expect(searchSubQ.plan).not.toContain('TEMP B-TREE')

    // 4. Disabled account excluded even when caller passes all enabled accounts
    raw.prepare("UPDATE accounts SET is_enabled = 0 WHERE id = 'acc-3'").run()
    const searchEnabledOnly = captureQueries(() => db.searchThreads({ textQuery: '', hasAttachment: true }, ['acc-1', 'acc-2']))
    expect(searchEnabledOnly.result.map((t) => t.id)).toEqual(['acc-2|t-wait', 'acc-1|t-wait'])
    const searchEnabledQ = searchEnabledOnly.queries.find((q) => q.sql.includes('FROM threads t'))!
    expect(searchEnabledQ.plan).toContain('SCAN t USING INDEX idx_threads_date')
    expect(searchEnabledQ.plan).not.toContain('TEMP B-TREE')

    // 5. Single-account solo view -> keeps indexed t.account_id = ? on idx_threads_account_folder_received (no TEMP B-TREE)
    const soloInbox = captureQueries(() => db.listThreads({ mailbox: 'inbox', accountIds: ['acc-1'] }))
    const soloInboxQ = soloInbox.queries.find((q) => q.sql.includes("t.folder_role = 'inbox'"))!
    expect(soloInboxQ.sql).toContain('t.account_id = ?')
    expect(soloInboxQ.sql).not.toContain('+t.account_id')
    expect(soloInboxQ.plan).toContain('idx_threads_account_folder_received (account_id=? AND folder_role=?)')
    expect(soloInboxQ.plan).not.toContain('TEMP B-TREE')
  })
})
