import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: { openExternal: async () => undefined }
}))

import { CalendarManager, shouldBroadcastCalendarSync } from '../src/main/calendar/calendar-manager'
import { anchoredMicrosoftCalendarWindow, syncMicrosoftCalendar } from '../src/main/calendar/microsoft-calendar'
import { GlassmailDB } from '../src/main/db/database'
import { createGraphClient, microsoftSecretKey } from '../src/main/mail/microsoft-graph'
import type { SecretStore } from '../src/main/security/secrets'
import type { Account } from '../src/shared/types'

const account: Account = {
  id: 'ms-cal-1',
  provider: 'microsoft',
  name: 'Robin Roe',
  email: 'person@example.org',
  color: '#2563eb',
  signatureHtml: '',
  isEnabled: true,
  calendarEnabled: true,
  syncStatus: 'idle'
}

function makeSecrets(accountId: string): SecretStore {
  const vault = new Map<string, string>([
    [
      microsoftSecretKey(accountId),
      JSON.stringify({
        clientId: 'test-client',
        accessToken: 'token-1',
        refreshToken: 'refresh-1',
        expiresAt: Date.now() + 3600_000
      })
    ]
  ])
  return {
    get: (k: string) => vault.get(k) ?? null,
    set: (k: string, v: string) => void vault.set(k, v),
    delete: (k: string) => void vault.delete(k),
    has: (k: string) => vault.has(k)
  } as unknown as SecretStore
}

const jsonRes = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status })

let dir: string
let db: GlassmailDB
let secrets: SecretStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-ms-cal-delta-'))
  db = new GlassmailDB(dir)
  db.upsertAccount(account)
  secrets = makeSecrets(account.id)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('Microsoft Calendar delta sync', () => {
  it('anchors the rolling 120-day window to UTC midnight across the full day and shifts at midnight rollover', () => {
    const morning = Date.UTC(2026, 11, 20, 0, 5, 0)
    const lateNight = Date.UTC(2026, 11, 20, 23, 55, 0)
    const nextDay = Date.UTC(2026, 11, 21, 0, 5, 0)

    const w1 = anchoredMicrosoftCalendarWindow(morning)
    const w2 = anchoredMicrosoftCalendarWindow(lateNight)
    const w3 = anchoredMicrosoftCalendarWindow(nextDay)

    expect(w1).toEqual(w2)
    expect(w1.startAt).toBe(Date.UTC(2026, 10, 20, 0, 0, 0))
    expect(w1.endAt).toBe(Date.UTC(2027, 2, 20, 0, 0, 0))
    expect(w3.startAt - w1.startAt).toBe(86_400_000)
    expect(w3.endAt - w1.endAt).toBe(86_400_000)
  })

  it('performs initial delta sync with odata.maxpagesize=500, skips all SQLite writes on unchanged poll, and skips broadcast', async () => {
    const now = Date.UTC(2026, 11, 20, 10, 0, 0)
    const window = anchoredMicrosoftCalendarWindow(now)
    const calls: Array<{ url: string; prefer: string }> = []

    const deltaLink1 = 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=tok-1'
    const nextLink1 = 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$skiptoken=page-2'

    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
      const headers = (init.headers || {}) as Record<string, string>
      calls.push({ url: input, prefer: headers.Prefer || '' })
      const parsed = new URL(input)
      if (parsed.pathname.endsWith('/calendarView/delta')) {
        // Mirror Graph's documented restriction: $select/$filter/$orderby/$top are rejected on calendarView/delta
        for (const forbidden of ['$select', '$filter', '$orderby', '$top']) {
          if (parsed.searchParams.has(forbidden)) {
            return jsonRes({ error: { code: 'ErrorInvalidUrlQuery', message: `${forbidden} is not supported on delta.` } }, 400)
          }
        }
      }
      if (input.includes('/me/calendar?$select=name')) return jsonRes({ name: 'Work Calendar' })
      if (input === nextLink1) {
        return jsonRes({
          value: [
            {
              id: 'ev-2',
              iCalUId: 'uid-2',
              type: 'singleInstance',
              subject: 'Design Review',
              start: { dateTime: '2026-12-22T15:00:00.0000000' },
              end: { dateTime: '2026-12-22T16:00:00.0000000' }
            }
          ],
          '@odata.deltaLink': deltaLink1
        })
      }
      if (input.includes('/me/calendarView/delta?startDateTime=')) {
        return jsonRes({
          value: [
            {
              id: 'ev-1',
              iCalUId: 'uid-1',
              type: 'singleInstance',
              subject: 'Kickoff',
              start: { dateTime: '2026-12-21T14:00:00.0000000' },
              end: { dateTime: '2026-12-21T15:00:00.0000000' }
            },
            {
              id: 'master-ignored',
              iCalUId: 'uid-series',
              type: 'seriesMaster',
              subject: 'Weekly Master',
              start: { dateTime: '2026-12-21T09:00:00.0000000' },
              end: { dateTime: '2026-12-21T09:30:00.0000000' }
            }
          ],
          '@odata.nextLink': nextLink1
        })
      }
      if (input === deltaLink1) {
        return jsonRes({ value: [], '@odata.deltaLink': deltaLink1 })
      }
      throw new Error(`Unexpected URL: ${input}`)
    })

    const manager = new CalendarManager(db, secrets)

    // 1. Initial sync via CalendarManager
    const first = await manager.syncAllCalendars({ nowMs: now })
    expect(first).toEqual({ synced: 2, changed: true, errors: [], error: undefined })
    expect(shouldBroadcastCalendarSync(first)).toBe(true)

    const deltaReq = calls.find((c) => c.url.includes('/me/calendarView/delta?startDateTime='))!
    expect(deltaReq.prefer).toContain('outlook.timezone="UTC"')
    expect(deltaReq.prefer).toContain('odata.maxpagesize=500')
    expect(deltaReq.url).toContain(new Date(window.startAt).toISOString())
    expect(deltaReq.url).toContain(new Date(window.endAt).toISOString())

    const stored = db.listCalendarEvents(window.startAt, window.endAt, [account.id])
    expect(stored.map((e) => e.title).sort()).toEqual(['Design Review', 'Kickoff'])
    expect(stored[0].calendarName).toBe('Work Calendar')

    // 2. Unchanged 5-minute poll: 1 request directly to deltaLink, 0 SQLite calendar/kv writes, changed: false
    calls.length = 0
    const replaceSpy = vi.spyOn(db, 'replaceCalendarEventsInRange')
    const upsertSpy = vi.spyOn(db, 'upsertCalendarEvent')
    const upsertBatchSpy = vi.spyOn(db, 'upsertCalendarEventsBatch')
    const deleteSpy = vi.spyOn(db, 'deleteCalendarEventsByIdPrefix')
    const setKvSpy = vi.spyOn(db, 'setRawKv')

    const unchanged = await manager.syncAllCalendars({ nowMs: now + 5 * 60_000 })
    expect(unchanged).toEqual({ synced: 0, changed: false, errors: [], error: undefined })
    expect(shouldBroadcastCalendarSync(unchanged)).toBe(false)
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(deltaLink1)
    expect(calls[0].prefer).toContain('odata.maxpagesize=500')
    expect(replaceSpy).not.toHaveBeenCalled()
    expect(upsertSpy).not.toHaveBeenCalled()
    expect(upsertBatchSpy).not.toHaveBeenCalled()
    expect(deleteSpy).not.toHaveBeenCalled()
    expect(setKvSpy).not.toHaveBeenCalled()
  })

  it('applies incremental upserts, rescheduled occurrence replacement, and @removed single & recurring series deletions', async () => {
    const now = Date.UTC(2026, 11, 20, 10, 0, 0)
    const window = anchoredMicrosoftCalendarWindow(now)
    const graph = createGraphClient(account.id, secrets, { sleep: async () => undefined })

    const delta1 = 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=d1'
    const delta2 = 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=d2'

    vi.stubGlobal('fetch', async (input: string) => {
      if (input.includes('/me/calendar?$select=name')) return jsonRes({ name: 'Primary' })
      if (input.includes('/me/calendarView/delta?startDateTime=')) {
        return jsonRes({
          value: [
            {
              id: 'single-1',
              iCalUId: 'uid-s1',
              type: 'singleInstance',
              subject: 'Standup v1',
              start: { dateTime: '2026-12-21T10:00:00.0000000' },
              end: { dateTime: '2026-12-21T10:30:00.0000000' }
            },
            {
              id: 'single-del',
              iCalUId: 'uid-sdel',
              type: 'singleInstance',
              subject: 'Cancelled Coffee',
              start: { dateTime: '2026-12-21T11:00:00.0000000' },
              end: { dateTime: '2026-12-21T11:30:00.0000000' }
            },
            {
              id: 'occ-move',
              iCalUId: 'uid-move',
              type: 'occurrence',
              seriesMasterId: 'master-keep',
              subject: 'Movable Sync',
              start: { dateTime: '2026-12-22T10:00:00.0000000' },
              end: { dateTime: '2026-12-22T11:00:00.0000000' }
            },
            {
              id: 'master-drop',
              iCalUId: 'uid-drop-series',
              type: 'seriesMaster',
              subject: 'Series To Drop'
            },
            {
              id: 'occ-drop-1',
              iCalUId: 'uid-drop-series',
              type: 'occurrence',
              seriesMasterId: 'master-drop',
              subject: 'Series To Drop',
              start: { dateTime: '2026-12-23T09:00:00.0000000' },
              end: { dateTime: '2026-12-23T09:30:00.0000000' }
            },
            {
              id: 'occ-drop-2',
              iCalUId: 'uid-drop-series',
              type: 'occurrence',
              seriesMasterId: 'master-drop',
              subject: 'Series To Drop',
              start: { dateTime: '2026-12-30T09:00:00.0000000' },
              end: { dateTime: '2026-12-30T09:30:00.0000000' }
            }
          ],
          '@odata.deltaLink': delta1
        })
      }
      if (input === delta1) {
        return jsonRes({
          value: [
            // Updated single event
            {
              id: 'single-1',
              iCalUId: 'uid-s1',
              type: 'singleInstance',
              subject: 'Standup v2',
              start: { dateTime: '2026-12-21T10:00:00.0000000' },
              end: { dateTime: '2026-12-21T10:30:00.0000000' }
            },
            // New single event
            {
              id: 'single-new',
              iCalUId: 'uid-snew',
              type: 'singleInstance',
              subject: 'Added Lunch',
              start: { dateTime: '2026-12-24T12:00:00.0000000' },
              end: { dateTime: '2026-12-24T13:00:00.0000000' }
            },
            // Rescheduled occurrence (different startAt -> old row must be replaced, not duplicated)
            {
              id: 'occ-move',
              iCalUId: 'uid-move',
              type: 'exception',
              seriesMasterId: 'master-keep',
              subject: 'Movable Sync (Moved)',
              start: { dateTime: '2026-12-22T14:00:00.0000000' },
              end: { dateTime: '2026-12-22T15:00:00.0000000' }
            },
            // Single event removed
            { id: 'single-del', '@removed': { reason: 'deleted' } },
            // Entire recurring series removed via its seriesMasterId
            { id: 'master-drop', '@removed': { reason: 'deleted' } }
          ],
          '@odata.deltaLink': delta2
        })
      }
      throw new Error(`Unexpected URL: ${input}`)
    })

    const initial = await syncMicrosoftCalendar(account, graph, db, { nowMs: now })
    expect(initial).toEqual({ synced: 5, changed: true })

    const incremental = await syncMicrosoftCalendar(account, graph, db, { nowMs: now + 5 * 60_000 })
    expect(incremental).toEqual({ synced: 3, changed: true })

    const events = db.listCalendarEvents(window.startAt, window.endAt, [account.id])
    expect(events.map((e) => e.title).sort()).toEqual(['Added Lunch', 'Movable Sync (Moved)', 'Standup v2'])
    expect(events.find((e) => e.title === 'Movable Sync (Moved)')?.startAt).toBe(Date.UTC(2026, 11, 22, 14, 0, 0))
  })

  it('resets and runs full replace on midnight window rollover, syncRange change, forceFull, and 410/400 delta errors', async () => {
    const day1 = Date.UTC(2026, 11, 20, 23, 55, 0)
    const day2 = Date.UTC(2026, 11, 21, 0, 5, 0)
    const graph = createGraphClient(account.id, secrets, { sleep: async () => undefined })

    const deltaTok = (n: number) => `https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=t${n}`
    let fullCount = 0
    let failNextDeltaWith: number | null = null

    vi.stubGlobal('fetch', async (input: string) => {
      if (input.includes('/me/calendar?$select=name')) return jsonRes({ name: 'Primary' })
      if (input.includes('/me/calendarView/delta?startDateTime=')) {
        fullCount += 1
        return jsonRes({
          value: [
            {
              id: `ev-full-${fullCount}`,
              iCalUId: `uid-${fullCount}`,
              type: 'singleInstance',
              subject: `Full ${fullCount}`,
              start: { dateTime: '2026-12-22T10:00:00.0000000' },
              end: { dateTime: '2026-12-22T11:00:00.0000000' }
            }
          ],
          '@odata.deltaLink': deltaTok(fullCount)
        })
      }
      if (input.includes('$deltatoken=')) {
        if (failNextDeltaWith !== null) {
          const status = failNextDeltaWith
          failNextDeltaWith = null
          return jsonRes({ error: { code: 'SyncStateNotFound', message: 'Delta token expired' } }, status)
        }
        return jsonRes({ value: [], '@odata.deltaLink': input })
      }
      throw new Error(`Unexpected URL: ${input}`)
    })

    // 1. Initial sync on day 1
    await syncMicrosoftCalendar(account, graph, db, { nowMs: day1 })
    expect(fullCount).toBe(1)

    // 2. Midnight rollover onto day 2 -> anchored window shifts -> full replace
    const afterMidnight = await syncMicrosoftCalendar(account, graph, db, { nowMs: day2 })
    expect(afterMidnight).toEqual({ synced: 1, changed: true })
    expect(fullCount).toBe(2)

    // 3. 410 SyncStateNotFound on delta poll -> resets and falls back to full replace
    failNextDeltaWith = 410
    const after410 = await syncMicrosoftCalendar(account, graph, db, { nowMs: day2 + 5 * 60_000 })
    expect(after410).toEqual({ synced: 1, changed: true })
    expect(fullCount).toBe(3)

    // 4. 400 invalid delta token -> resets and falls back to full replace
    failNextDeltaWith = 400
    const after400 = await syncMicrosoftCalendar(account, graph, db, { nowMs: day2 + 10 * 60_000 })
    expect(after400).toEqual({ synced: 1, changed: true })
    expect(fullCount).toBe(4)

    // 5. Subsequent poll with fresh token is unchanged (changed: false)
    const afterRecover = await syncMicrosoftCalendar(account, graph, db, { nowMs: day2 + 15 * 60_000 })
    expect(afterRecover).toEqual({ synced: 0, changed: false })
    expect(fullCount).toBe(4)

    // 6. syncRange requesting a different date range triggers full replace for that range
    const manager = new CalendarManager(db, secrets)
    const otherStart = Date.UTC(2027, 5, 1)
    const otherEnd = Date.UTC(2027, 6, 1)
    const rangeRes = await manager.syncRange(otherStart, otherEnd, [account.id])
    expect(rangeRes.synced).toBe(1)
    expect(fullCount).toBe(5)

    // 7. forceFull inside same window triggers full replace
    await syncMicrosoftCalendar(account, graph, db, { nowMs: day2 + 20 * 60_000, forceFull: true })
    expect(fullCount).toBe(6)

    // 8. Deleting the account removes microsoft_cal_delta:<accountId>
    expect(db.getRawKv(`microsoft_cal_delta:${account.id}`)).not.toBeNull()
    db.deleteAccount(account.id)
    expect(db.getRawKv(`microsoft_cal_delta:${account.id}`)).toBeNull()
  })

  it('merges seriesMaster details into reduced occurrences (in any order) and propagates seriesMaster renames on incremental delta', async () => {
    const now = Date.UTC(2026, 11, 20, 10, 0, 0)
    const window = anchoredMicrosoftCalendarWindow(now)
    const graph = createGraphClient(account.id, secrets, { sleep: async () => undefined })

    const delta1 = 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=rec-1'
    const delta2 = 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=rec-2'

    vi.stubGlobal('fetch', async (input: string) => {
      const parsed = new URL(input)
      if (parsed.pathname.endsWith('/calendarView/delta') && parsed.searchParams.has('$select')) {
        return jsonRes({ error: { code: 'ErrorInvalidUrlQuery', message: '$select not supported' } }, 400)
      }
      if (input.includes('/me/calendar?$select=name')) return jsonRes({ name: 'Primary' })
      if (input.includes('/me/calendarView/delta?startDateTime=')) {
        return jsonRes({
          value: [
            // Reduced occurrence arriving BEFORE its seriesMaster (only id, type, seriesMasterId, start, end!)
            {
              id: 'occ-1',
              type: 'occurrence',
              seriesMasterId: 'master-1',
              start: { dateTime: '2026-12-21T15:00:00.0000000' },
              end: { dateTime: '2026-12-21T16:00:00.0000000' }
            },
            // The seriesMaster carrying subject, location, attendees, onlineMeeting, iCalUId
            {
              id: 'master-1',
              iCalUId: 'uid-weekly-sync',
              type: 'seriesMaster',
              subject: 'Weekly Engineering Sync',
              location: { displayName: 'Room 4B' },
              organizer: { emailAddress: { name: 'Pat', address: 'pat@example.org' } },
              attendees: [
                { emailAddress: { name: 'Robin', address: account.email }, type: 'required', status: { response: 'accepted' } }
              ],
              onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/weekly' }
            },
            // Second reduced occurrence arriving AFTER its seriesMaster
            {
              id: 'occ-2',
              type: 'occurrence',
              seriesMasterId: 'master-1',
              start: { dateTime: '2026-12-28T15:00:00.0000000' },
              end: { dateTime: '2026-12-28T16:00:00.0000000' }
            }
          ],
          '@odata.deltaLink': delta1
        })
      }
      if (input === delta1) {
        // User renamed the recurring series and changed room -> Graph emits only the updated seriesMaster
        return jsonRes({
          value: [
            {
              id: 'master-1',
              iCalUId: 'uid-weekly-sync',
              type: 'seriesMaster',
              subject: 'Weekly Platform Sync',
              location: { displayName: 'Room 9C' },
              organizer: { emailAddress: { name: 'Pat', address: 'pat@example.org' } },
              attendees: [
                { emailAddress: { name: 'Robin', address: account.email }, type: 'required', status: { response: 'accepted' } }
              ],
              onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/weekly' }
            }
          ],
          '@odata.deltaLink': delta2
        })
      }
      throw new Error(`Unexpected URL: ${input}`)
    })

    const initial = await syncMicrosoftCalendar(account, graph, db, { nowMs: now })
    expect(initial).toEqual({ synced: 2, changed: true })
    const initialEvents = db.listCalendarEvents(window.startAt, window.endAt, [account.id])
    expect(initialEvents).toHaveLength(2)
    for (const ev of initialEvents) {
      expect(ev.title).toBe('Weekly Engineering Sync')
      expect(ev.location).toBe('Room 4B')
      expect(ev.meetingUrl).toBe('https://teams.microsoft.com/l/meetup-join/weekly')
      expect(ev.remoteId).toBe('uid-weekly-sync')
      expect(ev.attendees).toHaveLength(1)
    }

    // Incremental rename propagates from seriesMaster to all tracked non-exception occurrences
    const renamed = await syncMicrosoftCalendar(account, graph, db, { nowMs: now + 5 * 60_000 })
    expect(renamed).toEqual({ synced: 2, changed: true })
    const updatedEvents = db.listCalendarEvents(window.startAt, window.endAt, [account.id])
    expect(updatedEvents.map((e) => [e.title, e.location])).toEqual([
      ['Weekly Platform Sync', 'Room 9C'],
      ['Weekly Platform Sync', 'Room 9C']
    ])
  })
})
