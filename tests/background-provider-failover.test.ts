import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import type { AISettings, AutopilotRule, ThreadSummary } from '../src/shared/types'

vi.mock('electron', () => ({
  BrowserWindow: class {},
  Notification: { isSupported: () => false }
}))

import { GlassmailDB } from '../src/main/db/database'
import {
  AIProviderError,
  UnattendedAINotAllowedError,
  classifyAIError,
  completeAI,
  completeFastAI,
  isAgentCliProvider,
  parseRetryAfterMs
} from '../src/main/ai/provider'
import { draftVoiceMatchedReply } from '../src/main/ai/writer'
import { evaluateRuleActionsForThread, ruleActionsForThread } from '../src/main/ai/rules'
import { TriageWorker } from '../src/main/ai/triage-worker'
import {
  getPreDraftRetryState,
  resetPreDraftRetryState,
  runAutopilotPass
} from '../src/main/ai/autopilot'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import { AutopilotView } from '../src/renderer/src/components/AutopilotView'
import { SettingsModal } from '../src/renderer/src/components/SettingsModal'

function makeBaseAiSettings(overrides: Partial<AISettings> = {}): AISettings {
  return {
    provider: 'openai',
    ollamaUrl: 'http://127.0.0.1:11434',
    ollamaModel: 'llama3.2',
    lmStudioUrl: 'http://127.0.0.1:1234',
    lmStudioModel: 'local-model',
    anthropicModel: 'claude-sonnet-5-6',
    geminiModel: 'gemini-2.5-flash',
    openaiModel: 'gpt-4.1-mini',
    grokModel: 'grok-3-mini',
    responseLanguage: 'auto',
    decision: {
      enabled: true,
      provider: 'auto',
      autoDraftMinConfidence: 0.8
    },
    ...overrides
  }
}

function makeSecrets(map: Record<string, string>) {
  return {
    get: (key: string) => map[key] ?? null
  }
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  })
}

function textResponse(body: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers })
}

describe('AI error classification & Retry-After parsing', () => {
  it('classifies unattended-blocked, transient HTTP/network, and permanent errors', () => {
    expect(classifyAIError(new UnattendedAINotAllowedError()).category).toBe('unattended-blocked')
    expect(classifyAIError(new AIProviderError('rate limited', { category: 'transient', status: 429, retryAfterMs: 2000 }))).toMatchObject({
      category: 'transient',
      status: 429,
      retryAfterMs: 2000
    })
    expect(classifyAIError(new Error('OpenAI API error (429): too many requests')).category).toBe('transient')
    expect(classifyAIError(new Error('Anthropic API error (503): overloaded')).category).toBe('transient')
    expect(classifyAIError(new Error('OpenAI API error (401): invalid api key')).category).toBe('permanent')
    expect(classifyAIError(new Error('Anthropic API key not set in Settings > AI.')).category).toBe('permanent')
    const timeoutErr = new Error('The operation was aborted due to timeout')
    timeoutErr.name = 'TimeoutError'
    expect(classifyAIError(timeoutErr).category).toBe('transient')
  })

  it('parses Retry-After header in delta-seconds and HTTP-date formats', () => {
    const now = Date.parse('2026-12-12T10:00:00Z')
    expect(parseRetryAfterMs('3', now)).toBe(3000)
    expect(parseRetryAfterMs('0', now)).toBe(0)
    expect(parseRetryAfterMs('Sat, 12 Dec 2026 10:00:05 GMT', now)).toBe(5000)
    expect(parseRetryAfterMs('Sat, 12 Dec 2026 09:59:55 GMT', now)).toBe(0)
    expect(parseRetryAfterMs('invalid', now)).toBeUndefined()
    expect(parseRetryAfterMs(null, now)).toBeUndefined()
  })

  it('identifies agent CLI providers accurately', () => {
    expect(isAgentCliProvider('codex-cli')).toBe(true)
    expect(isAgentCliProvider('antigravity-cli')).toBe(true)
    expect(isAgentCliProvider('claude-cli')).toBe(false)
    expect(isAgentCliProvider('ollama')).toBe(false)
    expect(isAgentCliProvider('anthropic')).toBe(false)
  })
})

describe('completeAI HTTP retry backoff and explicit background failover', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    globalThis.fetch = originalFetch
  })

  it('retries HTTP 429 with Retry-After and recovers within budget', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(textResponse('rate limited', 429, { 'retry-after': '1' }))
      .mockResolvedValueOnce(textResponse('service unavailable', 503))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'Recovered!' } }] }))
    globalThis.fetch = fetchMock

    const promise = completeAI(
      { system: 'Sys', prompt: 'Hello', priority: 'background' },
      makeBaseAiSettings({ provider: 'openai' }),
      makeSecrets({ 'ai_key:openai': 'sk-test' })
    )

    await vi.runAllTimersAsync()
    const res = await promise
    expect(res.text).toBe('Recovered!')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('fails fast without starving queue when Retry-After exceeds per-request cap', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(textResponse('rate limited', 429, { 'retry-after': '120' }))
    globalThis.fetch = fetchMock

    const promise = completeAI(
      { system: 'Sys', prompt: 'Hello', priority: 'background' },
      makeBaseAiSettings({ provider: 'openai' }),
      makeSecrets({ 'ai_key:openai': 'sk-test' })
    )

    await expect(promise).rejects.toMatchObject({
      category: 'transient',
      status: 429,
      retryAfterMs: 120_000
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not retry HTTP 401 and does not fail over on permanent auth errors', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(textResponse('invalid api key', 401))
    globalThis.fetch = fetchMock

    const promise = completeAI(
      { system: 'Sys', prompt: 'Hello', priority: 'background' },
      makeBaseAiSettings({ provider: 'openai', backgroundProvider: 'anthropic' }),
      makeSecrets({ 'ai_key:openai': 'sk-bad', 'ai_key:anthropic': 'sk-ant-valid' })
    )

    await expect(promise).rejects.toMatchObject({
      category: 'permanent',
      status: 401
    })
    // Must not retry 401 and must not call Anthropic
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toContain('api.openai.com')
  })

  it('blocks codex-cli and antigravity-cli on background calls when no backgroundProvider is set', async () => {
    for (const provider of ['codex-cli', 'antigravity-cli'] as const) {
      await expect(
        completeAI(
          { system: 'Sys', prompt: 'Hello', priority: 'background' },
          makeBaseAiSettings({ provider }),
          makeSecrets({ 'ai_key:anthropic': 'sk-ant', 'ai_key:openai': 'sk-oai' })
        )
      ).rejects.toBeInstanceOf(UnattendedAINotAllowedError)
    }
  })

  it('rejects agent CLI values even if tampered into backgroundProvider', async () => {
    await expect(
      completeAI(
        { system: 'Sys', prompt: 'Hello', priority: 'background' },
        makeBaseAiSettings({
          provider: 'codex-cli',
          backgroundProvider: 'antigravity-cli' as unknown as AISettings['backgroundProvider']
        }),
        makeSecrets({})
      )
    ).rejects.toBeInstanceOf(UnattendedAINotAllowedError)
  })

  it('routes background calls to explicit backgroundProvider when primary is an agent CLI, and uses fast model in completeFastAI', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({ content: [{ type: 'text', text: 'YES' }], stop_reason: 'end_turn' })
    )
    globalThis.fetch = fetchMock

    const res = await completeFastAI(
      { system: 'Sys', prompt: 'Hello', priority: 'background' },
      makeBaseAiSettings({
        provider: 'codex-cli',
        backgroundProvider: 'anthropic',
        anthropicModel: 'claude-sonnet-5-6'
      }),
      makeSecrets({ 'ai_key:anthropic': 'sk-ant-valid' })
    )

    expect(res.text).toBe('YES')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toContain('api.anthropic.com')
    const sentBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    expect(sentBody.model).toBe('claude-haiku-5-5')
  })

  it('fails over to explicit backgroundProvider when primary exhausts transient retries', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(textResponse('overloaded', 503))
      .mockResolvedValueOnce(textResponse('overloaded', 503))
      .mockResolvedValueOnce(textResponse('overloaded', 503))
      .mockResolvedValueOnce(jsonResponse({ content: [{ type: 'text', text: 'Fallback succeeded' }], stop_reason: 'end_turn' }))
    globalThis.fetch = fetchMock

    const promise = completeAI(
      { system: 'Sys', prompt: 'Hello', priority: 'background' },
      makeBaseAiSettings({ provider: 'openai', backgroundProvider: 'anthropic' }),
      makeSecrets({ 'ai_key:openai': 'sk-oai', 'ai_key:anthropic': 'sk-ant' })
    )

    await vi.runAllTimersAsync()
    const res = await promise
    expect(res.text).toBe('Fallback succeeded')
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(String(fetchMock.mock.calls[0][0])).toContain('api.openai.com')
    expect(String(fetchMock.mock.calls[3][0])).toContain('api.anthropic.com')
  })

  it('never fails over to another cloud provider when backgroundProvider is unset, even if API keys exist in SecretStore', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(textResponse('server error', 503))
    globalThis.fetch = fetchMock

    const promise = completeAI(
      { system: 'Sys', prompt: 'Hello', priority: 'background' },
      makeBaseAiSettings({ provider: 'openai', backgroundProvider: undefined }),
      makeSecrets({
        'ai_key:openai': 'sk-oai',
        'ai_key:anthropic': 'sk-ant',
        'ai_key:gemini': 'gem-key'
      })
    )
    const expectation = expect(promise).rejects.toMatchObject({ category: 'transient', status: 503 })
    await vi.runAllTimersAsync()
    await expectation

    expect(fetchMock).toHaveBeenCalledTimes(3)
    for (const call of fetchMock.mock.calls) {
      expect(String(call[0])).toContain('api.openai.com')
    }
  })

  it('keeps interactive calls on primary provider even when backgroundProvider is set', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(textResponse('server error', 503))
    globalThis.fetch = fetchMock

    const promise = completeAI(
      { system: 'Sys', prompt: 'Hello', priority: 'interactive' },
      makeBaseAiSettings({ provider: 'openai', backgroundProvider: 'anthropic' }),
      makeSecrets({ 'ai_key:openai': 'sk-oai', 'ai_key:anthropic': 'sk-ant' })
    )
    const expectation = expect(promise).rejects.toMatchObject({ category: 'transient', status: 503 })
    await vi.runAllTimersAsync()
    await expectation

    expect(fetchMock).toHaveBeenCalledTimes(3)
    for (const call of fetchMock.mock.calls) {
      expect(String(call[0])).toContain('api.openai.com')
    }
  })
})

describe('Writer and Rules structured error preservation', () => {
  const originalFetch = globalThis.fetch
  let dir: string
  let db: GlassmailDB

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'everybox-failover-wr-'))
    db = new GlassmailDB(dir)
  })

  afterEach(() => {
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('draftVoiceMatchedReply preserves errorCategory for unattended-blocked and transient errors', async () => {
    const settings = db.getSettings()
    db.saveSettings({
      ...settings,
      ai: makeBaseAiSettings({ provider: 'codex-cli', backgroundProvider: undefined })
    })

    const blocked = await draftVoiceMatchedReply({
      accountId: 'acc-1',
      instruction: 'Reply politely',
      priority: 'background',
      db,
      secrets: makeSecrets({}) as unknown as Parameters<typeof draftVoiceMatchedReply>[0]['secrets']
    })
    expect(blocked.draft).toBe('')
    expect(blocked.errorCategory).toBe('unattended-blocked')

    db.saveSettings({
      ...settings,
      ai: makeBaseAiSettings({ provider: 'openai', backgroundProvider: undefined })
    })
    globalThis.fetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(textResponse('rate limited', 429, { 'retry-after': '120' }))

    const transient = await draftVoiceMatchedReply({
      accountId: 'acc-1',
      instruction: 'Reply politely',
      priority: 'background',
      db,
      secrets: makeSecrets({ 'ai_key:openai': 'sk-oai' }) as unknown as Parameters<typeof draftVoiceMatchedReply>[0]['secrets']
    })
    expect(transient.draft).toBe('')
    expect(transient.errorCategory).toBe('transient')
    expect(transient.retryAfterMs).toBe(120_000)
  })

  it('evaluateRuleActionsForThread and ruleActionsForThread surface structured errorCategory', async () => {
    const settings = db.getSettings()
    db.saveSettings({
      ...settings,
      ai: makeBaseAiSettings({ provider: 'codex-cli', backgroundProvider: undefined })
    })

    const thread: ThreadSummary = {
      id: 't1',
      accountId: 'acc-1',
      accountEmail: 'me@example.com',
      accountColor: '#4f46e5',
      subject: 'Question about Q4',
      snippet: 'Can we meet?',
      participants: [{ name: 'Alex', email: 'alex@example.com' }],
      latestFrom: { name: 'Alex', email: 'alex@example.com' },
      lastMessageAt: Date.now(),
      messageCount: 1,
      isRead: false,
      isStarred: false,
      hasAttachments: false,
      folderRole: 'inbox',
      folderName: 'INBOX',
      category: 'people'
    }
    const rule: AutopilotRule = {
      id: 'r1',
      name: 'Meeting check',
      prompt: 'Star meeting requests',
      enabled: true,
      conditions: { aiPrompt: 'Is this asking for a meeting?' },
      actions: [{ type: 'star' }],
      runCount: 0,
      lastRunAt: null,
      createdAt: Date.now()
    }

    const evaluated = await evaluateRuleActionsForThread(thread, rule, db, makeSecrets({}), new Set())
    expect(evaluated.actions).toEqual([])
    expect(evaluated.error?.category).toBe('unattended-blocked')

    const onError = vi.fn()
    const actions = await ruleActionsForThread(thread, rule, db, makeSecrets({}), new Set(), onError)
    expect(actions).toEqual([])
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ category: 'unattended-blocked' }))
  })
})

describe('TriageWorker transient backoff retries', () => {
  const originalFetch = globalThis.fetch
  let dir: string
  let db: GlassmailDB

  beforeEach(() => {
    vi.useFakeTimers()
    dir = mkdtempSync(join(tmpdir(), 'everybox-triage-retry-'))
    db = new GlassmailDB(dir)
    db.upsertAccount({
      id: 'acc-1',
      provider: 'imap',
      name: 'Work',
      email: 'me@example.com',
      color: '#4f46e5',
      signatureHtml: '',
      isEnabled: true
    })
    db.upsertMessageAndThread(
      {
        id: 'm1',
        accountId: 'acc-1',
        remoteId: 'rm1',
        threadId: 'thread-retry-1',
        folderRole: 'inbox',
        folderName: 'INBOX',
        from: { name: 'Sam', email: 'sam@example.com' },
        to: [{ name: 'Me', email: 'me@example.com' }],
        cc: [],
        subject: 'Project timeline',
        snippet: 'Can you confirm the launch date?',
        bodyText: 'Can you confirm the launch date?',
        bodyHtml: '',
        date: Date.now(),
        isRead: false,
        isStarred: false,
        isDraft: false,
        isSent: false,
        hasAttachments: false,
        attachments: [],
        category: 'people'
      },
      'thread-retry-1'
    )
    const settings = db.getSettings()
    db.saveSettings({
      ...settings,
      ai: makeBaseAiSettings({ provider: 'openai', backgroundProvider: undefined })
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('re-queues transiently failed threads with backoff and succeeds when provider recovers', async () => {
    const decisionJson = JSON.stringify({
      bundle: 'action',
      urgency: 2,
      needsReply: true,
      replyConfidence: 0.92,
      autoDraftWorthy: true,
      aiReason: 'Asks for launch date confirmation.',
      hasImplicitEvent: false,
      phishingRisk: 0,
      matchedRuleIds: []
    })
    const fetchMock = vi
      .fn<typeof fetch>()
      // First worker pass: fail fast with transient 429 (Retry-After > per-request cap)
      .mockResolvedValueOnce(textResponse('rate limited', 429, { 'retry-after': '10' }))
      // Second worker pass: recovers
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: decisionJson } }] }))
    globalThis.fetch = fetchMock

    const onUpdated = vi.fn()
    const worker = new TriageWorker(
      db,
      makeSecrets({ 'ai_key:openai': 'sk-oai' }) as unknown as ConstructorParameters<typeof TriageWorker>[1],
      onUpdated,
      { debounceMs: 50, maxRetryAttempts: 2, retryBaseDelayMs: 200, retryMaxDelayMs: 500 }
    )

    worker.enqueueThreads(['thread-retry-1'])

    // Trigger first pass (fails transiently and re-enqueues)
    await vi.advanceTimersByTimeAsync(100)
    expect(db.getThreadAiMeta('thread-retry-1')).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Advance past retry backoff (capped at retryMaxDelayMs = 500)
    await vi.advanceTimersByTimeAsync(600)
    const meta = db.getThreadAiMeta('thread-retry-1')
    expect(meta).not.toBeNull()
    expect(meta?.bundle).toBe('action')
    expect(onUpdated).toHaveBeenCalledTimes(1)
    worker.stop()
  })

  it('logs a structured warning and drops the thread after exceeding max transient retries', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(textResponse('rate limited', 429, { 'retry-after': '10' }))
    globalThis.fetch = fetchMock

    const worker = new TriageWorker(
      db,
      makeSecrets({ 'ai_key:openai': 'sk-oai' }) as unknown as ConstructorParameters<typeof TriageWorker>[1],
      () => undefined,
      { debounceMs: 50, maxRetryAttempts: 2, retryBaseDelayMs: 100, retryMaxDelayMs: 500 }
    )

    worker.enqueueThreads(['thread-retry-1'])
    await vi.advanceTimersByTimeAsync(2_000)

    // 1 initial attempt + 2 retries = 3 total attempts
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(warnSpy).toHaveBeenCalledWith(
      '[EveryBox TriageWorker] dropping thread after max transient retries',
      expect.objectContaining({
        threadId: 'thread-retry-1',
        attempts: 2,
        maxRetryAttempts: 2,
        category: 'transient',
        status: 429
      })
    )
    worker.stop()
  })
})

describe('Autopilot bounded per-thread pre-draft cooldown retries', () => {
  const originalFetch = globalThis.fetch
  let dir: string
  let db: GlassmailDB

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'))
    resetPreDraftRetryState()
    dir = mkdtempSync(join(tmpdir(), 'everybox-autopilot-retry-'))
    db = new GlassmailDB(dir)
    db.upsertAccount({
      id: 'acc-1',
      provider: 'imap',
      name: 'Work',
      email: 'me@example.com',
      color: '#4f46e5',
      signatureHtml: '',
      isEnabled: true
    })
    db.upsertMessageAndThread(
      {
        id: 'm1',
        accountId: 'acc-1',
        remoteId: 'rm1',
        threadId: 'thread-predraft-1',
        folderRole: 'inbox',
        folderName: 'INBOX',
        from: { name: 'VIP Sender', email: 'vip@example.com' },
        to: [{ name: 'Me', email: 'me@example.com' }],
        cc: [],
        subject: 'Quick question',
        snippet: 'Are we still on for Tuesday?',
        bodyText: 'Are we still on for Tuesday?',
        bodyHtml: '',
        date: Date.now() - 10_000,
        isRead: false,
        isStarred: false,
        isDraft: false,
        isSent: false,
        hasAttachments: false,
        attachments: [],
        category: 'people'
      },
      'thread-predraft-1'
    )
    const settings = db.getSettings()
    db.saveSettings({
      ...settings,
      ai: makeBaseAiSettings({ provider: 'openai', backgroundProvider: undefined }),
      autopilot: {
        ...settings.autopilot,
        autoPreDraftPeople: false,
        preDraftAlwaysSenders: ['vip@example.com'],
        preDraftDisabledAccountIds: [],
        preDraftExcludedSenders: [],
        waitingDismissedThreadIds: []
      }
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    resetPreDraftRetryState()
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('retries a transiently failed pre-draft after cooldown instead of permanently skipping it', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      // Pass 1: fail fast with transient 429 (Retry-After > cap)
      .mockResolvedValueOnce(textResponse('rate limited', 429, { 'retry-after': '10' }))
      // Pass 3 (after cooldown): succeeds
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'Yes, Tuesday works!' } }] }))
    globalThis.fetch = fetchMock

    const secrets = makeSecrets({ 'ai_key:openai': 'sk-oai' }) as unknown as Parameters<typeof runAutopilotPass>[1]

    // Pass 1: hits transient error, records attempt 1 + cooldown
    const res1 = await runAutopilotPass(db, secrets, () => undefined)
    expect(res1.actionsTaken).toBe(0)
    expect(db.getPreDraft('thread-predraft-1')).toBeNull()
    const state1 = getPreDraftRetryState('thread-predraft-1')
    expect(state1?.attempts).toBe(1)
    expect(state1?.permanent).toBe(false)
    expect(state1?.lastErrorCategory).toBe('transient')

    // Pass 2 (before cooldown expires): skipped without calling provider
    vi.advanceTimersByTime(30_000)
    const res2 = await runAutopilotPass(db, secrets, () => undefined)
    expect(res2.actionsTaken).toBe(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Pass 3 (after 60s cooldown): retries and creates pre-draft
    vi.advanceTimersByTime(40_000)
    const res3 = await runAutopilotPass(db, secrets, () => undefined)
    expect(res3.actionsTaken).toBe(1)
    expect(db.getPreDraft('thread-predraft-1')?.body).toBe('Yes, Tuesday works!')
    expect(getPreDraftRetryState('thread-predraft-1')).toBeUndefined()
  })
})

describe('UI compatibility warning & background provider selector', () => {
  const initialState = useAppStore.getState()
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevNavigator = globalThis.navigator
  const prevHTMLElement = globalThis.HTMLElement
  const prevRAF = globalThis.requestAnimationFrame
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT
  let dom: JSDOM

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'http://localhost/'
    })
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'HTMLElement', { value: dom.window.HTMLElement, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      value: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
      configurable: true,
      writable: true
    })
    ;(dom.window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      detectLocalAI: vi.fn().mockResolvedValue(null),
      getMcpConfig: vi.fn().mockResolvedValue('{}'),
      getCompanionStatus: vi.fn().mockResolvedValue(null)
    }
  })

  afterEach(() => {
    useAppStore.setState(initialState, true)
    dom.window.close()
    Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'navigator', { value: prevNavigator, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'HTMLElement', { value: prevHTMLElement, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'requestAnimationFrame', { value: prevRAF, configurable: true, writable: true })
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv
  })

  it('AutopilotView shows compatibility warning with AI Settings shortcut when agent CLI is active without backgroundProvider and hides it once configured', () => {
    const openSettingsSpy = vi.fn()
    useAppStore.setState({
      settings: {
        ai: makeBaseAiSettings({ provider: 'codex-cli', backgroundProvider: undefined })
      } as typeof initialState.settings,
      openSettings: openSettingsSpy,
      accounts: [],
      threads: [],
      folders: [],
      preDrafts: [],
      autopilotRules: [],
      autopilotLogs: [],
      habitSuggestions: [],
      senderProfiles: [],
      voiceProfiles: []
    })

    const container = document.getElementById('root')!
    const root = createRoot(container)
    act(() => {
      root.render(React.createElement(AutopilotView))
    })

    const warning = container.querySelector('[data-testid="autopilot-agent-cli-warning"]')
    expect(warning).not.toBeNull()
    expect(warning?.textContent).toContain('Codex CLI does not run unattended in the background')
    const button = Array.from(warning!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Open AI Settings')
    )
    expect(button).toBeDefined()
    act(() => {
      button!.click()
    })
    expect(openSettingsSpy).toHaveBeenCalledWith('ai')

    // Once a non-CLI background provider is configured, warning disappears
    act(() => {
      useAppStore.setState({
        settings: {
          ai: makeBaseAiSettings({ provider: 'codex-cli', backgroundProvider: 'ollama' })
        } as typeof initialState.settings
      })
    })
    expect(container.querySelector('[data-testid="autopilot-agent-cli-warning"]')).toBeNull()
    act(() => {
      root.unmount()
    })
  })

  it('SettingsModal exposes Background Provider selector with only non-agent-CLI options', () => {
    useAppStore.setState({
      settingsOpen: true,
      settingsInitialTab: 'ai',
      settings: {
        theme: 'dark',
        uiTheme: 'everybox',
        density: 'comfortable',
        readerWidth: 'comfortable',
        accountRowStyle: 'bar',
        ai: makeBaseAiSettings({ provider: 'codex-cli', backgroundProvider: undefined }),
        privacy: { blockRemoteImages: true, warnTrackingPixels: true, warnExternalLinks: true, trustedImageSenders: [] },
        mcp: { enabled: false }
      } as unknown as typeof initialState.settings,
      accounts: [],
      snippets: [],
      refreshCompanionStatus: vi.fn().mockResolvedValue(undefined)
    })

    const container = document.getElementById('root')!
    const root = createRoot(container)
    act(() => {
      root.render(React.createElement(SettingsModal))
    })

    const select = container.querySelector('#background-ai-provider-select') as HTMLSelectElement | null
    expect(select).not.toBeNull()
    const optionValues = Array.from(select!.options).map((o) => o.value)
    expect(optionValues).toContain('')
    expect(optionValues).toContain('ollama')
    expect(optionValues).toContain('anthropic')
    expect(optionValues).not.toContain('codex-cli')
    expect(optionValues).not.toContain('antigravity-cli')

    act(() => {
      root.unmount()
    })
  })
})
