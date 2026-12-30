import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: { openExternal: async () => undefined }
}))

import { GlassmailDB, type StoredMail } from '../src/main/db/database'
import {
  createGraphClient,
  GRAPH_BATCH_MAX_REQUESTS,
  graphBatch,
  GraphError,
  microsoftSecretKey,
  type GraphBatchRequest
} from '../src/main/mail/microsoft-graph'
import {
  resetMicrosoftSyncRuntimeCache,
  sendMicrosoftMessage,
  syncMicrosoftAccount
} from '../src/main/mail/microsoft-sync'
import { MaybeSentError } from '../src/main/mail/rfc822-builder'
import type { SecretStore } from '../src/main/security/secrets'
import type { Account, Folder, Message } from '../src/shared/types'

interface CapturedQuery {
  sql: string
  params: unknown[]
  plan: string
}

function captureQueries<T>(raw: DatabaseSync, fn: () => T): { result: T; queries: CapturedQuery[] } {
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

function makeAccount(id: string, email: string): Account {
  return {
    id,
    provider: 'microsoft',
    name: id,
    email,
    color: '#2563eb',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: false,
    syncStatus: 'idle'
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
    subject: 'Subject',
    snippet: 'Snippet',
    bodyText: 'Body text',
    bodyHtml: '<p>Body text</p>',
    date: Date.UTC(2026, 10, 5, 12, 0, 0),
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
    ...overrides
  }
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

const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers })

const sortByRemoteId = (rows: StoredMail[]): StoredMail[] =>
  [...rows].sort((a, b) => a.remoteId.localeCompare(b.remoteId))

describe('DB targeted read helpers (EXPLAIN QUERY PLAN + parity)', () => {
  let dir: string
  let db: GlassmailDB
  let raw: DatabaseSync

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'everybox-graph-db-'))
    db = new GlassmailDB(dir)
    raw = db.db
    db.upsertAccount(makeAccount('acc-1', 'one@example.org'))
    db.upsertAccount(makeAccount('acc-2', 'two@example.org'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('getStoredMailByRemoteIds uses idx_messages_account_remote, chunks at 400, deduplicates, and matches listStoredMail', () => {
    // Seed > 800 messages across two accounts so chunking (400/chunk) is exercised
    const total = 850
    db.runTransaction(() => {
      for (let i = 0; i < total; i++) {
        const remoteId = `rem-${String(i).padStart(4, '0')}`
        const isCustom = i % 5 === 0
        db.upsertMessageAndThread(
          makeMessage({
            id: `acc-1|${remoteId}`,
            accountId: 'acc-1',
            threadId: `acc-1|t-${i}`,
            remoteId,
            date: Date.UTC(2026, 10, 1) + i * 60_000,
            isRead: i % 2 === 0,
            isStarred: i % 3 === 0,
            isDraft: i % 7 === 0,
            folderRole: isCustom ? 'custom' : i % 4 === 0 ? 'archive' : 'inbox',
            folderName: isCustom ? 'Projects/Alpha' : i % 4 === 0 ? 'Archive' : 'Inbox'
          }),
          `t-${i}`
        )
      }
      // Same remote IDs in another account must never leak into acc-1 results
      db.upsertMessageAndThread(
        makeMessage({
          id: 'acc-2|rem-0001',
          accountId: 'acc-2',
          threadId: 'acc-2|t-1',
          remoteId: 'rem-0001'
        }),
        't-1'
      )
    })

    // Empty input does zero queries
    const emptyCapture = captureQueries(raw, () => db.getStoredMailByRemoteIds('acc-1', []))
    expect(emptyCapture.result).toEqual([])
    expect(emptyCapture.queries).toHaveLength(0)

    // 810 unique IDs + duplicates spanning chunk boundaries + unknown IDs -> 3 chunks (400 + 400 + 10)
    const wantedIds: string[] = []
    for (let i = 0; i < 805; i++) wantedIds.push(`rem-${String(i).padStart(4, '0')}`)
    wantedIds.push('rem-0000', 'rem-0400', 'rem-0800', 'missing-a', 'missing-b', 'missing-c', 'missing-d', 'missing-e')

    const { result, queries } = captureQueries(raw, () => db.getStoredMailByRemoteIds('acc-1', wantedIds))
    expect(queries).toHaveLength(3)
    for (const q of queries) {
      expect(q.plan).toContain('idx_messages_account_remote (account_id=? AND remote_id=?)')
      expect(q.plan).not.toContain('SCAN messages')
    }

    const wantedSet = new Set(wantedIds)
    const expected = db.listStoredMail('acc-1').filter((m) => wantedSet.has(m.remoteId))
    expect(sortByRemoteId(result)).toEqual(sortByRemoteId(expected))
    expect(result).toHaveLength(805)
  })

  it('listFolderRemoteIdsSince hits idx_messages_account_folder_date (covering for standard folders, exact filter for custom folders)', () => {
    const t1 = Date.UTC(2026, 10, 1, 12, 0, 0)
    const t2 = Date.UTC(2026, 10, 5, 12, 0, 0)
    const t3 = Date.UTC(2026, 10, 10, 12, 0, 0)

    db.runTransaction(() => {
      db.upsertMessageAndThread(makeMessage({ id: 'acc-1|in-old', accountId: 'acc-1', threadId: 'acc-1|1', remoteId: 'in-old', date: t1, folderRole: 'inbox', folderName: 'Inbox' }), '1')
      db.upsertMessageAndThread(makeMessage({ id: 'acc-1|in-eq', accountId: 'acc-1', threadId: 'acc-1|2', remoteId: 'in-eq', date: t2, folderRole: 'inbox', folderName: 'Inbox' }), '2')
      db.upsertMessageAndThread(makeMessage({ id: 'acc-1|in-new', accountId: 'acc-1', threadId: 'acc-1|3', remoteId: 'in-new', date: t3, folderRole: 'inbox', folderName: 'Inbox' }), '3')
      db.upsertMessageAndThread(makeMessage({ id: 'acc-1|arc-new', accountId: 'acc-1', threadId: 'acc-1|4', remoteId: 'arc-new', date: t3, folderRole: 'archive', folderName: 'Archive' }), '4')
      db.upsertMessageAndThread(makeMessage({ id: 'acc-1|c1-old', accountId: 'acc-1', threadId: 'acc-1|5', remoteId: 'c1-old', date: t1, folderRole: 'custom', folderName: 'Projects/Alpha' }), '5')
      db.upsertMessageAndThread(makeMessage({ id: 'acc-1|c1-new', accountId: 'acc-1', threadId: 'acc-1|6', remoteId: 'c1-new', date: t3, folderRole: 'custom', folderName: 'Projects/Alpha' }), '6')
      db.upsertMessageAndThread(makeMessage({ id: 'acc-1|c2-new', accountId: 'acc-1', threadId: 'acc-1|7', remoteId: 'c2-new', date: t3, folderRole: 'custom', folderName: 'Projects/Beta' }), '7')
      db.upsertMessageAndThread(makeMessage({ id: 'acc-2|other', accountId: 'acc-2', threadId: 'acc-2|8', remoteId: 'other', date: t3, folderRole: 'inbox', folderName: 'Inbox' }), '8')
    })

    const floorIso = new Date(t2).toISOString()

    // Standard folder: covering index seek, no table access
    const inboxCapture = captureQueries(raw, () => db.listFolderRemoteIdsSince('acc-1', 'inbox', undefined, floorIso))
    expect(inboxCapture.queries).toHaveLength(1)
    expect(inboxCapture.queries[0].plan).toContain('COVERING INDEX idx_messages_account_folder_date (account_id=? AND folder_role=? AND date>?)')
    expect(inboxCapture.queries[0].plan).not.toContain('SCAN messages')
    expect(inboxCapture.result.sort()).toEqual(['in-eq', 'in-new'])

    // Parity with listStoredMail when floorIso is empty (all dates >= 0)
    const allInbox = db.listFolderRemoteIdsSince('acc-1', 'inbox', 'Inbox', '').sort()
    const expectedAllInbox = db.listStoredMail('acc-1').filter((m) => m.folderRole === 'inbox').map((m) => m.remoteId).sort()
    expect(allInbox).toEqual(expectedAllInbox)

    // Custom folder: uses idx_messages_account_folder_date and filters folder_name strictly
    const customCapture = captureQueries(raw, () =>
      db.listFolderRemoteIdsSince('acc-1', 'custom', 'Projects/Alpha', floorIso)
    )
    expect(customCapture.queries).toHaveLength(1)
    expect(customCapture.queries[0].plan).toContain('INDEX idx_messages_account_folder_date (account_id=? AND folder_role=? AND date>?)')
    expect(customCapture.queries[0].plan).not.toContain('SCAN messages')
    expect(customCapture.result).toEqual(['c1-new'])
  })

  it('syncMicrosoftAccount never calls listStoredMail while preserving gone and heldBack semantics', async () => {
    const account = makeAccount('acc-1', 'one@example.org')
    resetMicrosoftSyncRuntimeCache()
    const listStoredSpy = vi.spyOn(db, 'listStoredMail')

    // Pre-seed folders so refreshFolders isn't needed or mock full mailbox
    const inboxFolder: Folder = {
      id: 'acc-1|inbox',
      accountId: 'acc-1',
      remoteId: 'inbox',
      name: 'Inbox',
      path: 'Inbox',
      parentPath: null,
      delimiter: '/',
      role: 'inbox',
      unreadCount: 0,
      totalCount: 2,
      isSelectable: true
    }
    db.upsertFolder(inboxFolder)

    const t1 = '2026-11-01T12:00:00Z'
    const t2 = '2026-11-02T12:00:00Z'
    const remoteMsgs = new Map<string, { id: string; isRead: boolean; parentFolderId: string; receivedDateTime: string }>([
      ['m1', { id: 'm1', isRead: false, parentFolderId: 'inbox', receivedDateTime: t1 }],
      ['m2', { id: 'm2', isRead: false, parentFolderId: 'inbox', receivedDateTime: t2 }]
    ])

    let deltaSeq = 0
    let deltaEmit: Array<Record<string, unknown>> | null = null

    const handleSingle = (pathOrUrl: string): { status: number; body: unknown } => {
      if (pathOrUrl.startsWith('/me/mailFolders/inbox/messages?$orderby=')) {
        return { status: 200, body: { value: [] } }
      }
      if (pathOrUrl.includes('/messages/delta')) {
        deltaSeq += 1
        if (deltaEmit !== null) {
          const value = deltaEmit
          return {
            status: 200,
            body: { value, '@odata.deltaLink': `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?tok=${deltaSeq}` }
          }
        }
        const value = [...remoteMsgs.values()].map((m) => ({
          ...m,
          isDraft: false,
          flag: { flagStatus: 'notFlagged' }
        }))
        return {
          status: 200,
          body: { value, '@odata.deltaLink': `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?tok=${deltaSeq}` }
        }
      }
      const m = /^\/me\/messages\/([^?]+)/.exec(pathOrUrl)
      if (m) {
        const item = remoteMsgs.get(decodeURIComponent(m[1]))
        if (!item) return { status: 404, body: { error: { code: 'ErrorItemNotFound', message: 'gone' } } }
        return {
          status: 200,
          body: {
            ...item,
            isDraft: false,
            flag: { flagStatus: 'notFlagged' },
            conversationId: `conv-${item.id}`,
            internetMessageId: `<${item.id}@example.org>`,
            subject: `Subj ${item.id}`,
            bodyPreview: 'Hi',
            body: { contentType: 'text', content: 'Hi' },
            from: { emailAddress: { name: 'Pat', address: 'pat@example.org' } },
            toRecipients: [{ emailAddress: { name: 'One', address: 'one@example.org' } }],
            hasAttachments: false,
            attachments: [],
            internetMessageHeaders: []
          }
        }
      }
      if (pathOrUrl.startsWith('/me/mailFolders/')) {
        const roleName = pathOrUrl.split('/')[3].split('?')[0]
        if (roleName === 'inbox') return { status: 200, body: { id: 'inbox', displayName: 'Inbox' } }
        return { status: 404, body: { error: { code: 'ErrorItemNotFound', message: 'not found' } } }
      }
      if (pathOrUrl.startsWith('/me/mailFolders?')) {
        return {
          status: 200,
          body: { value: [{ id: 'inbox', displayName: 'Inbox', childFolderCount: 0, unreadItemCount: 0, totalItemCount: remoteMsgs.size }] }
        }
      }
      throw new Error(`Unexpected path: ${pathOrUrl}`)
    }

    const mockGraph = {
      async json<T>(pathOrUrl: string, req?: { method?: string; body?: unknown }): Promise<T> {
        if (pathOrUrl === '/$batch' && req?.method === 'POST') {
          const batchBody = req.body as { requests: Array<{ id: string; url: string }> }
          return {
            responses: batchBody.requests.map((sub) => {
              const out = handleSingle(sub.url)
              return { id: sub.id, status: out.status, headers: {}, body: out.body }
            })
          } as T
        }
        const out = handleSingle(pathOrUrl)
        if (out.status >= 400) throw new GraphError('err', out.status, 'ErrorItemNotFound')
        return out.body as T
      },
      async bytes(): Promise<Buffer> {
        return Buffer.alloc(0)
      }
    }

    // 1. Initial sync (startedOver = true -> uses listFolderRemoteIdsSince + getStoredMailByRemoteIds)
    expect(await syncMicrosoftAccount(account, mockGraph, db, inboxFolder)).toEqual({ synced: 2 })
    expect(listStoredSpy).not.toHaveBeenCalled()

    // 2. Local mutation holds back a conflicting remote change (heldBack = true -> deltaLink NOT advanced)
    db.setThreadRead(['acc-1|conv-m1'], true)
    deltaEmit = [{ id: 'm1', isRead: false, isDraft: false, flag: { flagStatus: 'notFlagged' }, parentFolderId: 'inbox', receivedDateTime: t1 }]
    const savedBefore = db.getRawKv('microsoft_delta:acc-1:inbox')
    await syncMicrosoftAccount(account, mockGraph, db, inboxFolder)
    expect(listStoredSpy).not.toHaveBeenCalled()
    expect(db.getStoredMailByRemoteIds('acc-1', ['m1'])[0].isRead).toBe(true)
    // Because it was held back, the delta link was NOT overwritten
    expect(db.getRawKv('microsoft_delta:acc-1:inbox')).toBe(savedBefore)

    // 3. After guard expires, the same remote change is applied and deltaLink advances
    const realNow = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(realNow + 5 * 60_000)
    try {
      await syncMicrosoftAccount(account, mockGraph, db, inboxFolder)
      expect(db.getStoredMailByRemoteIds('acc-1', ['m1'])[0].isRead).toBe(false)
      expect(db.getRawKv('microsoft_delta:acc-1:inbox')).not.toBe(savedBefore)
    } finally {
      nowSpy.mockRestore()
    }

    // 4. Started-over floor check detects removed message without calling listStoredMail (and preserves local-draft-*)
    db.upsertMessageAndThread(
      makeMessage({
        id: 'acc-1|local-draft-1',
        accountId: 'acc-1',
        threadId: 'acc-1|local-draft-1',
        remoteId: 'local-draft-1',
        folderRole: 'inbox',
        folderName: 'Inbox',
        date: Date.parse(t2)
      }),
      'local-draft-1'
    )
    remoteMsgs.delete('m2')
    deltaEmit = null
    db.db.prepare("DELETE FROM kv_settings WHERE key = 'microsoft_delta:acc-1:inbox'").run()
    await syncMicrosoftAccount(account, mockGraph, db, inboxFolder)
    expect(listStoredSpy).not.toHaveBeenCalled()
    expect(db.getStoredMailByRemoteIds('acc-1', ['m1', 'm2', 'local-draft-1']).map((m) => m.remoteId).sort()).toEqual([
      'local-draft-1',
      'm1'
    ])
  })
})

describe('createGraphClient idempotent retry vs non-retry on POST', () => {
  const accountId = 'ms-retry-1'

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('retries GET, PATCH, DELETE, bytes, and read-only /$batch up to 3 attempts with bounded 150-600ms backoff', async () => {
    const delays: number[] = []
    const graph = createGraphClient(accountId, makeSecrets(accountId), {
      sleep: async (ms) => {
        delays.push(ms)
      },
      random: () => 0.5
    })

    // 1. GET retries on fetch failed + ECONNRESET and succeeds on attempt 3
    let calls = 0
    vi.stubGlobal('fetch', async () => {
      calls += 1
      if (calls === 1) throw new TypeError('fetch failed')
      if (calls === 2) {
        const err = new Error('socket hang up') as Error & { cause?: { code: string } }
        err.cause = { code: 'ECONNRESET' }
        throw err
      }
      return jsonRes({ ok: 'get' })
    })
    expect(await graph.json('/me/messages/1')).toEqual({ ok: 'get' })
    expect(calls).toBe(3)
    expect(delays).toHaveLength(2)
    expect(delays[0]).toBeGreaterThanOrEqual(150)
    expect(delays[0]).toBeLessThanOrEqual(300)
    expect(delays[1]).toBeGreaterThanOrEqual(300)
    expect(delays[1]).toBeLessThanOrEqual(600)

    // 2. PATCH retries on 502 and 504
    calls = 0
    delays.length = 0
    vi.stubGlobal('fetch', async () => {
      calls += 1
      if (calls === 1) return jsonRes({ error: { code: 'BadGateway', message: 'bad gw' } }, 502)
      if (calls === 2) return jsonRes({ error: { code: 'GatewayTimeout', message: 'timeout' } }, 504)
      return jsonRes({ isRead: true })
    })
    expect(await graph.json('/me/messages/1', { method: 'PATCH', body: { isRead: true } })).toEqual({ isRead: true })
    expect(calls).toBe(3)
    expect(delays).toHaveLength(2)

    // 3. DELETE retries on UND_ERR_SOCKET and 503
    calls = 0
    delays.length = 0
    vi.stubGlobal('fetch', async () => {
      calls += 1
      if (calls === 1) {
        const err = new TypeError('fetch failed') as Error & { cause?: { code: string } }
        err.cause = { code: 'UND_ERR_SOCKET' }
        throw err
      }
      if (calls === 2) return jsonRes({ error: { code: 'ServiceUnavailable', message: 'busy' } }, 503)
      return new Response(null, { status: 204 })
    })
    expect(await graph.json('/me/messages/1', { method: 'DELETE' })).toEqual({})
    expect(calls).toBe(3)

    // 4. bytes() retries on ETIMEDOUT
    calls = 0
    delays.length = 0
    vi.stubGlobal('fetch', async () => {
      calls += 1
      if (calls === 1) {
        const err = new Error('connect ETIMEDOUT') as Error & { code?: string }
        err.code = 'ETIMEDOUT'
        throw err
      }
      return new Response(Buffer.from('PDF-BYTES'))
    })
    expect((await graph.bytes('/me/messages/1/$value')).toString()).toBe('PDF-BYTES')
    expect(calls).toBe(2)

    // 5. Read-only POST /$batch (all GET sub-requests) retries on 503 and UND_ERR_SOCKET
    calls = 0
    delays.length = 0
    vi.stubGlobal('fetch', async () => {
      calls += 1
      if (calls === 1) return jsonRes({ error: { code: 'ServiceUnavailable', message: 'busy' } }, 503)
      return jsonRes({ responses: [{ id: '1', status: 200, headers: {}, body: { id: 'm1' } }] })
    })
    const batchRes = await graph.json<{ responses: unknown[] }>('/$batch', {
      method: 'POST',
      body: { requests: [{ id: '1', method: 'GET', url: '/me/messages/m1' }] }
    })
    expect(batchRes.responses).toHaveLength(1)
    expect(calls).toBe(2)
  })

  it('stops after 3 attempts and throws GraphError (with retryAt on 503) or transport error', async () => {
    const delays: number[] = []
    const graph = createGraphClient(accountId, makeSecrets(accountId), {
      sleep: async (ms) => {
        delays.push(ms)
      }
    })

    let calls = 0
    vi.stubGlobal('fetch', async () => {
      calls += 1
      return jsonRes({ error: { code: 'ServiceUnavailable', message: 'still down' } }, 503, { 'Retry-After': '45' })
    })
    let caught: unknown
    try {
      await graph.json('/me/messages/1')
    } catch (err) {
      caught = err
    }
    expect(calls).toBe(3)
    expect(delays).toHaveLength(2)
    expect(caught).toBeInstanceOf(GraphError)
    expect((caught as GraphError).status).toBe(503)
    expect((caught as GraphError).retryAt).toBeGreaterThan(Date.now() + 30_000)

    // 429 and 500 are NOT retried by createGraphClient
    for (const status of [429, 500, 404]) {
      calls = 0
      vi.stubGlobal('fetch', async () => {
        calls += 1
        return jsonRes({ error: { code: 'Err', message: 'fail' } }, status)
      })
      await expect(graph.json('/me/messages/1')).rejects.toBeInstanceOf(GraphError)
      expect(calls).toBe(1)
    }
  })

  it('NEVER auto-retries POST /send, POST /me/messages, or mutating /$batch and preserves MaybeSentError', async () => {
    const delays: number[] = []
    const graph = createGraphClient(accountId, makeSecrets(accountId), {
      sleep: async (ms) => {
        delays.push(ms)
      }
    })

    // 1. Direct POST /me/messages/<id>/send fails immediately on fetch failed & 503
    let sendCalls = 0
    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input)
      if (url.pathname.endsWith('/send')) {
        sendCalls += 1
        throw new TypeError('fetch failed')
      }
      return jsonRes({ id: 'draft-1', conversationId: 'conv-1' }, 201)
    })
    await expect(
      sendMicrosoftMessage(graph, {
        accountId,
        to: ['pat@example.org'],
        subject: 'Hello',
        bodyText: 'Hi',
        bodyHtml: '<p>Hi</p>'
      })
    ).rejects.toBeInstanceOf(MaybeSentError)
    expect(sendCalls).toBe(1)
    expect(delays).toHaveLength(0)

    // 2. POST /me/messages (create draft) is never retried on 503 or ECONNRESET
    let draftCalls = 0
    vi.stubGlobal('fetch', async () => {
      draftCalls += 1
      return jsonRes({ error: { code: 'ServiceUnavailable', message: 'busy' } }, 503)
    })
    await expect(graph.json('/me/messages', { method: 'POST', body: { subject: 'Draft' } })).rejects.toBeInstanceOf(GraphError)
    expect(draftCalls).toBe(1)
    expect(delays).toHaveLength(0)

    // 3. Non-read-only /$batch (contains a POST or PATCH sub-request) is never retried at outer layer
    let batchCalls = 0
    vi.stubGlobal('fetch', async () => {
      batchCalls += 1
      throw new TypeError('fetch failed')
    })
    await expect(
      graph.json('/$batch', {
        method: 'POST',
        body: {
          requests: [
            { id: '1', method: 'GET', url: '/me/messages/1' },
            { id: '2', method: 'POST', url: '/me/messages/1/move', body: { destinationId: 'archive' } }
          ]
        }
      })
    ).rejects.toThrow('fetch failed')
    expect(batchCalls).toBe(1)
    expect(delays).toHaveLength(0)
  })
})

describe('graphBatch (POST /v1.0/$batch chunking, headers, status, and 429 Retry-After)', () => {
  const accountId = 'ms-batch-1'

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('chunks >20 sub-requests into <=20 per call, preserves per-sub-request headers, and returns per-ID responses', async () => {
    const graph = createGraphClient(accountId, makeSecrets(accountId), { sleep: async () => undefined })
    const sentBatches: Array<{ requests: Array<Record<string, unknown>> }> = []

    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
      const url = new URL(input)
      expect(url.pathname).toBe('/v1.0/$batch')
      expect(init.method).toBe('POST')
      const payload = JSON.parse(String(init.body)) as { requests: Array<Record<string, unknown>> }
      sentBatches.push(payload)
      return jsonRes({
        responses: payload.requests.map((r) => {
          const id = String(r.id)
          if (id === 'r-7') {
            return { id, status: 404, headers: { 'x-ms-test': 'missing' }, body: { error: { code: 'ErrorItemNotFound' } } }
          }
          return { id, status: 200, headers: { 'Content-Type': 'application/json' }, body: { id, url: r.url } }
        })
      })
    })

    // Empty list makes zero calls
    expect((await graphBatch(graph, [])).size).toBe(0)
    expect(sentBatches).toHaveLength(0)

    const requests: GraphBatchRequest[] = Array.from({ length: 45 }, (_, idx) => ({
      id: `r-${idx}`,
      method: 'GET',
      url: idx === 0 ? 'https://graph.microsoft.com/v1.0/me/messages/m0?$select=id' : `/me/messages/m${idx}?$select=id`,
      ...(idx === 1 ? { headers: { Prefer: 'outlook.body-content-type="text"', 'X-Trace': 't1' } } : {}),
      ...(idx === 2 ? { headers: { prefer: 'IdType="ImmutableId"' } } : {})
    }))

    const results = await graphBatch(graph, requests, { prefer: ['odata.maxpagesize=500'] })
    expect(sentBatches.map((b) => b.requests.length)).toEqual([GRAPH_BATCH_MAX_REQUESTS, GRAPH_BATCH_MAX_REQUESTS, 5])
    expect(results.size).toBe(45)

    // Sub-request 0 normalized full Graph URL and got ImmutableId + opts.prefer
    expect(sentBatches[0].requests[0]).toMatchObject({
      id: 'r-0',
      method: 'GET',
      url: '/me/messages/m0?$select=id',
      headers: { Prefer: 'IdType="ImmutableId", odata.maxpagesize=500' }
    })
    // Sub-request 1 merged custom headers + Prefer values
    expect(sentBatches[0].requests[1]).toMatchObject({
      headers: {
        'X-Trace': 't1',
        Prefer: 'IdType="ImmutableId", odata.maxpagesize=500, outlook.body-content-type="text"'
      }
    })
    // Sub-request 2 did not duplicate IdType="ImmutableId"
    const sub2Headers = sentBatches[0].requests[2].headers as Record<string, string>
    expect(Object.keys(sub2Headers).filter((k) => k.toLowerCase() === 'prefer')).toHaveLength(1)
    expect(sub2Headers.prefer).toBe('IdType="ImmutableId", odata.maxpagesize=500')

    // Per-ID status/headers/body preserved
    expect(results.get('r-0')).toMatchObject({ id: 'r-0', status: 200, body: { id: 'r-0' } })
    expect(results.get('r-7')).toMatchObject({
      id: 'r-7',
      status: 404,
      headers: { 'x-ms-test': 'missing' },
      body: { error: { code: 'ErrorItemNotFound' } }
    })
    expect(results.get('r-44')).toMatchObject({ id: 'r-44', status: 200 })

    // Rejects non-Graph sub-request URLs
    await expect(
      graphBatch(graph, [{ id: 'bad', method: 'GET', url: 'https://evil.example/v1.0/me/messages' }])
    ).rejects.toThrow('Refused')
  })

  it('retries only 429 throttled idempotent sub-requests after Retry-After and surfaces long lockouts without stalling', async () => {
    const graph = createGraphClient(accountId, makeSecrets(accountId), { sleep: async () => undefined })
    const slept: number[] = []
    const batchCalls: string[][] = []

    vi.stubGlobal('fetch', async (_input: string, init: RequestInit = {}) => {
      const payload = JSON.parse(String(init.body)) as { requests: Array<{ id: string }> }
      const ids = payload.requests.map((r) => r.id)
      batchCalls.push(ids)
      const attempt = batchCalls.length

      return jsonRes({
        responses: ids.map((id) => {
          if (id === 'ok-1') return { id, status: 200, headers: {}, body: { ok: 1 } }
          if (id === 'throttled-short') {
            return attempt === 1
              ? { id, status: 429, headers: { 'Retry-After': '2' }, body: { error: { code: 'ApplicationThrottled' } } }
              : { id, status: 200, headers: {}, body: { recovered: true } }
          }
          if (id === 'throttled-short-2') {
            return attempt === 1
              ? { id, status: 429, headers: { 'retry-after': '4' }, body: { error: { code: 'ApplicationThrottled' } } }
              : { id, status: 200, headers: {}, body: { recovered: 2 } }
          }
          if (id === 'throttled-long') {
            return { id, status: 429, headers: { 'Retry-After': '120' }, body: { error: { code: 'ApplicationThrottled' } } }
          }
          return { id, status: 200, headers: {}, body: {} }
        })
      })
    })

    const results = await graphBatch(
      graph,
      [
        { id: 'ok-1', method: 'GET', url: '/me/messages/1' },
        { id: 'throttled-short', method: 'GET', url: '/me/messages/2' },
        { id: 'throttled-short-2', method: 'GET', url: '/me/messages/3' },
        { id: 'throttled-long', method: 'GET', url: '/me/messages/4' }
      ],
      {
        maxRetryAfterMs: 10_000,
        sleep: async (ms) => {
          slept.push(ms)
        }
      }
    )

    // Attempt 1 sent all 4; Attempt 2 retried ONLY the 2 bounded 429 sub-requests after max(2s, 4s) = 4000ms
    expect(batchCalls).toEqual([
      ['ok-1', 'throttled-short', 'throttled-short-2', 'throttled-long'],
      ['throttled-short', 'throttled-short-2']
    ])
    expect(slept).toEqual([4000])
    expect(results.get('ok-1')).toMatchObject({ status: 200, body: { ok: 1 } })
    expect(results.get('throttled-short')).toMatchObject({ status: 200, body: { recovered: true } })
    expect(results.get('throttled-short-2')).toMatchObject({ status: 200, body: { recovered: 2 } })
    // Long 120s Retry-After was NOT slept on; returned directly with retryAt populated
    expect(results.get('throttled-long')).toMatchObject({ status: 429 })
    expect(results.get('throttled-long')!.retryAt).toBeGreaterThan(Date.now() + 110_000)
  })

  it('never retries non-idempotent POST sub-requests inside graphBatch even on 429 or 503', async () => {
    const graph = createGraphClient(accountId, makeSecrets(accountId), { sleep: async () => undefined })
    const slept: number[] = []
    let calls = 0

    vi.stubGlobal('fetch', async () => {
      calls += 1
      return jsonRes({
        responses: [
          { id: 'send-1', status: 503, headers: { 'Retry-After': '1' }, body: { error: { code: 'ServiceUnavailable' } } },
          { id: 'post-1', status: 429, headers: { 'Retry-After': '1' }, body: { error: { code: 'ApplicationThrottled' } } }
        ]
      })
    })

    const results = await graphBatch(
      graph,
      [
        { id: 'send-1', method: 'POST', url: '/me/messages/d1/send' },
        { id: 'post-1', method: 'POST', url: '/me/messages', body: { subject: 'Hi' } }
      ],
      {
        sleep: async (ms) => {
          slept.push(ms)
        }
      }
    )

    expect(calls).toBe(1)
    expect(slept).toEqual([])
    expect(results.get('send-1')?.status).toBe(503)
    expect(results.get('post-1')?.status).toBe(429)
    expect(results.get('post-1')?.retryAt).toBeGreaterThan(Date.now())
  })

  it('re-queues downstream 424 Failed Dependency items when a dependsOn predecessor is retried on 429, while still never retrying /send', async () => {
    const graph = createGraphClient(accountId, makeSecrets(accountId), { sleep: async () => undefined })
    const sentRounds: Array<Array<{ id: string; dependsOn?: string[] }>> = []

    vi.stubGlobal('fetch', async (_input: string, init: RequestInit = {}) => {
      const payload = JSON.parse(String(init.body)) as { requests: Array<{ id: string; url: string; dependsOn?: string[] }> }
      sentRounds.push(payload.requests.map((r) => ({ id: r.id, ...(r.dependsOn ? { dependsOn: r.dependsOn } : {}) })))
      const round = sentRounds.length
      return jsonRes({
        responses: payload.requests.map((r) => {
          if (r.id === '0') return { id: '0', status: 201, headers: {}, body: { ok: 0 } }
          if (r.id === '1') {
            return round === 1
              ? { id: '1', status: 429, headers: { 'Retry-After': '1' }, body: { error: { code: 'ApplicationThrottled' } } }
              : { id: '1', status: 201, headers: {}, body: { ok: 1 } }
          }
          if (r.id === '2') {
            return round === 1
              ? { id: '2', status: 424, headers: {}, body: { error: { code: 'FailedDependency' } } }
              : { id: '2', status: 201, headers: {}, body: { ok: 2 } }
          }
          // /send must NEVER be retried even when retry429OnNonSendPost is true
          return { id: r.id, status: 429, headers: { 'Retry-After': '1' }, body: { error: { code: 'ApplicationThrottled' } } }
        })
      })
    })

    const res = await graphBatch(
      graph,
      [
        { id: '0', method: 'POST', url: '/me/messages/d1/attachments', body: { name: 'a.txt' } },
        { id: '1', method: 'POST', url: '/me/messages/d1/attachments', body: { name: 'b.txt' }, dependsOn: ['0'] },
        { id: '2', method: 'POST', url: '/me/messages/d1/attachments', body: { name: 'c.txt' }, dependsOn: ['1'] },
        { id: '3', method: 'POST', url: '/me/messages/d1/send' }
      ],
      { retry429OnNonSendPost: true, sleep: async () => undefined }
    )

    // Round 2 strips already-succeeded '0' from '1'.dependsOn, keeps '2'.dependsOn=['1'], and omits '3' (/send)
    expect(sentRounds).toEqual([
      [{ id: '0' }, { id: '1', dependsOn: ['0'] }, { id: '2', dependsOn: ['1'] }, { id: '3' }],
      [{ id: '1' }, { id: '2', dependsOn: ['1'] }]
    ])
    expect(res.get('0')?.status).toBe(201)
    expect(res.get('1')?.status).toBe(201)
    expect(res.get('2')?.status).toBe(201)
    expect(res.get('3')?.status).toBe(429)
  })

  it('retries 503 and exhausted 429 sub-requests cleanly and recovers flaky socket drops end-to-end during sync', async () => {
    const graph = createGraphClient(accountId, makeSecrets(accountId), {
      sleep: async () => undefined,
      random: () => 0.25
    })
    const slept: number[] = []
    let batchAttempt = 0

    vi.stubGlobal('fetch', async (_input: string, init: RequestInit = {}) => {
      batchAttempt += 1
      const payload = JSON.parse(String(init.body)) as { requests: Array<{ id: string }> }
      return jsonRes({
        responses: payload.requests.map((r) => {
          if (r.id === 'sub-503') {
            return batchAttempt === 1
              ? { id: r.id, status: 503, headers: {}, body: { error: { code: 'ServiceUnavailable' } } }
              : { id: r.id, status: 200, headers: {}, body: { ok: true } }
          }
          // Always 429 without Retry-After header -> exhausts retries and returns 429 with fallback retryAt
          return { id: r.id, status: 429, headers: {}, body: { error: { code: 'ApplicationThrottled' } } }
        })
      })
    })

    const res = await graphBatch(
      graph,
      [
        { id: 'sub-503', method: 'GET', url: '/me/messages/a' },
        { id: 'sub-always-429', method: 'GET', url: '/me/messages/b' }
      ],
      {
        maxSubrequestRetries: 2,
        sleep: async (ms) => {
          slept.push(ms)
        }
      }
    )
    expect(batchAttempt).toBe(3)
    expect(slept).toEqual([1000, 2000])
    expect(res.get('sub-503')).toMatchObject({ status: 200, body: { ok: true } })
    expect(res.get('sub-always-429')).toMatchObject({ status: 429 })
    expect(res.get('sub-always-429')!.retryAt).toBeGreaterThan(Date.now() + 20_000)

    // Flaky socket drops on GET during syncMicrosoftAccount recover transparently
    const tmpDir = mkdtempSync(join(tmpdir(), 'everybox-flaky-sync-'))
    const db = new GlassmailDB(tmpDir)
    try {
      const acc = makeAccount(accountId, 'flaky@example.org')
      db.upsertAccount(acc)
      resetMicrosoftSyncRuntimeCache()
      const inboxFolder: Folder = {
        id: `${accountId}|inbox`,
        accountId,
        remoteId: 'inbox',
        name: 'Inbox',
        path: 'Inbox',
        parentPath: null,
        delimiter: '/',
        role: 'inbox',
        unreadCount: 0,
        totalCount: 12,
        isSelectable: true
      }
      db.upsertFolder(inboxFolder)

      const ids = Array.from({ length: 12 }, (_, i) => `msg-${i + 1}`)
      const answerFlakyPath = (path: string): { status: number; body: unknown } => {
        if (path === '/me/mailFolders/inbox') return { status: 200, body: { id: 'inbox', displayName: 'Inbox' } }
        if (/^\/me\/mailFolders\/[^/]+$/.test(path)) return { status: 404, body: { error: { code: 'ErrorItemNotFound' } } }
        if (path === '/me/mailFolders') {
          return {
            status: 200,
            body: { value: [{ id: 'inbox', displayName: 'Inbox', childFolderCount: 0, unreadItemCount: 0, totalItemCount: ids.length }] }
          }
        }
        if (path === '/me/mailFolders/inbox/messages') return { status: 200, body: { value: [] } }
        if (path === '/me/mailFolders/inbox/messages/delta') {
          return {
            status: 200,
            body: {
              value: ids.map((id, idx) => ({
                id,
                isRead: false,
                isDraft: false,
                flag: { flagStatus: 'notFlagged' },
                parentFolderId: 'inbox',
                receivedDateTime: new Date(Date.UTC(2026, 10, 1, 0, idx)).toISOString()
              })),
              '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?tok=1'
            }
          }
        }
        const m = /^\/me\/messages\/([^/]+)$/.exec(path)
        if (m) {
          const id = m[1]
          return {
            status: 200,
            body: {
              id,
              isRead: false,
              isDraft: false,
              flag: { flagStatus: 'notFlagged' },
              parentFolderId: 'inbox',
              receivedDateTime: new Date(Date.UTC(2026, 10, 1, 12, 0)).toISOString(),
              conversationId: `conv-${id}`,
              internetMessageId: `<${id}@example.org>`,
              subject: `Subject ${id}`,
              bodyPreview: 'Hello',
              body: { contentType: 'text', content: 'Hello' },
              from: { emailAddress: { name: 'Pat', address: 'pat@example.org' } },
              toRecipients: [{ emailAddress: { name: 'Flaky', address: 'flaky@example.org' } }],
              hasAttachments: false,
              attachments: [],
              internetMessageHeaders: []
            }
          }
        }
        return { status: 404, body: { error: { code: 'NotFound' } } }
      }

      let reqCounter = 0
      vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
        reqCounter += 1
        // Drop every 3rd request (including read-only /$batch POSTs) with UND_ERR_SOCKET
        if (reqCounter % 3 === 0) {
          const err = new TypeError('fetch failed') as TypeError & { cause?: { code: string } }
          err.cause = { code: 'UND_ERR_SOCKET' }
          throw err
        }
        const url = new URL(input)
        const path = decodeURIComponent(url.pathname.replace('/v1.0', ''))
        if (path === '/$batch' && init.method === 'POST') {
          const payload = JSON.parse(String(init.body)) as { requests: Array<{ id: string; url: string }> }
          return jsonRes({
            responses: payload.requests.map((sub) => {
              const subPath = decodeURIComponent(new URL(`https://graph.microsoft.com/v1.0${sub.url}`).pathname.replace('/v1.0', ''))
              const out = answerFlakyPath(subPath)
              return { id: sub.id, status: out.status, headers: {}, body: out.body }
            })
          })
        }
        const out = answerFlakyPath(path)
        return jsonRes(out.body, out.status)
      })

      const syncResult = await syncMicrosoftAccount(acc, graph, db, inboxFolder)
      expect(syncResult).toEqual({ synced: 12 })
      expect(db.getStoredMailByRemoteIds(accountId, ids)).toHaveLength(12)
    } finally {
      db.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
