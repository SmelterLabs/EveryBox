import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AISettings } from '../src/shared/types'
import { completeAI, completeFastAI } from '../src/main/ai/provider'
import { GlassmailDB } from '../src/main/db/database'
import { AI_PROVIDER_DEFAULTS, rewriteDraftAi } from '../apps/mobile/src/ai/mobileAi'
import { buildAnthropicRequest } from '../packages/shared/src/anthropic'

const mobilePostMock = vi.hoisted(() =>
  vi.fn<
    (
      url: string,
      json: string,
      headers: Record<string, string>,
      connectTimeoutMs: number,
      timeoutMs: number,
      maxBytes: number,
      id?: string
    ) => Promise<{ connected: boolean; status: number; body: string }>
  >()
)

vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({
  getSecret: async () => 'test-key',
  setSecret: async () => undefined,
  deleteSecret: async () => undefined,
  postJsonWithHeaders: (...args: Parameters<typeof mobilePostMock>) => mobilePostMock(...args)
}))

vi.mock('expo-crypto', () => ({ getRandomBytes: (n: number) => new Uint8Array(n) }))

const secrets = { get: () => 'test-key' }
const ask = { system: 'Sys', prompt: 'Hello', maxTokens: 20 }
const realFetch = globalThis.fetch
const fetchMock = vi.fn<typeof fetch>()

function settings(anthropicModel = 'claude-sonnet-5-6'): AISettings {
  return { provider: 'anthropic', anthropicModel, responseLanguage: 'auto' } as AISettings
}

function reply(content: unknown[], stop_reason = 'end_turn'): Response {
  return new Response(JSON.stringify({ content, stop_reason }), { headers: { 'Content-Type': 'application/json' } })
}

function stream(events: unknown[]): Response {
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' }
  })
}

const thinking = { type: 'thinking', thinking: '', signature: 'sig' }
const textDelta = (text: string) => ({ type: 'content_block_delta', delta: { type: 'text_delta', text } })
const sentBody = () => JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
const mobileSentBody = () => JSON.parse(String(mobilePostMock.mock.calls[0][1]))

beforeEach(() => {
  fetchMock.mockReset()
  mobilePostMock.mockReset()
  globalThis.fetch = fetchMock
})
afterEach(() => {
  globalThis.fetch = realFetch
})

describe('Claude API requests', () => {
  function build(model: string) {
    const { headers, body } = buildAnthropicRequest({ apiKey: 'k', model, answerTokens: 20, system: 's', content: 'c' })
    return { headers, body: JSON.parse(body) }
  }

  it('gives a model that thinks by default room to think, at low effort', () => {
    for (const model of ['claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-opus-5-6', 'claude-sonnet-5']) {
      const { body } = build(model)
      expect(body.max_tokens).toBeGreaterThan(4096)
      expect(body.output_config).toEqual({ effort: 'low' })
    }
  })

  it('leaves the request as it was for older models, which reject an effort level', () => {
    for (const model of ['claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-sonnet-4-6', 'claude-3-5-haiku-20241022']) {
      const { headers, body } = build(model)
      expect(body).toEqual({ model, max_tokens: 20, system: 's', messages: [{ role: 'user', content: 'c' }] })
      expect(headers).not.toHaveProperty('anthropic-beta')
    }
  })

  it('asks for a fallback model only where Anthropic offers one', () => {
    expect(build('claude-sonnet-5-6').body.fallbacks).toBe('default')
    expect(build('claude-sonnet-5-6').headers['anthropic-beta']).toBe('server-side-fallback-2026-07-01')
    expect(build('claude-haiku-5-5').body).not.toHaveProperty('fallbacks')
    expect(build('claude-haiku-5-5').headers).not.toHaveProperty('anthropic-beta')
  })
})

describe('Claude API answers on desktop', () => {
  it('reads the answer that follows a thinking block', async () => {
    fetchMock.mockResolvedValueOnce(reply([thinking, { type: 'text', text: 'YES' }]))
    const res = await completeAI(ask, settings(), secrets)
    expect(res).toMatchObject({ text: 'YES', providerLabel: 'Claude (claude-sonnet-5-6)' })
  })

  it('streams only the answer', async () => {
    fetchMock.mockResolvedValueOnce(
      stream([
        { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } },
        textDelta('Hi '),
        textDelta('there'),
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } }
      ])
    )
    const seen: string[] = []
    const res = await completeAI({ ...ask, onToken: (delta) => seen.push(delta) }, settings(), secrets)
    expect(res.text).toBe('Hi there')
    expect(seen.join('')).toBe('Hi there')
  })

  it('fails instead of returning an empty answer when thinking used all the room', async () => {
    fetchMock.mockResolvedValueOnce(reply([thinking], 'max_tokens'))
    await expect(completeAI(ask, settings(), secrets)).rejects.toMatchObject({ category: 'transient' })
  })

  it('reports a declined request, also when it was cut off mid-stream', async () => {
    fetchMock.mockResolvedValueOnce(reply([], 'refusal'))
    await expect(completeAI(ask, settings(), secrets)).rejects.toMatchObject({ category: 'permanent' })
    fetchMock.mockResolvedValueOnce(
      stream([textDelta('Partial'), { type: 'message_delta', delta: { stop_reason: 'refusal' } }])
    )
    await expect(completeAI({ ...ask, onToken: () => {} }, settings(), secrets)).rejects.toMatchObject({
      category: 'permanent'
    })
  })

  it('uses the fast model for quick background work', async () => {
    fetchMock.mockResolvedValueOnce(reply([{ type: 'text', text: '{}' }]))
    await completeFastAI(ask, settings(), secrets)
    expect(sentBody().model).toBe('claude-haiku-5-5')
  })
})

describe('Claude API on mobile', () => {
  const config = { provider: 'anthropic' as const, model: '', endpointUrl: '' }

  it('defaults to the fast model and reads past thinking', async () => {
    expect(AI_PROVIDER_DEFAULTS.anthropic.defaultModel).toBe('claude-haiku-5-5')
    mobilePostMock.mockResolvedValueOnce({
      connected: true,
      status: 200,
      body: JSON.stringify({ content: [thinking, { type: 'text', text: ' Better draft ' }], stop_reason: 'end_turn' })
    })
    expect(await rewriteDraftAi(config, 'draft', 'polish')).toBe('Better draft')
    expect(mobileSentBody().model).toBe('claude-haiku-5-5')
  })

  it('never sends a switched-off model and never returns an empty rewrite', async () => {
    mobilePostMock.mockResolvedValueOnce({
      connected: true,
      status: 200,
      body: JSON.stringify({ content: [thinking], stop_reason: 'max_tokens' })
    })
    await expect(rewriteDraftAi({ ...config, model: 'claude-sonnet-4-5' }, 'draft', 'polish')).rejects.toThrow(/room/)
    expect(mobileSentBody().model).toBe('claude-sonnet-5-6')
  })
})

describe('Saved Claude model', () => {
  let dir: string
  let db: GlassmailDB
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'everybox-claude-model-'))
    db = new GlassmailDB(dir)
  })
  afterEach(() => {
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function savedAs(model: string): string {
    const current = db.getSettings()
    db.saveSettings({ ...current, ai: { ...current.ai, anthropicModel: model } })
    return db.getSettings().ai.anthropicModel
  }

  it('moves a switched-off model to its replacement and keeps any other choice', () => {
    expect(db.getSettings().ai.anthropicModel).toBe('claude-sonnet-5-6')
    expect(savedAs('claude-sonnet-4-5')).toBe('claude-sonnet-5-6')
    expect(savedAs('claude-sonnet-4-5-20250929')).toBe('claude-sonnet-5-6')
    expect(savedAs('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5-20251001')
    expect(savedAs('claude-opus-5-6')).toBe('claude-opus-5-6')
  })
})
