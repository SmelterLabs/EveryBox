import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// Minimal SQLite adapter matching expo-sqlite's sync API over Node's built-in node:sqlite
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

let fakeDb: FakeExpoSqliteDb | null = null
const vault = new Map<string, string>()
const testDbDir = mkdtempSync(join(tmpdir(), 'everybox-mobile-test-'))

afterAll(() => {
  fakeDb?.close()
  fakeDb = null
  rmSync(testDbDir, { recursive: true, force: true })
})

vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => new Uint8Array(n).fill(0xab)
}))
vi.mock('expo-sqlite', () => ({
  get defaultDatabaseDirectory() {
    return testDbDir.replace(/\\/g, '/')
  },
  openDatabaseSync: () => {
    fakeDb = new FakeExpoSqliteDb()
    return fakeDb
  },
  deleteDatabaseSync: () => undefined
}))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  getSecret: async (k: string) => vault.get(k) ?? null,
  setSecret: async (k: string, v: string) => {
    vault.set(k, v)
    return true
  },
  deleteSecret: async (k: string) => void vault.delete(k),
  httpsGetWithoutRedirects: vi.fn()
}))
vi.mock('expo-auth-session', () => ({ refreshAsync: vi.fn() }))
vi.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: () => undefined }))
vi.mock('../apps/mobile/src/sync/oauthClients', () => ({
  getValidOAuthAccessToken: vi.fn(async () => 'test-access-token')
}))

const mobileDb = await import('../apps/mobile/src/db/mobileDatabase')
const { syncMicrosoftAccount } = await import('../apps/mobile/src/sync/graphDelta')
const { syncGmailAccount } = await import('../apps/mobile/src/sync/gmailRest')
const { buildEmailDocument } = await import('../apps/mobile/src/components/emailDocument')
const { EVERYBOX_THEMES } = await import('../packages/shared/src/themes')

describe('mobile DB: Sent isolation, incremental thread recomputation & folder counts', () => {
  beforeEach(async () => {
    await mobileDb.openMobileDb()
    const db = mobileDb.getMobileDb()
    db.execSync('DELETE FROM drafts; DELETE FROM calendar_events; DELETE FROM mutation_guards; DELETE FROM offline_queue; DELETE FROM messages; DELETE FROM threads; DELETE FROM accounts;')
    mobileDb.upsertAccount({
      id: 'acc-1',
      provider: 'imap',
      name: 'Work',
      email: 'me@example.com',
      color: '#3B82F6',
      icon: 'briefcase',
      signatureHtml: '',
      isEnabled: true,
      calendarEnabled: true,
      syncStatus: 'idle'
    })
  })

  it('keeps Sent-only threads in Sent and never coerces them into Inbox', () => {
    const now = Date.now()
    mobileDb.upsertSyncedThreadsAndMessages(
      [
        {
          id: 't-inbox',
          accountId: 'acc-1',
          subject: 'Hello from Alex',
          snippet: 'Hi there',
          latestFromName: 'Alex',
          latestFromEmail: 'alex@example.com',
          lastMessageAt: now - 10_000,
          messageCount: 1,
          isRead: false,
          isStarred: false,
          isReplied: false,
          hasAttachments: false,
          category: 'people',
          folderRole: 'inbox',
          trackersBlocked: 0
        },
        {
          id: 't-sent',
          accountId: 'acc-1',
          subject: 'Outbound proposal',
          snippet: 'Sent you the proposal',
          latestFromName: 'Me',
          latestFromEmail: 'me@example.com',
          lastMessageAt: now - 5_000,
          messageCount: 1,
          isRead: true,
          isStarred: false,
          isReplied: true,
          hasAttachments: false,
          category: 'people',
          folderRole: 'sent',
          trackersBlocked: 0
        }
      ],
      [
        {
          id: 'm-1',
          threadId: 't-inbox',
          accountId: 'acc-1',
          remoteUid: 10,
          remoteFolder: 'INBOX',
          folderRole: 'inbox',
          messageIdHeader: '<m-1@example.com>',
          fromName: 'Alex',
          fromEmail: 'alex@example.com',
          toLabel: 'to you',
          subject: 'Hello from Alex',
          snippet: 'Hi there',
          bodyText: 'Hi there',
          bodyHtml: '',
          attachmentsJson: '[]',
          sentAt: now - 10_000,
          isSelf: false,
          isRead: false,
          isStarred: false,
          isReplied: false
        },
        {
          id: 'm-2',
          threadId: 't-sent',
          accountId: 'acc-1',
          remoteUid: 20,
          remoteFolder: 'Sent',
          folderRole: 'sent',
          messageIdHeader: '<m-2@example.com>',
          fromName: 'Me',
          fromEmail: 'me@example.com',
          toLabel: 'to Sam',
          subject: 'Outbound proposal',
          snippet: 'Sent you the proposal',
          bodyText: 'Sent you the proposal',
          bodyHtml: '',
          attachmentsJson: '[]',
          sentAt: now - 5_000,
          isSelf: true,
          isRead: true,
          isStarred: false,
          isReplied: true
        }
      ]
    )

    const loaded = mobileDb.loadThreadsForUi(mobileDb.listAccounts())
    const inbox = loaded.filter((t) => t.folderRole === 'inbox')
    const sent = loaded.filter((t) => t.folderRole === 'sent')
    expect(inbox.map((t) => t.id)).toEqual(['t-inbox'])
    expect(sent.map((t) => t.id)).toEqual(['t-sent'])

    const counts = mobileDb.loadFolderCounts()
    expect(counts.inbox).toBe(1)
    expect(counts.sent).toBe(1)
    expect(mobileDb.loadUnreadCountsByAccount()['acc-1']).toBe(1)
  })

  it('recomputes thread aggregates from all stored messages when an incremental Sent reply arrives', () => {
    const now = Date.now()
    // 1. Initial Inbox message arrives
    mobileDb.upsertSyncedThreadsAndMessages(
      [
        {
          id: 't-conv',
          accountId: 'acc-1',
          subject: 'Trip tomorrow',
          snippet: 'Are we still on?',
          latestFromName: 'Maya',
          latestFromEmail: 'maya@example.com',
          lastMessageAt: now - 60_000,
          messageCount: 1,
          isRead: true,
          isStarred: true,
          isReplied: false,
          hasAttachments: false,
          category: 'people',
          folderRole: 'inbox',
          trackersBlocked: 0
        }
      ],
      [
        {
          id: 'm-in',
          threadId: 't-conv',
          accountId: 'acc-1',
          remoteUid: 101,
          remoteFolder: 'INBOX',
          folderRole: 'inbox',
          messageIdHeader: '<in@example.com>',
          fromName: 'Maya',
          fromEmail: 'maya@example.com',
          toLabel: 'to you',
          subject: 'Trip tomorrow',
          snippet: 'Are we still on?',
          bodyText: 'Are we still on?',
          bodyHtml: '',
          attachmentsJson: '[]',
          sentAt: now - 60_000,
          isSelf: false,
          isRead: true,
          isStarred: true,
          isReplied: false
        }
      ]
    )

    // 2. Incremental sync brings ONLY the user's Sent reply (partial batch)
    mobileDb.upsertSyncedThreadsAndMessages(
      [
        {
          id: 't-conv',
          accountId: 'acc-1',
          subject: 'Re: Trip tomorrow',
          snippet: 'Yes, see you at 9!',
          latestFromName: 'Me',
          latestFromEmail: 'me@example.com',
          lastMessageAt: now,
          messageCount: 1, // partial batch only saw 1 message!
          isRead: true,
          isStarred: false,
          isReplied: true,
          hasAttachments: false,
          category: 'people',
          folderRole: 'sent', // partial batch only saw Sent!
          trackersBlocked: 0
        }
      ],
      [
        {
          id: 'm-out',
          threadId: 't-conv',
          accountId: 'acc-1',
          remoteUid: 202,
          remoteFolder: 'Sent',
          folderRole: 'sent',
          messageIdHeader: '<out@example.com>',
          fromName: 'Me',
          fromEmail: 'me@example.com',
          toLabel: 'to Maya',
          subject: 'Re: Trip tomorrow',
          snippet: 'Yes, see you at 9!',
          bodyText: 'Yes, see you at 9!',
          bodyHtml: '',
          attachmentsJson: '[]',
          sentAt: now,
          isSelf: true,
          isRead: true,
          isStarred: false,
          isReplied: true
        }
      ]
    )

    const loaded = mobileDb.loadThreadsForUi(mobileDb.listAccounts())
    const conv = loaded.find((t) => t.id === 't-conv')
    expect(conv).toBeDefined()
    // Must STILL be in Inbox, with count 2, starred preserved, external sender Maya, and "You: " snippet!
    expect(conv?.folderRole).toBe('inbox')
    expect(conv?.messageCount).toBe(2)
    expect(conv?.isStarred).toBe(true)
    expect(conv?.isReplied).toBe(true)
    expect(conv?.latestFrom.email).toBe('maya@example.com')
    expect(conv?.snippet).toBe('You: Yes, see you at 9!')
  })

  it('prunes deleted calendar events and persists/deletes local drafts', () => {
    const now = Date.now()
    mobileDb.upsertCalendarEvents([
      {
        id: 'comp|acc-1|ev-1',
        accountId: 'acc-1',
        calendarId: 'primary',
        calendarName: 'Work',
        remoteId: 'ev-1',
        title: 'Kept meeting',
        description: '',
        location: '',
        startAt: now,
        endAt: now + 3600_000,
        allDay: false,
        attendees: [],
        source: 'companion'
      },
      {
        id: 'comp|acc-1|ev-2',
        accountId: 'acc-1',
        calendarId: 'primary',
        calendarName: 'Work',
        remoteId: 'ev-2',
        title: 'Deleted on desktop',
        description: '',
        location: '',
        startAt: now + 7200_000,
        endAt: now + 10800_000,
        allDay: false,
        attendees: [],
        source: 'companion'
      }
    ])

    mobileDb.pruneCalendarEvents('acc-1', 'companion', ['comp|acc-1|ev-1'])
    const remaining = mobileDb.loadCalendarEventsForUi(mobileDb.listAccounts(), now - 3600_000, now + 86400_000)
    expect(remaining.map((e) => e.id)).toEqual(['comp|acc-1|ev-1'])

    mobileDb.saveDraft({
      id: 'draft-1',
      accountId: 'acc-1',
      toText: 'sam@example.com',
      ccText: 'alex@example.com',
      bccText: '',
      subject: 'Flight info',
      bodyText: 'Landing at 5pm'
    })
    expect(mobileDb.listDrafts()).toHaveLength(1)
    expect(mobileDb.getDraft('draft-1')?.subject).toBe('Flight info')
    mobileDb.deleteDraft('draft-1')
    expect(mobileDb.listDrafts()).toHaveLength(0)
  })
})

describe('Microsoft Graph Delta sync: tombstones, flag updates, pagination, and 410 expiry', () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('follows @odata.nextLink, captures @removed tombstones and partial flag updates', async () => {
    const calls: string[] = []
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      const u = String(url)
      calls.push(u)
      if (calls.length === 1) {
        return new Response(
          JSON.stringify({
            value: [
              { id: 'msg-removed', '@removed': { reason: 'deleted' } },
              { id: 'msg-flagged', isRead: true, flag: { flagStatus: 'flagged' } }
            ],
            '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=page2'
          }),
          { status: 200 }
        )
      }
      return new Response(
        JSON.stringify({
          value: [
            {
              id: 'msg-new',
              conversationId: 'conv-1',
              subject: 'Welcome',
              bodyPreview: 'Hello',
              from: { emailAddress: { name: 'Pat', address: 'pat@example.com' } },
              toRecipients: [{ emailAddress: { name: 'Me', address: 'me@example.com' } }],
              ccRecipients: [{ emailAddress: { name: 'CC', address: 'cc@example.com' } }],
              receivedDateTime: '2026-12-10T10:00:00Z',
              isRead: false,
              flag: { flagStatus: 'notFlagged' },
              hasAttachments: false,
              body: { contentType: 'text', content: 'Hello' }
            }
          ],
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=final'
        }),
        { status: 200 }
      )
    }) as typeof fetch

    const res = await syncMicrosoftAccount({
      account: {
        id: 'ms-1',
        provider: 'microsoft',
        name: 'MS',
        email: 'me@example.com',
        color: '#3B82F6',
        icon: 'mail',
        signatureHtml: '',
        isEnabled: true,
        calendarEnabled: true,
        syncStatus: 'idle'
      },
      accountEmail: 'me@example.com',
      deltaLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=old'
    })

    expect(calls).toHaveLength(2)
    expect(res.removedRemoteIds).toEqual(['msg-removed'])
    expect(res.flagUpdates).toEqual([{ remoteId: 'msg-flagged', isRead: true, isStarred: true }])
    expect(res.messages).toHaveLength(1)
    expect(res.messages[0].ccAddresses).toEqual([{ name: 'CC', email: 'cc@example.com' }])
    expect(res.deltaLink).toContain('$deltatoken=final')
  })

  it('signals deltaExpired on HTTP 410 Gone', async () => {
    globalThis.fetch = vi.fn(async () => new Response('Gone', { status: 410 })) as typeof fetch
    const res = await syncMicrosoftAccount({
      account: {
        id: 'ms-1',
        provider: 'microsoft',
        name: 'MS',
        email: 'me@example.com',
        color: '#3B82F6',
        icon: 'mail',
        signatureHtml: '',
        isEnabled: true,
        calendarEnabled: true,
        syncStatus: 'idle'
      },
      accountEmail: 'me@example.com',
      deltaLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=expired'
    })
    expect(res.deltaExpired).toBe(true)
    expect(res.deltaLink).toBeNull()
  })
})

describe('Gmail REST sync: error propagation & DRAFT folder mapping', () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('propagates 429 rate-limit errors instead of resetting historyId', async () => {
    globalThis.fetch = vi.fn(async () => new Response('Rate limited', { status: 429 })) as typeof fetch
    await expect(
      syncGmailAccount({
        account: {
          id: 'gm-1',
          provider: 'gmail',
          name: 'Gmail',
          email: 'me@example.com',
          color: '#3B82F6',
          icon: 'mail',
          signatureHtml: '',
          isEnabled: true,
          calendarEnabled: true,
          syncStatus: 'idle'
        },
        historyId: '12345'
      })
    ).rejects.toThrow(/429/)
  })
})

describe('Mobile email dark-mode normalization & light-canvas toggle', () => {
  it('injects dark-mode normalization CSS when dark and supports forceLightCanvas override', () => {
    const darkTheme = Object.values(EVERYBOX_THEMES).find((t) => t.isDark)!
    const html = '<div style="background-color:#ffffff;color:#000000">Hello dark mode</div><img src="https://example.com/a.png">'

    const darkDoc = buildEmailDocument(html, { allowRemoteImages: true, nonce: 'n1', theme: darkTheme, forceLightCanvas: false })
    expect(darkDoc.documentHtml).toContain('filter: none !important;')
    expect(darkDoc.documentHtml).toContain('color-scheme: dark')

    const lightDoc = buildEmailDocument(html, { allowRemoteImages: true, nonce: 'n2', theme: darkTheme, forceLightCanvas: true })
    expect(lightDoc.documentHtml).toContain('color-scheme: light')
    expect(lightDoc.documentHtml).toContain('#FFFFFF')
  })
})
