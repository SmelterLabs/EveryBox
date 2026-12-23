import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { gmail_v1 } from 'googleapis'
import { GlassmailDB } from '../src/main/db/database'
import { resetGmailSyncRuntimeCache, syncGmailAccountWithClient } from '../src/main/mail/gmail-sync'
import type { Account } from '../src/shared/types'

let dir: string
let db: GlassmailDB
let account: Account

// A mailbox as Gmail would report it: every message with its labels, newest first.
let server: { id: string; labelIds: string[]; internalDate: string }[]
let fullFetches: string[]
let minimalFetches: string[]

const gmail = {
  users: {
    getProfile: async () => ({ data: { historyId: '100' } }),
    labels: { list: async () => ({ data: { labels: [] } }) },
    history: { list: async () => ({ data: { historyId: '100' } }) },
    messages: {
      list: async (req: { labelIds?: string[]; q?: string; maxResults: number }) => {
        const label = req.q === 'in:draft' ? 'DRAFT' : req.labelIds![0]
        const all = server.filter((m) => m.labelIds.includes(label))
        return {
          data: {
            messages: all.slice(0, req.maxResults).map((m) => ({ id: m.id, threadId: m.id })),
            nextPageToken: all.length > req.maxResults ? 'more' : undefined
          }
        }
      },
      get: async (req: { id: string; format?: string }) => {
        const m = server.find((x) => x.id === req.id)!
        if (req.format === 'minimal') {
          minimalFetches.push(req.id)
          return { data: { id: m.id, threadId: m.id, labelIds: m.labelIds } }
        }
        if (req.format === 'metadata') {
          const headers = [{ name: 'Received', value: 'by x' }, { name: 'Authentication-Results', value: `mx.google.com; dmarc=${m.id === 'b' ? 'fail' : 'pass'} header.from=example.org` }]
          return { data: { id: m.id, threadId: m.id, labelIds: m.labelIds, payload: { headers } } }
        }
        fullFetches.push(req.id)
        return {
          data: {
            ...m,
            threadId: m.id,
            snippet: 'hello',
            payload: {
              mimeType: 'text/plain',
              headers: [
                { name: 'From', value: 'Pat <pat@example.org>' },
                { name: 'To', value: 'me@example.com' },
                { name: 'Subject', value: `Subject ${m.id}` }
              ],
              body: { data: Buffer.from('hello').toString('base64url') }
            }
          }
        }
      }
    }
  }
} as unknown as gmail_v1.Gmail

const inboxIds = (): string[] =>
  db
    .listThreads({ accountIds: [account.id], mailbox: 'inbox', limit: 500 })
    .map((t) => t.id.split('|')[1])
    .sort()

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-gmail-inbox-'))
  db = new GlassmailDB(dir)
  account = {
    id: 'gmail-test',
    provider: 'gmail',
    name: 'Test',
    email: 'me@example.com',
    color: '#888888',
    isEnabled: true
  } as Account
  db.upsertAccount(account)
  resetGmailSyncRuntimeCache()
  fullFetches = []
  minimalFetches = []
  server = ['c', 'b', 'a'].map((id, i) => ({ id, labelIds: ['INBOX'], internalDate: String(3000 - i * 1000) }))
})

afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('Gmail inbox check', () => {
  it('brings in inbox mail the change feed never mentioned, without downloading stored mail again', async () => {
    await syncGmailAccountWithClient(account, gmail, db)
    expect(inboxIds()).toEqual(['a', 'b', 'c'])

    // Mail that reached the Inbox without a change-feed entry this app saw (moved back in bulk, feed entries capped).
    server.push({ id: 'old1', labelIds: ['INBOX'], internalDate: '500' }, { id: 'old2', labelIds: ['INBOX'], internalDate: '400' })
    resetGmailSyncRuntimeCache()
    fullFetches = []
    await syncGmailAccountWithClient(account, gmail, db)

    expect(inboxIds()).toEqual(['a', 'b', 'c', 'old1', 'old2'])
    expect(fullFetches.sort()).toEqual(['old1', 'old2'])
  })

  it('drops local inbox mail that Gmail no longer lists in the Inbox', async () => {
    await syncGmailAccountWithClient(account, gmail, db)
    server = server.filter((m) => m.id !== 'b')
    resetGmailSyncRuntimeCache()
    await syncGmailAccountWithClient(account, gmail, db)
    expect(inboxIds()).toEqual(['a', 'c'])
  })

  it('asks once who sent the mail an older version stored', async () => {
    server = Array.from({ length: 60 }, (_, i) => ({ id: `m${i}`, labelIds: ['INBOX'], internalDate: String(90_000 - i * 1000) }))
    server.push({ id: 'b', labelIds: ['INBOX'], internalDate: '500' })
    await syncGmailAccountWithClient(account, gmail, db)
    // Filed since then
    db.db.exec("UPDATE messages SET folder_role = 'archive' WHERE remote_id = 'm59'")
    server.find((m) => m.id === 'm59')!.labelIds = []
    // Every sender counted for one that Gmail vouched for
    db.db.exec('UPDATE messages SET sender_verified = 1')
    const verdict = (id: string) => db.getThreadDetail(`${account.id}|${id}`)!.messages[0].senderVerified
    expect([verdict('m0'), verdict('b')]).toEqual([undefined, undefined])
    for (let i = 0; i < 2; i += 1) {
      resetGmailSyncRuntimeCache()
      await syncGmailAccountWithClient(account, gmail, db)
    }
    expect([verdict('m0'), verdict('m59'), verdict('b')]).toEqual([true, true, false])
    expect(db.listMailWithoutSenderVerdict(account.id, 500)).toEqual([])
  })

  it('does not compare the inbox again on the next poll', async () => {
    await syncGmailAccountWithClient(account, gmail, db)
    server.push({ id: 'old1', labelIds: ['INBOX'], internalDate: '500' })
    await syncGmailAccountWithClient(account, gmail, db)
    expect(inboxIds()).toEqual(['a', 'b', 'c'])
  })

  it('refreshes read and starred flags for cached inbox messages via minimal fetches', async () => {
    server = [
      { id: 'c', labelIds: ['INBOX', 'UNREAD'], internalDate: '3000' },
      { id: 'b', labelIds: ['INBOX'], internalDate: '2000' }
    ]
    await syncGmailAccountWithClient(account, gmail, db)
    let threadC = db.getThreadDetail(`${account.id}|c`)
    expect(threadC?.isRead).toBe(false)
    expect(threadC?.isStarred).toBe(false)

    // Remote device reads and stars message c without an incremental history event
    server[0] = { id: 'c', labelIds: ['INBOX', 'STARRED'], internalDate: '3000' }
    resetGmailSyncRuntimeCache()
    fullFetches = []
    minimalFetches = []
    await syncGmailAccountWithClient(account, gmail, db)

    expect(fullFetches).toEqual([])
    expect(minimalFetches.sort()).toEqual(['b', 'c'])
    threadC = db.getThreadDetail(`${account.id}|c`)
    expect(threadC?.isRead).toBe(true)
    expect(threadC?.isStarred).toBe(true)
  })
})
