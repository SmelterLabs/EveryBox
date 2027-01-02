import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AISettings, AutopilotRule } from '../src/shared/types'

vi.mock('child_process', () => ({
  execFile: (_cmd: string, _args: string[], _opts: unknown, cb: (err: unknown, out: { stdout: string }) => void) =>
    cb(null, { stdout: '' }),
  spawn: () => {
    throw new Error('no process may be started in this test')
  }
}))

import {
  AIProviderError,
  BACKGROUND_CLOUD_CALLS_KV_KEY,
  BACKGROUND_CLOUD_CALLS_PER_DAY,
  BackgroundAILimitError,
  DEFAULT_MAX_OUTPUT_TOKENS,
  INTERACTIVE_CLOUD_CALLS_KV_KEY,
  INTERACTIVE_CLOUD_CALLS_PER_DAY,
  INTERACTIVE_CLOUD_CALLS_PER_MINUTE,
  InteractiveAILimitError,
  completeAI,
  countBackgroundCloudCall,
  countInteractiveCloudCall,
  invalidateLocalOpenAiProbeCache,
  resetBackgroundCloudCalls,
  resetInteractiveCloudCalls,
  setBackgroundCloudCallStore,
  setInteractiveCloudCallStore
} from '../src/main/ai/provider'
import { ANTHROPIC_DEFAULT_MODEL } from '../packages/shared/src/anthropic'
import { evaluateEmailDecisions } from '../src/main/ai/decisions'
import {
  COMPANION_AI_RATE_LIMIT_MAX,
  COMPANION_AI_RATE_LIMIT_WINDOW_MS,
  CompanionBridge
} from '../src/main/companion/bridge'
import { GlassmailDB } from '../src/main/db/database'

const makeAi = (over: Partial<AISettings> = {}): AISettings =>
  ({
    provider: 'openai',
    ollamaUrl: 'http://localhost:11434',
    ollamaModel: 'llama3.2',
    lmStudioUrl: 'http://localhost:1234',
    lmStudioModel: 'local-model',
    anthropicModel: '',
    geminiModel: 'gemini-2.5-flash',
    openaiModel: 'gpt-4.1-mini',
    responseLanguage: 'auto',
    ...over
  }) as AISettings

const secrets = {
  get: (key: string) => {
    if (key === 'ai_key:openai') return 'openai-test-key'
    if (key === 'ai_key:gemini') return 'gemini-test-key'
    if (key === 'ai_key:anthropic') return 'anthropic-test-key'
    if (key === 'ai_key:grok') return 'grok-test-key'
    return null
  }
}

const sampleEmail = {
  subject: 'Quarterly review',
  fromName: 'Alex',
  fromEmail: 'alex@example.com',
  dateMs: Date.UTC(2026, 5, 1),
  snippet: 'Can we meet on Friday?'
}

beforeEach(() => {
  invalidateLocalOpenAiProbeCache()
  resetBackgroundCloudCalls()
  resetInteractiveCloudCalls()
})

afterEach(() => {
  resetBackgroundCloudCalls()
  resetInteractiveCloudCalls()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('persisted background cloud AI call count across restarts', () => {
  it('persists 24-hour sliding window timestamps in SQLite kv_settings and enforces the cap after a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'everybox-ai-cap-db-'))
    const db1 = new GlassmailDB(dir)
    const t0 = 1_800_000_000_000
    try {
      setBackgroundCloudCallStore(db1)
      for (let i = 0; i < BACKGROUND_CLOUD_CALLS_PER_DAY; i++) {
        countBackgroundCloudCall(t0 + i)
      }
      const raw = db1.getRawKv(BACKGROUND_CLOUD_CALLS_KV_KEY)
      expect(raw).toBeTruthy()
      expect(JSON.parse(raw!)).toHaveLength(BACKGROUND_CLOUD_CALLS_PER_DAY)
    } finally {
      db1.close()
    }

    // Simulate a full app restart: clear in-memory counter and re-open SQLite
    setBackgroundCloudCallStore(null)
    const db2 = new GlassmailDB(dir)
    try {
      setBackgroundCloudCallStore(db2)
      expect(() => countBackgroundCloudCall(t0 + BACKGROUND_CLOUD_CALLS_PER_DAY)).toThrow(BackgroundAILimitError)

      // Once the oldest call (t0) ages out of the 24-hour sliding window, a new call succeeds and prunes it
      const afterWindow = t0 + 86_400_000
      expect(() => countBackgroundCloudCall(afterWindow)).not.toThrow()
      const persisted = JSON.parse(db2.getRawKv(BACKGROUND_CLOUD_CALLS_KV_KEY) || '[]') as number[]
      expect(persisted).toHaveLength(BACKGROUND_CLOUD_CALLS_PER_DAY)
      expect(persisted[0]).toBe(t0 + 1)
      expect(persisted[persisted.length - 1]).toBe(afterWindow)
    } finally {
      setBackgroundCloudCallStore(null)
      db2.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('recovers gracefully from malformed persisted kv_settings data', () => {
    const kv = new Map<string, string>([[BACKGROUND_CLOUD_CALLS_KV_KEY, '{not-valid-json']])
    setBackgroundCloudCallStore({
      getRawKv: (k) => kv.get(k) ?? null,
      setRawKv: (k, v) => void kv.set(k, v)
    })
    expect(() => countBackgroundCloudCall(1_800_000_000_000)).not.toThrow()
    expect(JSON.parse(kv.get(BACKGROUND_CLOUD_CALLS_KV_KEY)!)).toEqual([1_800_000_000_000])
  })
})

describe('default output token caps when req.maxTokens is omitted', () => {
  it('applies DEFAULT_MAX_OUTPUT_TOKENS to Gemini, OpenAI, and Ollama requests', async () => {
    const payloads: Array<{ url: string; init?: RequestInit; body: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      payloads.push({ url: String(url), init, body })
      return new Response(
        JSON.stringify({
          message: { content: 'ok' },
          choices: [{ message: { content: 'ok' } }],
          candidates: [{ content: { parts: [{ text: 'ok' }] } }]
        })
      )
    })

    await completeAI({ system: 'sys', prompt: 'hi' }, makeAi({ provider: 'gemini' }), secrets)
    await completeAI({ system: 'sys', prompt: 'hi' }, makeAi({ provider: 'openai' }), secrets)
    await completeAI({ system: 'sys', prompt: 'hi' }, makeAi({ provider: 'ollama', ollamaModel: 'llama3.2' }), secrets)
    await completeAI({ system: 'sys', prompt: 'hi' }, makeAi({ provider: 'grok', grokModel: 'grok-3-mini' }), secrets)
    await completeAI({ system: 'sys', prompt: 'hi' }, makeAi({ provider: 'lmstudio', lmStudioModel: 'local-model' }), secrets)

    const geminiReq = payloads.find((p) => p.url.includes('generativelanguage.googleapis.com'))!
    const openaiReq = payloads.find((p) => p.url.includes('api.openai.com'))!
    const ollamaReq = payloads.find((p) => p.url.includes('/api/chat'))!
    const grokReq = payloads.find((p) => p.url.includes('api.x.ai'))!
    const lmStudioReq = payloads.find((p) => p.url.includes(':1234/v1/chat/completions'))!

    expect((geminiReq.body.generationConfig as Record<string, unknown>)?.maxOutputTokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS)
    expect(openaiReq.body.max_completion_tokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS)
    expect((ollamaReq.body.options as Record<string, unknown>)?.num_predict).toBe(DEFAULT_MAX_OUTPUT_TOKENS)
    expect(grokReq.body.max_tokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS)
    expect(lmStudioReq.body.max_tokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS)

    // Cloud fetches also enforce manual redirect handling
    expect(geminiReq.init?.redirect).toBe('manual')
    expect(openaiReq.init?.redirect).toBe('manual')
    expect(grokReq.init?.redirect).toBe('manual')
  })

  it('normalizes legacy Anthropic model aliases at request time', async () => {
    const seenBodies: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      if (init?.body) seenBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(
        JSON.stringify({
          content: [{ type: 'text', text: 'Normalized answer' }],
          stop_reason: 'end_turn'
        })
      )
    })

    const res = await completeAI(
      { system: 'sys', prompt: 'hi' },
      makeAi({ provider: 'anthropic', anthropicModel: 'claude-sonnet-4-5-20250929' }),
      secrets
    )

    expect(seenBodies).toHaveLength(1)
    expect(seenBodies[0].model).toBe(ANTHROPIC_DEFAULT_MODEL)
    expect(res.providerLabel).toBe(`Claude (${ANTHROPIC_DEFAULT_MODEL})`)
  })

  it('honors an explicit req.maxTokens override on Gemini, OpenAI, and Ollama', async () => {
    const payloads: Array<{ url: string; body: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      payloads.push({ url: String(url), body })
      return new Response(
        JSON.stringify({
          message: { content: 'ok' },
          choices: [{ message: { content: 'ok' } }],
          candidates: [{ content: { parts: [{ text: 'ok' }] } }]
        })
      )
    })

    await completeAI({ system: 'sys', prompt: 'hi', maxTokens: 777 }, makeAi({ provider: 'gemini' }), secrets)
    await completeAI({ system: 'sys', prompt: 'hi', maxTokens: 888 }, makeAi({ provider: 'openai' }), secrets)
    await completeAI({ system: 'sys', prompt: 'hi', maxTokens: 999 }, makeAi({ provider: 'ollama', ollamaModel: 'llama3.2' }), secrets)

    expect((payloads[0].body.generationConfig as Record<string, unknown>)?.maxOutputTokens).toBe(777)
    expect(payloads[1].body.max_completion_tokens).toBe(888)
    expect((payloads[2].body.options as Record<string, unknown>)?.num_predict).toBe(999)
  })
})

describe('interactive cloud AI rate limits and daily safety ceiling', () => {
  it('enforces the per-minute burst limit on cloud providers and recovers after 60s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = 1_800_000_000_000
    vi.setSystemTime(start)
    let fetchCount = 0
    vi.stubGlobal('fetch', async () => {
      fetchCount++
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
    })

    for (let i = 0; i < INTERACTIVE_CLOUD_CALLS_PER_MINUTE; i++) {
      await completeAI({ system: 'sys', prompt: `q-${i}` }, makeAi({ provider: 'openai' }), secrets)
    }
    expect(fetchCount).toBe(INTERACTIVE_CLOUD_CALLS_PER_MINUTE)

    await expect(
      completeAI({ system: 'sys', prompt: 'burst' }, makeAi({ provider: 'openai' }), secrets)
    ).rejects.toBeInstanceOf(InteractiveAILimitError)
    // Does not hit fetch when blocked
    expect(fetchCount).toBe(INTERACTIVE_CLOUD_CALLS_PER_MINUTE)

    // After the 60-second sliding window passes, interactive cloud calls succeed again
    vi.setSystemTime(start + 60_001)
    await completeAI({ system: 'sys', prompt: 'after-cooldown' }, makeAi({ provider: 'openai' }), secrets)
    expect(fetchCount).toBe(INTERACTIVE_CLOUD_CALLS_PER_MINUTE + 1)
  })

  it('enforces the 24-hour daily safety ceiling on interactive cloud calls', () => {
    const start = 1_800_000_000_000
    // Spread calls across minutes so the per-minute cap is never tripped before the daily cap
    for (let i = 0; i < INTERACTIVE_CLOUD_CALLS_PER_DAY; i++) {
      const minuteBucket = Math.floor(i / (INTERACTIVE_CLOUD_CALLS_PER_MINUTE - 1))
      const ts = start + minuteBucket * 65_000 + (i % (INTERACTIVE_CLOUD_CALLS_PER_MINUTE - 1))
      countInteractiveCloudCall(ts)
    }
    const atCeiling = start + Math.ceil(INTERACTIVE_CLOUD_CALLS_PER_DAY / (INTERACTIVE_CLOUD_CALLS_PER_MINUTE - 1)) * 65_000
    expect(() => countInteractiveCloudCall(atCeiling)).toThrow(InteractiveAILimitError)
    expect(() => countInteractiveCloudCall(atCeiling)).toThrow(/Daily cloud AI safety limit/)
  })

  it('persists the date-keyed interactive daily cloud counter across restarts and resets on the next UTC day', () => {
    const dir = mkdtempSync(join(tmpdir(), 'everybox-interactive-cap-db-'))
    const db1 = new GlassmailDB(dir)
    const day1 = Date.UTC(2027, 0, 15, 8, 0, 0)
    try {
      setInteractiveCloudCallStore(db1)
      for (let i = 0; i < INTERACTIVE_CLOUD_CALLS_PER_DAY; i++) {
        const minuteBucket = Math.floor(i / (INTERACTIVE_CLOUD_CALLS_PER_MINUTE - 1))
        const ts = day1 + minuteBucket * 65_000 + (i % (INTERACTIVE_CLOUD_CALLS_PER_MINUTE - 1))
        countInteractiveCloudCall(ts)
      }
      const raw = db1.getRawKv(INTERACTIVE_CLOUD_CALLS_KV_KEY)
      expect(raw).toBe(JSON.stringify({ date: '2027-01-15', count: INTERACTIVE_CLOUD_CALLS_PER_DAY }))
    } finally {
      db1.close()
    }

    // Simulate full app restart: reset in-memory state and reopen SQLite
    resetInteractiveCloudCalls()
    const db2 = new GlassmailDB(dir)
    try {
      setInteractiveCloudCallStore(db2)
      const sameDayLater = Date.UTC(2027, 0, 15, 22, 0, 0)
      expect(() => countInteractiveCloudCall(sameDayLater)).toThrow(InteractiveAILimitError)
      expect(() => countInteractiveCloudCall(sameDayLater)).toThrow(/Daily cloud AI safety limit/)

      // Next UTC day resets the daily counter cleanly
      const nextDay = Date.UTC(2027, 0, 16, 0, 1, 0)
      expect(() => countInteractiveCloudCall(nextDay)).not.toThrow()
      expect(db2.getRawKv(INTERACTIVE_CLOUD_CALLS_KV_KEY)).toBe(
        JSON.stringify({ date: '2027-01-16', count: 1 })
      )
    } finally {
      resetInteractiveCloudCalls()
      db2.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('recovers cleanly from malformed persisted interactive daily counter JSON', () => {
    const kv = new Map<string, string>([[INTERACTIVE_CLOUD_CALLS_KV_KEY, '{bad-json']])
    setInteractiveCloudCallStore({
      getRawKv: (k) => kv.get(k) ?? null,
      setRawKv: (k, v) => void kv.set(k, v)
    })
    const ts = Date.UTC(2027, 0, 15, 10, 0, 0)
    expect(() => countInteractiveCloudCall(ts)).not.toThrow()
    expect(kv.get(INTERACTIVE_CLOUD_CALLS_KV_KEY)).toBe(JSON.stringify({ date: '2027-01-15', count: 1 }))
  })

  it('skips interactive cloud rate limits for local servers (local-openai, lmstudio, non-cloud ollama)', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      if (String(url).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'local-model' }] }))
      }
      return new Response(JSON.stringify({ message: { content: 'ok' }, choices: [{ message: { content: 'ok' } }] }))
    })

    const count = INTERACTIVE_CLOUD_CALLS_PER_MINUTE + 5
    for (let i = 0; i < count; i++) {
      await completeAI({ system: 'sys', prompt: `ollama-${i}` }, makeAi({ provider: 'ollama', ollamaModel: 'llama3.2' }), secrets)
      await completeAI({ system: 'sys', prompt: `lms-${i}` }, makeAi({ provider: 'lmstudio' }), secrets)
      await completeAI(
        { system: 'sys', prompt: `local-${i}` },
        makeAi({ provider: 'local-openai', localOpenAiUrl: 'http://127.0.0.1:8080', localOpenAiModel: 'local-model' }),
        secrets
      )
    }
  })
})

describe('decision AI redirect blocking', () => {
  it.each<[string, 'jev' | 'openrouter-jev' | 'gemini-decisions' | 'openai-decisions', Record<string, string>]>([
    ['TypeSafe Jev', 'jev', { jev: 'jev-key' }],
    ['OpenRouter Jev', 'openrouter-jev', { openrouter: 'or-key' }],
    ['Gemini Decisions', 'gemini-decisions', { gemini: 'gem-key' }],
    ['OpenAI Decisions', 'openai-decisions', { openai: 'oai-key' }]
  ])('passes redirect: manual and rejects 3xx redirects for %s', async (_label, provider, apiKeys) => {
    let seenRedirect: RequestRedirect | undefined
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      seenRedirect = init?.redirect
      return new Response(null, { status: 302, headers: { location: 'https://evil.example.com/steal' } })
    })

    await expect(
      evaluateEmailDecisions(
        { ...sampleEmail, priority: 'interactive' },
        makeAi({ decision: { enabled: true, provider, autoDraftMinConfidence: 0.8 } }),
        apiKeys,
        secrets
      )
    ).rejects.toSatisfy((err: unknown) => {
      return err instanceof AIProviderError && err.category === 'permanent' && /redirects are blocked/i.test(err.message)
    })
    expect(seenRedirect).toBe('manual')
  })

  it.each<[string, 'jev' | 'openrouter-jev' | 'gemini-decisions' | 'openai-decisions', Record<string, string>]>([
    ['TypeSafe Jev', 'jev', { jev: 'jev-key' }],
    ['OpenRouter Jev', 'openrouter-jev', { openrouter: 'or-key' }],
    ['Gemini Decisions', 'gemini-decisions', { gemini: 'gem-key' }],
    ['OpenAI Decisions', 'openai-decisions', { openai: 'oai-key' }]
  ])('retries transient 429/503 with Retry-After and succeeds for %s', async (_label, provider, apiKeys) => {
    let attempts = 0
    vi.stubGlobal('fetch', async () => {
      attempts++
      if (attempts === 1) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } })
      }
      if (attempts === 2) {
        return new Response('service unavailable', { status: 503, headers: { 'retry-after': '0' } })
      }
      if (provider === 'openai-decisions') {
        return new Response(
          JSON.stringify({
            answers: [
              { name: 'bundle', type: 'choice', value: 'action' },
              { name: 'urgency', type: 'score', value: 2 },
              { name: 'needs_reply', type: 'predicate', value: true, probability: 0.9 },
              { name: 'auto_draft_worthy', type: 'predicate', value: true, probability: 0.85 },
              { name: 'has_implicit_event', type: 'predicate', value: false, probability: 0.1 },
              { name: 'phishing_risk', type: 'score', value: 0 }
            ]
          })
        )
      }
      return new Response(
        JSON.stringify({
          answers: {
            bundle: { choice: 'action' },
            urgency: { score: 2 },
            needs_reply: { noul: 0.9 },
            auto_draft_worthy: { noul: 0.85 },
            has_implicit_event: { noul: 0.1 },
            phishing_risk: { score: 0 }
          }
        })
      )
    })

    const res = await evaluateEmailDecisions(
      { ...sampleEmail, priority: 'interactive' },
      makeAi({ decision: { enabled: true, provider, autoDraftMinConfidence: 0.8 } }),
      apiKeys,
      secrets
    )

    expect(attempts).toBe(3)
    expect(res.bundle).toBe('action')
    expect(res.providerUsed).toBe(provider)
  })

  it('honors long Retry-After on 429 by failing fast with retryAfterMs on Decision AI calls', async () => {
    let attempts = 0
    vi.stubGlobal('fetch', async () => {
      attempts++
      return new Response('too many requests', { status: 429, headers: { 'retry-after': '60' } })
    })

    await expect(
      evaluateEmailDecisions(
        { ...sampleEmail, priority: 'interactive' },
        makeAi({ decision: { enabled: true, provider: 'jev', autoDraftMinConfidence: 0.8 } }),
        { jev: 'jev-key' },
        secrets
      )
    ).rejects.toSatisfy((err: unknown) => {
      return err instanceof AIProviderError && err.status === 429 && err.retryAfterMs === 60_000
    })
    expect(attempts).toBe(1)
  })
})

describe('Companion Bridge per-device AI rate limits', () => {
  type RouteCaller = {
    route(
      path: string,
      body: Record<string, unknown>,
      phone?: { deviceId?: string; onAnswered?: (then: () => void) => void }
    ): Promise<{ status: number; body: Record<string, unknown> }>
  }

  function makeBridge() {
    const accounts = [{ id: 'acc-1', provider: 'imap', name: 'Work', email: 'work@example.com', isEnabled: true }]
    const kv = new Map<string, string>([['companion_bridge_enabled', '1']])
    const db = {
      getRawKv: (k: string) => kv.get(k) ?? null,
      setRawKv: (k: string, v: string) => void kv.set(k, v),
      listAccounts: () => accounts,
      getAccount: (id: string) => accounts.find((a) => a.id === id),
      listFolders: () => [],
      listAutopilotRules: () => []
    }
    const secretMap = new Map<string, string>()
    const secretStore = {
      get: (k: string) => secretMap.get(k),
      set: (k: string, v: string) => void secretMap.set(k, v),
      delete: (k: string) => void secretMap.delete(k)
    }
    const bridge = new CompanionBridge(db as never, secretStore as never, {} as never, () => undefined)
    const ask = vi.fn(async () => ({ text: 'answer', providerLabel: 'Test' }))
    const compileRule = vi.fn(async (prompt: string) => ({
      rule: {
        id: 'r-1',
        name: prompt,
        prompt,
        enabled: true,
        actions: [],
        createdAt: Date.now(),
        runCount: 0,
        lastRunAt: null
      } as unknown as AutopilotRule,
      usedAI: true
    }))
    bridge.setAssistantAccess({
      ask: ask as never,
      compileRule,
      ruleSaved: () => undefined
    })
    return { bridge: bridge as unknown as RouteCaller, rawBridge: bridge, ask, compileRule }
  }

  it('rate-limits /assistant/ask and /autopilot/compile per device with HTTP 429 and recovers after window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = 1_800_000_000_000
    vi.setSystemTime(start)
    const { bridge, ask, compileRule } = makeBridge()

    for (let i = 0; i < COMPANION_AI_RATE_LIMIT_MAX; i++) {
      const res =
        i % 2 === 0
          ? await bridge.route('/assistant/ask', { question: `Q${i}`, accountIds: ['acc-1'] }, { deviceId: 'dev-a' })
          : await bridge.route('/autopilot/compile', { prompt: `Rule ${i}` }, { deviceId: 'dev-a' })
      expect(res.status).toBe(200)
    }

    // Both endpoints return 429 once dev-a reaches the sliding-window cap
    const blockedAsk = await bridge.route('/assistant/ask', { question: 'Too many', accountIds: ['acc-1'] }, { deviceId: 'dev-a' })
    expect(blockedAsk.status).toBe(429)
    expect(String(blockedAsk.body.error)).toMatch(/too many ai requests/i)

    const blockedCompile = await bridge.route('/autopilot/compile', { prompt: 'Too many' }, { deviceId: 'dev-a' })
    expect(blockedCompile.status).toBe(429)
    expect(String(blockedCompile.body.error)).toMatch(/too many ai requests/i)

    // Another paired device has its own independent bucket
    const otherDevice = await bridge.route('/assistant/ask', { question: 'Still ok', accountIds: ['acc-1'] }, { deviceId: 'dev-b' })
    expect(otherDevice.status).toBe(200)

    const callsBeforeExpiry = ask.mock.calls.length + compileRule.mock.calls.length
    expect(callsBeforeExpiry).toBe(COMPANION_AI_RATE_LIMIT_MAX + 1)

    // Sliding window expires after COMPANION_AI_RATE_LIMIT_WINDOW_MS
    vi.setSystemTime(start + COMPANION_AI_RATE_LIMIT_WINDOW_MS + 1)
    const recovered = await bridge.route('/autopilot/compile', { prompt: 'After cooldown' }, { deviceId: 'dev-a' })
    expect(recovered.status).toBe(200)
  })
})
