import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { gmail_v1 } from 'googleapis'
import type { OAuth2Client } from 'google-auth-library'
import { GlassmailDB } from '../src/main/db/database'
import {
  resetGmailSyncRuntimeCache,
  sendGmailMessageWithClient,
  syncGmailAccountWithClient,
  upsertGmailDraftWithClient
} from '../src/main/mail/gmail-sync'
import {
  clearAuthorizedGoogleClientCache,
  getAuthorizedGoogleClient,
  type GoogleTokens
} from '../src/main/mail/gmail-oauth'
import { resolveGoogleClient } from '../src/main/oauth/googleClient'
import type { SecretStore } from '../src/main/security/secrets'
import type { Account, SendEmailPayload } from '../src/shared/types'

let dir: string
let db: GlassmailDB
let account: Account

function makeMessageData(id: string, labelIds: string[], internalDate: string) {
  return {
    id,
    threadId: id,
    labelIds,
    internalDate,
    snippet: `Snippet ${id}`,
    payload: {
      mimeType: 'text/plain',
      headers: [
        { name: 'From', value: 'Sender <sender@example.org>' },
        { name: 'To', value: 'user@example.com' },
        { name: 'Subject', value: `Subject ${id}` }
      ],
      body: { data: Buffer.from(`Body ${id}`).toString('base64url') }
    }
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-gmail-hardening-'))
  db = new GlassmailDB(dir)
  account = {
    id: 'gmail-hardening',
    provider: 'gmail',
    name: 'Test User',
    email: 'user@example.com',
    color: '#888888',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: false,
    syncStatus: 'idle'
  }
  db.upsertAccount(account)
  resetGmailSyncRuntimeCache()
  clearAuthorizedGoogleClientCache()
})

afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
  clearAuthorizedGoogleClientCache()
})

describe('Gmail incremental overflow protection', () => {
  it('does not advance historyId past unfetched messages when a burst exceeds maxMessages', async () => {
    // Seed initial history cursor at 100
    db.setGmailHistoryId(account.id, '100')

    // Burst of 7 messages with maxMessages = 3
    const burst = Array.from({ length: 7 }, (_, idx) => ({
      id: `m${idx + 1}`,
      labelIds: ['INBOX', 'UNREAD'],
      internalDate: String(10_000 + idx * 1000)
    }))

    const fullFetches: string[] = []
    const gmail = {
      users: {
        getProfile: async () => ({ data: { historyId: '200' } }),
        labels: { list: async () => ({ data: { labels: [] } }) },
        history: {
          list: async () => ({
            data: {
              historyId: '200',
              history: [
                {
                  id: '150',
                  messagesAdded: burst.map((m) => ({
                    message: { id: m.id, labelIds: m.labelIds }
                  }))
                }
              ]
            }
          })
        },
        messages: {
          list: async () => ({
            data: { messages: burst.map((m) => ({ id: m.id, threadId: m.id })) }
          }),
          get: async (req: { id: string; format?: string }) => {
            const found = burst.find((m) => m.id === req.id)!
            if (req.format === 'minimal') {
              return { data: { id: found.id, labelIds: found.labelIds } }
            }
            fullFetches.push(req.id)
            return { data: makeMessageData(found.id, found.labelIds, found.internalDate) }
          }
        }
      }
    } as unknown as gmail_v1.Gmail

    // Pass 1: fetches newest 3 messages (m5, m6, m7), does NOT advance historyId,
    // and does NOT bypass the burst cap via syncGmailInbox
    const pass1 = await syncGmailAccountWithClient(account, gmail, db, 3)
    expect(pass1.mode).toBe('incremental')
    expect(fullFetches.sort()).toEqual(['m5', 'm6', 'm7'])
    expect(db.getGmailHistoryId(account.id)).toBe('100')

    // Pass 2: fetches next 3 unfetched messages (m2, m3, m4), still does NOT advance historyId (m1 remains)
    fullFetches.length = 0
    const pass2 = await syncGmailAccountWithClient(account, gmail, db, 3)
    expect(pass2.mode).toBe('incremental')
    expect(fullFetches.sort()).toEqual(['m2', 'm3', 'm4'])
    expect(db.getGmailHistoryId(account.id)).toBe('100')

    // Pass 3: fetches final remaining message (m1) and NOW advances historyId to '200'
    fullFetches.length = 0
    const pass3 = await syncGmailAccountWithClient(account, gmail, db, 3)
    expect(pass3.mode).toBe('incremental')
    expect(fullFetches).toEqual(['m1'])
    expect(db.getGmailHistoryId(account.id)).toBe('200')

    // All 7 messages were synced without dropping any
    expect(db.getKnownRemoteIds(account.id).size).toBe(7)
  })
})

describe('Gmail full sync flag drift reconciliation', () => {
  it('refreshes cached message labels via minimal fetch after history expiry without re-downloading full bodies', async () => {
    const serverMessages = [
      { id: 's1', labelIds: ['SENT', 'UNREAD'], internalDate: '5000' },
      { id: 'i1', labelIds: ['INBOX', 'UNREAD'], internalDate: '6000' }
    ]
    const fullFetches: string[] = []
    const minimalFetches: string[] = []

    const gmail = {
      users: {
        getProfile: async () => ({ data: { historyId: '500' } }),
        labels: { list: async () => ({ data: { labels: [] } }) },
        history: {
          list: async () => {
            const err = new Error('History expired (404 not found)') as Error & { status: number }
            err.status = 404
            throw err
          }
        },
        messages: {
          list: async (req: { labelIds?: string[]; q?: string }) => {
            const label = req.q === 'in:draft' ? 'DRAFT' : req.labelIds?.[0] || ''
            return {
              data: {
                messages: serverMessages
                  .filter((m) => m.labelIds.includes(label))
                  .map((m) => ({ id: m.id, threadId: m.id }))
              }
            }
          },
          get: async (req: { id: string; format?: string }) => {
            const m = serverMessages.find((x) => x.id === req.id)!
            if (req.format === 'minimal') {
              minimalFetches.push(req.id)
              return { data: { id: m.id, labelIds: m.labelIds } }
            }
            fullFetches.push(req.id)
            return { data: makeMessageData(m.id, m.labelIds, m.internalDate) }
          }
        }
      }
    } as unknown as gmail_v1.Gmail

    // Initial full sync
    await syncGmailAccountWithClient(account, gmail, db)
    expect(db.getThreadDetail(`${account.id}|i1`)?.isRead).toBe(false)
    expect(db.getThreadDetail(`${account.id}|s1`)?.isStarred).toBe(false)

    // Remote device modifies flags while history expires
    serverMessages[0].labelIds = ['SENT', 'STARRED']
    serverMessages[1].labelIds = ['INBOX', 'STARRED']
    fullFetches.length = 0
    minimalFetches.length = 0

    // History returns 404 -> falls back to syncGmailFull
    const res = await syncGmailAccountWithClient(account, gmail, db)
    expect(res.mode).toBe('full')
    expect(fullFetches).toEqual([])
    expect(minimalFetches.sort()).toEqual(['i1', 's1'])
    expect(db.getThreadDetail(`${account.id}|i1`)?.isRead).toBe(true)
    expect(db.getThreadDetail(`${account.id}|i1`)?.isStarred).toBe(true)
    expect(db.getThreadDetail(`${account.id}|s1`)?.isStarred).toBe(true)
  })
})

describe('Gmail attachment failure safety', () => {
  const basePayload: SendEmailPayload = {
    accountId: 'gmail-hardening',
    to: ['recipient@example.org'],
    subject: 'Report',
    bodyHtml: '<p>See attached</p>',
    bodyText: 'See attached'
  }

  it('throws and refuses to send when a local attachment cannot be read', async () => {
    const sendSpy = vi.fn()
    const gmail = {
      users: {
        messages: { send: sendSpy, attachments: { get: vi.fn() } }
      }
    } as unknown as gmail_v1.Gmail

    await expect(
      sendGmailMessageWithClient(account, gmail, {
        ...basePayload,
        attachments: [
          {
            id: 'att-1',
            filename: 'missing.pdf',
            mimeType: 'application/pdf',
            size: 1200,
            localPath: join(dir, 'does-not-exist.pdf')
          }
        ]
      })
    ).rejects.toThrow(/Failed to read attachment "missing\.pdf"/)
    expect(sendSpy).not.toHaveBeenCalled()
  })

  it('throws and refuses to send when a remote Gmail attachment fails to fetch', async () => {
    const sendSpy = vi.fn()
    const gmail = {
      users: {
        messages: {
          send: sendSpy,
          attachments: {
            get: vi.fn().mockRejectedValue(new Error('503 Service Unavailable'))
          }
        }
      }
    } as unknown as gmail_v1.Gmail

    await expect(
      sendGmailMessageWithClient(account, gmail, {
        ...basePayload,
        attachments: [
          {
            id: 'att-2',
            filename: 'invoice.pdf',
            mimeType: 'application/pdf',
            size: 2048,
            remoteMessageId: 'msg-1',
            remoteAttachmentId: 'att-remote-1'
          }
        ]
      })
    ).rejects.toThrow(/Failed to fetch attachment "invoice\.pdf"/)
    expect(sendSpy).not.toHaveBeenCalled()
  })

  it('throws when an attachment has no localPath or remote IDs', async () => {
    const sendSpy = vi.fn()
    const gmail = {
      users: {
        messages: { send: sendSpy, attachments: { get: vi.fn() } }
      }
    } as unknown as gmail_v1.Gmail

    await expect(
      sendGmailMessageWithClient(account, gmail, {
        ...basePayload,
        attachments: [
          {
            id: 'att-3',
            filename: 'orphan.txt',
            mimeType: 'text/plain',
            size: 10
          }
        ]
      })
    ).rejects.toThrow(/missing its file source/)
    expect(sendSpy).not.toHaveBeenCalled()
  })
})

describe('Gmail Drafts API upsert', () => {
  const draftPayload: SendEmailPayload = {
    accountId: 'gmail-hardening',
    to: ['recipient@example.org'],
    subject: 'Draft Subject',
    bodyHtml: '<p>Draft body</p>',
    bodyText: 'Draft body'
  }

  it('creates a draft via users.drafts.create and updates it via users.drafts.update without duplicates', async () => {
    const filePath = join(dir, 'note.txt')
    writeFileSync(filePath, 'hello attachment')

    const createSpy = vi.fn().mockResolvedValue({
      data: { id: 'draft-1', message: { id: 'msg-d1', threadId: 'th-1' } }
    })
    const updateSpy = vi.fn().mockResolvedValue({
      data: { id: 'draft-1', message: { id: 'msg-d2', threadId: 'th-1' } }
    })
    const listSpy = vi.fn().mockResolvedValue({
      data: { drafts: [{ id: 'draft-1', message: { id: 'msg-d1' } }] }
    })
    const gmail = {
      users: {
        drafts: { create: createSpy, update: updateSpy, list: listSpy },
        messages: { attachments: { get: vi.fn() } }
      }
    } as unknown as gmail_v1.Gmail

    const created = await upsertGmailDraftWithClient(account, gmail, {
      ...draftPayload,
      attachments: [
        {
          id: 'a1',
          filename: 'note.txt',
          mimeType: 'text/plain',
          size: 16,
          localPath: filePath
        }
      ]
    })
    expect(created).toEqual({ draftId: 'draft-1', messageId: 'msg-d1', threadId: 'th-1' })
    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(updateSpy).not.toHaveBeenCalled()

    // Update by remoteMessageId -> resolves draftId via list and calls drafts.update
    const updated = await upsertGmailDraftWithClient(account, gmail, draftPayload, {
      remoteMessageId: 'msg-d1',
      remoteThreadId: 'th-1'
    })
    expect(updated).toEqual({ draftId: 'draft-1', messageId: 'msg-d2', threadId: 'th-1' })
    expect(listSpy).toHaveBeenCalledTimes(1)
    expect(updateSpy).toHaveBeenCalledTimes(1)
    expect(createSpy).toHaveBeenCalledTimes(1)
  })

  it('falls back to users.drafts.create if users.drafts.update returns 404', async () => {
    const notFound = Object.assign(new Error('Not Found'), { status: 404 })
    const updateSpy = vi.fn().mockRejectedValue(notFound)
    const createSpy = vi.fn().mockResolvedValue({
      data: { id: 'draft-new', message: { id: 'msg-new', threadId: 'th-new' } }
    })
    const gmail = {
      users: {
        drafts: { create: createSpy, update: updateSpy, list: vi.fn() },
        messages: { attachments: { get: vi.fn() } }
      }
    } as unknown as gmail_v1.Gmail

    const res = await upsertGmailDraftWithClient(account, gmail, draftPayload, {
      remoteDraftId: 'draft-gone'
    })
    expect(updateSpy).toHaveBeenCalledTimes(1)
    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(res).toEqual({ draftId: 'draft-new', messageId: 'msg-new', threadId: 'th-new' })
  })
})

const OWN_CLIENT = { googleOAuthClientId: 'cid', googleOAuthClientSecret: 'csec' }

describe('Gmail OAuth client caching and refresh mutex', () => {
  function makeMemorySecrets(initial: Record<string, string> = {}): SecretStore {
    const store = new Map(Object.entries(initial))
    return {
      get: (k: string) => store.get(k) ?? null,
      set: (k: string, v: string) => {
        store.set(k, v)
      },
      delete: (k: string) => {
        store.delete(k)
      }
    } as unknown as SecretStore
  }

  it('reuses a single OAuth2Client per account and serializes concurrent token refreshes', async () => {
    const initialTokens: GoogleTokens = {
      access_token: 'old-access',
      refresh_token: 'keep-this-refresh-token',
      expiry_date: Date.now() - 10_000
    }
    const secrets = makeMemorySecrets({
      'google_tokens:acc-1': JSON.stringify(initialTokens)
    })

    const clientA = getAuthorizedGoogleClient('acc-1', OWN_CLIENT, secrets)
    const clientB = getAuthorizedGoogleClient('acc-1', OWN_CLIENT, secrets)
    expect(clientA).not.toBeNull()
    expect(clientA).toBe(clientB)

    // Stub underlying refreshAccessToken on a fresh client to verify mutex deduplication
    clearAuthorizedGoogleClientCache()
    const client = getAuthorizedGoogleClient('acc-1', OWN_CLIENT, secrets)!
    let refreshCalls = 0
    // Spy on the underlying token refresh by replacing refreshTokenNoCache / emitting tokens
    const fakeEmitter = client as unknown as EventEmitter & {
      credentials: GoogleTokens
      refreshAccessToken: () => Promise<{ credentials: GoogleTokens }>
    }
    // Replace the underlying refresh method on the prototype for this instance test via a spy
    const origRefresh = Object.getPrototypeOf(client).refreshAccessToken
    Object.getPrototypeOf(client).refreshAccessToken = async function (this: OAuth2Client) {
      refreshCalls += 1
      await new Promise((r) => setTimeout(r, 25))
      const next: GoogleTokens = {
        access_token: `new-access-${refreshCalls}`,
        expiry_date: Date.now() + 3600_000
      }
      this.credentials = { ...this.credentials, ...next }
      ;(this as unknown as EventEmitter).emit('tokens', next)
      return { credentials: this.credentials, res: null }
    }

    try {
      clearAuthorizedGoogleClientCache()
      const shared = getAuthorizedGoogleClient('acc-1', OWN_CLIENT, secrets)!
      const [r1, r2, r3] = await Promise.all([
        shared.refreshAccessToken(),
        shared.refreshAccessToken(),
        shared.refreshAccessToken()
      ])
      expect(refreshCalls).toBe(1)
      expect(r1.credentials.access_token).toBe('new-access-1')
      expect(r2.credentials.access_token).toBe('new-access-1')
      expect(r3.credentials.access_token).toBe('new-access-1')

      // Saved tokens must preserve the original refresh_token even though the refresh response omitted it
      const saved = JSON.parse(secrets.get('google_tokens:acc-1') || '{}') as GoogleTokens
      expect(saved.access_token).toBe('new-access-1')
      expect(saved.refresh_token).toBe('keep-this-refresh-token')
      expect(fakeEmitter).toBeTruthy()
    } finally {
      Object.getPrototypeOf(client).refreshAccessToken = origRefresh
    }
  })

  it('keeps each sign-in on the Google client that made it', () => {
    const builtIn = { clientId: 'everybox', clientSecret: 'everybox-secret' }
    const own = { clientId: 'cid', clientSecret: 'csec' }
    const none = makeMemorySecrets()
    // Nothing set up by the person: the built-in client, or nothing in a build without one
    expect(resolveGoogleClient({}, none, undefined, builtIn)).toEqual(builtIn)
    expect(resolveGoogleClient({}, none, undefined, null)).toBeNull()
    expect(resolveGoogleClient({ googleOAuthClientId: 'cid' }, none, undefined, builtIn)).toEqual(builtIn)
    // Their own credentials win for new sign-ins and for ones from before the client was recorded
    expect(resolveGoogleClient(OWN_CLIENT, none, undefined, builtIn)).toEqual(own)
    expect(resolveGoogleClient(OWN_CLIENT, none, 'cid', builtIn)).toEqual(own)
    // An account that signed in through EveryBox keeps working after they add their own
    expect(resolveGoogleClient(OWN_CLIENT, none, 'everybox', builtIn)).toEqual(builtIn)
  })

  it('evicts cached client when tokens are removed from SecretStore', () => {
    const secrets = makeMemorySecrets({
      'google_tokens:acc-2': JSON.stringify({ access_token: 'tok', refresh_token: 'ref' })
    })
    const c1 = getAuthorizedGoogleClient('acc-2', OWN_CLIENT, secrets)
    expect(c1).not.toBeNull()
    secrets.delete('google_tokens:acc-2')
    expect(getAuthorizedGoogleClient('acc-2', OWN_CLIENT, secrets)).toBeNull()
  })
})
