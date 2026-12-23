import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AISettings, LocalAIStatus } from '../src/shared/types'

// Detection looks for installed tools; none are found here and no process is started.
vi.mock('child_process', () => ({
  execFile: (_cmd: string, _args: string[], _opts: unknown, cb: (err: unknown, out: { stdout: string }) => void) =>
    cb(null, { stdout: '' }),
  spawn: () => {
    throw new Error('no process may be started in this test')
  }
}))

import {
  BACKGROUND_CLOUD_CALLS_PER_DAY,
  completeAI,
  detectLocalAI,
  extractJsonBlock,
  invalidateLocalOpenAiProbeCache,
  resetBackgroundCloudCalls,
  selectFirstRunningLocalAI,
  setOllamaCloudRefusedHandler,
  stripThinkingTags
} from '../src/main/ai/provider'
import { evaluateEmailDecisions } from '../src/main/ai/decisions'
import { newCloudAiProviders } from '../src/main/security/ipc-input'

const ai = (over: Partial<AISettings> = {}): AISettings =>
  ({
    provider: 'ollama',
    ollamaUrl: 'http://localhost:11434',
    ollamaModel: '',
    lmStudioUrl: 'http://localhost:1234',
    lmStudioModel: 'm',
    anthropicModel: '',
    geminiModel: '',
    openaiModel: '',
    responseLanguage: 'auto',
    ...over
  }) as AISettings
const secrets = { get: (key: string) => (key === 'ai_key:openai' ? 'stored' : null) }
const ask = { system: 's', prompt: 'private mail text' }

let calls: { url: string; body: string }[]
let tags: Record<string, unknown>[]
let answer: string
beforeEach(() => {
  calls = []
  tags = []
  answer = 'ok'
  invalidateLocalOpenAiProbeCache()
  resetBackgroundCloudCalls()
  vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
    calls.push({ url: String(url), body: String(init?.body || '') })
    if (String(url).endsWith('/api/tags')) return new Response(JSON.stringify({ models: tags }))
    if (String(url).endsWith('/v1/models')) return new Response(JSON.stringify({ data: [{ id: 'm' }] }))
    return new Response(JSON.stringify({ message: { content: answer }, choices: [{ message: { content: answer } }] }))
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})
const mailSentTo = (): string[] => calls.filter((c) => c.body.includes('private mail text')).map((c) => c.url)

describe('Ollama models that run in the cloud', () => {
  it('are never picked by automatic setup', () => {
    const status = (ollamaModels: LocalAIStatus['ollamaModels']): LocalAIStatus =>
      ({ ollamaRunning: true, ollamaModels, lmStudioModels: [], localServerModels: [] }) as unknown as LocalAIStatus
    const picked = selectFirstRunningLocalAI(
      status([{ id: 'gpt-oss:120b-cloud' }, { id: 'glm-4.6:cloud' }, { id: 'renamed', isCloud: true }, { id: 'llama3.2:latest' }]),
      ai({ provider: 'unconfigured' })
    )
    expect(picked?.ai.ollamaModel).toBe('llama3.2:latest')
    expect(selectFirstRunningLocalAI(status([{ id: 'gpt-oss:120b-cloud' }]), ai({ provider: 'unconfigured' }))).toBeNull()
  })

  it('are marked by what Ollama reports, whatever their name, and listed after the local ones', async () => {
    tags = [
      { name: 'my-alias', remote_host: 'https://ollama.com:443', remote_model: 'gpt-oss:120b' },
      { name: 'llama3.2:latest', size: 10 }
    ]
    const status = await detectLocalAI(ai())
    expect(status.ollamaModels.map((m) => [m.id, Boolean(m.isCloud)])).toEqual([
      ['llama3.2:latest', false],
      ['my-alias', true]
    ])
    // Picking the alias in Settings asks the same question as any other cloud service
    expect(newCloudAiProviders(ai({ ollamaModel: 'llama3.2:latest' }), ai({ ollamaModel: 'my-alias' }))).toHaveLength(1)
  })

  it('are not used when no model is chosen', async () => {
    tags = [{ name: 'gpt-oss:120b-cloud' }, { name: 'llama3.2:latest' }]
    await completeAI(ask, ai(), secrets)
    expect(JSON.parse(calls.at(-1)!.body).model).toBe('llama3.2:latest')
    calls = []
    tags = [{ name: 'gpt-oss:120b-cloud' }]
    await expect(completeAI(ask, ai(), secrets)).rejects.toThrow()
    expect(mailSentTo()).toEqual([])
  })

  it('get no mail until the person has agreed to that model', async () => {
    const cloud = ai({ ollamaModel: 'gpt-oss:120b-cloud' })
    const refused = vi.fn()
    setOllamaCloudRefusedHandler(refused)
    await expect(completeAI(ask, cloud, secrets)).rejects.toThrow(/cloud/i)
    setOllamaCloudRefusedHandler(null)
    expect(refused).toHaveBeenCalled()
    expect(mailSentTo()).toEqual([])
    const res = await completeAI(ask, { ...cloud, ollamaCloudApproved: 'gpt-oss:120b-cloud' }, secrets)
    expect(mailSentTo()).toHaveLength(1)
    expect(res.providerLabel).toContain('Cloud')
    expect(res.providerLabel).not.toContain('Local')
  })

  it('are recognised from the answer when they go by another name', async () => {
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      calls.push({ url: String(url), body: String(init?.body || '') })
      return new Response(JSON.stringify({ message: { content: 'ok' }, remote_host: 'https://ollama.com:443' }))
    })
    await completeAI(ask, ai({ ollamaModel: 'renamed-once' }), secrets)
    await expect(completeAI(ask, ai({ ollamaModel: 'renamed-once' }), secrets)).rejects.toThrow(/cloud/i)
    expect(mailSentTo()).toHaveLength(1)
  })

  it('need the confirmation when chosen as main or background AI, until it was given', () => {
    const local = ai({ ollamaModel: 'llama3.2' })
    expect(newCloudAiProviders(local, { ...local, ollamaModel: 'gpt-oss:120b-cloud' })[0]).toContain('gpt-oss:120b-cloud')
    const openai = ai({ provider: 'openai', ollamaModel: 'gpt-oss:120b-cloud' })
    expect(newCloudAiProviders(openai, { ...openai, backgroundProvider: 'ollama' })).toHaveLength(1)
    expect(newCloudAiProviders(openai, openai)).toEqual([])
    // A page that claims the approval itself is still asked: only the saved settings count
    expect(
      newCloudAiProviders(local, { ...local, ollamaModel: 'gpt-oss:120b-cloud', ollamaCloudApproved: 'gpt-oss:120b-cloud' })
    ).toHaveLength(1)
    const approved = { ...local, ollamaModel: 'gpt-oss:120b-cloud', ollamaCloudApproved: 'gpt-oss:120b-cloud' }
    expect(newCloudAiProviders(approved, approved)).toEqual([])
  })
})

describe('local AI server addresses', () => {
  it.each([' ', 'http://', 'http:/localhost:1234', '\t\n'])('a blank or broken address (%j) stays on this computer', async (url) => {
    await completeAI(ask, ai({ provider: 'lmstudio', lmStudioUrl: url }), secrets)
    await completeAI(ask, ai({ ollamaUrl: url.replace('1234', '11434'), ollamaModel: 'x' }), secrets)
    expect(mailSentTo()).toEqual(['http://localhost:1234/v1/chat/completions', 'http://localhost:11434/api/chat'])
  })

  it('a broken local-server address gets no mail', async () => {
    await expect(completeAI(ask, ai({ provider: 'local-openai', localOpenAiUrl: 'http://' }), secrets)).rejects.toThrow()
    expect(calls).toEqual([])
  })

  it('OLLAMA_HOST is only used when it points at this computer', async () => {
    vi.stubEnv('OLLAMA_HOST', 'http://ollama.example.invalid:11434')
    await completeAI(ask, ai({ ollamaUrl: '', ollamaModel: 'x' }), secrets)
    vi.stubEnv('OLLAMA_HOST', '127.0.0.1:5000')
    await completeAI(ask, ai({ ollamaUrl: '', ollamaModel: 'x' }), secrets)
    expect(mailSentTo()).toEqual(['http://localhost:11434/api/chat', 'http://127.0.0.1:5000/api/chat'])
  })
})

describe('provider names', () => {
  it.each(['openai ', 'openai-x', 'OpenAI', 'x'])('an unknown name (%j) sends nothing', async (provider) => {
    await expect(completeAI(ask, ai({ provider: provider as AISettings['provider'] }), secrets)).rejects.toThrow()
    expect(calls).toEqual([])
  })

  it('an unknown background provider sends nothing when the main one fails', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(String(url))
      throw new Error('timed out')
    })
    await expect(
      completeAI({ ...ask, priority: 'background' }, ai({ ollamaModel: 'x', backgroundProvider: 'x' as never }), secrets)
    ).rejects.toThrow()
    expect(urls.every((u) => u.startsWith('http://localhost:11434/'))).toBe(true)
  })
})

describe('AI requests nobody asked for', () => {
  const background = { ...ask, priority: 'background' as const }
  const openai = ai({ provider: 'openai' })
  const mail = { subject: 's', fromName: '', fromEmail: 'a@example.com', dateMs: 0, snippet: 'private mail text' }

  it('stop at a daily number for a cloud service, while asked-for requests still run', async () => {
    for (let i = 0; i < BACKGROUND_CLOUD_CALLS_PER_DAY; i++) await completeAI(background, openai, secrets)
    calls = []
    await expect(completeAI(background, openai, secrets)).rejects.toMatchObject({ category: 'transient' })
    await expect(
      evaluateEmailDecisions(mail, { ...openai, decision: { enabled: true, provider: 'jev' } }, { jev: 'k' }, secrets)
    ).rejects.toMatchObject({ category: 'transient' })
    expect(calls).toEqual([])
    await completeAI(ask, openai, secrets)
    expect(calls).toHaveLength(1)
  })

  it('are not limited on this computer', async () => {
    for (let i = 0; i < BACKGROUND_CLOUD_CALLS_PER_DAY; i++) await completeAI(background, openai, secrets)
    await completeAI(background, ai({ ollamaModel: 'llama3.2' }), secrets)
    expect(mailSentTo().at(-1)).toBe('http://localhost:11434/api/chat')
  })
})

describe('reading an AI answer', () => {
  const quickly = <T>(run: () => T): T => {
    const started = performance.now()
    const result = run()
    expect(performance.now() - started).toBeLessThan(500)
    return result
  }

  it('takes time in line with its length, whatever it holds', () => {
    quickly(() => expect(extractJsonBlock('{'.repeat(150_000))).toBeNull())
    quickly(() => expect(extractJsonBlock('```' + ' '.repeat(150_000) + 'x')).toBeNull())
    quickly(() => expect(stripThinkingTags('<think>'.repeat(60_000))).toContain('<think>'))
  })

  it('still finds the JSON and drops the reasoning', () => {
    expect(extractJsonBlock('<think>a {b}</think>Here: {"x":{"y":1}} done')).toEqual({ x: { y: 1 } })
    expect(extractJsonBlock('Sure\n```json\n{"x":1}\n```\nbye')).toEqual({ x: 1 })
    expect(extractJsonBlock('no json')).toBeNull()
    expect(stripThinkingTags('a<THINK>1</think>b<think>2</think>c <think>open')).toBe('abc <think>open')
  })

  it('streams many reasoning blocks in one piece without stalling', async () => {
    const content = 'A' + '<think>x</think>'.repeat(40_000) + 'B'
    vi.stubGlobal('fetch', async () => new Response(`${JSON.stringify({ message: { content } })}\n`))
    const seen: string[] = []
    const started = performance.now()
    const res = await completeAI({ ...ask, onToken: (d) => seen.push(d) }, ai({ ollamaModel: 'x' }), secrets)
    expect(performance.now() - started).toBeLessThan(1500)
    expect(res.text).toBe('AB')
    expect(seen).toEqual(['A', 'B'])
  })

  it('holds back a reasoning tag split over two pieces', async () => {
    const lines = ['Hi <thi', 'nk>secret</th', 'ink> there'].map((content) => `${JSON.stringify({ message: { content } })}\n`)
    vi.stubGlobal('fetch', async () => new Response(lines.join('')))
    const seen: string[] = []
    const res = await completeAI({ ...ask, onToken: (d) => seen.push(d) }, ai({ ollamaModel: 'x' }), secrets)
    expect(seen).toEqual(['Hi ', ' there'])
    expect(res.text).toBe('Hi  there')
  })
})
