import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, GlassmailDB } from '../src/main/db/database'
import { seedDemoDataIfEmpty } from '../src/main/db/seed'
import { parseGoogleOAuthClientJson } from '../src/main/oauth/googleJson'
import { isAIUnconfigured, selectFirstRunningLocalAI } from '../src/main/ai/provider'
import { askInboxAssistant } from '../src/main/ai/assistant'
import { summarizeThread } from '../src/main/ai/summarizer'
import type { SecretStore } from '../src/main/security/secrets'
import type { LocalAIStatus } from '../src/shared/types'

const tempDirs: string[] = []

function makeTempDb(): GlassmailDB {
  const dir = mkdtempSync(join(tmpdir(), 'everybox-onboarding-test-'))
  tempDirs.push(dir)
  return new GlassmailDB(dir)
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
    ollamaUrlUsed: 'http://localhost:11434',
    ollamaModels: [],
    lmStudioInstalled: false,
    lmStudioRunning: false,
    lmStudioUrlUsed: 'http://localhost:1234',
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

const dummySecrets = {
  get: () => null,
  has: () => false
} as unknown as SecretStore

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup failures on locked temp files
    }
  }
})

describe('demo mode dismissal persistence', () => {
  it('seeds demo accounts on a fresh database and skips re-seeding after demoDismissed is set', () => {
    const db = makeTempDb()
    seedDemoDataIfEmpty(db)
    expect(db.listAccounts().filter((a) => a.isDemo)).toHaveLength(3)

    // Simulate accounts:clear-demo persisting demoDismissed: true
    db.clearDemoAccounts()
    db.saveSettings({ ...db.getSettings(), demoDismissed: true })
    expect(db.listAccounts()).toHaveLength(0)

    // Simulate app restart calling seedDemoDataIfEmpty again
    seedDemoDataIfEmpty(db)
    expect(db.listAccounts()).toHaveLength(0)

    // Simulate restoring demo data explicitly
    db.saveSettings({ ...db.getSettings(), demoDismissed: false })
    seedDemoDataIfEmpty(db)
    expect(db.listAccounts().filter((a) => a.isDemo)).toHaveLength(3)
  })
})

describe('parseGoogleOAuthClientJson', () => {
  it('parses a valid Google Desktop App OAuth JSON file', () => {
    const raw = JSON.stringify({
      installed: {
        client_id: '12345-test.apps.googleusercontent.com',
        client_secret: 'GOCSPX-test-secret',
        auth_uri: 'https://accounts.google.com/o/oauth2/auth'
      }
    })
    const parsed = parseGoogleOAuthClientJson(raw)
    expect(parsed).toEqual({
      ok: true,
      clientId: '12345-test.apps.googleusercontent.com',
      clientSecret: 'GOCSPX-test-secret'
    })
  })

  it('rejects malformed JSON and missing required fields cleanly', () => {
    expect(parseGoogleOAuthClientJson('{not-json').ok).toBe(false)
    expect(parseGoogleOAuthClientJson(JSON.stringify({ installed: { client_id: 'only-id' } })).ok).toBe(false)
    expect(parseGoogleOAuthClientJson(JSON.stringify({ other: {} })).ok).toBe(false)
  })
})

describe('graceful AI defaults and local auto-detection', () => {
  it('defaults to unconfigured AI provider', () => {
    expect(DEFAULT_SETTINGS.ai.provider).toBe('unconfigured')
    expect(isAIUnconfigured(DEFAULT_SETTINGS.ai)).toBe(true)
    expect(isAIUnconfigured({ ...DEFAULT_SETTINGS.ai, provider: 'local-openai', localOpenAiUrl: '', localOpenAiModel: '' })).toBe(true)
    expect(isAIUnconfigured({ ...DEFAULT_SETTINGS.ai, provider: 'ollama', ollamaModel: 'llama3.2' })).toBe(false)
  })

  it('selects Ollama, LM Studio, or local OpenAI-compatible server in priority order', () => {
    const withOllama = selectFirstRunningLocalAI(
      emptyLocalStatus({
        ollamaRunning: true,
        ollamaModels: [{ id: 'llama3.2:latest' }],
        lmStudioRunning: true,
        lmStudioModels: [{ id: 'qwen2.5' }]
      }),
      DEFAULT_SETTINGS.ai
    )
    expect(withOllama?.ai.provider).toBe('ollama')
    expect(withOllama?.ai.ollamaModel).toBe('llama3.2:latest')

    const withLmStudio = selectFirstRunningLocalAI(
      emptyLocalStatus({
        lmStudioRunning: true,
        lmStudioModels: [{ id: 'qwen2.5-7b' }]
      }),
      DEFAULT_SETTINGS.ai
    )
    expect(withLmStudio?.ai.provider).toBe('lmstudio')
    expect(withLmStudio?.ai.lmStudioModel).toBe('qwen2.5-7b')

    const withLocalServer = selectFirstRunningLocalAI(
      emptyLocalStatus({
        localServerRunning: true,
        localServerName: 'llama.cpp',
        localServerUrlUsed: 'http://127.0.0.1:8080',
        localServerModels: [{ id: 'gemma-3' }]
      }),
      DEFAULT_SETTINGS.ai
    )
    expect(withLocalServer?.ai.provider).toBe('local-openai')
    expect(withLocalServer?.ai.localOpenAiUrl).toBe('http://127.0.0.1:8080')
    expect(withLocalServer?.ai.localOpenAiModel).toBe('gemma-3')

    const withNothing = selectFirstRunningLocalAI(emptyLocalStatus(), DEFAULT_SETTINGS.ai)
    expect(withNothing).toBeNull()
  })

  it('returns structured unconfigured responses from assistant and summarizer with zero raw error strings', async () => {
    const db = makeTempDb()
    seedDemoDataIfEmpty(db)
    const threads = db.listThreads({ mailbox: 'inbox', limit: 5 })
    expect(threads.length).toBeGreaterThan(0)

    const assistantRes = await askInboxAssistant('What needs me today?', undefined, db, dummySecrets)
    expect(assistantRes.unconfigured).toBe(true)
    expect(assistantRes.summary).toBe('')
    expect(assistantRes.providerLabel).not.toContain('Error')

    const summaryRes = await summarizeThread(threads[0].id, db, dummySecrets)
    expect(summaryRes.unconfigured).toBe(true)
    expect(summaryRes.gist).toBe('')
    expect(summaryRes.providerLabel).not.toContain('Error')
  })
})
