import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'os'

class FakeExpoSqliteDb {
  private readonly raw: DatabaseSync
  constructor() {
    this.raw = new DatabaseSync(':memory:')
  }
  execSync(sql: string): void {
    this.raw.exec(sql)
  }
  runSync(sql: string, params?: unknown[]): { changes: number; lastInsertRowId: number } {
    const stmt = this.raw.prepare(sql)
    const res = stmt.run(...((params ?? []) as never[]))
    return { changes: Number(res.changes), lastInsertRowId: Number(res.lastInsertRowid) }
  }
  getFirstSync<T>(sql: string, params?: unknown[]): T | null {
    const stmt = this.raw.prepare(sql)
    return (stmt.get(...((params ?? []) as never[])) as T | undefined) ?? null
  }
  getAllSync<T>(sql: string, params?: unknown[]): T[] {
    const stmt = this.raw.prepare(sql)
    return stmt.all(...((params ?? []) as never[])) as T[]
  }
  withTransactionSync(fn: () => void): void {
    this.raw.exec('BEGIN;')
    try {
      fn()
      this.raw.exec('COMMIT;')
    } catch (err) {
      this.raw.exec('ROLLBACK;')
      throw err
    }
  }
  close(): void {
    this.raw.close()
  }
}

const vault = new Map<string, string>()
const mockSyncCompanionAccount = vi.fn()
const mockSyncAllCalendars = vi.fn()
const mockSyncGmailAccount = vi.fn()

vi.mock('react-native', () => ({
  PermissionsAndroid: {
    PERMISSIONS: { POST_NOTIFICATIONS: 'android.permission.POST_NOTIFICATIONS' },
    request: vi.fn(async () => 'granted')
  }
}))
vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => new Uint8Array(n).fill(0xab)
}))
vi.mock('expo-sqlite', () => ({
  defaultDatabaseDirectory: tmpdir(),
  openDatabaseSync: () => new FakeExpoSqliteDb(),
  deleteDatabaseSync: () => undefined
}))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  getSecret: async (k: string) => vault.get(k) ?? null,
  setSecret: async (k: string, v: string) => {
    vault.set(k, v)
    return true
  },
  deleteSecret: async (k: string) => void vault.delete(k),
  httpsGetWithoutRedirects: vi.fn(),
  configureBackgroundSync: vi.fn(async () => undefined),
  ensureNotificationChannels: vi.fn(async () => undefined),
  mailCheckFinished: vi.fn(),
  notifyNewMail: vi.fn(async () => undefined),
  setInstantNotifications: vi.fn(async () => undefined),
  testImapConnection: vi.fn(async () => ({ ok: true })),
  syncImapAccount: vi.fn(),
  applyImapMutation: vi.fn(),
  applyImapMutations: vi.fn(),
  sendImapMessage: vi.fn()
}))
vi.mock('expo-auth-session', () => ({ refreshAsync: vi.fn() }))
vi.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: () => undefined }))
vi.mock('../apps/mobile/src/sync/oauthClients', () => ({
  getValidOAuthAccessToken: vi.fn(async () => 'test-access-token'),
  forgetOAuthAccount: vi.fn(async () => undefined),
  saveOAuthTokens: vi.fn(async () => undefined),
  signInWithGooglePkce: vi.fn(),
  signInWithMicrosoftPkce: vi.fn()
}))
vi.mock('../apps/mobile/src/sync/companionClient', () => ({
  syncCompanionAccount: (...args: unknown[]) => mockSyncCompanionAccount(...args),
  applyCompanionMutation: vi.fn(),
  sendCompanionMessage: vi.fn(),
  companionSecretKey: (id: string) => `comp:${id}`,
  planCompanionAccounts: vi.fn(() => []),
  saveCompanionToken: vi.fn(async () => undefined)
}))
vi.mock('../apps/mobile/src/sync/gmailRest', () => ({
  syncGmailAccount: (...args: unknown[]) => mockSyncGmailAccount(...args),
  applyGmailMutation: vi.fn(),
  sendGmailMessage: vi.fn()
}))
vi.mock('../apps/mobile/src/data/attachmentFiles', () => ({
  discardPickedFiles: vi.fn(),
  readFileBase64: vi.fn(async () => ''),
  readFileChunkBase64: vi.fn(async () => '')
}))
vi.mock('../apps/mobile/src/sync/calendarSync', () => ({
  syncAllCalendars: (...args: unknown[]) => mockSyncAllCalendars(...args),
  createRemoteOrLocalEvent: vi.fn(),
  deleteRemoteOrLocalEvent: vi.fn(),
  isPublicHttpsUrl: vi.fn(() => true)
}))

const mobileDb = await import('../apps/mobile/src/db/mobileDatabase')
const { checkMail } = await import('../apps/mobile/src/sync/syncCoordinator')
const { checkMailQuietly, syncCalendarsQuietly, useMobileStore } = await import(
  '../apps/mobile/src/store/useMobileStore'
)

describe('Mobile calendar refresh parity', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    await mobileDb.openMobileDb()
    const db = mobileDb.getMobileDb()
    db.execSync(
      'DELETE FROM drafts; DELETE FROM calendar_events; DELETE FROM mutation_guards; DELETE FROM offline_queue; DELETE FROM messages; DELETE FROM threads; DELETE FROM accounts;'
    )
    mobileDb.upsertAccount({
      id: 'acc-comp',
      provider: 'companion',
      name: 'Work Companion',
      email: 'alex@example.com',
      username: 'desk-acc-1',
      imapHost: 'http://127.0.0.1:47832',
      color: '#3B82F6',
      icon: 'briefcase',
      signatureHtml: '',
      isEnabled: true,
      calendarEnabled: true,
      syncStatus: 'idle'
    })
    mobileDb.upsertAccount({
      id: 'acc-gmail',
      provider: 'gmail',
      name: 'Personal Gmail',
      email: 'alex.personal@example.com',
      color: '#10B981',
      icon: 'home',
      signatureHtml: '',
      isEnabled: true,
      calendarEnabled: true,
      syncStatus: 'idle'
    })
    useMobileStore.setState({
      initialized: true,
      isDemoMode: false,
      accounts: mobileDb.listAccounts(),
      threads: [],
      calendarEvents: [],
      calendarSyncErrors: [],
      isCalendarSyncing: false
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('companionOnly checkMail skips non-companion accounts and updates UI calendarEvents on add and full prune', async () => {
    const now = Date.now()
    const startAt = now + 3_600_000
    const endAt = startAt + 1_800_000

    mockSyncCompanionAccount.mockResolvedValueOnce({
      messages: [],
      calendarEvents: [
        {
          id: 'comp|acc-comp|ev-1',
          accountId: 'acc-comp',
          calendarId: 'primary',
          calendarName: 'Work Companion',
          remoteId: 'ev-1',
          title: 'Project Review',
          description: '',
          location: 'Room A',
          startAt,
          endAt,
          allDay: false,
          attendees: [],
          source: 'companion'
        }
      ],
      mailSyncToken: 'tok-1',
      inboxThreadIds: [],
      inboxTruncated: false,
      calendarFingerprint: 'fp-1',
      calendarSynced: true,
      unchanged: false
    })

    await checkMailQuietly({ forceFull: true, companionOnly: true })

    expect(mockSyncGmailAccount).not.toHaveBeenCalled()
    expect(mockSyncCompanionAccount).toHaveBeenCalledTimes(1)
    expect(useMobileStore.getState().calendarEvents.map((e) => e.title)).toEqual(['Project Review'])

    // Now desktop deletes the last meeting (calendarSynced: true, calendarEvents: [])
    mockSyncCompanionAccount.mockResolvedValueOnce({
      messages: [],
      calendarEvents: [],
      mailSyncToken: 'tok-1',
      inboxThreadIds: [],
      inboxTruncated: false,
      calendarFingerprint: 'fp-empty',
      calendarSynced: true,
      unchanged: false
    })

    const changedCount = await checkMail({ forceFull: true, companionOnly: true })
    expect(changedCount).toBeGreaterThanOrEqual(1)

    // Re-run through checkMailQuietly so store reloads and clears the deleted meeting
    mockSyncCompanionAccount.mockResolvedValueOnce({
      messages: [],
      calendarEvents: [],
      mailSyncToken: 'tok-1',
      inboxThreadIds: [],
      inboxTruncated: false,
      calendarFingerprint: 'fp-empty',
      calendarSynced: true,
      unchanged: false
    })
    await checkMailQuietly({ forceFull: true, companionOnly: true })
    expect(useMobileStore.getState().calendarEvents).toEqual([])
  })

  it('keeps an event the desktop had no room for in its reply', async () => {
    const startAt = Date.now() + 3_600_000
    const row = (id: string) => ({
      id: `comp|acc-comp|${id}`,
      accountId: 'acc-comp',
      calendarId: 'primary',
      calendarName: 'Work Companion',
      remoteId: id,
      title: id,
      description: '',
      location: '',
      startAt,
      endAt: startAt + 1_800_000,
      allDay: false,
      attendees: [],
      source: 'companion'
    })
    const reply = { messages: [], mailSyncToken: 'tok-1', inboxThreadIds: [], inboxTruncated: false, calendarFingerprint: 'fp', calendarSynced: true, unchanged: false }
    const titles = () => useMobileStore.getState().calendarEvents.map((e) => e.title).sort()
    mockSyncCompanionAccount.mockResolvedValueOnce({ ...reply, calendarEvents: [row('near'), row('far')] })
    await checkMailQuietly({ forceFull: true, companionOnly: true })
    mockSyncCompanionAccount.mockResolvedValueOnce({ ...reply, calendarCut: true, calendarEvents: [row('near'), row('new')] })
    await checkMailQuietly({ forceFull: true, companionOnly: true })
    expect(titles()).toEqual(['far', 'near', 'new'])
    mockSyncCompanionAccount.mockResolvedValueOnce({ ...reply, calendarEvents: [row('near')] })
    await checkMailQuietly({ forceFull: true, companionOnly: true })
    expect(titles()).toEqual(['near'])
  })

  it('syncCalendarsQuietly reloads UI even when all events are pruned (synced === 0) and respects cooldown', async () => {
    const now = Date.now()
    mobileDb.upsertCalendarEvents([
      {
        id: 'gcal|acc-gmail|stale-1',
        accountId: 'acc-gmail',
        calendarId: 'primary',
        calendarName: 'Personal Gmail',
        remoteId: 'stale-1',
        title: 'Cancelled Check-in',
        description: '',
        location: '',
        startAt: now + 3_600_000,
        endAt: now + 5_400_000,
        allDay: false,
        attendees: [],
        source: 'google'
      }
    ])
    useMobileStore.setState({
      calendarEvents: mobileDb.loadCalendarEventsForUi(mobileDb.listAccounts())
    })
    expect(useMobileStore.getState().calendarEvents).toHaveLength(1)

    // Direct calendar sync prunes the cancelled meeting, returning synced: 0
    mockSyncAllCalendars.mockImplementationOnce(async () => {
      mobileDb.pruneCalendarEvents('acc-gmail', 'google', [])
      return { synced: 0, errors: [] }
    })

    await syncCalendarsQuietly({ force: true })
    expect(mockSyncAllCalendars).toHaveBeenCalledTimes(1)
    expect(useMobileStore.getState().calendarEvents).toEqual([])

    // Immediate non-forced call is gated by cooldown
    await syncCalendarsQuietly()
    expect(mockSyncAllCalendars).toHaveBeenCalledTimes(1)
  })

  it('triggerCalendarSync forces both direct and companion calendar refreshes', async () => {
    const now = Date.now()
    mockSyncAllCalendars.mockResolvedValueOnce({ synced: 0, errors: [] })
    mockSyncCompanionAccount.mockResolvedValueOnce({
      messages: [],
      calendarEvents: [
        {
          id: 'comp|acc-comp|ev-2',
          accountId: 'acc-comp',
          calendarId: 'primary',
          calendarName: 'Work Companion',
          remoteId: 'ev-2',
          title: 'Client Sync',
          description: '',
          location: '',
          startAt: now + 1_800_000,
          endAt: now + 3_600_000,
          allDay: false,
          attendees: [],
          source: 'companion'
        }
      ],
      mailSyncToken: 'tok-2',
      inboxThreadIds: [],
      inboxTruncated: false,
      calendarFingerprint: 'fp-2',
      calendarSynced: true,
      unchanged: false
    })

    await useMobileStore.getState().triggerCalendarSync()

    expect(mockSyncAllCalendars).toHaveBeenCalledTimes(1)
    expect(mockSyncCompanionAccount).toHaveBeenCalledTimes(1)
    expect(useMobileStore.getState().isCalendarSyncing).toBe(false)
    expect(useMobileStore.getState().calendarEvents.map((e) => e.title)).toEqual(['Client Sync'])
  })
})

describe('a conversation opened from search', () => {
  const store = () => useMobileStore.getState()
  const thread = (n: number) => ({ id: `acc-gmail::t${n}`, accountId: 'acc-gmail', subject: `Number ${n}`, snippet: '', latestFromName: 'Pat', latestFromEmail: 'pat@example.org', lastMessageAt: n, messageCount: 1, isRead: true, isStarred: false, isReplied: false, hasAttachments: false, category: 'people' as const, folderRole: 'inbox' as const, trackersBlocked: 0 })
  // One more than the lists keep in memory, so the oldest is only in the database
  const old = 'acc-gmail::t1'
  const holds = (id: string) => store().threads.some((t) => t.id === id)

  it('is read from the database when it is too old for the lists, and stays open when they are loaded again', async () => {
    vi.useFakeTimers()
    await mobileDb.openMobileDb()
    mobileDb.upsertSyncedThreadsAndMessages(Array.from({ length: 302 }, (_, i) => thread(i + 1)), [])
    store().reloadThreadsFromDb()
    expect(holds(old)).toBe(false)

    store().openStoredThread(old)
    expect(store().threads.find((t) => t.id === old)?.subject).toBe('Number 1')
    store().reloadThreadsFromDb()
    store().reloadFromDb()
    expect(holds(old)).toBe(true)
    // What the reader offers works on it
    store().toggleStarThread(old)
    expect(mobileDb.loadThreadsByIds([old])[0].isStarred).toBe(true)

    // The next one opened takes its place, and one that is gone stays not found
    store().openStoredThread('acc-gmail::t2')
    store().openStoredThread('acc-gmail::nowhere')
    store().reloadThreadsFromDb()
    expect([old, 'acc-gmail::t2', 'acc-gmail::nowhere'].map(holds)).toEqual([false, false, false])
  })
})
