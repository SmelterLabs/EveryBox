import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AISettings, LocalAIStatus } from '../src/shared/types'

vi.mock('electron', () => ({
  BrowserWindow: class {},
  Notification: { isSupported: () => false }
}))

import { GlassmailDB } from '../src/main/db/database'
import {
  AIPreemptedError,
  AIProviderError,
  completeAI,
  completeFastAI,
  getSharedClaudeCliWorkdir,
  invalidateLocalOpenAiProbeCache,
  isChatCapableLocalModel,
  resetFastModelFallbackCache,
  selectFirstRunningLocalAI
} from '../src/main/ai/provider'
import { TriageWorker } from '../src/main/ai/triage-worker'
import { summarizeThread } from '../src/main/ai/summarizer'

function makeAiSettings(overrides: Partial<AISettings> = {}): AISettings {
  return {
    provider: 'ollama',
    ollamaUrl: 'http://127.0.0.1:11434',
    ollamaModel: 'llama3.2:latest',
    lmStudioUrl: 'http://127.0.0.1:1234',
    lmStudioModel: 'qwen2.5-7b',
    localOpenAiUrl: 'http://127.0.0.1:8080',
    localOpenAiModel: 'gemma-3',
    anthropicModel: 'claude-sonnet-4-5',
    geminiModel: 'gemini-2.5-flash',
    openaiModel: 'gpt-4.1-mini',
    grokModel: 'grok-3',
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

function emptyLocalStatus(overrides: Partial<LocalAIStatus> = {}): LocalAIStatus {
  return {
    gpuName: null,
    localServerRunning: false,
    localServerName: null,
    localServerUrlUsed: '',
    localServerModels: [],
    ollamaInstalled: false,
    ollamaRunning: false,
    ollamaUrlUsed: 'http://127.0.0.1:11434',
    ollamaModels: [],
    lmStudioInstalled: false,
    lmStudioRunning: false,
    lmStudioUrlUsed: 'http://127.0.0.1:1234',
    lmStudioModels: [],
    claudeCliAvailable: false,
    claudeCliTierVersions: { sonnet: null, haiku: null, opus: null },
    codexCliAvailable: false,
    codexCliModels: [],
    antigravityCliAvailable: false,
    antigravityCliModels: [],
    apiKeysConfigured: { anthropic: false, gemini: false, openai: false, grok: false },
    cloudModels: { anthropic: [], gemini: [], openai: [], grok: [] },
    ...overrides
  }
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  })
}

function streamResponse(chunks: string[], contentType = 'text/event-stream'): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': contentType }
  })
}

describe('Local AI preemption on interactive user requests', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('aborts an active background local AI call immediately when an interactive request arrives', async () => {
    let bgAborted = false
    let callIndex = 0
    const fetchMock = vi.fn<typeof fetch>((_url, init) => {
      const idx = ++callIndex
      if (idx === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            bgAborted = true
            reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError'))
          })
        })
      }
      return Promise.resolve(jsonResponse({ message: { content: 'Interactive summary ready' } }))
    })
    globalThis.fetch = fetchMock

    const settings = makeAiSettings({ provider: 'ollama', ollamaModel: 'llama3.2:latest' })
    const secrets = makeSecrets({})

    const bgPromise = completeAI({ system: 'Triage', prompt: 'Background work', priority: 'background' }, settings, secrets)
    // Allow background task to start its fetch
    await Promise.resolve()

    const interactivePromise = completeAI(
      { system: 'Summarize', prompt: 'User clicked summarize', priority: 'interactive' },
      settings,
      secrets
    )

    await expect(bgPromise).rejects.toBeInstanceOf(AIPreemptedError)
    const interactiveRes = await interactivePromise
    expect(bgAborted).toBe(true)
    expect(interactiveRes.text).toBe('Interactive summary ready')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('TriageWorker requeues preempted threads without burning retry attempts and completes them afterward', async () => {
    vi.useFakeTimers()
    const dir = mkdtempSync(join(tmpdir(), 'everybox-triage-preempt-'))
    const db = new GlassmailDB(dir)
    try {
      db.upsertAccount({
        id: 'acc-1',
        provider: 'imap',
        name: 'Work',
        email: 'user@example.com',
        color: '#4f46e5',
        signatureHtml: '',
        isEnabled: true
      })
      db.upsertMessageAndThread(
        {
          id: 'm1',
          accountId: 'acc-1',
          remoteId: 'rm1',
          threadId: 'thread-preempt-1',
          folderRole: 'inbox',
          folderName: 'INBOX',
          from: { name: 'Alex', email: 'alex@example.com' },
          to: [{ name: 'User', email: 'user@example.com' }],
          cc: [],
          subject: 'Budget approval',
          snippet: 'Can you approve the Q3 budget?',
          bodyText: 'Can you approve the Q3 budget?',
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
        'thread-preempt-1'
      )
      const settings = db.getSettings()
      db.saveSettings({
        ...settings,
        ai: makeAiSettings({ provider: 'ollama', ollamaModel: 'llama3.2:latest' })
      })

      const decisionJson = JSON.stringify({
        bundle: 'action',
        urgency: 2,
        needsReply: true,
        replyConfidence: 0.9,
        autoDraftWorthy: true,
        aiReason: 'Asks for budget approval.',
        hasImplicitEvent: false,
        phishingRisk: 0,
        matchedRuleIds: []
      })

      let callNum = 0
      globalThis.fetch = vi.fn<typeof fetch>((_url, init) => {
        const n = ++callNum
        if (n === 1) {
          // First background triage call hangs until preempted
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError'))
            })
          })
        }
        if (n === 2) {
          // Interactive call completes immediately
          return Promise.resolve(jsonResponse({ message: { content: 'Interactive draft' } }))
        }
        // Requeued background triage call succeeds
        return Promise.resolve(jsonResponse({ message: { content: decisionJson } }))
      })

      const onUpdated = vi.fn()
      const secrets = makeSecrets({}) as unknown as ConstructorParameters<typeof TriageWorker>[1]
      const worker = new TriageWorker(db, secrets, onUpdated, {
        debounceMs: 50,
        maxRetryAttempts: 0 // Even with 0 retries allowed, preemption must NOT drop the thread!
      })

      worker.enqueueThreads(['thread-preempt-1'])
      await vi.advanceTimersByTimeAsync(60)
      expect(callNum).toBe(1)

      // Fire an interactive request while TriageWorker is in-flight
      const interactiveRes = await completeAI(
        { system: 'Draft', prompt: 'Write reply', priority: 'interactive' },
        db.getSettings().ai,
        makeSecrets({})
      )
      expect(interactiveRes.text).toBe('Interactive draft')

      // Advance past debounce so TriageWorker runs the requeued thread
      await vi.advanceTimersByTimeAsync(120)
      const meta = db.getThreadAiMeta('thread-preempt-1')
      expect(meta).not.toBeNull()
      expect(meta?.bundle).toBe('action')
      expect(onUpdated).toHaveBeenCalledTimes(1)
      worker.stop()
    } finally {
      vi.useRealTimers()
      ;(db as unknown as { db: { close(): void } }).db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Streaming token support', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('streams NDJSON tokens from Ollama and strips <think> blocks cleanly', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      streamResponse(
        [
          `${JSON.stringify({ message: { content: '<thi' }, done: false })}\n`,
          `${JSON.stringify({ message: { content: 'nk>secret reasoning</think>Hello' }, done: false })}\n`,
          `${JSON.stringify({ message: { content: ' world!' }, done: true })}\n`
        ],
        'application/x-ndjson'
      )
    )
    globalThis.fetch = fetchMock

    const deltas: string[] = []
    const res = await completeAI(
      {
        system: 'Assist',
        prompt: 'Say hello',
        priority: 'interactive',
        onToken: (delta) => deltas.push(delta)
      },
      makeAiSettings({ provider: 'ollama', ollamaModel: 'qwen3:8b' }),
      makeSecrets({})
    )

    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    expect(body.stream).toBe(true)
    expect(res.text).toBe('Hello world!')
    expect(deltas.join('')).toBe('Hello world!')
    expect(deltas.join('')).not.toContain('secret reasoning')
  })

  it('streams SSE tokens from OpenAI-compatible endpoints (LM Studio / OpenAI)', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      streamResponse([
        'data: {"choices":[{"delta":{"content":"Draft "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"ready."}}]}\n\n',
        'data: [DONE]\n\n'
      ])
    )
    globalThis.fetch = fetchMock

    const tokens: string[] = []
    const res = await completeAI(
      {
        system: 'Draft',
        prompt: 'Write a short reply',
        priority: 'interactive',
        onToken: (delta) => tokens.push(delta)
      },
      makeAiSettings({ provider: 'lmstudio', lmStudioModel: 'qwen2.5-7b' }),
      makeSecrets({})
    )

    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    expect(body.stream).toBe(true)
    expect(res.text).toBe('Draft ready.')
    expect(tokens).toEqual(['Draft ', 'ready.'])
  })
})

describe('Smart model discovery, fast-tier fallback, LM Studio response_format & summarizer errors', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    resetFastModelFallbackCache()
    invalidateLocalOpenAiProbeCache()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    resetFastModelFallbackCache()
    vi.restoreAllMocks()
  })

  it('filters out embedding and reranker models in selectFirstRunningLocalAI', () => {
    expect(isChatCapableLocalModel('nomic-embed-text:latest')).toBe(false)
    expect(isChatCapableLocalModel('mxbai-embed-large:latest')).toBe(false)
    expect(isChatCapableLocalModel('bge-m3:latest')).toBe(false)
    expect(isChatCapableLocalModel('BAAI/bge-reranker-v2-m3')).toBe(false)
    expect(isChatCapableLocalModel('jina-reranker-v2-base')).toBe(false)
    expect(isChatCapableLocalModel('text-embedding-3-small')).toBe(false)
    expect(isChatCapableLocalModel('llama3.2:latest')).toBe(true)
    expect(isChatCapableLocalModel('qwen2.5:14b-instruct')).toBe(true)

    const picked = selectFirstRunningLocalAI(
      emptyLocalStatus({
        ollamaRunning: true,
        ollamaModels: [
          { id: 'nomic-embed-text:latest' },
          { id: 'bge-reranker-v2-m3' },
          { id: 'qwen2.5:7b' }
        ]
      }),
      makeAiSettings({ provider: 'unconfigured' })
    )
    expect(picked?.ai.provider).toBe('ollama')
    expect(picked?.ai.ollamaModel).toBe('qwen2.5:7b')

    // If Ollama only has embedding models, fall through to LM Studio's chat model
    const fallbackToLmStudio = selectFirstRunningLocalAI(
      emptyLocalStatus({
        ollamaRunning: true,
        ollamaModels: [{ id: 'nomic-embed-text:latest' }, { id: 'mxbai-embed-large' }],
        lmStudioRunning: true,
        lmStudioModels: [{ id: 'bge-large-en-v1.5' }, { id: 'gemma-3-12b' }]
      }),
      makeAiSettings({ provider: 'unconfigured' })
    )
    expect(fallbackToLmStudio?.ai.provider).toBe('lmstudio')
    expect(fallbackToLmStudio?.ai.lmStudioModel).toBe('gemma-3-12b')

    // If every running provider only has embedding models, return null
    const none = selectFirstRunningLocalAI(
      emptyLocalStatus({
        ollamaRunning: true,
        ollamaModels: [{ id: 'nomic-embed-text:latest' }]
      }),
      makeAiSettings({ provider: 'unconfigured' })
    )
    expect(none).toBeNull()
  })

  it('falls back to user primary cloud model when hardcoded fast-tier model is rejected on their API key', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      // First call tries hardcoded fast-tier gpt-5-nano and gets 404 model_not_found
      .mockResolvedValueOnce(new Response('{"error":{"message":"The model `gpt-5-nano` does not exist"}}', { status: 404 }))
      // Fallback call uses the user's configured primary model gpt-4.1-mini
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'OK' } }] }))
      // Subsequent call skips the rejected fast model directly
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'OK2' } }] }))
    globalThis.fetch = fetchMock

    const settings = makeAiSettings({ provider: 'openai', openaiModel: 'gpt-4.1-mini' })
    const secrets = makeSecrets({ 'ai_key:openai': 'sk-test' })

    const res1 = await completeFastAI({ system: 'Sys', prompt: 'Hi' }, settings, secrets)
    expect(res1.text).toBe('OK')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).model).toBe('gpt-5-nano')
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).model).toBe('gpt-4.1-mini')

    const res2 = await completeFastAI({ system: 'Sys', prompt: 'Hi again' }, settings, secrets)
    expect(res2.text).toBe('OK2')
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body)).model).toBe('gpt-4.1-mini')
  })

  it('passes response_format for LM Studio when jsonMode is requested and falls back cleanly if rejected', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('response_format json_object not supported', { status: 400 }))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '{"gist":"Done."}' } }] }))
    globalThis.fetch = fetchMock

    const res = await completeAI(
      { system: 'Sys', prompt: 'Summarize', jsonMode: true, priority: 'interactive' },
      makeAiSettings({ provider: 'lmstudio', lmStudioModel: 'local-llm' }),
      makeSecrets({})
    )

    expect(res.text).toBe('{"gist":"Done."}')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const firstBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body))
    expect(firstBody.response_format).toEqual({ type: 'json_object' })
    expect(secondBody.response_format).toBeUndefined()
  })

  it('summarizer falls back to prose on non-JSON output and returns structured { ok: false, error, retryable } on failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'everybox-summarizer-test-'))
    const db = new GlassmailDB(dir)
    try {
      db.upsertAccount({
        id: 'acc-1',
        provider: 'imap',
        name: 'Work',
        email: 'user@example.com',
        color: '#4f46e5',
        signatureHtml: '',
        isEnabled: true
      })
      db.upsertMessageAndThread(
        {
          id: 'm1',
          accountId: 'acc-1',
          remoteId: 'rm1',
          threadId: 'thread-sum-1',
          folderRole: 'inbox',
          folderName: 'INBOX',
          from: { name: 'Jordan', email: 'jordan@example.com' },
          to: [{ name: 'User', email: 'user@example.com' }],
          cc: [],
          subject: 'Release notes',
          snippet: 'Shipping Friday at 3pm.',
          bodyText: 'Shipping Friday at 3pm. Please review the changelog.',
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
        'thread-sum-1'
      )
      const settings = db.getSettings()
      db.saveSettings({
        ...settings,
        ai: makeAiSettings({ provider: 'lmstudio', lmStudioModel: 'local-llm' })
      })

      const secrets = makeSecrets({}) as unknown as Parameters<typeof summarizeThread>[2]

      // 1. Prose fallback when model ignores JSON formatting
      globalThis.fetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          jsonResponse({
            choices: [{ message: { content: 'The release ships Friday at 3pm and needs a changelog review.' } }]
          })
        )
      const proseSummary = await summarizeThread('thread-sum-1', db, secrets, { forceRefresh: true })
      expect(proseSummary.ok).toBe(true)
      expect(proseSummary.gist).toBe('The release ships Friday at 3pm and needs a changelog review.')
      expect(proseSummary.error).toBeUndefined()

      // 2. Structured error on permanent failure (never disguised as normal gist text)
      globalThis.fetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('invalid request', { status: 401 }))
      const permErr = await summarizeThread('thread-sum-1', db, secrets, { forceRefresh: true })
      expect(permErr.ok).toBe(false)
      expect(permErr.retryable).toBe(false)
      expect(permErr.gist).toBe('')
      expect(permErr.error).toContain('401')

      // 3. Structured error on transient failure sets retryable: true
      globalThis.fetch = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response('rate limited', { status: 429, headers: { 'retry-after': '60' } }))
      const transientErr = await summarizeThread('thread-sum-1', db, secrets, { forceRefresh: true })
      expect(transientErr.ok).toBe(false)
      expect(transientErr.retryable).toBe(true)
      expect(transientErr.gist).toBe('')
      expect(transientErr.error).toContain('429')
    } finally {
      ;(db as unknown as { db: { close(): void } }).db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Local AI redirect safety and Claude CLI workdir reuse', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    invalidateLocalOpenAiProbeCache()
    vi.restoreAllMocks()
  })

  it('enforces redirect: manual on all local AI fetch calls and rejects 307/308 redirects', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { Location: 'https://evil.example.com/steal' } }))
    globalThis.fetch = fetchMock

    await expect(
      completeAI(
        { system: 'Sys', prompt: 'Sensitive email body', priority: 'interactive' },
        makeAiSettings({ provider: 'ollama', ollamaModel: 'llama3.2:latest' }),
        makeSecrets({})
      )
    ).rejects.toMatchObject({
      name: 'AIProviderError',
      category: 'permanent',
      status: 307
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][1]?.redirect).toBe('manual')
  })

  it('reuses a single isolated workdir across Claude CLI invocations', () => {
    const first = getSharedClaudeCliWorkdir()
    const second = getSharedClaudeCliWorkdir()
    expect(first.dir).toBe(second.dir)
    expect(first.emptyMcpConfig).toBe(second.emptyMcpConfig)
    expect(existsSync(first.dir)).toBe(true)
    expect(existsSync(first.emptyMcpConfig)).toBe(true)
    expect(JSON.parse(readFileSync(first.emptyMcpConfig, 'utf8'))).toEqual({ mcpServers: {} })
  })
})
