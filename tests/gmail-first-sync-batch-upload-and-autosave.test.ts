import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Readable } from 'stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { gmail_v1 } from 'googleapis'
import type { OAuth2Client } from 'google-auth-library'
import { GlassmailDB } from '../src/main/db/database'
import {
  GMAIL_PACED_UNITS_PER_MINUTE,
  GMAIL_PACER_WINDOW_MS,
  isGmailQuotaPacerActive,
  resetGmailQuotaPacers,
  runWithGmailQuotaPacer,
  setGmailQuotaPacerRuntimeForTests
} from '../src/main/mail/gmail-rate-limit'
import {
  GMAIL_BATCH_MAX_REQUESTS,
  buildGmailRawMime,
  createGmailRawMimeStream,
  executeGmailThreadBatch,
  isGmailSecondaryBootstrapPending,
  parseGmailBatchResponse,
  resetGmailSyncRuntimeCache,
  sendGmailMessageWithClient,
  syncGmailAccountWithClient,
  trashGmailMessages,
  upsertGmailDraftWithClient
} from '../src/main/mail/gmail-sync'
import { MaybeSentError } from '../src/main/mail/rfc822-builder'
import { clearAuthorizedGoogleClientCache } from '../src/main/mail/gmail-oauth'
import { SyncManager } from '../src/main/mail/sync-manager'
import {
  clearConfirmedAutosaveQuote,
  resetConfirmedAutosaveQuotes,
  saveComposerAutosaveOptimized,
  type SaveComposerAutosavePayload
} from '../src/renderer/src/utils/composerAutosave'
import type { Account, Message, SendEmailPayload } from '../src/shared/types'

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

async function readStreamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

function buildMultipartBatchResponse(
  boundary: string,
  parts: Array<{ id: string; status: number; statusText?: string; headers?: Record<string, string>; body?: string }>
): { contentType: string; text: string } {
  const segments = parts.map((p) => {
    const extraHeaders = Object.entries(p.headers || {})
      .map(([k, v]) => `${k}: ${v}`)
      .join('\r\n')
    const innerHeaders = [
      `HTTP/1.1 ${p.status} ${p.statusText || (p.status < 300 ? 'OK' : 'Error')}`,
      'Content-Type: application/json; charset=UTF-8',
      ...(extraHeaders ? [extraHeaders] : [])
    ].join('\r\n')
    return [
      `--${boundary}`,
      'Content-Type: application/http',
      `Content-ID: <response-${p.id}>`,
      '',
      innerHeaders,
      '',
      p.body ?? '{}'
    ].join('\r\n')
  })
  return {
    contentType: `multipart/mixed; boundary=${boundary}`,
    text: `${segments.join('\r\n')}\r\n--${boundary}--\r\n`
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-plan-k-step3-'))
  db = new GlassmailDB(dir)
  account = {
    id: 'gmail-step3',
    provider: 'gmail',
    name: 'Test User',
    email: 'user@example.com',
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: false,
    syncStatus: 'idle'
  }
  db.upsertAccount(account)
  resetGmailSyncRuntimeCache()
  resetGmailQuotaPacers()
  setGmailQuotaPacerRuntimeForTests(null)
  resetConfirmedAutosaveQuotes()
  clearAuthorizedGoogleClientCache()
})

afterEach(() => {
  setGmailQuotaPacerRuntimeForTests(null)
  resetGmailQuotaPacers()
  resetConfirmedAutosaveQuotes()
  clearAuthorizedGoogleClientCache()
  vi.restoreAllMocks()
  try {
    ;(db as unknown as { db: { close(): void } }).db.close()
  } catch {
    // already closed by crash-restore test
  }
  rmSync(dir, { recursive: true, force: true })
})

describe('Plan K Step 3 — 1. Gmail first sync Inbox-first ordering & partial-list safety', () => {
  it('captures baseline historyId first, syncs Inbox before other folders, and persists historyId once Inbox finishes', async () => {
    const events: string[] = []
    let historyIdAtSentStart: string | null = null

    const serverMessages = [
      { id: 'in-1', labelIds: ['INBOX', 'UNREAD'], internalDate: '5000' },
      { id: 'in-2', labelIds: ['INBOX'], internalDate: '4000' },
      { id: 'sent-1', labelIds: ['SENT'], internalDate: '3000' },
      { id: 'draft-1', labelIds: ['DRAFT'], internalDate: '2000' }
    ]

    const gmail = {
      users: {
        getProfile: async () => {
          events.push('getProfile')
          return { data: { historyId: '9001' } }
        },
        labels: {
          list: async () => {
            events.push('labels.list')
            return { data: { labels: [] } }
          }
        },
        messages: {
          list: async (req: { labelIds?: string[]; q?: string }) => {
            const scope = req.q === 'in:draft' ? 'DRAFT' : req.labelIds?.[0] || 'UNKNOWN'
            events.push(`list:${scope}`)
            if (scope === 'SENT') {
              historyIdAtSentStart = db.getGmailHistoryId(account.id)
            }
            return {
              data: {
                messages: serverMessages
                  .filter((m) => m.labelIds.includes(scope))
                  .map((m) => ({ id: m.id, threadId: m.id }))
              }
            }
          },
          get: async (req: { id: string; format?: string }) => {
            const m = serverMessages.find((x) => x.id === req.id)!
            events.push(`get:${req.id}`)
            if (req.format === 'minimal') {
              return { data: { id: m.id, threadId: m.id, labelIds: m.labelIds } }
            }
            return { data: makeMessageData(m.id, m.labelIds, m.internalDate) }
          }
        }
      }
    } as unknown as gmail_v1.Gmail

    const res = await syncGmailAccountWithClient(account, gmail, db)
    expect(res.mode).toBe('full')
    expect(events[0]).toBe('getProfile')
    expect(events.indexOf('list:INBOX')).toBeLessThan(events.indexOf('list:SENT'))
    expect(events.indexOf('get:in-1')).toBeLessThan(events.indexOf('list:SENT'))
    expect(events.indexOf('get:in-2')).toBeLessThan(events.indexOf('list:SENT'))
    // History cursor was already persisted once Inbox finished, before SENT started
    expect(historyIdAtSentStart).toBe('9001')
    expect(db.getGmailHistoryId(account.id)).toBe('9001')
    expect(db.getKnownRemoteIds(account.id)).toEqual(new Set(['in-1', 'in-2', 'sent-1', 'draft-1']))
  })

  it('keeps Inbox + historyId persisted and skips draft cleanup when secondary folder listing fails partway', async () => {
    // Seed an existing local draft so we can prove partial draft listing never wipes it
    db.upsertMessageAndThread(
      {
        id: `${account.id}:old-draft`,
        accountId: account.id,
        threadId: `${account.id}|old-draft`,
        remoteId: 'old-draft',
        from: { name: account.name, email: account.email },
        to: [{ name: 'Peer', email: 'peer@example.org' }],
        cc: [],
        bcc: [],
        subject: 'Unsynced draft',
        snippet: 'Keep me',
        bodyText: 'Keep me',
        bodyHtml: '<p>Keep me</p>',
        date: 1000,
        isRead: true,
        isStarred: false,
        isDraft: true,
        isSent: false,
        folderRole: 'drafts',
        folderName: 'Drafts',
        labels: ['DRAFT'],
        category: 'primary',
        hasAttachments: false,
        attachments: []
      },
      'old-draft'
    )

    const gmail = {
      users: {
        getProfile: async () => ({ data: { historyId: '4200' } }),
        labels: { list: async () => ({ data: { labels: [] } }) },
        messages: {
          list: async (req: { labelIds?: string[]; q?: string }) => {
            if (req.labelIds?.[0] === 'INBOX') {
              return { data: { messages: [{ id: 'in-only', threadId: 'in-only' }] } }
            }
            if (req.q === 'in:draft') {
              throw new Error('503 temporary draft list failure')
            }
            return { data: { messages: [] } }
          },
          get: async (req: { id: string }) => ({
            data: makeMessageData(req.id, ['INBOX'], '7000')
          })
        }
      }
    } as unknown as gmail_v1.Gmail

    await expect(syncGmailAccountWithClient(account, gmail, db)).rejects.toThrow(/503 temporary draft list failure/)
    // Inbox message, baseline history cursor, and pending secondary bootstrap marker are persisted
    expect(db.getGmailHistoryId(account.id)).toBe('4200')
    expect(isGmailSecondaryBootstrapPending(db, account.id)).toBe(true)
    expect(db.getKnownRemoteIds(account.id).has('in-only')).toBe(true)
    // Existing draft was NOT wiped because draft listing did not complete
    expect(db.getKnownRemoteIds(account.id).has('old-draft')).toBe(true)
  })

  it('completes Sent and Drafts on the next incremental sync when first sync was interrupted after Inbox', async () => {
    let failDraftsOnce = true
    const listedScopes: string[] = []
    const serverMessages = [
      { id: 'in-1', labelIds: ['INBOX'], internalDate: '5000' },
      { id: 'sent-1', labelIds: ['SENT'], internalDate: '4000' },
      { id: 'draft-1', labelIds: ['DRAFT'], internalDate: '3000' }
    ]

    const gmail = {
      users: {
        getProfile: async () => ({ data: { historyId: '7700' } }),
        labels: { list: async () => ({ data: { labels: [] } }) },
        history: {
          list: async () => ({ data: { historyId: '7705', history: [] } })
        },
        messages: {
          list: async (req: { labelIds?: string[]; q?: string }) => {
            const scope = req.q === 'in:draft' ? 'DRAFT' : req.labelIds?.[0] || 'UNKNOWN'
            listedScopes.push(scope)
            if (scope === 'DRAFT' && failDraftsOnce) {
              failDraftsOnce = false
              throw new Error('503 draft list interrupted')
            }
            return {
              data: {
                messages: serverMessages
                  .filter((m) => m.labelIds.includes(scope))
                  .map((m) => ({ id: m.id, threadId: m.id }))
              }
            }
          },
          get: async (req: { id: string; format?: string }) => {
            const m = serverMessages.find((x) => x.id === req.id)!
            if (req.format === 'minimal') {
              return { data: { id: m.id, threadId: m.id, labelIds: m.labelIds } }
            }
            return { data: makeMessageData(m.id, m.labelIds, m.internalDate) }
          }
        }
      }
    } as unknown as gmail_v1.Gmail

    // Pass 1: Inbox finishes and saves historyId, then secondary phase fails on drafts
    await expect(syncGmailAccountWithClient(account, gmail, db)).rejects.toThrow(/503 draft list interrupted/)
    expect(db.getGmailHistoryId(account.id)).toBe('7700')
    expect(isGmailSecondaryBootstrapPending(db, account.id)).toBe(true)
    expect(db.getKnownRemoteIds(account.id)).toEqual(new Set(['in-1']))

    // Pass 2: takes incremental path AND finishes pending Sent/Spam/Trash/Drafts bootstrap
    listedScopes.length = 0
    const res2 = await syncGmailAccountWithClient(account, gmail, db)
    expect(res2.mode).toBe('incremental')
    expect(isGmailSecondaryBootstrapPending(db, account.id)).toBe(false)
    expect(db.getKnownRemoteIds(account.id)).toEqual(new Set(['in-1', 'sent-1', 'draft-1']))
    expect(listedScopes).toContain('SENT')
    expect(listedScopes).toContain('DRAFT')

    // Pass 3: marker is cleared, so normal incremental polls do NOT re-list Sent/Drafts
    listedScopes.length = 0
    const res3 = await syncGmailAccountWithClient(account, gmail, db)
    expect(res3.mode).toBe('incremental')
    expect(listedScopes).toEqual([])
  })

  it('does not persist historyId or reconcile Inbox when Inbox listing fails midway', async () => {
    db.upsertMessageAndThread(
      {
        id: `${account.id}:existing-inbox`,
        accountId: account.id,
        threadId: `${account.id}|existing-inbox`,
        remoteId: 'existing-inbox',
        from: { name: 'Sender', email: 'sender@example.org' },
        to: [{ name: account.name, email: account.email }],
        cc: [],
        bcc: [],
        subject: 'Existing Inbox',
        snippet: 'Stay in inbox',
        bodyText: 'Stay in inbox',
        bodyHtml: '<p>Stay in inbox</p>',
        date: 1000,
        isRead: false,
        isStarred: false,
        isDraft: false,
        isSent: false,
        folderRole: 'inbox',
        folderName: 'Inbox',
        labels: ['INBOX'],
        category: 'primary',
        hasAttachments: false,
        attachments: []
      },
      'existing-inbox'
    )

    const gmail = {
      users: {
        getProfile: async () => ({ data: { historyId: '5555' } }),
        labels: { list: async () => ({ data: { labels: [] } }) },
        messages: {
          list: async (req: { labelIds?: string[] }) => {
            if (req.labelIds?.[0] === 'INBOX') {
              return { data: { messages: [{ id: 'page1-msg', threadId: 'page1-msg' }] } }
            }
            return { data: { messages: [] } }
          },
          get: async () => {
            throw new Error('502 Bad Gateway fetching Inbox message')
          }
        }
      }
    } as unknown as gmail_v1.Gmail

    await expect(syncGmailAccountWithClient(account, gmail, db)).rejects.toThrow(/502 Bad Gateway/)
    expect(db.getGmailHistoryId(account.id)).toBeNull()
    // Existing inbox message was NOT evicted because Inbox sync failed before reconciliation
    expect(db.getThreadDetail(`${account.id}|existing-inbox`)?.folderRole).toBe('inbox')
  })
})

describe('Plan K Step 3 — 2. Adaptive Gmail quota pacer', () => {
  it('runs at full speed with zero pacing before any 429/quota refusal', async () => {
    let fakeNow = 1_000_000
    const sleeps: number[] = []
    setGmailQuotaPacerRuntimeForTests({
      now: () => fakeNow,
      sleep: async (ms) => {
        sleeps.push(ms)
        fakeNow += ms
      }
    })

    for (let i = 0; i < 40; i += 1) {
      const val = await runWithGmailQuotaPacer(account.id, 250, async () => i)
      expect(val).toBe(i)
    }
    expect(isGmailQuotaPacerActive(account.id)).toBe(false)
    expect(sleeps).toEqual([])
  })

  it('activates only on per-minute 429, retries cleanly, and paces subsequent units under 5,400 / 60s', async () => {
    let fakeNow = 2_000_000
    const sleeps: number[] = []
    setGmailQuotaPacerRuntimeForTests({
      now: () => fakeNow,
      sleep: async (ms) => {
        sleeps.push(ms)
        fakeNow += ms
      }
    })

    let attempts = 0
    const first = await runWithGmailQuotaPacer(account.id, 5, async () => {
      attempts += 1
      if (attempts === 1) {
        const err = new Error('User-rate limit exceeded') as Error & {
          status: number
          response: { headers: Record<string, string> }
        }
        err.status = 429
        err.response = { headers: { 'retry-after': '8' } }
        throw err
      }
      return 'recovered'
    })

    expect(first).toBe('recovered')
    expect(attempts).toBe(2)
    expect(isGmailQuotaPacerActive(account.id)).toBe(true)
    // First wait obeys explicit Retry-After: 8s
    expect(sleeps[0]).toBe(8_000)

    // Subsequent sustained burst of 5,400 units (18 requests x 300 units) must take >= 60,000 ms
    const burstStart = fakeNow
    for (let i = 0; i < 18; i += 1) {
      await runWithGmailQuotaPacer(account.id, 300, async () => i)
    }
    const burstElapsed = fakeNow - burstStart
    expect(burstElapsed).toBeGreaterThanOrEqual(GMAIL_PACER_WINDOW_MS)
    // Rate strictly <= 5,400 units / 60s
    const observedUnitsPerMin = (18 * 300) / (burstElapsed / 60_000)
    expect(observedUnitsPerMin).toBeLessThanOrEqual(GMAIL_PACED_UNITS_PER_MINUTE + 1)
  })

  it('never exceeds 5,400 units in any 60 s sliding window even after idling for more than a minute', async () => {
    let fakeNow = 2_500_000
    setGmailQuotaPacerRuntimeForTests({
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms
      }
    })

    // Activate pacer via a single per-minute 429
    let firstAttempt = true
    await runWithGmailQuotaPacer(account.id, 5, async () => {
      if (firstAttempt) {
        firstAttempt = false
        throw Object.assign(new Error('Rate Limit Exceeded'), {
          status: 429,
          response: { headers: { 'retry-after': '2' } }
        })
      }
      return 'ok'
    })
    expect(isGmailQuotaPacerActive(account.id)).toBe(true)

    // Idle for 2 full minutes (> 60 s) so any naive token bucket would be completely full
    fakeNow += 120_000

    // Launch a 10,000-unit bulk archive workload (20 batches x 500 units)
    const spends: Array<{ at: number; units: number }> = []
    for (let i = 0; i < 20; i += 1) {
      await runWithGmailQuotaPacer(account.id, 500, async () => {
        spends.push({ at: fakeNow, units: 500 })
      })
    }

    // Check EVERY 60-second sliding window [t, t + 60_000) starting at each spend timestamp
    for (const start of spends) {
      const windowSum = spends
        .filter((e) => e.at >= start.at && e.at < start.at + GMAIL_PACER_WINDOW_MS)
        .reduce((acc, e) => acc + e.units, 0)
      expect(windowSum).toBeLessThanOrEqual(GMAIL_PACED_UNITS_PER_MINUTE)
    }
  })

  it('treats the window as already full at first activation so it ramps instead of bursting 5,400 units right after 429', async () => {
    let fakeNow = 2_700_000
    setGmailQuotaPacerRuntimeForTests({
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms
      }
    })

    // Case A: Unpaced first sync spends 5,400 units over 10 s, then gets a 429 with a 2 s retry floor
    const preSpends: Array<{ at: number; units: number }> = []
    for (let i = 0; i < 18; i += 1) {
      await runWithGmailQuotaPacer(account.id, 300, async () => {
        preSpends.push({ at: fakeNow, units: 300 })
      })
      fakeNow += 500
    }
    expect(isGmailQuotaPacerActive(account.id)).toBe(false)

    let failedOnce = false
    const postSpends: Array<{ at: number; units: number }> = []
    await runWithGmailQuotaPacer(account.id, 300, async () => {
      if (!failedOnce) {
        failedOnce = true
        throw Object.assign(new Error('Rate Limit Exceeded'), { status: 429 })
      }
      postSpends.push({ at: fakeNow, units: 300 })
    })
    expect(isGmailQuotaPacerActive(account.id)).toBe(true)

    // Admission must wait until the earliest pre-activation entry (at 2_700_000) ages out at 2_760_000!
    expect(postSpends[0].at).toBeGreaterThanOrEqual(preSpends[0].at + GMAIL_PACER_WINDOW_MS)

    // Case B: Fresh account gets 429 immediately (e.g. external client saturated Gmail's quota)
    const externalAcc = 'gmail-external-saturated'
    let extFail = true
    const extStart = fakeNow
    await runWithGmailQuotaPacer(externalAcc, 5, async () => {
      if (extFail) {
        extFail = false
        throw Object.assign(new Error('Rate Limit Exceeded'), { status: 429 })
      }
    })
    const extAfterRetry = fakeNow
    expect(extAfterRetry - extStart).toBeGreaterThanOrEqual(2_000)

    // Firing 10 x 300 = 3,000 units immediately after activation must ramp over >= 30 s, NOT burst at t = extAfterRetry!
    for (let i = 0; i < 10; i += 1) {
      await runWithGmailQuotaPacer(externalAcc, 300, async () => i)
    }
    expect(fakeNow - extAfterRetry).toBeGreaterThanOrEqual(30_000)
  })

  it('routes per-item trashGmailMessages through the adaptive quota pacer when accountId is provided', async () => {
    let fakeNow = 2_800_000
    setGmailQuotaPacerRuntimeForTests({
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms
      }
    })

    let calls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1
      if (calls === 1) {
        return new Response(
          JSON.stringify({ error: { code: 429, message: 'Rate Limit Exceeded', errors: [{ reason: 'rateLimitExceeded' }] } }),
          { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '2' } }
        )
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    })

    const fakeAuth = {
      request: async () => {
        calls += 1
        if (calls === 1) {
          throw Object.assign(new Error('Rate Limit Exceeded'), {
            status: 429,
            response: { headers: { 'retry-after': '2' } }
          })
        }
        return { data: {} }
      }
    } as unknown as OAuth2Client

    await trashGmailMessages(fakeAuth, ['msg-1', 'msg-2'], account.id)
    expect(calls).toBe(3) // 1 refused + 1 retried for msg-1 + 1 for msg-2
    expect(isGmailQuotaPacerActive(account.id)).toBe(true)
  })

  it('rethrows dailyLimitExceeded and long explicit lockouts immediately without pacer retries', async () => {
    let fakeNow = 3_000_000
    const sleeps: number[] = []
    setGmailQuotaPacerRuntimeForTests({
      now: () => fakeNow,
      sleep: async (ms) => {
        sleeps.push(ms)
        fakeNow += ms
      }
    })

    let dailyAttempts = 0
    const dailyErr = Object.assign(new Error('Daily Limit Exceeded'), {
      status: 403,
      errors: [{ reason: 'dailyLimitExceeded' }]
    })
    await expect(
      runWithGmailQuotaPacer(account.id, 5, async () => {
        dailyAttempts += 1
        throw dailyErr
      })
    ).rejects.toThrow(/Daily Limit Exceeded/)
    expect(dailyAttempts).toBe(1)
    expect(isGmailQuotaPacerActive(account.id)).toBe(false)
    expect(sleeps).toEqual([])

    let longLockoutAttempts = 0
    const longLockoutErr = Object.assign(
      new Error(`User-rate limit exceeded. Retry after ${new Date(fakeNow + 20 * 60_000).toISOString()}`),
      { status: 429 }
    )
    await expect(
      runWithGmailQuotaPacer(account.id, 5, async () => {
        longLockoutAttempts += 1
        throw longLockoutErr
      })
    ).rejects.toThrow(/Retry after/)
    expect(longLockoutAttempts).toBe(1)
    expect(sleeps).toEqual([])
  })
})

describe('Plan K Step 3 — 3. Gmail bulk outbox batching & partial-failure re-queue', () => {
  function seedInboxThread(remoteThreadId: string, idx: number): string {
    const threadId = `${account.id}|${remoteThreadId}`
    const msg: Message = {
      id: `${account.id}:m-${remoteThreadId}`,
      accountId: account.id,
      threadId,
      remoteId: `m-${remoteThreadId}`,
      from: { name: 'Sender', email: 'sender@example.org' },
      to: [{ name: account.name, email: account.email }],
      cc: [],
      bcc: [],
      subject: `Thread ${idx}`,
      snippet: 'Body',
      bodyText: 'Body',
      bodyHtml: '<p>Body</p>',
      date: 100_000 + idx,
      isRead: false,
      isStarred: false,
      isDraft: false,
      isSent: false,
      folderRole: 'inbox',
      folderName: 'Inbox',
      labels: ['INBOX', 'UNREAD'],
      category: 'primary',
      hasAttachments: false,
      attachments: []
    }
    db.upsertMessageAndThread(msg, remoteThreadId)
    return threadId
  }

  it('coalesces 55 consecutive Gmail archives into 2 thread-level multipart/mixed batches (50 + 5)', async () => {
    for (let i = 0; i < 55; i += 1) {
      const remoteThreadId = `th-${i}`
      const threadId = seedInboxThread(remoteThreadId, i)
      db.enqueueRemoteMutation({
        accountId: account.id,
        provider: 'gmail',
        threadId,
        remoteThreadId,
        action: 'archive',
        payload: {}
      })
    }

    const batchRequests: string[] = []
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = String(init?.body || '')
      batchRequests.push(body)
      const ids = Array.from(body.matchAll(/Content-ID:\s*<([^>]+)>/g)).map((m) => m[1])
      const resp = buildMultipartBatchResponse(
        'batch_resp_55',
        ids.map((id) => ({ id, status: 200, body: '{}' }))
      )
      return new Response(resp.text, {
        status: 200,
        headers: { 'content-type': resp.contentType }
      })
    })

    const fakeSecrets = {
      get: (k: string) =>
        k === `google_tokens:${account.id}`
          ? JSON.stringify({ access_token: 'test-access-token', expiry_date: Date.now() + 3600_000 })
          : null,
      set: () => {},
      delete: () => {}
    }
    db.saveSettings({ ...db.getSettings(), googleOAuthClientId: 'cid', googleOAuthClientSecret: 'csec' })
    const syncMgr = new SyncManager(db, fakeSecrets as never, () => {})

    await syncMgr.drainRemoteMutationOutbox(account.id)

    expect(GMAIL_BATCH_MAX_REQUESTS).toBe(50)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(Array.from(batchRequests[0].matchAll(/POST \/gmail\/v1\/users\/me\/threads\/[^/]+\/modify/g)).length).toBe(50)
    expect(Array.from(batchRequests[1].matchAll(/POST \/gmail\/v1\/users\/me\/threads\/[^/]+\/modify/g)).length).toBe(5)
    // Never uses messages.batchModify
    expect(batchRequests.join('\n')).not.toContain('batchModify')
    expect(db.listRemoteMutations(account.id)).toHaveLength(0)
  })

  it('preserves strict per-thread FIFO and re-queues failed and unanswered sub-items without losing them', async () => {
    const t1 = seedInboxThread('th-1', 1)
    const t2 = seedInboxThread('th-2', 2)
    const t3 = seedInboxThread('th-3', 3)
    const t4 = seedInboxThread('th-4', 4)

    // Enqueue 4 distinct threads for batch 1, plus a follow-up mutation for th-1 that MUST wait
    // behind th-1's first mutation (strict per-thread FIFO)
    db.enqueueRemoteMutation({
      accountId: account.id,
      provider: 'gmail',
      threadId: t1,
      remoteThreadId: 'th-1',
      action: 'archive',
      payload: {}
    })
    db.enqueueRemoteMutation({
      accountId: account.id,
      provider: 'gmail',
      threadId: t2,
      remoteThreadId: 'th-2',
      action: 'archive',
      payload: {}
    })
    db.enqueueRemoteMutation({
      accountId: account.id,
      provider: 'gmail',
      threadId: t3,
      remoteThreadId: 'th-3',
      action: 'archive',
      payload: {}
    })
    db.enqueueRemoteMutation({
      accountId: account.id,
      provider: 'gmail',
      threadId: t4,
      remoteThreadId: 'th-4',
      action: 'archive',
      payload: {}
    })
    const followUp = db.enqueueRemoteMutation({
      accountId: account.id,
      provider: 'gmail',
      threadId: t1,
      remoteThreadId: 'th-1',
      action: 'star',
      payload: { isStarred: true }
    })

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = String(init?.body || '')
      const ids = Array.from(body.matchAll(/Content-ID:\s*<([^>]+)>/g)).map((m) => m[1])
      // ids[0] (th-1) -> 500 server error; ids[1] (th-2) -> 200 OK; ids[2] (th-3) -> 200 OK; ids[3] (th-4) -> OMITTED!
      const resp = buildMultipartBatchResponse('batch_partial', [
        { id: ids[0], status: 500, body: JSON.stringify({ error: { message: 'Internal backend error' } }) },
        { id: ids[1], status: 200, body: '{}' },
        { id: ids[2], status: 200, body: '{}' }
      ])
      return new Response(resp.text, {
        status: 200,
        headers: { 'content-type': resp.contentType }
      })
    })

    const fakeSecrets = {
      get: (k: string) =>
        k === `google_tokens:${account.id}`
          ? JSON.stringify({ access_token: 'test-access-token', expiry_date: Date.now() + 3600_000 })
          : null,
      set: () => {},
      delete: () => {}
    }
    db.saveSettings({ ...db.getSettings(), googleOAuthClientId: 'cid', googleOAuthClientSecret: 'csec' })
    const syncMgr = new SyncManager(db, fakeSecrets as never, () => {})

    await syncMgr.drainRemoteMutationOutbox(account.id)

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const remaining = db.listRemoteMutations(account.id)
    const remainingByThread = remaining.map(
      (r) => `${r.threadId.split('|')[1]}:${r.action}:${r.status}:${r.attempts}`
    )
    // th-2 and th-3 succeeded and were removed; th-1 (500) and th-4 (omitted) were re-queued;
    // follow-up star on th-1 stayed untouched (attempts=0) because th-1 was blocked after its failure!
    expect(remainingByThread).toContain('th-1:archive:pending:1')
    expect(remainingByThread).toContain('th-4:archive:pending:1')
    expect(remainingByThread).toContain('th-1:star:pending:0')
    expect(remaining.some((r) => r.threadId === t2)).toBe(false)
    expect(remaining.some((r) => r.threadId === t3)).toBe(false)
    expect(remaining.find((r) => r.id === followUp.id)?.attempts).toBe(0)
  })

  it('activates the adaptive pacer and retries only 429 sub-items inside executeGmailThreadBatch', async () => {
    let fakeNow = 4_000_000
    setGmailQuotaPacerRuntimeForTests({
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms
      }
    })

    let call = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      call += 1
      const body = String(init?.body || '')
      const ids = Array.from(body.matchAll(/Content-ID:\s*<([^>]+)>/g)).map((m) => m[1])
      if (call === 1) {
        const resp = buildMultipartBatchResponse('batch_429_1', [
          { id: ids[0], status: 200, body: '{}' },
          {
            id: ids[1],
            status: 429,
            headers: { 'Retry-After': '3' },
            body: JSON.stringify({ error: { message: 'Rate Limit Exceeded', errors: [{ reason: 'rateLimitExceeded' }] } })
          }
        ])
        return new Response(resp.text, { status: 200, headers: { 'content-type': resp.contentType } })
      }
      // Second call should only contain the retried sub-request ids[1]
      expect(ids).toEqual(['req-2'])
      const resp = buildMultipartBatchResponse('batch_429_2', [{ id: ids[0], status: 200, body: '{}' }])
      return new Response(resp.text, { status: 200, headers: { 'content-type': resp.contentType } })
    })

    const fakeAuth = {
      getAccessToken: async () => ({ token: 'test-access-token' })
    } as unknown as OAuth2Client

    const outcomes = await executeGmailThreadBatch(account.id, fakeAuth, [
      { id: 'req-1', kind: 'modify', remoteThreadId: 'th-a', addLabelIds: [], removeLabelIds: ['INBOX'] },
      { id: 'req-2', kind: 'trash', remoteThreadId: 'th-b' }
    ])

    expect(call).toBe(2)
    expect(isGmailQuotaPacerActive(account.id)).toBe(true)
    expect(outcomes.get('req-1')?.ok).toBe(true)
    expect(outcomes.get('req-2')?.ok).toBe(true)

    // Sanity check parseGmailBatchResponse directly handles quoted boundary strings
    const parsed = parseGmailBatchResponse(
      'multipart/mixed; boundary="quoted_b"',
      buildMultipartBatchResponse('quoted_b', [{ id: 'x1', status: 200, body: '{"id":"ok"}' }]).text
    )
    expect(parsed.get('x1')?.ok).toBe(true)
  })
})

describe('Plan K Step 3 — 4. Streaming RFC 822 upload & readability pre-check', () => {
  const basePayload: SendEmailPayload = {
    accountId: 'gmail-step3',
    to: ['recipient@example.org'],
    cc: ['copy@example.org'],
    subject: 'Quarterly Report',
    bodyHtml: '<p>Attached are the figures.</p>',
    bodyText: 'Attached are the figures.',
    replyToMessageId: '<orig@example.org>',
    threadId: 'thread-xyz'
  }

  it('streams byte-identical RFC 822 MIME across edge-case file sizes (0, 16, 57, 58, 114, and 150 KB)', async () => {
    const sizes = [0, 16, 57, 58, 114, 150_000]
    const boundaries = { altBoundary: 'alt_fixed_test', mixedBoundary: 'mixed_fixed_test' }

    const resolvedBuffers: { filename: string; mimeType: string; data: Buffer }[] = []
    const streamAttachments: Array<
      | { filename: string; mimeType: string; kind: 'file'; localPath: string }
      | { filename: string; mimeType: string; kind: 'buffer'; data: Buffer }
    > = []

    for (const size of sizes) {
      const buf = Buffer.alloc(size)
      for (let i = 0; i < size; i += 1) {
        buf[i] = (i * 31 + 17) & 0xff
      }
      const filename = `blob-${size}.bin`
      const localPath = join(dir, filename)
      writeFileSync(localPath, buf)
      resolvedBuffers.push({ filename, mimeType: 'application/octet-stream', data: buf })
      streamAttachments.push({ filename, mimeType: 'application/octet-stream', kind: 'file', localPath })
    }

    const memBuf = Buffer.from('in-memory remote attachment bytes!')
    resolvedBuffers.push({ filename: 'remote.txt', mimeType: 'text/plain', data: memBuf })
    streamAttachments.push({ filename: 'remote.txt', mimeType: 'text/plain', kind: 'buffer', data: memBuf })

    const expected = buildGmailRawMime(account, basePayload, resolvedBuffers, boundaries)
    const streamed = (await readStreamToBuffer(
      createGmailRawMimeStream(account, basePayload, streamAttachments, boundaries)
    )).toString('utf8')

    expect(streamed).toBe(expected)
  })

  it('sends via media upload (message/rfc822 stream), fails before send on unreadable/directory attachment, and preserves MaybeSentError', async () => {
    const goodPath = join(dir, 'report.pdf')
    const fileBytes = Buffer.from('%PDF-1.7 sample attachment payload')
    writeFileSync(goodPath, fileBytes)

    let capturedSendArgs: Record<string, unknown> | null = null
    let capturedRaw = ''
    const sendSpy = vi.fn().mockImplementation(async (args: Record<string, unknown>) => {
      capturedSendArgs = args
      const media = args.media as { mimeType: string; body: Readable }
      capturedRaw = (await readStreamToBuffer(media.body)).toString('utf8')
      return { data: { id: 'sent-msg-1', threadId: 'thread-xyz' } }
    })

    const gmail = {
      users: {
        messages: { send: sendSpy, attachments: { get: vi.fn() } }
      }
    } as unknown as gmail_v1.Gmail

    await sendGmailMessageWithClient(
      account,
      gmail,
      {
        ...basePayload,
        attachments: [
          { id: 'a1', filename: 'report.pdf', mimeType: 'application/pdf', size: fileBytes.length, localPath: goodPath }
        ]
      },
      'thread-xyz'
    )

    expect(sendSpy).toHaveBeenCalledTimes(1)
    expect((capturedSendArgs as unknown as { requestBody: Record<string, unknown> }).requestBody).toEqual({
      threadId: 'thread-xyz'
    })
    expect((capturedSendArgs as unknown as { media: { mimeType: string } }).media.mimeType).toBe('message/rfc822')
    expect(capturedRaw).toContain('Subject: Quarterly Report')
    expect(capturedRaw).toContain(fileBytes.toString('base64'))

    // Directory path must fail readability pre-check BEFORE calling send
    const dirPath = join(dir, 'not-a-file')
    mkdirSync(dirPath)
    sendSpy.mockClear()
    await expect(
      sendGmailMessageWithClient(account, gmail, {
        ...basePayload,
        attachments: [
          { id: 'a2', filename: 'folder.bin', mimeType: 'application/octet-stream', size: 0, localPath: dirPath }
        ]
      })
    ).rejects.toThrow(/Failed to read attachment "folder\.bin"/)
    expect(sendSpy).not.toHaveBeenCalled()

    // Mid-send ECONNRESET must still surface MaybeSentError
    const connResetGmail = {
      users: {
        messages: {
          send: vi.fn().mockRejectedValue(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })),
          attachments: { get: vi.fn() }
        }
      }
    } as unknown as gmail_v1.Gmail

    await expect(sendGmailMessageWithClient(account, connResetGmail, basePayload)).rejects.toBeInstanceOf(
      MaybeSentError
    )
  })

  it('surfaces a plain error (not MaybeSentError) when an attachment stream fails mid-read during upload', async () => {
    const disappearingPath = join(dir, 'vanish-mid-upload.bin')
    writeFileSync(disappearingPath, 'temporary-bytes-deleted-before-stream-reads')

    // Simulate the file disappearing between upfront readability pre-check and stream open during send/draft
    const sendSpy = vi.fn().mockImplementation(async (args: { media: { body: Readable } }) => {
      rmSync(disappearingPath, { force: true })
      await readStreamToBuffer(args.media.body)
      return { data: { id: 'should-not-happen' } }
    })
    const draftCreateSpy = vi.fn().mockImplementation(async (args: { media: { body: Readable } }) => {
      rmSync(disappearingPath, { force: true })
      await readStreamToBuffer(args.media.body)
      return { data: { id: 'should-not-happen', message: { id: 'm-bad' } } }
    })
    const gmail = {
      users: {
        messages: { send: sendSpy, attachments: { get: vi.fn() } },
        drafts: { create: draftCreateSpy, update: vi.fn(), list: vi.fn() }
      }
    } as unknown as gmail_v1.Gmail

    let sendErr: unknown
    try {
      await sendGmailMessageWithClient(account, gmail, {
        ...basePayload,
        attachments: [
          {
            id: 'a-vanish',
            filename: 'vanish-mid-upload.bin',
            mimeType: 'application/octet-stream',
            size: 43,
            localPath: disappearingPath
          }
        ]
      })
    } catch (err) {
      sendErr = err
    }
    expect(sendErr).toBeInstanceOf(Error)
    expect(sendErr).not.toBeInstanceOf(MaybeSentError)

    // Re-create file and verify same plain failure on draft upload
    writeFileSync(disappearingPath, 'temporary-bytes-deleted-before-stream-reads')
    let draftErr: unknown
    try {
      await upsertGmailDraftWithClient(account, gmail, {
        ...basePayload,
        attachments: [
          {
            id: 'a-vanish-draft',
            filename: 'vanish-mid-upload.bin',
            mimeType: 'application/octet-stream',
            size: 43,
            localPath: disappearingPath
          }
        ]
      })
    } catch (err) {
      draftErr = err
    }
    expect(draftErr).toBeInstanceOf(Error)
    expect(draftErr).not.toBeInstanceOf(MaybeSentError)
  })

  it('supplies a fresh readable stream when drafts.update returns 404 and falls back to drafts.create', async () => {
    const filePath = join(dir, 'slide.bin')
    writeFileSync(filePath, 'draft-binary-content-12345')

    const seenBodies: string[] = []
    const updateSpy = vi.fn().mockImplementation(async (args: { media: { body: Readable } }) => {
      // Consume the stream on update attempt before rejecting with 404
      seenBodies.push((await readStreamToBuffer(args.media.body)).toString('utf8'))
      throw Object.assign(new Error('Not Found'), { status: 404 })
    })
    const createSpy = vi.fn().mockImplementation(async (args: { media: { body: Readable } }) => {
      seenBodies.push((await readStreamToBuffer(args.media.body)).toString('utf8'))
      return { data: { id: 'draft-fresh', message: { id: 'msg-fresh', threadId: 'thread-xyz' } } }
    })

    const gmail = {
      users: {
        drafts: { update: updateSpy, create: createSpy, list: vi.fn() },
        messages: { attachments: { get: vi.fn() } }
      }
    } as unknown as gmail_v1.Gmail

    const res = await upsertGmailDraftWithClient(
      account,
      gmail,
      {
        ...basePayload,
        attachments: [{ id: 'a1', filename: 'slide.bin', mimeType: 'application/octet-stream', size: 26, localPath: filePath }]
      },
      { remoteDraftId: 'stale-draft' }
    )

    expect(res).toEqual({ draftId: 'draft-fresh', messageId: 'msg-fresh', threadId: 'thread-xyz' })
    expect(updateSpy).toHaveBeenCalledTimes(1)
    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(seenBodies[0]).toContain(Buffer.from('draft-binary-content-12345').toString('base64'))
    expect(seenBodies[1]).toContain(Buffer.from('draft-binary-content-12345').toString('base64'))
  })
})

describe('Plan K Step 3 — 5. Reply autosave split quote storage, compact return, crash-restore & invariants', () => {
  const hugePhotoHtml = `<p>Original thread</p><img src="data:image/jpeg;base64,${'A'.repeat(250_000)}" />`

  it('omits unchanged quoted HTML after first save, returns compact ack, survives crash-restore, and heals on failure / account switch / discard', async () => {
    const secondAccount: Account = {
      ...account,
      id: 'gmail-step3-alt',
      email: 'alt@example.com'
    }
    db.upsertAccount(secondAccount)

    const quotedMessage = {
      id: 'm-orig',
      from: 'Alice <alice@example.org>',
      date: 1700000000000,
      subject: 'Photos from the trip',
      bodyHtml: hugePhotoHtml,
      bodyText: 'Original thread'
    }

    const sentPayloads: SaveComposerAutosavePayload[] = []
    let failNextSave = false
    const saveViaDb = async (payload: SaveComposerAutosavePayload) => {
      sentPayloads.push(payload)
      if (failNextSave) {
        failNextSave = false
        return { ok: false, error: 'Simulated transient IPC failure' }
      }
      const res = db.upsertComposerAutosaveCompact(payload)
      // Compact result must never echo quoted HTML back across IPC
      expect('autosave' in res).toBe(false)
      expect('quotedMessageJson' in res).toBe(false)
      return res
    }

    // 1. First save fails -> next save MUST still resend the full quotedMessageJson
    failNextSave = true
    const failedRes = await saveComposerAutosaveOptimized(
      'reply:th-photo',
      {
        accountId: account.id,
        toChips: ['alice@example.org'],
        ccChips: [],
        bccChips: [],
        subject: 'Re: Photos from the trip',
        bodyHtml: '<p>Draft 1</p>',
        bodyText: 'Draft 1',
        quotedMessage
      },
      saveViaDb
    )
    expect(failedRes?.ok).toBe(false)
    expect(sentPayloads[0].quotedMessageJson?.length).toBeGreaterThan(250_000)

    // 2. Retry succeeds -> sends full quotedMessageJson once
    const firstOk = await saveComposerAutosaveOptimized(
      'reply:th-photo',
      {
        accountId: account.id,
        toChips: ['alice@example.org'],
        ccChips: [],
        bccChips: [],
        subject: 'Re: Photos from the trip',
        bodyHtml: '<p>Draft 1</p>',
        bodyText: 'Draft 1',
        quotedMessage
      },
      saveViaDb
    )
    expect(firstOk?.ok).toBe(true)
    expect(sentPayloads[1].quotedMessageJson?.length).toBeGreaterThan(250_000)

    const quoteRowAfterFirst = db.db
      .prepare('SELECT updated_at FROM composer_autosave_quotes WHERE draft_key = ? AND account_id = ?')
      .get('reply:th-photo', account.id) as { updated_at: number }
    expect(quoteRowAfterFirst).toBeTruthy()

    // 3. Subsequent typing pause omits quotedMessageJson (< 1 KB payload) and does NOT rewrite quote row
    await new Promise((r) => setTimeout(r, 10))
    const secondOk = await saveComposerAutosaveOptimized(
      'reply:th-photo',
      {
        accountId: account.id,
        toChips: ['alice@example.org'],
        ccChips: [],
        bccChips: [],
        subject: 'Re: Photos from the trip',
        bodyHtml: '<p>Draft 1 — adding more text</p>',
        bodyText: 'Draft 1 — adding more text',
        quotedMessage
      },
      saveViaDb
    )
    expect(secondOk?.ok).toBe(true)
    expect(sentPayloads[2].quotedMessageJson).toBeUndefined()
    expect(sentPayloads[2].quotedMessageUnchanged).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(sentPayloads[2]), 'utf8')).toBeLessThan(1024)

    const quoteRowAfterSecond = db.db
      .prepare('SELECT updated_at FROM composer_autosave_quotes WHERE draft_key = ? AND account_id = ?')
      .get('reply:th-photo', account.id) as { updated_at: number }
    expect(quoteRowAfterSecond.updated_at).toBe(quoteRowAfterFirst.updated_at)

    // 4. If quote row is unexpectedly missing in SQLite, main returns needsFullQuote and client self-heals immediately
    db.db
      .prepare('DELETE FROM composer_autosave_quotes WHERE draft_key = ? AND account_id = ?')
      .run('reply:th-photo', account.id)
    const healed = await saveComposerAutosaveOptimized(
      'reply:th-photo',
      {
        accountId: account.id,
        toChips: ['alice@example.org'],
        ccChips: [],
        bccChips: [],
        subject: 'Re: Photos from the trip',
        bodyHtml: '<p>Draft 1 — healed</p>',
        bodyText: 'Draft 1 — healed',
        quotedMessage
      },
      saveViaDb
    )
    expect(healed?.ok).toBe(true)
    expect(sentPayloads[3].quotedMessageUnchanged).toBe(true)
    expect(sentPayloads[4].quotedMessageJson?.length).toBeGreaterThan(250_000)

    // 5. Switching From account to secondAccount sends full quote under secondAccount
    const switched = await saveComposerAutosaveOptimized(
      'reply:th-photo',
      {
        accountId: secondAccount.id,
        toChips: ['alice@example.org'],
        ccChips: [],
        bccChips: [],
        subject: 'Re: Photos from the trip',
        bodyHtml: '<p>Sending from alt account</p>',
        bodyText: 'Sending from alt account',
        quotedMessage
      },
      saveViaDb
    )
    expect(switched?.ok).toBe(true)
    expect(sentPayloads[5].quotedMessageJson?.length).toBeGreaterThan(250_000)

    // 6. Crash restore: reopen SQLite on a brand-new GlassmailDB instance and verify full quote + latest text
    ;(db as unknown as { db: { close(): void } }).db.close()
    db = new GlassmailDB(dir)
    const restoredAlt = db.getComposerAutosave('reply:th-photo', secondAccount.id)
    expect(restoredAlt?.bodyText).toBe('Sending from alt account')
    expect(JSON.parse(restoredAlt?.quotedMessageJson || '{}').bodyHtml).toBe(hugePhotoHtml)
    const restoredPrimary = db.getComposerAutosave('reply:th-photo', account.id)
    expect(restoredPrimary?.bodyText).toBe('Draft 1 — healed')
    expect(JSON.parse(restoredPrimary?.quotedMessageJson || '{}').bodyHtml).toBe(hugePhotoHtml)

    // 7. Discard purges both tables for the draftKey
    clearConfirmedAutosaveQuote('reply:th-photo', secondAccount.id)
    db.deleteComposerAutosave('reply:th-photo', secondAccount.id)
    expect(db.getComposerAutosave('reply:th-photo', secondAccount.id)).toBeNull()
    expect(
      db.db
        .prepare('SELECT COUNT(*) AS c FROM composer_autosave_quotes WHERE draft_key = ? AND account_id = ?')
        .get('reply:th-photo', secondAccount.id)
    ).toEqual({ c: 0 })

    // 8. Account removal purges both composer_autosaves and composer_autosave_quotes
    db.deleteAccount(account.id)
    expect(db.getComposerAutosave('reply:th-photo', account.id)).toBeNull()
    expect(
      db.db
        .prepare('SELECT COUNT(*) AS c FROM composer_autosave_quotes WHERE account_id = ?')
        .get(account.id)
    ).toEqual({ c: 0 })
  })
})
