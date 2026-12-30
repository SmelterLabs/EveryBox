import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, AutopilotRule, Message, ThreadAIMeta } from '../src/shared/types'

const mocks = vi.hoisted(() => ({
  evaluateEmailDecisions: vi.fn(),
  draftVoiceMatchedReply: vi.fn()
}))

vi.mock('electron', () => ({
  BrowserWindow: class {},
  Notification: { isSupported: () => false }
}))

vi.mock('../src/main/ai/decisions', async (original) => ({
  ...(await original<typeof import('../src/main/ai/decisions')>()),
  evaluateEmailDecisions: mocks.evaluateEmailDecisions,
  readDecisionApiKeys: () => ({})
}))

vi.mock('../src/main/ai/writer', async (original) => ({
  ...(await original<typeof import('../src/main/ai/writer')>()),
  draftVoiceMatchedReply: mocks.draftVoiceMatchedReply
}))

const { GlassmailDB } = await import('../src/main/db/database')
const { TriageWorker } = await import('../src/main/ai/triage-worker')
const {
  clearProcessedRuleCache,
  resetPreDraftRetryState,
  runAutopilotPass,
  undoAutopilotLog
} = await import('../src/main/ai/autopilot')

const DAY = 86_400_000
const HOUR = 3_600_000
const fakeSecrets = { get: () => undefined, has: () => false } as never

let dir: string
let db: InstanceType<typeof GlassmailDB>

function store(
  remoteThreadId: string,
  remoteId: string,
  overrides: Partial<Message> = {}
): string {
  const threadId = `acc-1|${remoteThreadId}`
  db.upsertMessageAndThread(
    {
      id: `acc-1|${remoteId}`,
      accountId: 'acc-1',
      threadId,
      remoteId,
      from: { name: 'Alice', email: 'alice@partner.example' },
      to: [{ name: 'User', email: 'user@example.org' }],
      cc: [],
      bcc: [],
      subject: `Subject ${remoteThreadId}`,
      snippet: `Snippet ${remoteId}`,
      bodyText: 'Can you review the Q4 numbers today?',
      bodyHtml: '<p>Can you review the Q4 numbers today?</p>',
      date: Date.now() - HOUR,
      isRead: false,
      isStarred: false,
      isDraft: false,
      isSent: false,
      folderRole: 'inbox',
      folderName: 'Inbox',
      labels: ['INBOX'],
      category: 'people',
      hasAttachments: false,
      attachments: [],
      trackersBlocked: 0,
      senderVerified: true,
      ...overrides
    } as Message,
    remoteThreadId
  )
  return threadId
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-precheck-'))
  db = new GlassmailDB(dir)
  db.upsertAccount({
    id: 'acc-1',
    provider: 'imap',
    name: 'Primary',
    email: 'user@example.org',
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: false,
    syncStatus: 'idle'
  } as Account)
  clearProcessedRuleCache()
  resetPreDraftRetryState()
  mocks.evaluateEmailDecisions.mockReset()
  mocks.draftVoiceMatchedReply.mockReset()
  mocks.evaluateEmailDecisions.mockResolvedValue({
    bundle: 'action',
    urgency: 2,
    needsReply: true,
    replyConfidence: 0.95,
    autoDraftWorthy: true,
    aiReason: 'Needs answer',
    hasImplicitEvent: false,
    phishingRisk: 0,
    matchedRuleIds: [],
    modelLabel: 'test-model'
  })
  mocks.draftVoiceMatchedReply.mockResolvedValue({
    draft: 'Thanks, I will review it shortly.',
    providerLabel: 'test-model'
  })
})

afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('TriageWorker lightweight metadata pre-check', () => {
  it('skips old, trash/junk/drafts, already-triaged, and Tier-0 threads without calling getThreadDetail', async () => {
    const now = Date.now()
    const oldT = store('t-old', 'm-old', { date: now - 30 * DAY })
    const trashT = store('t-trash', 'm-trash', { folderRole: 'trash', folderName: 'Trash', date: now - HOUR })
    const junkT = store('t-junk', 'm-junk', { folderRole: 'junk', folderName: 'Junk', date: now - HOUR })
    const draftT = store('t-draft', 'm-draft', { isDraft: true, folderRole: 'drafts', folderName: 'Drafts', date: now - HOUR })
    const doneT = store('t-done', 'm-done', { date: now - 2 * HOUR })
    db.upsertThreadAiMeta({
      threadId: doneT,
      classifiedMsgAt: now - 2 * HOUR,
      bundle: 'fyi',
      urgency: 0,
      needsReply: false,
      replyConfidence: 0.1,
      autoDraftWorthy: false,
      aiReason: 'Already classified',
      hasImplicitEvent: false,
      implicitEvent: null,
      phishingRisk: 0,
      matchedRuleIds: [],
      modelLabel: 'test-model',
      updatedAt: now - HOUR
    })
    const tier0T = store('t-news', 'm-news', {
      from: { name: 'Digest', email: 'newsletter@digest.example' },
      unsubscribeUrl: 'https://digest.example/unsub',
      date: now - HOUR
    })

    const detailSpy = vi.spyOn(db, 'getThreadDetail')
    const metaSpy = vi.spyOn(db, 'getThreadMetadata')

    const worker = new TriageWorker(db, fakeSecrets, () => {}, { debounceMs: 0 })
    worker.enqueueThreads([oldT, trashT, junkT, draftT, doneT, tier0T])
    await new Promise((r) => setTimeout(r, 80))
    worker.stop()

    // Zero full-body getThreadDetail calls for any of the 6 ineligible/Tier-0 threads
    expect(detailSpy).not.toHaveBeenCalled()
    expect(mocks.evaluateEmailDecisions).not.toHaveBeenCalled()
    // Only the Tier-0 thread even needed getThreadMetadata (old, trash, junk, draft, already-triaged stopped at getThreadHeader)
    expect(metaSpy).toHaveBeenCalledTimes(1)
    expect(metaSpy).toHaveBeenCalledWith(tier0T)
    expect(db.getThreadAiMeta(tier0T)).toMatchObject({ bundle: 'newsletter', modelLabel: 'tier0-rules' })
  })

  it('loads fresh detail for eligible threads and when force: true is requested', async () => {
    const now = Date.now()
    const eligibleT = store('t-eligible', 'm-el', { date: now - HOUR })
    const alreadyDoneT = store('t-reclassify', 'm-rec', { date: now - 25 * DAY })
    db.upsertThreadAiMeta({
      threadId: alreadyDoneT,
      classifiedMsgAt: now - 25 * DAY,
      bundle: 'fyi',
      urgency: 0,
      needsReply: false,
      replyConfidence: 0.1,
      autoDraftWorthy: false,
      aiReason: 'Old verdict',
      hasImplicitEvent: false,
      implicitEvent: null,
      phishingRisk: 0,
      matchedRuleIds: [],
      modelLabel: 'tier0-rules',
      updatedAt: now - 25 * DAY
    })

    const detailSpy = vi.spyOn(db, 'getThreadDetail')
    const worker = new TriageWorker(db, fakeSecrets, () => {}, { debounceMs: 0 })

    // 1. Eligible thread reaches Decision AI and loads body once
    worker.enqueueThreads([eligibleT])
    await new Promise((r) => setTimeout(r, 80))
    expect(detailSpy).toHaveBeenCalledTimes(1)
    expect(detailSpy).toHaveBeenCalledWith(eligibleT)
    expect(db.getThreadAiMeta(eligibleT)?.bundle).toBe('action')

    // 2. force: true (classifyThreadNow) reloads fresh metadata/body even on old already-triaged thread
    detailSpy.mockClear()
    const forced = await worker.classifyThreadNow(alreadyDoneT, true)
    worker.stop()
    expect(detailSpy).toHaveBeenCalledWith(alreadyDoneT)
    expect(forced?.bundle).toBe('action')
    expect(forced?.modelLabel).toBe('test-model')
  })
})

describe('Autopilot evaluateSixPointGate pre-checks and metadata-only callers', () => {
  it('skips old, untriaged, low-confidence, and phishing threads before reading messages or bodies, while honoring VIP bypass and eligible drafts', async () => {
    const now = Date.now()
    const settings = db.getSettings()
    db.saveSettings({
      ...settings,
      autopilot: {
        ...settings.autopilot,
        autoPreDraftPeople: true,
        preDraftAlwaysSenders: ['vip@client.example']
      }
    })

    // 1. Old (>48h) unread thread -> fails in-memory age check
    const oldT = store('t-gate-old', 'm-go', { date: now - 72 * HOUR })
    // 2. Untriaged non-VIP thread -> fails in-memory Gate 4
    const untriagedT = store('t-gate-untriaged', 'm-gu', { date: now - HOUR })
    // 3. Phishing-risk thread -> fails in-memory Gate 5 (even if VIP!)
    const phishT = store('t-gate-phish', 'm-gp', {
      from: { name: 'VIP', email: 'vip@client.example' },
      date: now - HOUR
    })
    db.upsertThreadAiMeta({
      threadId: phishT,
      classifiedMsgAt: now - HOUR,
      bundle: 'security',
      urgency: 3,
      needsReply: true,
      replyConfidence: 0.99,
      autoDraftWorthy: true,
      aiReason: 'Suspicious',
      hasImplicitEvent: false,
      implicitEvent: null,
      phishingRisk: 2,
      matchedRuleIds: [],
      modelLabel: 'test-model',
      updatedAt: now
    })
    // 4. Disguised newsletter passing Gate 4 -> caught by targeted body check
    const disguisedT = store('t-gate-disguised', 'm-gd', {
      from: { name: 'Marketer', email: 'alex@startup.example' },
      bodyText: 'Hey there! Click here to unsubscribe from future emails.',
      date: now - HOUR
    })
    const passMeta = (threadId: string): ThreadAIMeta => ({
      threadId,
      classifiedMsgAt: now - HOUR,
      bundle: 'action',
      urgency: 2,
      needsReply: true,
      replyConfidence: 0.95,
      autoDraftWorthy: true,
      aiReason: 'Needs reply',
      hasImplicitEvent: false,
      implicitEvent: null,
      phishingRisk: 0,
      matchedRuleIds: [],
      modelLabel: 'test-model',
      updatedAt: now
    })
    db.upsertThreadAiMeta(passMeta(disguisedT))

    // 5. VIP sender with NO thread_ai_meta -> bypasses Gate 4, passes using metadata only (0 body reads in gate)
    const vipT = store('t-gate-vip', 'm-gv', {
      from: { name: 'VIP Client', email: 'vip@client.example' },
      date: now - 2 * HOUR
    })

    // 6. Eligible non-VIP human thread passing all 6 gates
    const eligibleT = store('t-gate-ok', 'm-gok', {
      from: { name: 'Colleague', email: 'colleague@partner.example' },
      bodyText: 'Could you send the updated slides before 3pm?',
      date: now - HOUR
    })
    db.upsertThreadAiMeta(passMeta(eligibleT))

    const detailSpy = vi.spyOn(db, 'getThreadDetail')
    const metaSpy = vi.spyOn(db, 'getThreadMetadata')
    const bodySpy = vi.spyOn(db, 'getMessageBodies')

    await runAutopilotPass(db, fakeSecrets, () => {})

    // Zero getThreadDetail calls in evaluateSixPointGate
    expect(detailSpy).not.toHaveBeenCalled()

    // Old, untriaged, and phishing threads NEVER touched getThreadMetadata or getMessageBodies
    const metaCalledIds = new Set(metaSpy.mock.calls.map(([id]) => id))
    expect(metaCalledIds.has(oldT)).toBe(false)
    expect(metaCalledIds.has(untriagedT)).toBe(false)
    expect(metaCalledIds.has(phishT)).toBe(false)

    // VIP bypassed Gate 4 without reading bodies inside evaluateSixPointGate
    expect(metaCalledIds.has(vipT)).toBe(true)
    const bodyCalledMsgIds = new Set(bodySpy.mock.calls.flatMap(([ids]) => ids))
    expect(bodyCalledMsgIds.has('acc-1|m-gv')).toBe(false)
    expect(bodyCalledMsgIds.has('acc-1|m-gd')).toBe(true)
    expect(bodyCalledMsgIds.has('acc-1|m-gok')).toBe(true)

    // Pre-drafts created ONLY for VIP and eligible human thread (disguised newsletter rejected)
    expect(db.getPreDraft(vipT)?.status).toBe('ready')
    expect(db.getPreDraft(eligibleT)?.status).toBe('ready')
    expect(db.getPreDraft(disguisedT)).toBeNull()
    expect(db.getPreDraft(phishT)).toBeNull()
    expect(db.getPreDraft(oldT)).toBeNull()
    expect(db.getPreDraft(untriagedT)).toBeNull()
  })

  it('uses getThreadMetadata instead of getThreadDetail for 2FA cleanup, rule actionsForThread, mutation snapshots, and undo', async () => {
    const now = Date.now()
    const settings = db.getSettings()
    db.saveSettings({
      ...settings,
      autopilot: {
        ...settings.autopilot,
        autoClean2FAHours: 1,
        autoPreDraftPeople: false,
        preDraftAlwaysSenders: []
      }
    })

    const codeT = store('t-2fa', 'm-2fa', {
      signInCode: '123456',
      subject: 'Your sign-in code is 123456',
      date: now - 3 * HOUR
    })
    const ruleT = store('t-rule', 'm-rule', {
      from: { name: 'Billing', email: 'billing@vendor.example' },
      subject: 'Invoice #992',
      date: now - HOUR
    })
    const rule: AutopilotRule = {
      id: 'rule-inv',
      name: 'Archive invoices',
      prompt: 'Archive invoices',
      enabled: true,
      conditions: { subjectContains: 'invoice' },
      actions: [{ type: 'archive' }],
      runCount: 0,
      lastRunAt: null,
      createdAt: now
    }
    db.upsertAutopilotRule(rule)

    const remote = vi.fn(async () => {})
    const detailSpy = vi.spyOn(db, 'getThreadDetail')

    const res = await runAutopilotPass(db, fakeSecrets, () => {}, { syncThreadMutationToRemote: remote })
    expect(res.actionsTaken).toBe(2)
    expect(detailSpy).not.toHaveBeenCalled()
    expect(db.getThreadHeader(codeT)?.folderRole).toBe('archive')
    expect(db.getThreadHeader(ruleT)?.folderRole).toBe('archive')
    expect(remote).toHaveBeenCalledTimes(2)

    // Undo log also uses getThreadMetadata (never getThreadDetail)
    const ruleLog = db.listAutopilotLogs(10).find((l) => l.threadId === ruleT)!
    const undoRes = await undoAutopilotLog(ruleLog.id, db, { syncThreadMutationToRemote: remote })
    expect(undoRes.ok).toBe(true)
    expect(detailSpy).not.toHaveBeenCalled()
    expect(db.getThreadHeader(ruleT)?.folderRole).toBe('inbox')
  })
})
