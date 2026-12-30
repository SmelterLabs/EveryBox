import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: { openExternal: async () => undefined }
}))

import { GlassmailDB } from '../src/main/db/database'
import {
  createGraphClient,
  GRAPH_BATCH_MAX_REQUESTS,
  GraphError,
  microsoftSecretKey,
  type GraphClient
} from '../src/main/mail/microsoft-graph'
import {
  deleteMicrosoftFolder,
  harvestMicrosoftContacts,
  resetMicrosoftSyncRuntimeCache,
  saveMicrosoftDraft,
  syncMicrosoftAccount
} from '../src/main/mail/microsoft-sync'
import type { SecretStore } from '../src/main/security/secrets'
import type { Account, Folder } from '../src/shared/types'

const account: Account = {
  id: 'ms-batch-sync-1',
  provider: 'microsoft',
  name: 'Alex',
  email: 'alex@example.org',
  color: '#2563eb',
  signatureHtml: '',
  isEnabled: true,
  calendarEnabled: false,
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

const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers })

let dir: string
let db: GlassmailDB

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-ms-batching-'))
  db = new GlassmailDB(dir)
  db.upsertAccount(account)
  resetMicrosoftSyncRuntimeCache()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('refreshFolders BFS + /$batch pagination', () => {
  it('batches well-known/hidden/root lookups and traverses multi-level paginated childFolders via BFS /$batch', async () => {
    // Seed a stale local folder that should be pruned
    db.upsertFolder({
      id: `${account.id}|stale-1`,
      accountId: account.id,
      remoteId: 'stale-1',
      name: 'OldFolder',
      path: 'OldFolder',
      parentPath: null,
      delimiter: '/',
      role: 'custom',
      unreadCount: 0,
      totalCount: 0,
      isSelectable: true
    })

    // 25 top-level parent folders across 2 root pages -> exercises root @odata.nextLink + >20 childFolders BFS batching
    const parents = Array.from({ length: 25 }, (_, i) => ({
      id: `p-${i}`,
      displayName: i === 0 ? 'A/B Ops' : `Parent-${i}`,
      childFolderCount: 1,
      unreadItemCount: 0,
      totalItemCount: 1
    }))

    const batchCalls: Array<Array<{ id: string; method: string; url: string; headers?: Record<string, string> }>> = []

    const handleSub = (urlStr: string): { status: number; body: unknown } => {
      const url = new URL(`https://graph.microsoft.com/v1.0${urlStr}`)
      const path = decodeURIComponent(url.pathname.replace('/v1.0', ''))
      const page = url.searchParams.get('page')

      if (path === '/me/mailFolders/inbox') return { status: 200, body: { id: 'inbox' } }
      if (path === '/me/mailFolders/sentitems') return { status: 200, body: { id: 'sentitems' } }
      if (path === '/me/mailFolders/outbox') return { status: 200, body: { id: 'outbox-id' } }
      if (/^\/me\/mailFolders\/(?:drafts|junkemail|deleteditems|archive|conversationhistory|syncissues)$/.test(path)) {
        return { status: 404, body: { error: { code: 'ErrorItemNotFound' } } }
      }
      if (path === '/me/mailFolders') {
        if (!page) {
          return {
            status: 200,
            body: {
              value: [
                { id: 'inbox', displayName: 'Inbox', childFolderCount: 0, unreadItemCount: 1, totalItemCount: 2 },
                { id: 'sentitems', displayName: 'Sent Items', childFolderCount: 0, unreadItemCount: 0, totalItemCount: 0 },
                { id: 'own-archive', displayName: 'Archive', childFolderCount: 0, unreadItemCount: 0, totalItemCount: 0 },
                { id: 'outbox-id', displayName: 'Outbox', childFolderCount: 0, unreadItemCount: 0, totalItemCount: 0 },
                {
                  id: 'search-1',
                  '@odata.type': '#microsoft.graph.mailSearchFolder',
                  displayName: 'Unread Mail',
                  childFolderCount: 0
                },
                ...parents.slice(0, 15)
              ],
              '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders?page=2'
            }
          }
        }
        return { status: 200, body: { value: parents.slice(15) } }
      }
      const childMatch = /^\/me\/mailFolders\/([^/]+)\/childFolders$/.exec(path)
      if (childMatch) {
        const pid = childMatch[1]
        if (pid === 'p-0' && !page) {
          return {
            status: 200,
            body: {
              value: [{ id: 'c-0-a', displayName: 'Child-A', childFolderCount: 1, unreadItemCount: 0, totalItemCount: 0 }],
              '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/p-0/childFolders?page=2'
            }
          }
        }
        if (pid === 'p-0' && page === '2') {
          return {
            status: 200,
            body: {
              value: [{ id: 'c-0-b', displayName: 'Child-B', childFolderCount: 0, unreadItemCount: 0, totalItemCount: 0 }]
            }
          }
        }
        if (pid === 'c-0-a') {
          return {
            status: 200,
            body: {
              value: [{ id: 'gc-0', displayName: 'Grandchild', childFolderCount: 0, unreadItemCount: 0, totalItemCount: 0 }]
            }
          }
        }
        if (pid.startsWith('p-')) {
          return {
            status: 200,
            body: {
              value: [{ id: `c-${pid}`, displayName: `Sub-${pid}`, childFolderCount: 0, unreadItemCount: 0, totalItemCount: 0 }]
            }
          }
        }
      }
      return { status: 404, body: { error: { code: 'NotFound' } } }
    }

    const graph: GraphClient = {
      async json<T>(pathOrUrl: string, req?: { method?: string; body?: unknown }): Promise<T> {
        if (pathOrUrl === '/$batch' && req?.method === 'POST') {
          const subs = (req.body as { requests: Array<{ id: string; method: string; url: string; headers?: Record<string, string> }> }).requests
          expect(subs.length).toBeLessThanOrEqual(GRAPH_BATCH_MAX_REQUESTS)
          batchCalls.push(subs)
          return {
            responses: subs.map((s) => {
              const out = handleSub(s.url)
              return { id: s.id, status: out.status, headers: {}, body: out.body }
            })
          } as T
        }
        // Empty delta feeds for standard folders after refreshFolders completes
        if (pathOrUrl.includes('/messages?$orderby=')) return { value: [] } as T
        if (pathOrUrl.includes('/messages/delta')) {
          return { value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?tok=1' } as T
        }
        throw new Error(`Unexpected direct Graph call: ${pathOrUrl}`)
      },
      async bytes(): Promise<Buffer> {
        return Buffer.alloc(0)
      }
    }

    await syncMicrosoftAccount(account, graph, db)

    // First /$batch combined well-known (6) + hidden (3) + root folder listing (1) = 10 sub-requests
    expect(batchCalls[0]).toHaveLength(10)
    // Total /$batch POSTs for 55+ folders across 3 depth levels + pagination is tiny (4 calls: init, wave1, wave2, wave3)
    expect(batchCalls.length).toBeLessThanOrEqual(5)

    const folders = db.listFolders([account.id])
    const byRemote = new Map(folders.map((f) => [f.remoteId, f]))
    expect(byRemote.has('stale-1')).toBe(false)
    expect(byRemote.has('outbox-id')).toBe(false)
    expect(byRemote.has('search-1')).toBe(false)
    expect(byRemote.get('own-archive')?.role).toBe('archive')
    expect(byRemote.get('p-0')?.path).toBe('A∕B Ops')
    expect(byRemote.get('c-0-a')?.path).toBe('A∕B Ops/Child-A')
    expect(byRemote.get('c-0-b')?.path).toBe('A∕B Ops/Child-B')
    expect(byRemote.get('gc-0')?.path).toBe('A∕B Ops/Child-A/Grandchild')
    expect(byRemote.get('c-p-24')?.path).toBe('Parent-24/Sub-p-24')
    expect(folders.length).toBe(3 + 25 + 26 + 1) // inbox, sent, archive + 25 parents + 26 children + 1 grandchild
  })
})

describe('catch-up sync /$batch expansion, nextLink fallback, unclear batching, and 404/429 handling', () => {
  const inboxFolder: Folder = {
    id: `${account.id}|inbox`,
    accountId: account.id,
    remoteId: 'inbox',
    name: 'Inbox',
    path: 'Inbox',
    parentPath: null,
    delimiter: '/',
    role: 'inbox',
    unreadCount: 0,
    totalCount: 45,
    isSelectable: true
  }

  it('downloads 45 messages via /$batch with $expand=attachments, follows attachments@odata.nextLink, skips 404, and retries transient 429', async () => {
    db.upsertFolder(inboxFolder)
    const graph = createGraphClient(account.id, makeSecrets(account.id), { sleep: async () => undefined })

    const ids = Array.from({ length: 45 }, (_, i) => `msg-${String(i).padStart(2, '0')}`)
    const batchRequests: Array<Array<{ id: string; method: string; url: string; headers?: Record<string, string> }>> = []
    let activeBatches = 0
    let maxConcurrentBatches = 0
    let throttledOnce = false
    let directAttachmentCalls = 0

    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
      const url = new URL(input)
      const path = decodeURIComponent(url.pathname.replace('/v1.0', ''))
      if (path === '/me/mailFolders/inbox/messages') return jsonRes({ value: [] })
      if (path === '/me/mailFolders/inbox/messages/delta') {
        return jsonRes({
          value: ids.map((id, idx) => ({
            id,
            isRead: false,
            isDraft: false,
            flag: { flagStatus: 'notFlagged' },
            parentFolderId: 'inbox',
            receivedDateTime: new Date(Date.UTC(2026, 10, 1, 0, idx)).toISOString()
          })),
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?tok=done'
        })
      }
      if (path === '/$batch' && init.method === 'POST') {
        activeBatches += 1
        maxConcurrentBatches = Math.max(maxConcurrentBatches, activeBatches)
        await new Promise((r) => setTimeout(r, 5))
        try {
          const payload = JSON.parse(String(init.body)) as {
            requests: Array<{ id: string; method: string; url: string; headers?: Record<string, string> }>
          }
          expect(payload.requests.length).toBeLessThanOrEqual(GRAPH_BATCH_MAX_REQUESTS)
          for (const sub of payload.requests) {
            expect(sub.headers?.Prefer).toContain('IdType="ImmutableId"')
          }
          batchRequests.push(payload.requests)

          return jsonRes({
            responses: payload.requests.map((sub) => {
              const subUrl = new URL(`https://graph.microsoft.com/v1.0${sub.url}`)
              const subPath = decodeURIComponent(subUrl.pathname.replace('/v1.0', ''))

              // Folder init calls
              if (subPath === '/me/mailFolders/inbox') return { id: sub.id, status: 200, headers: {}, body: { id: 'inbox' } }
              if (/^\/me\/mailFolders\/[^/]+$/.test(subPath)) return { id: sub.id, status: 404, headers: {}, body: {} }
              if (subPath === '/me/mailFolders') {
                return {
                  id: sub.id,
                  status: 200,
                  headers: {},
                  body: { value: [{ id: 'inbox', displayName: 'Inbox', childFolderCount: 0, unreadItemCount: 0, totalItemCount: 45 }] }
                }
              }

              // Attachments nextLink fallback
              if (subPath === '/me/messages/msg-02/attachments') {
                directAttachmentCalls += 1
                return {
                  id: sub.id,
                  status: 200,
                  headers: {},
                  body: {
                    value: [
                      {
                        id: 'att-page2',
                        '@odata.type': '#microsoft.graph.fileAttachment',
                        name: 'page2.pdf',
                        contentType: 'application/pdf',
                        size: 200,
                        isInline: false
                      },
                      {
                        id: 'att-ref',
                        '@odata.type': '#microsoft.graph.referenceAttachment',
                        name: 'cloud-link',
                        contentType: 'application/octet-stream',
                        size: 0,
                        isInline: false
                      }
                    ]
                  }
                }
              }

              const msgMatch = /^\/me\/messages\/([^/]+)$/.exec(subPath)
              if (msgMatch) {
                const id = msgMatch[1]
                expect(subUrl.searchParams.get('$expand')).toContain('attachments($select=')
                if (id === 'msg-05') {
                  return { id: sub.id, status: 404, headers: {}, body: { error: { code: 'ErrorItemNotFound' } } }
                }
                if (id === 'msg-03' && !throttledOnce) {
                  throttledOnce = true
                  return {
                    id: sub.id,
                    status: 429,
                    headers: { 'Retry-After': '1' },
                    body: { error: { code: 'ApplicationThrottled', message: 'slow' } }
                  }
                }
                const baseMsg = {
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
                  body: { contentType: 'html', content: '<p>Hello <img src="cid:logo1"></p>' },
                  from: { emailAddress: { name: 'Pat', address: 'pat@example.org' } },
                  toRecipients: [{ emailAddress: { name: 'Alex', address: 'alex@example.org' } }],
                  hasAttachments: id === 'msg-01' || id === 'msg-02',
                  internetMessageHeaders: []
                }
                if (id === 'msg-01') {
                  return {
                    id: sub.id,
                    status: 200,
                    headers: {},
                    body: {
                      ...baseMsg,
                      attachments: [
                        {
                          id: 'att-inline',
                          '@odata.type': '#microsoft.graph.fileAttachment',
                          name: 'logo.png',
                          contentType: 'image/png',
                          size: 100,
                          isInline: true,
                          contentId: '<logo1>'
                        },
                        {
                          id: 'att-doc',
                          '@odata.type': '#microsoft.graph.fileAttachment',
                          name: 'spec.pdf',
                          contentType: 'application/pdf',
                          size: 500,
                          isInline: false
                        }
                      ]
                    }
                  }
                }
                if (id === 'msg-02') {
                  return {
                    id: sub.id,
                    status: 200,
                    headers: {},
                    body: {
                      ...baseMsg,
                      attachments: [
                        {
                          id: 'att-page1',
                          '@odata.type': '#microsoft.graph.fileAttachment',
                          name: 'page1.pdf',
                          contentType: 'application/pdf',
                          size: 100,
                          isInline: false
                        }
                      ],
                      'attachments@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/messages/msg-02/attachments?$skip=1'
                    }
                  }
                }
                return { id: sub.id, status: 200, headers: {}, body: { ...baseMsg, attachments: [] } }
              }
              return { id: sub.id, status: 404, headers: {}, body: {} }
            })
          })
        } finally {
          activeBatches -= 1
        }
      }
      throw new Error(`Unexpected direct fetch: ${path}`)
    })

    // Sync runs 45 messages (44 stored since msg-05 returned 404)
    const res = await syncMicrosoftAccount(account, graph, db, inboxFolder)
    expect(res).toEqual({ synced: 44 })
    expect(maxConcurrentBatches).toBeLessThanOrEqual(2)
    // Only msg-02 (which had attachments@odata.nextLink) hit /attachments; msg-01 used $expand inline!
    expect(directAttachmentCalls).toBe(1)

    const msg1 = db.getThreadDetail(`${account.id}|conv-msg-01`)!.messages[0]
    expect(msg1.attachments.map((a) => ({ name: a.filename, inline: a.isInline }))).toEqual([
      { name: 'logo.png', inline: true },
      { name: 'spec.pdf', inline: false }
    ])
    const msg2 = db.getThreadDetail(`${account.id}|conv-msg-02`)!.messages[0]
    expect(msg2.attachments.map((a) => a.filename)).toEqual(['page1.pdf', 'page2.pdf'])
    expect(db.getThreadDetail(`${account.id}|conv-msg-03`)).not.toBeNull()
    expect(db.getThreadDetail(`${account.id}|conv-msg-05`)).toBeNull()
  })

  it('batches unclear/gone LIGHT lookups via /$batch and propagates unresolved 429 retryAt without saving deltaLink', async () => {
    db.upsertFolder(inboxFolder)
    const archiveFolder: Folder = {
      ...inboxFolder,
      id: `${account.id}|archive`,
      remoteId: 'archive',
      name: 'Archive',
      path: 'Archive',
      role: 'archive'
    }
    db.upsertFolder(archiveFolder)

    // Pre-seed 25 local messages and an active delta link so sync runs incremental unclear/gone check
    const ids = Array.from({ length: 25 }, (_, i) => `u-${i}`)
    db.runTransaction(() => {
      for (const id of ids) {
        db.upsertMessageAndThread(
          {
            id: `${account.id}|${id}`,
            accountId: account.id,
            threadId: `${account.id}|t-${id}`,
            remoteId: id,
            from: { name: 'Pat', email: 'pat@example.org' },
            to: [{ name: 'Alex', email: account.email }],
            cc: [],
            bcc: [],
            subject: id,
            snippet: id,
            bodyText: id,
            bodyHtml: `<p>${id}</p>`,
            date: Date.UTC(2026, 10, 1),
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
            trackersBlocked: 0
          },
          `t-${id}`
        )
      }
    })
    const deltaKey = `microsoft_delta:${account.id}:inbox`
    db.setRawKv(deltaKey, JSON.stringify({ link: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?tok=1', startedAt: Date.now() }))

    const graph = createGraphClient(account.id, makeSecrets(account.id), { sleep: async () => undefined })
    const lightBatchSizes: number[] = []

    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
      const url = new URL(input)
      const path = decodeURIComponent(url.pathname.replace('/v1.0', ''))
      if (path === '/me/mailFolders/inbox/messages/delta') {
        return jsonRes({
          value: ids.map((id) => ({ id, '@removed': { reason: 'deleted' } })),
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?tok=2'
        })
      }
      if (path === '/$batch' && init.method === 'POST') {
        const payload = JSON.parse(String(init.body)) as { requests: Array<{ id: string; url: string }> }
        if (payload.requests[0].url.startsWith('/me/messages/')) {
          lightBatchSizes.push(payload.requests.length)
          return jsonRes({
            responses: payload.requests.map((sub) => {
              const id = /^\/me\/messages\/([^?]+)/.exec(sub.url)![1]
              // First 10 moved to archive, remaining 15 deleted (404)
              const idx = Number(id.slice(2))
              if (idx < 10) {
                return {
                  id: sub.id,
                  status: 200,
                  headers: {},
                  body: { id, isRead: true, isDraft: false, flag: { flagStatus: 'notFlagged' }, parentFolderId: 'archive' }
                }
              }
              return { id: sub.id, status: 404, headers: {}, body: { error: { code: 'ErrorItemNotFound' } } }
            })
          })
        }
        // Folder refresh batch
        return jsonRes({
          responses: payload.requests.map((sub) => {
            if (sub.url.startsWith('/me/mailFolders/inbox')) return { id: sub.id, status: 200, headers: {}, body: { id: 'inbox' } }
            if (sub.url.startsWith('/me/mailFolders/archive')) return { id: sub.id, status: 200, headers: {}, body: { id: 'archive' } }
            if (sub.url.startsWith('/me/mailFolders?')) {
              return {
                id: sub.id,
                status: 200,
                headers: {},
                body: {
                  value: [
                    { id: 'inbox', displayName: 'Inbox', childFolderCount: 0, unreadItemCount: 0, totalItemCount: 0 },
                    { id: 'archive', displayName: 'Archive', childFolderCount: 0, unreadItemCount: 0, totalItemCount: 10 }
                  ]
                }
              }
            }
            return { id: sub.id, status: 404, headers: {}, body: {} }
          })
        })
      }
      throw new Error(`Unexpected path: ${path}`)
    })

    const res = await syncMicrosoftAccount(account, graph, db, inboxFolder)
    expect(res).toEqual({ synced: 25 })
    expect(lightBatchSizes.sort((a, b) => b - a)).toEqual([20, 5])
    const remaining = db.getStoredMailByRemoteIds(account.id, ids)
    expect(remaining).toHaveLength(10)
    expect(remaining.every((m) => m.folderRole === 'archive' && m.isRead)).toBe(true)

    // Now test unresolved 429 lockout inside unclear batch: throws GraphError with retryAt and does NOT advance deltaLink
    const savedBefore = db.getRawKv(deltaKey)
    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
      const url = new URL(input)
      const path = decodeURIComponent(url.pathname.replace('/v1.0', ''))
      if (path === '/me/mailFolders/inbox/messages/delta') {
        return jsonRes({
          value: [{ id: 'u-0', '@removed': { reason: 'deleted' } }],
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?tok=3'
        })
      }
      if (path === '/$batch' && init.method === 'POST') {
        const payload = JSON.parse(String(init.body)) as { requests: Array<{ id: string }> }
        return jsonRes({
          responses: payload.requests.map((sub) => ({
            id: sub.id,
            status: 429,
            headers: { 'Retry-After': '120' },
            body: { error: { code: 'ApplicationThrottled', message: 'busy' } }
          }))
        })
      }
      throw new Error(`Unexpected path: ${path}`)
    })

    let caught: unknown
    try {
      await syncMicrosoftAccount(account, graph, db, inboxFolder)
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(GraphError)
    expect((caught as GraphError).status).toBe(429)
    expect((caught as GraphError).retryAt).toBeGreaterThan(Date.now() + 110_000)
    expect(db.getRawKv(deltaKey)).toBe(savedBefore)
  })
})

describe('harvestMicrosoftContacts parallel fetch + transaction', () => {
  it('fetches contacts and sentitems in parallel with $top=500 and writes contacts in a single transaction', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const seenUrls: string[] = []

    const graph: GraphClient = {
      async json<T>(pathOrUrl: string): Promise<T> {
        seenUrls.push(pathOrUrl)
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((r) => setTimeout(r, 15))
        inFlight -= 1
        if (pathOrUrl.startsWith('/me/contacts')) {
          return {
            value: [
              { displayName: 'Sam Lee', emailAddresses: [{ address: 'sam@example.org' }] },
              { displayName: 'Alex Self', emailAddresses: [{ address: account.email }] }
            ]
          } as T
        }
        if (pathOrUrl.startsWith('/me/mailFolders/sentitems/messages')) {
          return {
            value: [
              {
                id: 's1',
                receivedDateTime: '2026-11-05T12:00:00Z',
                toRecipients: [{ emailAddress: { name: 'Taylor', address: 'taylor@example.org' } }],
                ccRecipients: [{ emailAddress: { name: 'Jordan', address: 'jordan@example.org' } }]
              }
            ]
          } as T
        }
        throw new Error(`Unexpected path: ${pathOrUrl}`)
      },
      async bytes(): Promise<Buffer> {
        return Buffer.alloc(0)
      }
    }

    const txSpy = vi.spyOn(db, 'runTransaction')
    const count = await harvestMicrosoftContacts(account, graph, db, 500)
    expect(count).toBe(3)
    expect(maxInFlight).toBe(2)
    expect(seenUrls).toContain('/me/contacts?$select=displayName,emailAddresses&$top=500')
    expect(seenUrls).toContain('/me/mailFolders/sentitems/messages?$select=toRecipients,ccRecipients,bccRecipients,receivedDateTime&$top=500')
    expect(txSpy).toHaveBeenCalledTimes(1)
  })
})

describe('deleteMicrosoftFolder batched moves + post-move count check', () => {
  it('batches message moves in chunks of 20 and verifies totalItemCount === 0 before DELETE', async () => {
    db.upsertFolder({
      id: `${account.id}|archive`,
      accountId: account.id,
      remoteId: 'archive',
      name: 'Archive',
      path: 'Archive',
      parentPath: null,
      delimiter: '/',
      role: 'archive',
      unreadCount: 0,
      totalCount: 0,
      isSelectable: true
    })

    const remaining = new Set(Array.from({ length: 45 }, (_, i) => `m-${i}`))
    const moveBatchSizes: number[] = []
    let deletedFolder = false
    let checkedCountBeforeDelete = false

    const graph: GraphClient = {
      async json<T>(pathOrUrl: string, req?: { method?: string; body?: unknown }): Promise<T> {
        if (pathOrUrl.endsWith('/childFolders?$top=100&$select=id')) return { value: [] } as T
        if (pathOrUrl.includes('/messages?$top=200&$select=id')) {
          return { value: [...remaining].map((id) => ({ id })) } as T
        }
        if (pathOrUrl === '/$batch' && req?.method === 'POST') {
          const subs = (req.body as { requests: Array<{ id: string; method: string; url: string; body?: { destinationId?: string } }> }).requests
          expect(subs.length).toBeLessThanOrEqual(GRAPH_BATCH_MAX_REQUESTS)
          moveBatchSizes.push(subs.length)
          return {
            responses: subs.map((s) => {
              const id = /^\/me\/messages\/([^/]+)\/move$/.exec(s.url)![1]
              expect(s.method).toBe('POST')
              expect(s.body?.destinationId).toBe('archive')
              remaining.delete(id)
              return { id: s.id, status: 201, headers: {}, body: { id } }
            })
          } as T
        }
        if (pathOrUrl === '/me/mailFolders/doomed-1?$select=totalItemCount') {
          expect(deletedFolder).toBe(false)
          checkedCountBeforeDelete = true
          return { id: 'doomed-1', displayName: 'Doomed', totalItemCount: remaining.size } as T
        }
        if (pathOrUrl === '/me/mailFolders/doomed-1' && req?.method === 'DELETE') {
          expect(checkedCountBeforeDelete).toBe(true)
          deletedFolder = true
          return {} as T
        }
        throw new Error(`Unexpected call: ${req?.method || 'GET'} ${pathOrUrl}`)
      },
      async bytes(): Promise<Buffer> {
        return Buffer.alloc(0)
      }
    }

    await deleteMicrosoftFolder(account, graph, db, 'doomed-1', 'archive')
    expect(moveBatchSizes.sort((a, b) => b - a)).toEqual([20, 20, 5])
    expect(remaining.size).toBe(0)
    expect(checkedCountBeforeDelete).toBe(true)
    expect(deletedFolder).toBe(true)
  })
})

describe('saveMicrosoftDraft attachment diffing & /$batch uploads/deletes', () => {
  it('diffs existing attachments (keeping unchanged ones), batches deletes and <3MB uploads, and cleans up when all removed', async () => {
    const filePaths = Array.from({ length: 5 }, (_, i) => {
      const p = join(dir, `new-${i}.txt`)
      writeFileSync(p, `payload-${i}`, 'utf8')
      return p
    })

    const existingOnDraft = new Map<string, { id: string; name: string; contentType: string; size: number }>([
      ['old-keep-1', { id: 'old-keep-1', name: 'keep1.pdf', contentType: 'application/pdf', size: 10 }],
      ['old-keep-2', { id: 'old-keep-2', name: 'keep2.pdf', contentType: 'application/pdf', size: 10 }],
      ['old-drop-1', { id: 'old-drop-1', name: 'drop1.pdf', contentType: 'application/pdf', size: 10 }],
      ['old-drop-2', { id: 'old-drop-2', name: 'drop2.pdf', contentType: 'application/pdf', size: 10 }]
    ])

    const deleteBatches: Array<Array<{ id: string; url: string; dependsOn?: string[] }>> = []
    const uploadBatches: Array<Array<{ id: string; name: string; dependsOn?: string[] }>> = []
    let bytesFetched = 0

    const graph: GraphClient = {
      async json<T>(pathOrUrl: string, req?: { method?: string; body?: unknown }): Promise<T> {
        if (pathOrUrl === '/me/messages/draft-1' && req?.method === 'PATCH') {
          return { id: 'draft-1', conversationId: 'conv-1' } as T
        }
        if (pathOrUrl.startsWith('/me/messages/draft-1/attachments?$select=')) {
          return { value: [...existingOnDraft.values()] } as T
        }
        if (pathOrUrl === '/$batch' && req?.method === 'POST') {
          const subs = (
            req.body as {
              requests: Array<{ id: string; method: string; url: string; body?: { name?: string }; dependsOn?: string[] }>
            }
          ).requests
          if (subs[0].method === 'DELETE') {
            deleteBatches.push(subs.map((s) => ({ id: s.id, url: s.url.split('/').pop()!, ...(s.dependsOn ? { dependsOn: s.dependsOn } : {}) })))
            for (const s of subs) existingOnDraft.delete(s.url.split('/').pop()!)
            return { responses: subs.map((s) => ({ id: s.id, status: 204, headers: {}, body: {} })) } as T
          }
          if (subs[0].method === 'POST') {
            uploadBatches.push(
              subs.map((s) => ({ id: s.id, name: s.body?.name || '', ...(s.dependsOn ? { dependsOn: s.dependsOn } : {}) }))
            )
            for (const s of subs) {
              const id = `new-${s.body?.name}`
              existingOnDraft.set(id, { id, name: s.body?.name || '', contentType: 'text/plain', size: 10 })
            }
            return { responses: subs.map((s) => ({ id: s.id, status: 201, headers: {}, body: {} })) } as T
          }
        }
        throw new Error(`Unexpected call: ${req?.method || 'GET'} ${pathOrUrl}`)
      },
      async bytes(): Promise<Buffer> {
        bytesFetched += 1
        return Buffer.from('remote')
      }
    }

    // 1. Update draft: keep 2 existing, drop 2 existing, add 5 new small files
    await saveMicrosoftDraft(
      graph,
      {
        accountId: account.id,
        to: ['pat@example.org'],
        subject: 'Draft with diff',
        bodyText: 'Hi',
        bodyHtml: '<p>Hi</p>',
        attachments: [
          { id: 'k1', filename: 'keep1.pdf', mimeType: 'application/pdf', size: 10, remoteMessageId: 'draft-1', remoteAttachmentId: 'old-keep-1' },
          { id: 'k2', filename: 'keep2.pdf', mimeType: 'application/pdf', size: 10, remoteMessageId: 'draft-1', remoteAttachmentId: 'old-keep-2' },
          ...filePaths.map((p, i) => ({
            id: `n-${i}`,
            filename: `new-${i}.txt`,
            mimeType: 'text/plain',
            size: 9,
            localPath: p
          }))
        ]
      },
      'draft-1'
    )

    // Unchanged draft attachments were never downloaded, deleted, or re-uploaded;
    // deletes and uploads are chained sequentially with dependsOn to prevent ErrorIrresolvableConflict
    expect(bytesFetched).toBe(0)
    expect(deleteBatches).toEqual([
      [
        { id: '0', url: 'old-drop-1' },
        { id: '1', url: 'old-drop-2', dependsOn: ['0'] }
      ]
    ])
    expect(uploadBatches).toEqual([
      [
        { id: '0', name: 'new-0.txt' },
        { id: '1', name: 'new-1.txt', dependsOn: ['0'] },
        { id: '2', name: 'new-2.txt', dependsOn: ['1'] },
        { id: '3', name: 'new-3.txt', dependsOn: ['2'] },
        { id: '4', name: 'new-4.txt', dependsOn: ['3'] }
      ]
    ])
    expect([...existingOnDraft.keys()].sort()).toEqual([
      'new-new-0.txt',
      'new-new-1.txt',
      'new-new-2.txt',
      'new-new-3.txt',
      'new-new-4.txt',
      'old-keep-1',
      'old-keep-2'
    ])

    // 2. Removing all attachments cleans up all 7 remaining attachments in 1 /$batch DELETE (hasFiles preserved)
    deleteBatches.length = 0
    uploadBatches.length = 0
    await saveMicrosoftDraft(
      graph,
      {
        accountId: account.id,
        to: ['pat@example.org'],
        subject: 'Draft without attachments',
        bodyText: 'Hi',
        bodyHtml: '<p>Hi</p>',
        attachments: []
      },
      'draft-1'
    )
    expect(deleteBatches).toHaveLength(1)
    expect(deleteBatches[0]).toHaveLength(7)
    expect(uploadBatches).toHaveLength(0)
    expect(existingOnDraft.size).toBe(0)
  })

  it('does not create an orphan draft when a saved draftId has vanished and a deferred attachment fails to fetch', async () => {
    let createdDraft = false
    const graph: GraphClient = {
      async json<T>(pathOrUrl: string, req?: { method?: string }): Promise<T> {
        if (pathOrUrl === '/me/messages/vanished-draft' && req?.method === 'PATCH') {
          throw new GraphError('Not found', 404, 'ErrorItemNotFound')
        }
        if (pathOrUrl === '/me/messages' && req?.method === 'POST') {
          createdDraft = true
          return { id: 'orphan-draft', conversationId: 'conv-orphan' } as T
        }
        throw new Error(`Unexpected call: ${req?.method || 'GET'} ${pathOrUrl}`)
      },
      async bytes(): Promise<Buffer> {
        throw new GraphError('Attachment gone', 404, 'ErrorItemNotFound')
      }
    }

    await expect(
      saveMicrosoftDraft(
        graph,
        {
          accountId: account.id,
          to: ['pat@example.org'],
          subject: 'Vanished draft',
          bodyText: 'Hi',
          bodyHtml: '<p>Hi</p>',
          attachments: [
            {
              id: 'a1',
              filename: 'missing.pdf',
              mimeType: 'application/pdf',
              size: 10,
              remoteMessageId: 'vanished-draft',
              remoteAttachmentId: 'att-1'
            }
          ]
        },
        'vanished-draft'
      )
    ).rejects.toBeInstanceOf(GraphError)
    expect(createdDraft).toBe(false)
  })

  it('falls back to $select=FULL + batched /attachments on 400 $expand rejection and persists partial wave progress on leftover 429', async () => {
    const inboxFolder: Folder = {
      id: `${account.id}|inbox`,
      accountId: account.id,
      remoteId: 'inbox',
      name: 'Inbox',
      path: 'Inbox',
      parentPath: null,
      delimiter: '/',
      role: 'inbox',
      unreadCount: 0,
      totalCount: 3,
      isSelectable: true
    }
    db.upsertFolder(inboxFolder)
    const graph = createGraphClient(account.id, makeSecrets(account.id), { sleep: async () => undefined })

    let expand400Count = 0
    let batchedAttCalls = 0
    let failM3With429 = true

    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
      const url = new URL(input)
      const path = decodeURIComponent(url.pathname.replace('/v1.0', ''))
      if (path === '/me/mailFolders/inbox/messages') return jsonRes({ value: [] })
      if (path === '/me/mailFolders/inbox/messages/delta') {
        return jsonRes({
          value: ['m1', 'm2', 'm3'].map((id, i) => ({
            id,
            isRead: false,
            isDraft: false,
            flag: { flagStatus: 'notFlagged' },
            parentFolderId: 'inbox',
            receivedDateTime: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString()
          })),
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?tok=x'
        })
      }
      if (path === '/$batch' && init.method === 'POST') {
        const payload = JSON.parse(String(init.body)) as { requests: Array<{ id: string; url: string }> }
        return jsonRes({
          responses: payload.requests.map((sub) => {
            const subUrl = new URL(`https://graph.microsoft.com/v1.0${sub.url}`)
            const subPath = decodeURIComponent(subUrl.pathname.replace('/v1.0', ''))
            if (subPath === '/me/mailFolders/inbox') return { id: sub.id, status: 200, headers: {}, body: { id: 'inbox' } }
            if (/^\/me\/mailFolders\/[^/]+$/.test(subPath)) return { id: sub.id, status: 404, headers: {}, body: {} }
            if (subPath === '/me/mailFolders') {
              return {
                id: sub.id,
                status: 200,
                headers: {},
                body: { value: [{ id: 'inbox', displayName: 'Inbox', childFolderCount: 0, unreadItemCount: 0, totalItemCount: 3 }] }
              }
            }
            if (subPath.endsWith('/attachments')) {
              batchedAttCalls += 1
              return {
                id: sub.id,
                status: 200,
                headers: {},
                body: {
                  value: [
                    {
                      id: 'att-fb',
                      '@odata.type': '#microsoft.graph.fileAttachment',
                      name: 'fallback.pdf',
                      contentType: 'application/pdf',
                      size: 50,
                      isInline: false
                    }
                  ]
                }
              }
            }
            if (subUrl.searchParams.has('$expand')) {
              expand400Count += 1
              return { id: sub.id, status: 400, headers: {}, body: { error: { code: 'BadRequest', message: 'Invalid expand' } } }
            }
            const id = /^\/me\/messages\/([^/]+)$/.exec(subPath)![1]
            if (id === 'm3' && failM3With429) {
              return {
                id: sub.id,
                status: 429,
                headers: { 'Retry-After': '120' },
                body: { error: { code: 'ApplicationThrottled', message: 'busy' } }
              }
            }
            return {
              id: sub.id,
              status: 200,
              headers: {},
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
                bodyPreview: 'Hi',
                body: { contentType: 'text', content: 'Hi' },
                from: { emailAddress: { name: 'Pat', address: 'pat@example.org' } },
                toRecipients: [{ emailAddress: { name: 'Alex', address: account.email } }],
                hasAttachments: id === 'm1',
                internetMessageHeaders: []
              }
            }
          })
        })
      }
      throw new Error(`Unexpected path: ${path}`)
    })

    // Sync 1: $expand returns 400 -> falls back to $select=FULL + batched /attachments; m1 & m2 persist before m3's 429 throws
    await expect(syncMicrosoftAccount(account, graph, db, inboxFolder)).rejects.toBeInstanceOf(GraphError)
    expect(expand400Count).toBe(3)
    expect(batchedAttCalls).toBe(1)
    expect(db.getThreadDetail(`${account.id}|conv-m1`)!.messages[0].attachments.map((a) => a.filename)).toEqual(['fallback.pdf'])
    expect(db.getThreadDetail(`${account.id}|conv-m2`)).not.toBeNull()
    expect(db.getThreadDetail(`${account.id}|conv-m3`)).toBeNull()

    // Sync 2: remembers $expand is unsupported (no more 400s!) and downloads only remaining m3
    failM3With429 = false
    expand400Count = 0
    const res2 = await syncMicrosoftAccount(account, graph, db, inboxFolder)
    expect(res2).toEqual({ synced: 1 })
    expect(expand400Count).toBe(0)
    expect(db.getThreadDetail(`${account.id}|conv-m3`)).not.toBeNull()
  })
})
