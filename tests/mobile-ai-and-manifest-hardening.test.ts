import { readFileSync } from 'fs'
import { createRequire } from 'module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const secretStore = vi.hoisted(() => new Map<string, string>())
const postJsonWithHeadersMock = vi.hoisted(() =>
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
  getSecret: async (key: string) => secretStore.get(key) ?? null,
  setSecret: async (key: string, value: string) => {
    secretStore.set(key, value)
  },
  deleteSecret: async (key: string) => {
    secretStore.delete(key)
  },
  postJsonWithHeaders: (...args: Parameters<typeof postJsonWithHeadersMock>) => postJsonWithHeadersMock(...args)
}))
vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n))
}))

import {
  AI_PROVIDER_DEFAULTS,
  MOBILE_AI_CLOUD_CALLS_KEY,
  MOBILE_AI_CLOUD_CALLS_PER_DAY,
  MOBILE_AI_CLOUD_CALLS_PER_MINUTE,
  MOBILE_AI_MAX_OUTPUT_TOKENS,
  resetMobileAiCloudCalls,
  rewriteDraftAi,
  setMobileAiCallStore,
  summarizeThreadAi,
  type MobileAiConfig
} from '../apps/mobile/src/ai/mobileAi'

const require = createRequire(import.meta.url)

const sampleThread = {
  subject: 'Project kickoff',
  accountName: 'Alex',
  accountEmail: 'alex@studio.example',
  messages: [
    {
      fromName: 'Dana',
      fromEmail: 'dana@studio.example',
      dateLabel: 'Today',
      timeLabel: '09:30',
      body: 'Can we review the checklist at 2pm?'
    }
  ]
} as never

beforeEach(() => {
  secretStore.clear()
  secretStore.set('ai_api_key:anthropic', 'anth-key')
  secretStore.set('ai_api_key:gemini', 'gem-key')
  secretStore.set('ai_api_key:openai', 'oai-key')
  secretStore.set('ai_api_key:xai', 'xai-key')
  postJsonWithHeadersMock.mockReset()
  // Prove mobileAi never falls back to React Native's global fetch polyfill (which follows redirects on Android)
  vi.stubGlobal('fetch', () => {
    throw new Error('global fetch must not be called by mobileAi')
  })
  setMobileAiCallStore(null)
  resetMobileAiCloudCalls()
})

afterEach(() => {
  setMobileAiCallStore(null)
  resetMobileAiCloudCalls()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('mobileAi output token caps & native redirect blocking', () => {
  it('aligns mobile OpenAI default model with desktop (gpt-4.1-mini)', () => {
    expect(AI_PROVIDER_DEFAULTS.openai.defaultModel).toBe('gpt-4.1-mini')
  })

  it('routes every provider through native postJsonWithHeaders with explicit output token caps and headers', async () => {
    const requests: Array<{
      url: string
      headers: Record<string, string>
      body: Record<string, unknown>
      timeoutMs: number
    }> = []
    postJsonWithHeadersMock.mockImplementation(async (url, json, headers, _connectMs, timeoutMs) => {
      const body = JSON.parse(json) as Record<string, unknown>
      requests.push({ url, headers, body, timeoutMs })
      return {
        connected: true,
        status: 200,
        body: JSON.stringify({
          content: [{ type: 'text', text: 'ok' }],
          candidates: [{ content: { parts: [{ text: 'ok' }] } }],
          choices: [{ message: { content: 'ok' } }]
        })
      }
    })

    const configs: MobileAiConfig[] = [
      { provider: 'anthropic', model: 'claude-3-5-haiku-latest', endpointUrl: '' },
      { provider: 'gemini', model: 'gemini-2.5-flash', endpointUrl: '' },
      { provider: 'openai', model: 'gpt-4o-mini', endpointUrl: '' },
      { provider: 'xai', model: 'grok-3-mini', endpointUrl: '' },
      { provider: 'local-openai', model: 'qwen2.5:7b', endpointUrl: 'http://192.168.1.50:11434/v1' }
    ]

    for (const cfg of configs) {
      expect(await rewriteDraftAi(cfg, 'Hello world', 'polish')).toBe('ok')
    }

    expect(requests).toHaveLength(5)
    for (const req of requests) {
      expect(req.timeoutMs).toBe(25_000)
    }

    // Anthropic keeps explicit max_tokens (600) and sends x-api-key header
    expect(requests[0].body.max_tokens).toBe(600)
    expect(requests[0].headers['x-api-key']).toBe('anth-key')
    // Gemini sets generationConfig.maxOutputTokens = 1200 and sends x-goog-api-key header
    expect((requests[1].body.generationConfig as Record<string, unknown>)?.maxOutputTokens).toBe(
      MOBILE_AI_MAX_OUTPUT_TOKENS
    )
    expect(requests[1].headers['x-goog-api-key']).toBe('gem-key')
    // OpenAI sets max_completion_tokens = 1200 and Authorization header
    expect(requests[2].body.max_completion_tokens).toBe(MOBILE_AI_MAX_OUTPUT_TOKENS)
    expect(requests[2].headers.Authorization).toBe('Bearer oai-key')
    // xAI sets max_tokens = 1200 and Authorization header
    expect(requests[3].body.max_tokens).toBe(MOBILE_AI_MAX_OUTPUT_TOKENS)
    expect(requests[3].headers.Authorization).toBe('Bearer xai-key')
    // Local OpenAI-compatible server sets max_tokens = 1200
    expect(requests[4].body.max_tokens).toBe(MOBILE_AI_MAX_OUTPUT_TOKENS)
    expect(requests[4].url).toBe('http://192.168.1.50:11434/v1/chat/completions')
  })

  it('rejects 3xx redirect responses returned by native postJsonWithHeaders (302, 307, 308)', async () => {
    for (const status of [302, 307, 308]) {
      postJsonWithHeadersMock.mockResolvedValueOnce({ connected: true, status, body: '' })
      await expect(
        summarizeThreadAi(
          { provider: 'local-openai', model: 'qwen2.5:7b', endpointUrl: 'http://192.168.1.50:11434/v1' },
          sampleThread
        )
      ).rejects.toThrow(/redirects are blocked/i)
    }

    postJsonWithHeadersMock.mockResolvedValueOnce({ connected: true, status: 307, body: '' })
    await expect(
      summarizeThreadAi({ provider: 'gemini', model: 'gemini-2.5-flash', endpointUrl: '' }, sampleThread)
    ).rejects.toThrow(/redirects are blocked/i)
  })
})

describe('mobileAi per-minute burst and persisted daily cloud caps', () => {
  it('enforces per-minute burst limit for cloud providers, recovers after 60s, and skips local servers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = 1_800_000_000_000
    vi.setSystemTime(start)

    let postCount = 0
    postJsonWithHeadersMock.mockImplementation(async () => {
      postCount++
      return {
        connected: true,
        status: 200,
        body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] })
      }
    })

    const cloudCfg: MobileAiConfig = { provider: 'openai', model: 'gpt-4o-mini', endpointUrl: '' }
    for (let i = 0; i < MOBILE_AI_CLOUD_CALLS_PER_MINUTE; i++) {
      await rewriteDraftAi(cloudCfg, `Draft ${i}`, 'polish')
    }
    expect(postCount).toBe(MOBILE_AI_CLOUD_CALLS_PER_MINUTE)

    await expect(rewriteDraftAi(cloudCfg, 'Too fast', 'polish')).rejects.toThrow(/per minute/i)
    expect(postCount).toBe(MOBILE_AI_CLOUD_CALLS_PER_MINUTE)

    // Local server calls are never throttled by cloud caps
    const localCfg: MobileAiConfig = {
      provider: 'local-openai',
      model: 'qwen2.5:7b',
      endpointUrl: 'http://127.0.0.1:11434/v1'
    }
    for (let i = 0; i < MOBILE_AI_CLOUD_CALLS_PER_MINUTE + 3; i++) {
      await rewriteDraftAi(localCfg, `Local ${i}`, 'polish')
    }

    // Cloud calls recover after the 60-second sliding window passes
    vi.setSystemTime(start + 60_001)
    await rewriteDraftAi(cloudCfg, 'Recovered', 'polish')
    expect(postCount).toBe(MOBILE_AI_CLOUD_CALLS_PER_MINUTE + MOBILE_AI_CLOUD_CALLS_PER_MINUTE + 3 + 1)
  })

  it('persists the daily cloud call cap across simulated restarts', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = 1_800_000_000_000
    postJsonWithHeadersMock.mockImplementation(async () => ({
      connected: true,
      status: 200,
      body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] })
    }))

    // Pre-populate persisted history with MOBILE_AI_CLOUD_CALLS_PER_DAY timestamps spread across the last 20 hours
    const priorCalls = Array.from({ length: MOBILE_AI_CLOUD_CALLS_PER_DAY }, (_, i) => start - 20 * 3_600_000 + i * 60_000)
    secretStore.set(MOBILE_AI_CLOUD_CALLS_KEY, JSON.stringify(priorCalls))

    // Simulate fresh startup reading from persisted store
    resetMobileAiCloudCalls()
    vi.setSystemTime(start)

    const cloudCfg: MobileAiConfig = { provider: 'openai', model: 'gpt-4o-mini', endpointUrl: '' }
    await expect(rewriteDraftAi(cloudCfg, 'Over daily cap', 'polish')).rejects.toThrow(/daily cloud ai limit/i)

    // Once the oldest persisted timestamp drops past 24 hours, calls resume and update persisted storage
    const afterExpiry = priorCalls[0] + 86_400_000 + 1
    vi.setSystemTime(afterExpiry)
    await expect(rewriteDraftAi(cloudCfg, 'Allowed again', 'polish')).resolves.toBe('ok')
    const saved = JSON.parse(secretStore.get(MOBILE_AI_CLOUD_CALLS_KEY) || '[]') as number[]
    expect(saved).toHaveLength(MOBILE_AI_CLOUD_CALLS_PER_DAY)
    expect(saved[saved.length - 1]).toBe(afterExpiry)
  })
})

describe('Android release manifest plugin, WebView mixed content, and cleartext documentation', () => {
  it('removes SYSTEM_ALERT_WINDOW and external storage permissions with tools:node=remove while keeping other permissions', () => {
    const withHardenedManifest = require('../apps/mobile/plugins/withHardenedManifest.js') as {
      DISALLOWED_RELEASE_PERMISSIONS: string[]
      stripDisallowedManifestPermissions: (manifest: Record<string, unknown>) => Record<string, unknown>
    }

    const manifest = {
      $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
      'uses-permission': [
        { $: { 'android:name': 'android.permission.INTERNET' } },
        { $: { 'android:name': 'android.permission.SYSTEM_ALERT_WINDOW' } },
        { $: { 'android:name': 'android.permission.READ_EXTERNAL_STORAGE' } },
        { $: { 'android:name': 'android.permission.WRITE_EXTERNAL_STORAGE' } },
        { $: { 'android:name': 'android.permission.POST_NOTIFICATIONS' } }
      ]
    }

    const result = withHardenedManifest.stripDisallowedManifestPermissions(manifest) as {
      $: Record<string, string>
      'uses-permission': Array<{ $: Record<string, string> }>
    }

    expect(result.$['xmlns:tools']).toBe('http://schemas.android.com/tools')
    const perms = result['uses-permission']
    expect(perms).toContainEqual({ $: { 'android:name': 'android.permission.INTERNET' } })
    expect(perms).toContainEqual({ $: { 'android:name': 'android.permission.POST_NOTIFICATIONS' } })

    for (const removed of [
      'android.permission.SYSTEM_ALERT_WINDOW',
      'android.permission.READ_EXTERNAL_STORAGE',
      'android.permission.WRITE_EXTERNAL_STORAGE'
    ]) {
      const matching = perms.filter((p) => p.$['android:name'] === removed)
      expect(matching).toHaveLength(1)
      expect(matching[0].$['tools:node']).toBe('remove')
    }

    // Running twice is idempotent
    const second = withHardenedManifest.stripDisallowedManifestPermissions(result) as {
      'uses-permission': Array<{ $: Record<string, string> }>
    }
    expect(second['uses-permission']).toHaveLength(perms.length)
  })

  it('registers withHardenedManifest in app.config.ts, keeps usesCleartextTraffic documented, and sets WebView mixedContentMode=never', () => {
    const appConfig = readFileSync('apps/mobile/app.config.ts', 'utf8')
    expect(appConfig).toContain('./plugins/withHardenedManifest')

    const mailPkg = readFileSync('apps/mobile/plugins/withMailPackaging.js', 'utf8')
    expect(mailPkg).toContain("app.$['android:usesCleartextTraffic'] = 'true'")
    expect(mailPkg).toMatch(/RFC1918|Tailscale/i)

    const webViewSrc = readFileSync('apps/mobile/src/components/SandboxedEmailView.tsx', 'utf8')
    expect(webViewSrc).toContain('mixedContentMode="never"')
  })
})
