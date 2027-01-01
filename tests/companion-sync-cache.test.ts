import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { CompanionBridge } from '../src/main/companion/bridge'
import { SyncManager } from '../src/main/mail/sync-manager'
import type { Account, CalendarEvent, DataUpdateTopic, Folder, Message } from '../src/shared/types'

const imapSyncMock = vi.hoisted(() => ({
  handler: null as ((account: Account, db: GlassmailDB) => Promise<{ synced: number }>) | null
}))

vi.mock('../src/main/mail/imap-sync', async () => {
  const actual = await vi.importActual<typeof import('../src/main/mail/imap-sync')>('../src/main/mail/imap-sync')
  return {
    ...actual,
    syncImapAccount: async (account: Account, _secrets: unknown, database: GlassmailDB) => {
      if (imapSyncMock.handler) return imapSyncMock.handler(account, database)
      return { synced: 0 }
    }
  }
})

type Reply = { status: number; body: Record<string, unknown> }

const HOUR = 3_600_000
const DAY = 24 * HOUR

let dir: string
let db: GlassmailDB
let bridge: CompanionBridge

const route = (target: CompanionBridge, path: string, body: Record<string, unknown> = {}): Promise<Reply> =>
  (target as unknown as { route(p: string, b: unknown): Promise<Reply> }).route(path, body)

function makeAccount(id: string, provider: Account['provider'] = 'imap'): Account {
  return {
    id,
    provider,
    name: `Account ${id}`,
    email: `${id}@example.com`,
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle'
  } as Account
}

function addFolder(accountId: string, name: string, opts: { role?: Folder['role']; isHidden?: boolean } = {}): Folder {
  const folder: Folder = {
    id: `${accountId}|${name}`,
    accountId,
    remoteId: name,
    name,
    path: name,
    role: opts.role ?? 'custom',
    unreadCount: 0,
    totalCount: 0,
    sortOrder: 0
  }
  db.upsertFolder(folder)
  if (opts.isHidden) db.updateFolderPrefs(folder.id, { isHidden: true })
  return folder
}

let msgSeq = 0
function addMessage(
  accountId: string,
  threadKey: string,
  overrides: Partial<Message> = {}
): string {
  const seq = ++msgSeq
  const threadId = `${accountId}|${threadKey}`
  db.upsertMessageAndThread(
    {
      id: `${accountId}|m-${seq}`,
      accountId,
      threadId,
      remoteId: `r-${seq}`,
      messageIdHeader: `<m-${seq}@example.com>`,
      from: { name: 'Alex Morgan', email: 'alex@partner.example' },
      to: [{ name: 'Owner', email: `${accountId}@example.com` }],
      cc: [],
      bcc: [],
      subject: `Subject ${threadKey}`,
      snippet: `Snippet ${seq}`,
      bodyText: `Body ${seq}`,
      bodyHtml: `<p>Body ${seq}</p>`,
      date: Date.now() - 10_000 + seq,
      isRead: false,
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
    } as Message,
    threadKey
  )
  return threadId
}

function addCalendarEvent(accountId: string, id: string, startAt: number, title = 'Team Standup'): void {
  const ev: CalendarEvent = {
    id: `${accountId}|cal|${id}`,
    accountId,
    calendarId: 'primary',
    calendarName: 'Primary',
    remoteId: id,
    title,
    description: 'Weekly sync notes',
    location: 'Room A',
    startAt,
    endAt: startAt + HOUR,
    allDay: false,
    attendees: [{ name: 'Jordan Lee', email: 'jordan@partner.example', status: 'accepted' }],
    status: 'confirmed',
    source: 'local',
    readOnly: false
  }
  db.upsertCalendarEvent(ev)
}

function makeBridge(database: GlassmailDB): CompanionBridge {
  const secrets = { get: () => undefined, set: () => undefined, delete: () => undefined }
  const syncManager = {
    syncThreadMutationToRemote: async () => undefined,
    createFolder: async (input: { accountId: string; name: string }) => {
      const f = addFolder(input.accountId, input.name)
      return { ok: true, folder: f }
    }
  }
  return new CompanionBridge(database, secrets as never, syncManager as never, () => undefined)
}

beforeEach(() => {
  msgSeq = 0
  dir = mkdtempSync(join(tmpdir(), 'everybox-sync-cache-'))
  db = new GlassmailDB(dir)
  db.upsertAccount(makeAccount('acc-1', 'imap'))
  db.upsertAccount(makeAccount('acc-2', 'gmail'))
  db.setRawKv('companion_bridge_enabled', '1')
  addFolder('acc-1', 'Inbox', { role: 'inbox' })
  addFolder('acc-1', 'Receipts')
  addFolder('acc-1', 'Private', { isHidden: true })
  addFolder('acc-2', 'Inbox', { role: 'inbox' })

  const now = Date.now()
  addMessage('acc-1', 't-1')
  addMessage('acc-1', 't-2', { folderRole: 'archive', folderName: 'Archive' })
  addMessage('acc-1', 't-hidden', { folderRole: 'archive', folderName: 'Archive', labels: ['Private'] })
  addMessage('acc-2', 't-other')
  addCalendarEvent('acc-1', 'ev-1', now + 2 * HOUR)
  addCalendarEvent('acc-2', 'ev-2', now + 4 * HOUR)

  bridge = makeBridge(db)
})

afterEach(() => {
  imapSyncMock.handler = null
  vi.useRealTimers()
  vi.restoreAllMocks()
  db.db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('CompanionBridge /sync revision-guarded metadata cache', () => {
  it('skips listThreads, listFolders, and listCalendarEvents on unchanged polls and matches uncached tokens byte-for-byte', async () => {
    const listThreadsSpy = vi.spyOn(db, 'listThreads')
    const listFoldersSpy = vi.spyOn(db, 'listFolders')
    const listCalendarSpy = vi.spyOn(db, 'listCalendarEvents')

    // Cold poll populates cache
    const first = await route(bridge, '/sync', { accountId: 'acc-1', includeCalendar: true })
    expect(first.status).toBe(200)
    expect(first.body.unchanged).toBe(false)
    expect(typeof first.body.mailSyncToken).toBe('string')
    expect(typeof first.body.calendarFingerprint).toBe('string')
    expect(listThreadsSpy).toHaveBeenCalledTimes(6) // inbox + 5 extra folders
    expect(listCalendarSpy).toHaveBeenCalledTimes(1)

    // Compare against a completely fresh bridge with no cache
    const uncachedBridge = makeBridge(db)
    const fresh = await route(uncachedBridge, '/sync', { accountId: 'acc-1', includeCalendar: true })
    expect(first.body.mailSyncToken).toBe(fresh.body.mailSyncToken)
    expect(first.body.calendarFingerprint).toBe(fresh.body.calendarFingerprint)
    expect(first.body.inboxThreadIds).toEqual(fresh.body.inboxThreadIds)
    expect(first.body.inboxTruncated).toBe(fresh.body.inboxTruncated)

    // Reset spies and run repeated unchanged polls -> zero DB scans
    listThreadsSpy.mockClear()
    listFoldersSpy.mockClear()
    listCalendarSpy.mockClear()

    for (let i = 0; i < 3; i++) {
      const unchanged = await route(bridge, '/sync', {
        accountId: 'acc-1',
        includeCalendar: true,
        mailSyncToken: first.body.mailSyncToken,
        calendarFingerprint: first.body.calendarFingerprint
      })
      expect(unchanged.status).toBe(200)
      expect(unchanged.body).toMatchObject({
        ok: true,
        unchanged: true,
        mailSyncToken: fresh.body.mailSyncToken,
        calendarFingerprint: fresh.body.calendarFingerprint,
        inboxThreadIds: fresh.body.inboxThreadIds,
        inboxTruncated: fresh.body.inboxTruncated,
        threads: [],
        calendarEvents: [],
        calendarSynced: false
      })
    }

    expect(listThreadsSpy).not.toHaveBeenCalled()
    expect(listFoldersSpy).not.toHaveBeenCalled()
    expect(listCalendarSpy).not.toHaveBeenCalled()

    // Unchanged poll with includeCalendar:false omits calendarFingerprint and still hits mail cache
    const noCal = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      mailSyncToken: first.body.mailSyncToken
    })
    expect(noCal.status).toBe(200)
    expect(noCal.body.unchanged).toBe(true)
    expect(noCal.body.calendarFingerprint).toBeUndefined()
    expect(listThreadsSpy).not.toHaveBeenCalled()
    expect(listCalendarSpy).not.toHaveBeenCalled()
  })

  it('isolates per-account mail revisions and keys entries by includeFolders and limit', async () => {
    const first1 = await route(bridge, '/sync', { accountId: 'acc-1', includeCalendar: true })
    const first2 = await route(bridge, '/sync', { accountId: 'acc-2', includeCalendar: true })

    const listThreadsSpy = vi.spyOn(db, 'listThreads')
    const listCalendarSpy = vi.spyOn(db, 'listCalendarEvents')

    // Mutate acc-1 mail and bump only acc-1
    addMessage('acc-1', 't-new')
    bridge.bumpMailRevision('acc-1')

    // acc-2 stays cached -> 0 DB queries
    const acc2Unchanged = await route(bridge, '/sync', {
      accountId: 'acc-2',
      includeCalendar: true,
      mailSyncToken: first2.body.mailSyncToken,
      calendarFingerprint: first2.body.calendarFingerprint
    })
    expect(acc2Unchanged.body.unchanged).toBe(true)
    expect(listThreadsSpy).not.toHaveBeenCalled()
    expect(listCalendarSpy).not.toHaveBeenCalled()

    // acc-1 misses cache and picks up the new thread with byte-for-byte identical token to uncached bridge
    const acc1Changed = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: true,
      mailSyncToken: first1.body.mailSyncToken,
      calendarFingerprint: first1.body.calendarFingerprint
    })
    expect(acc1Changed.body.unchanged).toBe(false)
    expect(acc1Changed.body.inboxThreadIds).toContain('acc-1|t-new')
    expect(listThreadsSpy).toHaveBeenCalledTimes(6)

    const fresh1 = await route(makeBridge(db), '/sync', { accountId: 'acc-1', includeCalendar: true })
    expect(acc1Changed.body.mailSyncToken).toBe(fresh1.body.mailSyncToken)
    expect(acc1Changed.body.calendarFingerprint).toBe(fresh1.body.calendarFingerprint)

    // Different includeFolders or limit must miss and compute their own matching tokens
    listThreadsSpy.mockClear()
    const noFolders = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      includeFolders: false,
      mailSyncToken: acc1Changed.body.mailSyncToken
    })
    expect(noFolders.body.unchanged).toBe(false)
    expect(listThreadsSpy).toHaveBeenCalledTimes(1)
    const freshNoFolders = await route(makeBridge(db), '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      includeFolders: false
    })
    expect(noFolders.body.mailSyncToken).toBe(freshNoFolders.body.mailSyncToken)

    listThreadsSpy.mockClear()
    const smallLimit = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      limit: 25,
      mailSyncToken: acc1Changed.body.mailSyncToken
    })
    expect(listThreadsSpy).toHaveBeenCalledTimes(6)
    expect(smallLimit.body.mailSyncToken).toBe(acc1Changed.body.mailSyncToken)
  })

  it('recomputes only calendar on bumpCalendarRevision() while keeping mail cache warm', async () => {
    const first = await route(bridge, '/sync', { accountId: 'acc-1', includeCalendar: true })
    const listThreadsSpy = vi.spyOn(db, 'listThreads')
    const listCalendarSpy = vi.spyOn(db, 'listCalendarEvents')

    addCalendarEvent('acc-1', 'ev-new', Date.now() + 5 * HOUR, 'Design Review')
    bridge.bumpCalendarRevision()

    const after = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: true,
      mailSyncToken: first.body.mailSyncToken,
      calendarFingerprint: first.body.calendarFingerprint
    })
    expect(after.status).toBe(200)
    expect(after.body.unchanged).toBe(false)
    expect(after.body.threads).toEqual([])
    expect(after.body.folders).toBeUndefined()
    expect(after.body.calendarSynced).toBe(true)
    expect((after.body.calendarEvents as Array<{ title: string }>).map((e) => e.title)).toContain('Design Review')
    // Mail was unchanged and cached, so zero listThreads queries ran
    expect(listThreadsSpy).not.toHaveBeenCalled()
    expect(listCalendarSpy).toHaveBeenCalledTimes(1)

    const fresh = await route(makeBridge(db), '/sync', { accountId: 'acc-1', includeCalendar: true })
    expect(after.body.calendarFingerprint).toBe(fresh.body.calendarFingerprint)

    // Subsequent poll with updated fingerprint hits cache completely
    listThreadsSpy.mockClear()
    listCalendarSpy.mockClear()
    const settled = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: true,
      mailSyncToken: after.body.mailSyncToken,
      calendarFingerprint: after.body.calendarFingerprint
    })
    expect(settled.body.unchanged).toBe(true)
    expect(listThreadsSpy).not.toHaveBeenCalled()
    expect(listCalendarSpy).not.toHaveBeenCalled()
  })

  it('invalidates calendar cache across UTC calendar day bucket rollovers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const day1 = Date.UTC(2026, 6, 10, 23, 55, 0)
    vi.setSystemTime(day1)

    // Put an event right at the +35d boundary for day2 (outside day1's window, inside day2's window)
    addCalendarEvent('acc-1', 'ev-horizon', day1 + 35 * DAY + 30 * 60_000, 'Horizon Event')
    bridge.invalidateSyncCache()

    const first = await route(bridge, '/sync', { accountId: 'acc-1', includeCalendar: true })
    expect((first.body.calendarEvents as Array<{ title: string }>).map((e) => e.title)).not.toContain('Horizon Event')

    const listThreadsSpy = vi.spyOn(db, 'listThreads')
    const listCalendarSpy = vi.spyOn(db, 'listCalendarEvents')

    // Same UTC day -> cache hit
    vi.setSystemTime(day1 + 2 * 60_000)
    const sameDay = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: true,
      mailSyncToken: first.body.mailSyncToken,
      calendarFingerprint: first.body.calendarFingerprint
    })
    expect(sameDay.body.unchanged).toBe(true)
    expect(listCalendarSpy).not.toHaveBeenCalled()

    // Cross UTC midnight -> calendar day bucket changes, calendar recomputes and sees Horizon Event
    vi.setSystemTime(Date.UTC(2026, 6, 11, 1, 0, 0))
    const nextDay = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: true,
      mailSyncToken: first.body.mailSyncToken,
      calendarFingerprint: first.body.calendarFingerprint
    })
    expect(nextDay.body.unchanged).toBe(false)
    expect((nextDay.body.calendarEvents as Array<{ title: string }>).map((e) => e.title)).toContain('Horizon Event')
    expect(listCalendarSpy).toHaveBeenCalledTimes(1)
    expect(listThreadsSpy).not.toHaveBeenCalled()
  })

  it('automatically invalidates when an inbox thread snooze expires (nextSnoozeExpiryAt <= now)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = Date.UTC(2026, 6, 10, 12, 0, 0)
    vi.setSystemTime(start)

    const snoozeUntil = start + 10 * 60_000
    db.snoozeThreads(['acc-1|t-1'], snoozeUntil)
    bridge.invalidateSyncCache()

    const first = await route(bridge, '/sync', { accountId: 'acc-1', includeCalendar: false })
    expect(first.body.inboxThreadIds).not.toContain('acc-1|t-1')

    const listThreadsSpy = vi.spyOn(db, 'listThreads')

    // 1 ms before expiry -> still a cache hit
    vi.setSystemTime(snoozeUntil - 1)
    const beforeExpiry = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      mailSyncToken: first.body.mailSyncToken
    })
    expect(beforeExpiry.body.unchanged).toBe(true)
    expect(listThreadsSpy).not.toHaveBeenCalled()

    // At expiry -> cache auto-invalidates without any manual revision bump
    vi.setSystemTime(snoozeUntil)
    const atExpiry = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      mailSyncToken: first.body.mailSyncToken
    })
    expect(atExpiry.body.unchanged).toBe(false)
    expect(atExpiry.body.inboxThreadIds).toContain('acc-1|t-1')
    expect(listThreadsSpy).toHaveBeenCalledTimes(6)

    const fresh = await route(makeBridge(db), '/sync', { accountId: 'acc-1', includeCalendar: false })
    expect(atExpiry.body.mailSyncToken).toBe(fresh.body.mailSyncToken)
  })

  it('invalidates via invalidateForTopics (mail, folders/hidden-folder, calendar, settings) and leaves cache warm on unrelated topics', async () => {
    const first = await route(bridge, '/sync', { accountId: 'acc-1', includeCalendar: true })
    const listThreadsSpy = vi.spyOn(db, 'listThreads')
    const listCalendarSpy = vi.spyOn(db, 'listCalendarEvents')

    // Unrelated topics & idle status-only account heartbeats leave cache warm
    bridge.invalidateForTopics(['habits'])
    bridge.invalidateForTopics(['reminders'])
    bridge.invalidateForTopics(['accounts'])
    const stillWarm = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: true,
      mailSyncToken: first.body.mailSyncToken,
      calendarFingerprint: first.body.calendarFingerprint
    })
    expect(stillWarm.body.unchanged).toBe(true)
    expect(listThreadsSpy).not.toHaveBeenCalled()
    expect(listCalendarSpy).not.toHaveBeenCalled()

    // Hiding/unhiding a folder + folders topic invalidates mail cache
    db.updateFolderPrefs('acc-1|Receipts', { isHidden: true })
    bridge.invalidateForTopics(['folders'])
    const afterHide = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: true,
      mailSyncToken: first.body.mailSyncToken,
      calendarFingerprint: first.body.calendarFingerprint
    })
    expect(afterHide.body.unchanged).toBe(false)
    expect((afterHide.body.folders as Array<{ name: string }>).map((f) => f.name)).not.toContain('Receipts')
    expect(listThreadsSpy).toHaveBeenCalledTimes(6)

    // Settings topic invalidates both mail and calendar
    listThreadsSpy.mockClear()
    listCalendarSpy.mockClear()
    bridge.invalidateForTopics(['settings'])
    const afterSettings = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: true,
      mailSyncToken: afterHide.body.mailSyncToken,
      calendarFingerprint: afterHide.body.calendarFingerprint
    })
    // Same underlying data -> recomputes both and returns unchanged:true
    expect(afterSettings.body.unchanged).toBe(true)
    expect(listThreadsSpy).toHaveBeenCalledTimes(6)
    expect(listCalendarSpy).toHaveBeenCalledTimes(1)
  })

  it('invalidates automatically on bridge-originated mutations (/mutate, /snooze, /folders/create, /calendar/create, /calendar/delete, setEnabled)', async () => {
    const first = await route(bridge, '/sync', { accountId: 'acc-1', includeCalendar: true })

    // /mutate read
    await route(bridge, '/mutate', { threadId: 'acc-1|t-1', action: 'read' })
    const afterMutate = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: true,
      mailSyncToken: first.body.mailSyncToken,
      calendarFingerprint: first.body.calendarFingerprint
    })
    expect(afterMutate.body.unchanged).toBe(false)
    expect(afterMutate.body.mailSyncToken).not.toBe(first.body.mailSyncToken)

    // /snooze
    const snoozeUntil = Date.now() + 2 * HOUR
    await route(bridge, '/snooze', { threadIds: ['acc-1|t-1'], until: snoozeUntil })
    const afterSnooze = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: true,
      mailSyncToken: afterMutate.body.mailSyncToken,
      calendarFingerprint: afterMutate.body.calendarFingerprint
    })
    expect(afterSnooze.body.unchanged).toBe(false)
    expect(afterSnooze.body.inboxThreadIds).not.toContain('acc-1|t-1')

    // /folders/create
    await route(bridge, '/folders/create', { accountId: 'acc-1', name: 'Taxes' })
    const afterFolder = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: true,
      mailSyncToken: afterSnooze.body.mailSyncToken,
      calendarFingerprint: afterSnooze.body.calendarFingerprint
    })
    expect(afterFolder.body.unchanged).toBe(false)
    expect((afterFolder.body.folders as Array<{ name: string }>).map((f) => f.name)).toContain('Taxes')

    // /calendar/create
    const created = await route(bridge, '/calendar/create', {
      accountId: 'acc-1',
      title: 'Bridge Event',
      startAt: Date.now() + 3 * HOUR,
      endAt: Date.now() + 4 * HOUR
    })
    expect(created.status).toBe(200)
    const afterCalCreate = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: true,
      mailSyncToken: afterFolder.body.mailSyncToken,
      calendarFingerprint: afterFolder.body.calendarFingerprint
    })
    expect(afterCalCreate.body.unchanged).toBe(false)
    expect(afterCalCreate.body.calendarFingerprint).not.toBe(afterFolder.body.calendarFingerprint)

    // /calendar/delete
    await route(bridge, '/calendar/delete', { eventId: created.body.id })
    const afterCalDelete = await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: true,
      mailSyncToken: afterCalCreate.body.mailSyncToken,
      calendarFingerprint: afterCalCreate.body.calendarFingerprint
    })
    expect(afterCalDelete.body.unchanged).toBe(false)
    expect(afterCalDelete.body.calendarFingerprint).toBe(afterFolder.body.calendarFingerprint)

    // setEnabled clears cache
    const listThreadsSpy = vi.spyOn(db, 'listThreads')
    ;(bridge as unknown as { start(): void }).start = () => undefined
    bridge.setEnabled(true)
    await route(bridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      mailSyncToken: afterCalDelete.body.mailSyncToken
    })
    expect(listThreadsSpy).toHaveBeenCalledTimes(6)
  })

  it('invalidates /sync cache on flag-only, deletion-only, folder-only, and partial-error background syncs while staying warm on idle syncs', async () => {
    const receivedTopics: Array<DataUpdateTopic[] | undefined> = []
    const secrets = { get: () => undefined, set: () => undefined, delete: () => undefined }
    const syncManager = new SyncManager(db, secrets as never, (topics) => {
      receivedTopics.push(topics)
      wiredBridge.invalidateForTopics(topics)
    })
    const wiredBridge = new CompanionBridge(db, secrets as never, syncManager, () => undefined)

    // Populate initial /sync cache
    const initial = await route(wiredBridge, '/sync', { accountId: 'acc-1', includeCalendar: false })
    expect(initial.status).toBe(200)
    expect(initial.body.inboxThreadIds).toEqual(['acc-1|t-1'])
    let token = String(initial.body.mailSyncToken)

    // 1. Truly idle IMAP sync (same flags, live remoteId present, existing folder metadata unchanged) -> stays cached
    imapSyncMock.handler = async (acc, database) => {
      database.upsertFolder({
        id: `${acc.id}|Receipts`,
        accountId: acc.id,
        remoteId: 'Receipts',
        name: 'Receipts',
        path: 'Receipts',
        role: 'custom',
        unreadCount: 0,
        totalCount: 1
      })
      database.updateLocalMessageFlagsById('acc-1|m-1', false, false)
      database.reconcileFolderMessages(acc.id, 'inbox', ['r-1'])
      return { synced: 0 }
    }
    receivedTopics.length = 0
    await syncManager.syncAccount('acc-1')
    expect(receivedTopics.every((t) => Array.isArray(t) && t.length === 1 && t[0] === 'accounts')).toBe(true)

    const listThreadsSpy = vi.spyOn(db, 'listThreads')
    const afterIdle = await route(wiredBridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      mailSyncToken: token
    })
    expect(afterIdle.body.unchanged).toBe(true)
    expect(listThreadsSpy).not.toHaveBeenCalled()

    // 2. Flag-only IMAP sync (read + star changed in another client, synced=0, quiet=true) -> invalidates cache
    imapSyncMock.handler = async (_acc, database) => {
      database.updateLocalMessageFlagsById('acc-1|m-1', true, true)
      return { synced: 0 }
    }
    receivedTopics.length = 0
    await syncManager.syncAccount('acc-1', { quiet: true })
    expect(receivedTopics).toContainEqual(['threads', 'counts', 'accounts', 'folders'])

    const afterFlags = await route(wiredBridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      mailSyncToken: token
    })
    expect(afterFlags.body.unchanged).toBe(false)
    expect(afterFlags.body.mailSyncToken).not.toBe(token)
    const flagThreads = afterFlags.body.threads as Array<{ id: string; isRead: boolean; isStarred: boolean }>
    expect(flagThreads.find((t) => t.id === 'acc-1|t-1')).toMatchObject({ isRead: true, isStarred: true })
    token = String(afterFlags.body.mailSyncToken)

    // 3. Folder-prune-only IMAP sync (folder deleted on server, synced=0) -> invalidates cache
    imapSyncMock.handler = async (acc, database) => {
      database.pruneMissingFolders(acc.id, ['Private'])
      return { synced: 0 }
    }
    receivedTopics.length = 0
    await syncManager.syncAccount('acc-1')
    expect(receivedTopics).toContainEqual(['threads', 'counts', 'accounts', 'folders'])

    const afterPrune = await route(wiredBridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      mailSyncToken: token
    })
    expect(afterPrune.body.unchanged).toBe(false)
    expect((afterPrune.body.folders as Array<{ name: string }>).map((f) => f.name)).not.toContain('Receipts')
    token = String(afterPrune.body.mailSyncToken)

    // 4. Deletion-only IMAP sync (reconcileFolderMessages removes deleted mail, synced=0) -> invalidates cache
    imapSyncMock.handler = async (acc, database) => {
      database.reconcileFolderMessages(acc.id, 'inbox', [])
      return { synced: 0 }
    }
    receivedTopics.length = 0
    await syncManager.syncAccount('acc-1')
    expect(receivedTopics).toContainEqual(['threads', 'counts', 'accounts', 'folders'])

    const afterDelete = await route(wiredBridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      mailSyncToken: token
    })
    expect(afterDelete.body.unchanged).toBe(false)
    expect(afterDelete.body.inboxThreadIds).toEqual([])
    expect(afterDelete.body.mailSyncToken).not.toBe(token)
    token = String(afterDelete.body.mailSyncToken)

    // 5. Partial-error catch path: folder added then sync throws -> still invalidates cache
    imapSyncMock.handler = async (acc, database) => {
      database.upsertFolder({
        id: `${acc.id}|Projects`,
        accountId: acc.id,
        remoteId: 'Projects',
        name: 'Projects',
        path: 'Projects',
        role: 'custom',
        unreadCount: 0,
        totalCount: 0
      })
      throw new Error('connection reset')
    }
    receivedTopics.length = 0
    await syncManager.syncAccount('acc-1')
    expect(receivedTopics).toContainEqual(['threads', 'counts', 'folders'])

    const afterPartialErr = await route(wiredBridge, '/sync', {
      accountId: 'acc-1',
      includeCalendar: false,
      mailSyncToken: token
    })
    expect(afterPartialErr.body.unchanged).toBe(false)
    expect((afterPartialErr.body.folders as Array<{ name: string }>).map((f) => f.name)).toContain('Projects')

    syncManager.stop()
  })
})

describe('meetings on the phone', () => {
  const sync = async (calendarFingerprint?: string) => {
    const { body } = await route(bridge, '/sync', { accountId: 'acc-1', includeCalendar: true, calendarFingerprint })
    return body as unknown as { calendarFingerprint: string; calendarEvents: CalendarEvent[] }
  }

  it('are sent again when only the answer to one changed', async () => {
    const before = await sync()
    const event = db.getCalendarEventById('acc-1|cal|ev-1')!
    db.upsertCalendarEvent({ ...event, attendees: event.attendees.map((a) => ({ ...a, status: 'declined' })) })
    const after = await sync(before.calendarFingerprint)
    expect(after.calendarFingerprint).not.toBe(before.calendarFingerprint)
    expect(after.calendarEvents[0]).toMatchObject({ status: 'confirmed', attendees: [{ status: 'declined' }] })
  })

  it('cannot repeat on a calendar kept only on the computer', async () => {
    const startAt = Date.now() + HOUR
    const res = await route(bridge, '/calendar/create', { accountId: 'acc-1', title: 'Yoga', startAt, endAt: startAt + HOUR, recurrence: 'FREQ=WEEKLY' })
    expect(res).toMatchObject({ status: 400, body: { error: expect.stringContaining('cannot repeat') } })
  })
})
