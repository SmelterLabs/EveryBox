import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => new Uint8Array(n).fill(0xab)
}))
vi.mock('expo-sqlite', () => ({
  defaultDatabaseDirectory: tmpdir(),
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

  // A mailbox whose history grows; records are numbered 101, 102, ... and each changes one message
  // unless `perRecord` says otherwise. History comes in pages, as Gmail returns it.
  function mailbox(records: number, perRecord = 1, pageSize = 100) {
    const history = Array.from({ length: records }, (_, r) => ({
      id: String(101 + r),
      messagesAdded: Array.from({ length: perRecord }, (_, m) => ({ message: { id: `m${r * perRecord + m + 1}` } }))
    }))
    const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 })
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/history')) {
        const since = Number(url.searchParams.get('startHistoryId'))
        const from = Number(url.searchParams.get('pageToken') || 0)
        const changed = history.filter((h) => Number(h.id) > since)
        const more = from + pageSize < changed.length
        return json({
          historyId: String(100 + records),
          history: changed.slice(from, from + pageSize),
          ...(more ? { nextPageToken: String(from + pageSize) } : {})
        })
      }
      if (url.pathname.endsWith('/threads')) return json({ threads: [] })
      const id = url.pathname.split('/').pop()!
      return json({ id, threadId: id, labelIds: ['INBOX'], internalDate: '1000', payload: { headers: [{ name: 'From', value: 'pat@example.org' }] } })
    }) as typeof fetch
  }
  async function syncUntilCurrent(latest: string, maxPasses: number): Promise<{ seen: Set<string>; passes: number }> {
    const seen = new Set<string>()
    let historyId: string | null = '100'
    // What the app keeps between passes, and across restarts
    let failedFetches: Record<string, number> | undefined
    let passes = 0
    while (historyId !== latest && passes < maxPasses) {
      const res = await syncGmailAccount({ accountId: 'gm-1', accountEmail: 'me@example.com', historyId, failedFetches })
      failedFetches = res.failedFetches
      for (const m of res.messages) seen.add(m.remoteId)
      historyId = res.historyId
      passes += 1
    }
    return { seen, passes }
  }

  it.each([
    ['the server never returns', () => new Response('broken', { status: 500 })],
    ['comes back unreadable', () => new Response('<html>', { status: 200 })],
    ['has a header without a name', () => new Response(JSON.stringify({ id: 'm3', threadId: 'm3', labelIds: ['INBOX'], payload: { headers: [{ value: 'x' }] } }), { status: 200 })]
  ])('is not held back for ever by one message that %s', async (_name, reply) => {
    mailbox(80)
    const working = globalThis.fetch
    globalThis.fetch = vi.fn(async (input: unknown) => (String(input).includes('/messages/m3?') ? reply() : working(input as string))) as typeof fetch
    const { seen } = await syncUntilCurrent('180', 12)
    expect(seen.size).toBeGreaterThanOrEqual(79)
  })

  it('shows a message it could not fetch in full by its preview once it stops waiting for it', async () => {
    mailbox(3)
    const working = globalThis.fetch
    globalThis.fetch = vi.fn(async (input: unknown) => {
      if (!String(input).includes('/messages/m2?')) return working(input as string)
      if (!String(input).includes('format=metadata')) return new Response('broken', { status: 500 })
      return new Response(JSON.stringify({ id: 'm2', threadId: 't2', labelIds: ['INBOX', 'UNREAD'], snippet: 'Preview text', internalDate: '5', payload: { headers: [{ name: 'Subject', value: 'Hello' }] } }), { status: 200 })
    }) as typeof fetch
    let failedFetches: Record<string, number> | undefined
    for (let pass = 1; pass <= 5; pass += 1) {
      const res = await syncGmailAccount({ accountId: 'gm-1', accountEmail: 'me@example.com', historyId: '100', failedFetches })
      failedFetches = res.failedFetches
      expect(res.historyId).toBe(pass < 5 ? '100' : '103')
      if (pass === 5) expect(res.messages.find((m) => m.remoteId === 'm2')).toMatchObject({ threadId: 't2', subject: 'Hello', bodyOmitted: true, bodyText: 'Preview text', isRead: false, folderRole: 'inbox' })
    }
    expect(failedFetches).toEqual({})
  })

  it('stores a message without a preview too once it stops waiting for it', async () => {
    mailbox(3)
    const working = globalThis.fetch
    globalThis.fetch = vi.fn(async (input: unknown) => {
      if (!String(input).includes('/messages/m2?')) return working(input as string)
      if (!String(input).includes('format=metadata')) return new Response('broken', { status: 500 })
      return new Response(JSON.stringify({ id: 'm2', threadId: 't2', labelIds: ['INBOX'], internalDate: '5', payload: { headers: [{ name: 'Subject', value: 'Photo' }] } }), { status: 200 })
    }) as typeof fetch
    const res = await syncGmailAccount({ accountId: 'gm-1', accountEmail: 'me@example.com', historyId: '100', failedFetches: { m2: 4 } })
    expect(res.messages.find((m) => m.remoteId === 'm2')).toMatchObject({ subject: 'Photo', bodyOmitted: true, bodyText: 'This message could not be loaded.' })
  })

  it('keeps waiting for every message while Gmail limits the rate', async () => {
    mailbox(10)
    const working = globalThis.fetch
    globalThis.fetch = vi.fn(async (input: unknown) => (String(input).includes('/messages/m3?') ? new Response('', { status: 429 }) : working(input as string))) as typeof fetch
    for (let i = 0; i < 12; i += 1) {
      const res = await syncGmailAccount({ accountId: 'gm-limited', accountEmail: 'me@example.com', historyId: '100' })
      expect(res.historyId).toBe('100')
    }
  })

  it.each([
    ['80 messages, one per change', 80, 1, 100, 3],
    ['a single change that covers 90 messages', 1, 90, 100, 1],
    ['more history than one sync reads', 60, 1, 5, 4]
  ])('catches up after %s', async (_name, records, perRecord, pageSize, maxPasses) => {
    mailbox(records, perRecord, pageSize)
    const { seen } = await syncUntilCurrent(String(100 + records), maxPasses)
    expect(seen.size).toBe(records * perRecord)
  })
})

describe('Deleting for good from Trash on the phone', () => {
  it('names only the trashed messages, and keeps the rest of the conversation', async () => {
    await mobileDb.openMobileDb()
    const db = mobileDb.getMobileDb()
    db.runSync("INSERT INTO accounts (id, provider, name, email, color) VALUES ('im-1', 'imap', 'Mail', 'im@example.com', '#888888');")
    const add = (thread: string, id: string, folder: string, role: string, uid: number, sentAt: number) => {
      db.runSync("INSERT OR IGNORE INTO threads (id, account_id, subject, last_message_at, folder_role) VALUES (?, 'im-1', 'S', 9, 'trash');", [thread])
      db.runSync(
        "INSERT INTO messages (id, thread_id, account_id, remote_uid, remote_id, remote_folder, folder_role, sent_at) VALUES (?, ?, 'im-1', ?, ?, ?, ?, ?);",
        [id, thread, uid, id, folder, role, sentAt]
      )
    }
    add('mixed', 'old', 'Archive', 'archive', 5, 1)
    add('mixed', 'new', 'Trash', 'trash', 6, 2)
    add('all', 'only', 'Trash', 'trash', 7, 3)
    for (const threadId of ['mixed', 'all']) mobileDb.enqueueThreadMutation({ accountId: 'im-1', threadId, action: 'delete' })

    const queued = db.getAllSync<{ payload_json: string }>("SELECT payload_json FROM offline_queue WHERE account_id = 'im-1' ORDER BY rowid;")
    expect(queued.map((q) => JSON.parse(q.payload_json).targets.map((t: { uid: number }) => t.uid))).toEqual([[6], [7]])
    expect(db.getAllSync('SELECT id, folder_role, message_count FROM threads WHERE account_id = ?;', ['im-1'])).toEqual([
      { id: 'mixed', folder_role: 'archive', message_count: 1 }
    ])
  })
})

describe('A message that arrives as a preview only', () => {
  const record = (over: Record<string, unknown>) => ({
    id: 'pv|m', threadId: 'pv::t', accountId: 'pv', remoteUid: 0, remoteId: 'm', remoteFolder: 'inbox', folderRole: 'inbox',
    messageIdHeader: '', fromName: 'P', fromEmail: 'p@example.org', toLabel: '', subject: 'S', snippet: 'Preview', bodyText: 'Preview', bodyHtml: '',
    attachmentsJson: '[]', sentAt: 1, isSelf: false, isRead: true, isStarred: false, isReplied: false, ...over
  })
  const thread = {
    id: 'pv::t', accountId: 'pv', subject: 'S', snippet: 'Preview', latestFromName: 'P', latestFromEmail: 'p@example.org', lastMessageAt: 1, messageCount: 1,
    isRead: true, isStarred: false, isReplied: false, hasAttachments: false, category: 'people', folderRole: 'inbox', signInCode: null, trackersBlocked: 0
  }
  it('is stored when new, and never replaces a message that is already stored in full', async () => {
    await mobileDb.openMobileDb()
    const db = mobileDb.getMobileDb()
    db.runSync("INSERT INTO accounts (id, provider, name, email, color) VALUES ('pv', 'gmail', 'Mail', 'pv@example.com', '#888888');")
    const save = (over: Record<string, unknown>) => mobileDb.upsertSyncedThreadsAndMessages([thread] as never, [record(over)] as never)
    const body = () => db.getFirstSync<{ body_text: string; attachments_json: string }>("SELECT body_text, attachments_json FROM messages WHERE id = 'pv|m';")
    save({ bodyOmitted: true })
    expect(body()?.body_text).toBe('Preview')
    save({ bodyText: 'The whole text', attachmentsJson: '[{"filename":"a.pdf"}]' })
    save({ bodyOmitted: true, isRead: false })
    expect(body()).toMatchObject({ body_text: 'The whole text', attachments_json: '[{"filename":"a.pdf"}]' })
  })
})

describe('Trashing a conversation that also has filed mail on the phone (IMAP)', () => {
  const setUp = async (acc: string, roles: string[]) => {
    await mobileDb.openMobileDb()
    const db = mobileDb.getMobileDb()
    db.runSync("INSERT INTO accounts (id, provider, name, email, color) VALUES (?, 'imap', 'Mail', ?, '#888888');", [acc, `${acc}@example.com`])
    db.runSync("INSERT INTO threads (id, account_id, subject, last_message_at, folder_role) VALUES (?, ?, 'S', 9, ?);", [`${acc}::t`, acc, roles[0]])
    for (const [i, role] of roles.entries()) {
      db.runSync(
        "INSERT INTO messages (id, thread_id, account_id, remote_uid, remote_id, remote_folder, folder_role, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?);",
        [`${acc}-${role}`, `${acc}::t`, acc, i + 1, `r-${role}`, role, role, i]
      )
    }
    const rolesNow = () => db.getAllSync<{ folder_role: string }>('SELECT folder_role FROM messages WHERE account_id = ? ORDER BY remote_uid;', [acc]).map((m) => m.folder_role)
    const act = (action: 'trash' | 'delete') => mobileDb.enqueueThreadMutation({ accountId: acc, threadId: `${acc}::t`, action })
    return { db, rolesNow, act }
  }

  it('marks only the messages the server is asked to move, and undo brings only those back', async () => {
    const { rolesNow, act } = await setUp('mix', ['inbox', 'archive', 'sent'])
    const queueId = act('trash')
    expect(rolesNow()).toEqual(['trash', 'archive', 'sent'])
    mobileDb.cancelQueuedMutation(queueId, 'mix::t', { folderRole: 'inbox' })
    expect(rolesNow()).toEqual(['inbox', 'archive', 'sent'])
  })

  it('keeps the filed message when it is then deleted for good', async () => {
    const { db, rolesNow, act } = await setUp('mix2', ['inbox', 'archive'])
    act('trash')
    act('delete')
    expect(rolesNow()).toEqual(['archive'])
    const last = db.getFirstSync<{ payload_json: string }>("SELECT payload_json FROM offline_queue WHERE account_id = 'mix2' AND action = 'delete';")
    expect(JSON.parse(last!.payload_json).targets.map((t: { uid: number }) => t.uid)).toEqual([1])
  })

  it.each([
    [['archive', 'sent'], 'archive'],
    [['inbox', 'sent'], 'inbox'],
    [['inbox', 'archive'], 'inbox']
  ] as const)('puts every message back where it was on undo: %j', async (roles, shown) => {
    const acc = `un-${roles.join('-')}`
    const { rolesNow, act } = await setUp(acc, [...roles])
    mobileDb.cancelQueuedMutation(act('trash'), `${acc}::t`, { folderRole: shown })
    expect(rolesNow()).toEqual([...roles])
  })

  it('takes the whole conversation when none of it is in the Inbox', async () => {
    const { rolesNow, act } = await setUp('mix3', ['archive', 'sent'])
    act('trash')
    act('delete')
    expect(rolesNow()).toEqual([])
  })
})

describe('Deleting for good a conversation that was just trashed on the phone', () => {
  it.each([
    ['gmail', []],
    ['imap', ['sent']]
  ])('leaves on %s what the server keeps', async (provider, left) => {
    await mobileDb.openMobileDb()
    const db = mobileDb.getMobileDb()
    const acc = `tr-${provider}`
    const thread = `${acc}::t`
    db.runSync("INSERT INTO accounts (id, provider, name, email, color) VALUES (?, ?, 'Mail', ?, '#888888');", [acc, provider, `${acc}@example.com`])
    db.runSync("INSERT INTO threads (id, account_id, subject, last_message_at, folder_role) VALUES (?, ?, 'S', 9, 'inbox');", [thread, acc])
    for (const [i, role] of ['inbox', 'sent'].entries()) {
      db.runSync(
        "INSERT INTO messages (id, thread_id, account_id, remote_uid, remote_id, remote_folder, folder_role, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?);",
        [`${acc}-${role}`, thread, acc, i + 1, `r-${role}`, role, role, i]
      )
    }
    mobileDb.enqueueThreadMutation({ accountId: acc, threadId: thread, action: 'trash' })
    mobileDb.enqueueThreadMutation({ accountId: acc, threadId: thread, action: 'delete' })
    expect(db.getAllSync<{ folder_role: string }>('SELECT folder_role FROM messages WHERE account_id = ?;', [acc]).map((m) => m.folder_role)).toEqual(left)
    expect(db.getAllSync('SELECT id FROM threads WHERE account_id = ?;', [acc])).toHaveLength(left.length)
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

describe('the type of an attached file', () => {
  it('is stored with Gmail mail, and taken from the stored mail or the file name for mail from before', async () => {
    const parts = [
      { mimeType: 'application/pdf', filename: 'plan', body: { size: 5 } },
      { mimeType: 'application/octet-stream', filename: 'Budget.XLSX', body: { size: 5 } }
    ]
    vi.stubGlobal('fetch', async (input: unknown) => {
      const url = String(input)
      if (url.includes('/profile')) return new Response('{"historyId":"9"}')
      if (url.includes('/messages?')) return new Response('{"messages":[{"id":"m1"}]}')
      if (url.includes('/threads?')) return new Response('{"threads":[]}')
      return new Response(JSON.stringify({ id: 'm1', threadId: 't1', labelIds: ['INBOX'], payload: { headers: [{ name: 'From', value: 'pat@example.org' }], parts } }))
    })
    const { messages } = await syncGmailAccount({ accountId: 'gm-1', accountEmail: 'me@example.com' })
    vi.unstubAllGlobals()
    expect(messages[0].attachments[0]).toMatchObject({ filename: 'plan', mimeType: 'application/pdf' })

    await mobileDb.openMobileDb()
    const db = mobileDb.getMobileDb()
    db.execSync("DELETE FROM accounts; INSERT INTO accounts (id, provider, name, email, color, icon) VALUES ('a', 'gmail', 'A', 'me@example.com', '#000', 'mail');")
    const typesOf = (attachments: unknown[]) => {
      mobileDb.upsertSyncedThreadsAndMessages(
        [{ id: 'a::t', accountId: 'a', subject: 'S', snippet: '', latestFromName: 'P', latestFromEmail: 'p@example.org', lastMessageAt: 1, messageCount: 1, isRead: true, isStarred: false, isReplied: false, hasAttachments: true, category: 'people', folderRole: 'inbox', trackersBlocked: 0 }],
        [{ id: 'a|m', threadId: 'a::t', accountId: 'a', remoteUid: 0, remoteId: 'm', remoteFolder: 'inbox', folderRole: 'inbox', messageIdHeader: '', fromName: 'P', fromEmail: 'p@example.org', toLabel: '', subject: 'S', snippet: '', bodyText: 'x', bodyHtml: '', attachmentsJson: JSON.stringify(attachments), sentAt: 1, isSelf: false }] as never
      )
      return mobileDb.loadThreadMessages('a::t')[0].attachments?.map((a) => a.mimeType)
    }
    const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    expect(typesOf(messages[0].attachments)).toEqual(['application/pdf', xlsx])
    expect(
      typesOf([
        { filename: 'plan', contentType: 'application/pdf' },
        { filename: 'photo.of.me.JPG' },
        { filename: 'letter.pdf', contentType: 'application/octet-stream' },
        { filename: 'notes.unknown' },
        { filename: 'constructor' }
      ])
    ).toEqual(['application/pdf', 'image/jpeg', 'application/pdf', undefined, undefined])
  })
})
