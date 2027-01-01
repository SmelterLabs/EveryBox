// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsModal } from '../src/renderer/src/components/SettingsModal'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { AppSettings, LocalAIStatus } from '../src/shared/types'
import type { SettingsTabId } from '../src/renderer/src/components/settings/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeSettings(): AppSettings {
  return {
    theme: 'dark',
    uiTheme: 'everybox',
    matchSystemTheme: false,
    lightTheme: 'light',
    darkTheme: 'dark',
    defaultReplyAll: false,
    undoSendSeconds: 5,
    gmailCheckSeconds: 15,
    updateChannel: 'stable',
    showDateGroups: true,
    smartIntentBar: true,
    ai: {
      provider: 'unconfigured',
      localOpenAiUrl: '',
      localOpenAiModel: '',
      ollamaUrl: 'http://localhost:11434',
      ollamaModel: '',
      lmStudioUrl: 'http://localhost:1234',
      lmStudioModel: '',
      claudeCliModel: 'sonnet',
      codexCliModel: 'default',
      antigravityCliModel: 'default',
      anthropicModel: 'claude-sonnet-4-5',
      geminiModel: 'gemini-2.5-flash',
      openaiModel: 'gpt-4.1-mini',
      grokModel: 'grok-3-mini',
      responseLanguage: 'auto'
    },
    privacy: {
      blockRemoteImages: false,
      stripTrackingPixels: true,
      trustedImageSenders: []
    },
    mcp: {
      enabled: false,
      allowMutations: false,
      hiddenAccountIds: [],
      hiddenFolders: ['junk', 'trash', 'drafts'],
      hiddenSenders: []
    },
    autopilot: {
      autoPreDraftPeople: false,
      autoClean2FAHours: null
    }
  }
}

function makeLocalAI(): LocalAIStatus {
  return {
    gpuName: 'RTX 4070',
    localServerRunning: false,
    localServerName: null,
    localServerUrlUsed: 'http://127.0.0.1:8080',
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
    cloudModels: { anthropic: [], gemini: [], openai: [], grok: [] }
  }
}

describe('SettingsModal lazy AI detection tab-gating', () => {
  const initialState = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root
  let detectLocalAIMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    detectLocalAIMock = vi.fn().mockResolvedValue(makeLocalAI())

    Object.defineProperty(window, 'glassmail', {
      configurable: true,
      writable: true,
      value: {
        saveSettings: vi.fn().mockResolvedValue({ ok: true }),
        detectLocalAI: detectLocalAIMock,
        getMcpConfig: vi.fn().mockResolvedValue('{"mcpServers":{}}'),
        getCompanionStatus: vi.fn().mockResolvedValue({
          enabled: false,
          running: false,
          port: 47832,
          hostName: 'workstation',
          urls: [],
          addresses: [],
          hasPairedToken: false,
          pairingLink: null,
          pairingExpiresAt: null
        }),
        getContactCount: vi.fn().mockResolvedValue(0),
        listSenderRules: vi.fn().mockResolvedValue([]),
        copyMcpConfig: vi.fn().mockResolvedValue(undefined)
      }
    })
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState(initialState, true)
    vi.restoreAllMocks()
  })

  it.each<SettingsTabId>(['general', 'accounts', 'updates', 'shortcuts', 'privacy', 'mcp'])(
    'does not call detectLocalAI when opening Settings on the %s tab',
    async (initialTab) => {
      await act(async () => {
        useAppStore.setState({
          settingsOpen: true,
          settingsInitialTab: initialTab,
          settings: makeSettings(),
          accounts: [],
          snippets: [],
          saveSettings: vi.fn().mockResolvedValue(true)
        })
        root.render(React.createElement(SettingsModal))
      })

      expect(detectLocalAIMock).not.toHaveBeenCalled()
    }
  )

  it('triggers detectLocalAI lazily when switching to AI Providers and passes forceRefresh on Refresh click', async () => {
    await act(async () => {
      useAppStore.setState({
        settingsOpen: true,
        settingsInitialTab: 'general',
        settings: makeSettings(),
        accounts: [],
        snippets: [],
        saveSettings: vi.fn().mockResolvedValue(true)
      })
      root.render(React.createElement(SettingsModal))
    })

    expect(detectLocalAIMock).not.toHaveBeenCalled()

    // Switch to AI Providers tab -> triggers cached detection once (without forceRefresh)
    const aiTabBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('AI Providers')
    ) as HTMLButtonElement
    await act(async () => {
      aiTabBtn.click()
    })

    expect(detectLocalAIMock).toHaveBeenCalledTimes(1)
    expect(detectLocalAIMock.mock.calls[0][0]).toEqual({
      localOpenAiUrl: '',
      ollamaUrl: 'http://localhost:11434',
      lmStudioUrl: 'http://localhost:1234'
    })

    // Switching away and back within the same open session does not redundantly re-trigger
    const updatesTabBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Updates')
    ) as HTMLButtonElement
    await act(async () => {
      updatesTabBtn.click()
    })
    await act(async () => {
      aiTabBtn.click()
    })
    expect(detectLocalAIMock).toHaveBeenCalledTimes(1)

    // Clicking Refresh forces a fresh probe
    const refreshBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Refresh'
    ) as HTMLButtonElement
    expect(refreshBtn).toBeDefined()
    await act(async () => {
      refreshBtn.click()
    })

    expect(detectLocalAIMock).toHaveBeenCalledTimes(2)
    expect(detectLocalAIMock.mock.calls[1][0]).toEqual({
      localOpenAiUrl: '',
      ollamaUrl: 'http://localhost:11434',
      lmStudioUrl: 'http://localhost:1234',
      forceRefresh: true
    })
  })

  it('does not trigger detectLocalAI when reopening on a non-AI tab after previously closing on the AI tab', async () => {
    await act(async () => {
      useAppStore.setState({
        settingsOpen: true,
        settingsInitialTab: 'ai',
        settings: makeSettings(),
        accounts: [],
        snippets: [],
        saveSettings: vi.fn().mockResolvedValue(true)
      })
      root.render(React.createElement(SettingsModal))
    })

    expect(detectLocalAIMock).toHaveBeenCalledTimes(1)
    detectLocalAIMock.mockClear()

    // Close Settings, then reopen on General tab
    await act(async () => {
      useAppStore.setState({ settingsOpen: false })
    })
    await act(async () => {
      useAppStore.setState({ settingsOpen: true, settingsInitialTab: 'general' })
    })

    expect(detectLocalAIMock).not.toHaveBeenCalled()
  })
})
