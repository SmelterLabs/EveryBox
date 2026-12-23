import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, AutopilotRule, Message, ThreadSummary } from '../src/shared/types'
import type { SecretStore } from '../src/main/security/secrets'

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false }
}))

const mockedEvaluateEmailDecisions = vi.fn()
const mockedCompleteAI = vi.fn()

vi.mock('../src/main/ai/decisions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/ai/decisions')>()
  return {
    ...actual,
    evaluateEmailDecisions: (...args: unknown[]) => mockedEvaluateEmailDecisions(...args)
  }
})

vi.mock('../src/main/ai/provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/ai/provider')>()
  return {
    ...actual,
    completeAI: (...args: unknown[]) => mockedCompleteAI(...args)
  }
})

const { GlassmailDB } = await import('../src/main/db/database')
const { TriageWorker } = await import('../src/main/ai/triage-worker')
const { ruleActionsForThread } = await import('../src/main/ai/rules')

let dir: string
let db: InstanceType<typeof GlassmailDB>
let seq = 0

const closeDb = (): void => (db as unknown as { db: { close(): void } }).db.close()

const fakeSecrets = {
  get: () => undefined
} as unknown as SecretStore

const ME = { name: 'Me', email: 'me@example.com' }
const KNOWN_SENDER = { name: 'Alex Rivera', email: 'alex@example.com' }
const KNOWN_SENDERS = new Set([KNOWN_SENDER.email])

function seedInboxThread(overrides: Partial<Message> & { threadId: string; date: number }): ThreadSummary {
  seq++
  db.upsertMessageAndThread(
    {
      id: `${overrides.threadId}-m${seq}`,
      accountId: 'acc',
      remoteId: String(seq),
      from: KNOWN_SENDER,
      to: [ME],
      cc: [],
      bcc: [],
      subject: 'Weekly product update',
      snippet: 'Here is our weekly digest of product updates.',
      bodyText: 'Here is our weekly digest of product updates.',
      bodyHtml: '',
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
    overrides.threadId
  )
  const summary = db.listThreads({ mailbox: 'inbox', limit: 50 }).find((t) => t.id === overrides.threadId)
  if (!summary) throw new Error(`Thread ${overrides.threadId} was not seeded`)
  return summary
}

function makeRule(overrides: Partial<AutopilotRule> & { id: string }): AutopilotRule {
  return {
    name: overrides.id,
    prompt: overrides.conditions?.aiPrompt || '',
    enabled: true,
    conditions: { aiPrompt: 'Is this a newsletter?' },
    actions: [{ type: 'archive' }],
    runCount: 0,
    createdAt: Date.now(),
    ...overrides
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-unify-verdicts-'))
  db = new GlassmailDB(dir)
  seq = 0
  mockedEvaluateEmailDecisions.mockReset()
  mockedCompleteAI.mockReset()

  db.upsertAccount({
    id: 'acc',
    provider: 'imap',
    name: 'Primary',
    email: ME.email,
    color: '#4f46e5',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: false,
    syncStatus: 'idle'
  } as Account)

  const settings = db.getSettings()
  db.saveSettings({
    ...settings,
    ai: {
      ...settings.ai,
      provider: 'local-openai',
      localOpenAiUrl: 'http://127.0.0.1:11434',
      decision: {
        ...settings.ai.decision,
        enabled: true,
        provider: 'local-fast'
      }
    }
  })
})

afterEach(() => {
  closeDb()
  rmSync(dir, { recursive: true, force: true })
})

describe('unified AI rule verdicts in autopilot_rule_answers', () => {
  it('persists matched and unmatched verdicts during triage and reuses them with zero extra AI calls', async () => {
    const msgAt = Date.now() - 1000
    const thread = seedInboxThread({ threadId: 't-triaged', date: msgAt })

    const matchedRule = makeRule({
      id: 'r-match',
      conditions: { aiPrompt: '  Is this a newsletter?  ' },
      actions: [{ type: 'star' }]
    })
    const unmatchedRule = makeRule({
      id: 'r-nomatch',
      conditions: { aiPrompt: 'Is this an invoice?' },
      actions: [{ type: 'archive' }]
    })
    const disabledRule = makeRule({
      id: 'r-disabled',
      enabled: false,
      conditions: { aiPrompt: 'Is this from a VIP?' },
      actions: [{ type: 'notify' }]
    })

    db.upsertAutopilotRule(matchedRule)
    db.upsertAutopilotRule(unmatchedRule)
    db.upsertAutopilotRule(disabledRule)

    mockedEvaluateEmailDecisions.mockResolvedValue({
      bundle: 'newsletter',
      urgency: 1,
      needsReply: false,
      replyConfidence: 0.1,
      autoDraftWorthy: false,
      aiReason: 'Weekly digest',
      hasImplicitEvent: false,
      phishingRisk: 0,
      matchedRuleIds: ['r-match'],
      modelLabel: 'local-fast-test',
      providerUsed: 'local-fast',
      latencyMs: 12
    })

    const worker = new TriageWorker(db, fakeSecrets, () => {})
    await worker.classifyThreadNow(thread.id, true)

    // Both positive and negative verdicts for enabled rules are persisted with trimmed prompts
    expect(db.getRuleAiAnswer('r-match', thread.id, 'Is this a newsletter?', msgAt)).toBe(true)
    expect(db.getRuleAiAnswer('r-nomatch', thread.id, 'Is this an invoice?', msgAt)).toBe(false)
    // Disabled rule was not evaluated during triage
    expect(db.getRuleAiAnswer('r-disabled', thread.id, 'Is this from a VIP?', msgAt)).toBeUndefined()

    // Autopilot reuses cached verdicts directly without calling completeAI
    const matchActions = await ruleActionsForThread(thread, matchedRule, db, fakeSecrets, KNOWN_SENDERS)
    const nomatchActions = await ruleActionsForThread(thread, unmatchedRule, db, fakeSecrets, KNOWN_SENDERS)

    expect(matchActions).toEqual([{ type: 'star' }])
    expect(nomatchActions).toEqual([])
    expect(mockedCompleteAI).not.toHaveBeenCalled()
  })

  it('evaluates a newly created AI rule against an already-triaged thread and caches the result', async () => {
    const msgAt = Date.now() - 1000
    const thread = seedInboxThread({ threadId: 't-new-rule', date: msgAt })

    mockedEvaluateEmailDecisions.mockResolvedValue({
      bundle: 'people',
      urgency: 1,
      needsReply: false,
      replyConfidence: 0.2,
      autoDraftWorthy: false,
      aiReason: 'Regular update',
      hasImplicitEvent: false,
      phishingRisk: 0,
      matchedRuleIds: [],
      modelLabel: 'local-fast-test',
      providerUsed: 'local-fast',
      latencyMs: 10
    })

    const worker = new TriageWorker(db, fakeSecrets, () => {})
    await worker.classifyThreadNow(thread.id, true)

    // User creates a new AI rule after the thread was already triaged
    const newRule = makeRule({
      id: 'r-new',
      conditions: { aiPrompt: 'Is this a weekly product update?' },
      actions: [{ type: 'archive' }]
    })
    db.upsertAutopilotRule(newRule)

    mockedCompleteAI.mockResolvedValue({ text: 'YES', providerLabel: 'local-test' })

    const firstActions = await ruleActionsForThread(thread, newRule, db, fakeSecrets, KNOWN_SENDERS)
    expect(firstActions).toEqual([{ type: 'archive' }])
    expect(mockedCompleteAI).toHaveBeenCalledTimes(1)
    expect(db.getRuleAiAnswer('r-new', thread.id, 'Is this a weekly product update?', msgAt)).toBe(true)

    // Subsequent pass reuses the cached answer
    const secondActions = await ruleActionsForThread(thread, newRule, db, fakeSecrets, KNOWN_SENDERS)
    expect(secondActions).toEqual([{ type: 'archive' }])
    expect(mockedCompleteAI).toHaveBeenCalledTimes(1)
  })

  it('invalidates cached verdict and re-evaluates when an AI rule prompt is edited', async () => {
    const msgAt = Date.now() - 1000
    const thread = seedInboxThread({ threadId: 't-edited-rule', date: msgAt })

    const originalRule = makeRule({
      id: 'r-edit',
      conditions: { aiPrompt: 'Is this an invoice?' },
      actions: [{ type: 'star' }]
    })
    db.upsertAutopilotRule(originalRule)

    mockedEvaluateEmailDecisions.mockResolvedValue({
      bundle: 'people',
      urgency: 1,
      needsReply: false,
      replyConfidence: 0.1,
      autoDraftWorthy: false,
      aiReason: 'Not an invoice',
      hasImplicitEvent: false,
      phishingRisk: 0,
      matchedRuleIds: [],
      modelLabel: 'local-fast-test',
      providerUsed: 'local-fast',
      latencyMs: 10
    })

    const worker = new TriageWorker(db, fakeSecrets, () => {})
    await worker.classifyThreadNow(thread.id, true)

    expect(db.getRuleAiAnswer('r-edit', thread.id, 'Is this an invoice?', msgAt)).toBe(false)

    // User edits the rule prompt wording
    const editedRule: AutopilotRule = {
      ...originalRule,
      conditions: { aiPrompt: '  Is this a product update?  ' }
    }
    db.upsertAutopilotRule(editedRule)

    mockedCompleteAI.mockResolvedValue({ text: 'YES', providerLabel: 'local-test' })

    const actions = await ruleActionsForThread(thread, editedRule, db, fakeSecrets, KNOWN_SENDERS)
    expect(actions).toEqual([{ type: 'star' }])
    expect(mockedCompleteAI).toHaveBeenCalledTimes(1)
    expect(db.getRuleAiAnswer('r-edit', thread.id, 'Is this a product update?', msgAt)).toBe(true)
  })

  it('evaluates a rule that was disabled during triage after it is re-enabled', async () => {
    const msgAt = Date.now() - 1000
    const thread = seedInboxThread({ threadId: 't-reenabled', date: msgAt })

    const pausedRule = makeRule({
      id: 'r-toggle',
      enabled: false,
      conditions: { aiPrompt: 'Is this a digest?' },
      actions: [{ type: 'archive' }]
    })
    db.upsertAutopilotRule(pausedRule)

    mockedEvaluateEmailDecisions.mockResolvedValue({
      bundle: 'newsletter',
      urgency: 0,
      needsReply: false,
      replyConfidence: 0,
      autoDraftWorthy: false,
      aiReason: 'Digest',
      hasImplicitEvent: false,
      phishingRisk: 0,
      matchedRuleIds: [],
      modelLabel: 'local-fast-test',
      providerUsed: 'local-fast',
      latencyMs: 8
    })

    const worker = new TriageWorker(db, fakeSecrets, () => {})
    await worker.classifyThreadNow(thread.id, true)

    expect(db.getRuleAiAnswer('r-toggle', thread.id, 'Is this a digest?', msgAt)).toBeUndefined()

    // Re-enable the rule and run Autopilot evaluation
    db.toggleAutopilotRule('r-toggle', true)
    const reenabledRule = db.listAutopilotRules().find((r) => r.id === 'r-toggle')!
    expect(reenabledRule.enabled).toBe(true)

    mockedCompleteAI.mockResolvedValue({ text: 'YES', providerLabel: 'local-test' })

    const actions = await ruleActionsForThread(thread, reenabledRule, db, fakeSecrets, KNOWN_SENDERS)
    expect(actions).toEqual([{ type: 'archive' }])
    expect(mockedCompleteAI).toHaveBeenCalledTimes(1)
    expect(db.getRuleAiAnswer('r-toggle', thread.id, 'Is this a digest?', msgAt)).toBe(true)
  })

  it('does not write synthetic negative answers for Tier 0 fast-rejected threads', async () => {
    const msgAt = Date.now() - 1000
    const tier0Thread = seedInboxThread({
      threadId: 't-tier0',
      date: msgAt,
      from: { name: 'Digest Bot', email: 'newsletter@digest.example' },
      unsubscribeUrl: 'https://digest.example/unsub'
    })

    const rule = makeRule({
      id: 'r-tier0',
      conditions: { aiPrompt: 'Is this a digest?' },
      actions: [{ type: 'star' }]
    })
    db.upsertAutopilotRule(rule)

    const worker = new TriageWorker(db, fakeSecrets, () => {}, { debounceMs: 0 })
    worker.enqueueThreads([tier0Thread.id])
    await vi.waitFor(() => expect(db.getThreadAiMeta(tier0Thread.id)?.modelLabel).toBe('tier0-rules'))
    worker.stop()
    expect(mockedEvaluateEmailDecisions).not.toHaveBeenCalled()
    expect(db.getRuleAiAnswer('r-tier0', tier0Thread.id, 'Is this a digest?', msgAt)).toBeUndefined()

    // Autopilot still evaluates the rule via completeAI
    mockedCompleteAI.mockResolvedValue({ text: 'YES', providerLabel: 'local-test' })
    const actions = await ruleActionsForThread(tier0Thread, rule, db, fakeSecrets, KNOWN_SENDERS)
    expect(actions).toEqual([{ type: 'star' }])
    expect(mockedCompleteAI).toHaveBeenCalledTimes(1)
  })

  it('does not cache failed completeAI calls and retries on a later pass', async () => {
    const msgAt = Date.now() - 1000
    const thread = seedInboxThread({ threadId: 't-retry', date: msgAt })
    const rule = makeRule({
      id: 'r-retry',
      conditions: { aiPrompt: 'Is this urgent?' },
      actions: [{ type: 'star' }]
    })

    mockedCompleteAI.mockRejectedValueOnce(new Error('provider temporarily down'))
    const failedActions = await ruleActionsForThread(thread, rule, db, fakeSecrets, KNOWN_SENDERS)
    expect(failedActions).toEqual([])
    expect(db.getRuleAiAnswer('r-retry', thread.id, 'Is this urgent?', msgAt)).toBeUndefined()

    mockedCompleteAI.mockResolvedValueOnce({ text: 'YES', providerLabel: 'local-test' })
    const retryActions = await ruleActionsForThread(thread, rule, db, fakeSecrets, KNOWN_SENDERS)
    expect(retryActions).toEqual([{ type: 'star' }])
    expect(db.getRuleAiAnswer('r-retry', thread.id, 'Is this urgent?', msgAt)).toBe(true)
  })

  it('treats a whitespace-only aiPrompt with no other conditions as non-matching', async () => {
    const thread = seedInboxThread({ threadId: 't-blank-prompt', date: Date.now() - 1000 })
    const blankRule = makeRule({
      id: 'r-blank',
      conditions: { aiPrompt: '   ' },
      actions: [{ type: 'archive' }]
    })

    const actions = await ruleActionsForThread(thread, blankRule, db, fakeSecrets, KNOWN_SENDERS)
    expect(actions).toEqual([])
    expect(mockedCompleteAI).not.toHaveBeenCalled()
  })
})
