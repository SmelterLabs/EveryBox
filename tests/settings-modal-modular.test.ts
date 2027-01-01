// @vitest-environment jsdom
import React, { act } from 'react'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsModal } from '../src/renderer/src/components/SettingsModal'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings, LocalAIStatus } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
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
      responseLanguage: 'auto',
      decision: {
        enabled: true,
        provider: 'gemini-decisions',
        autoDraftMinConfidence: 0.8
      }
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
      autoPreDraftPeople: true,
      autoClean2FAHours: 24
    },
    ...overrides
  }
}

function makeLocalAI(overrides: Partial<LocalAIStatus> = {}): LocalAIStatus {
  return {
    gpuName: null,
    localServerRunning: false,
    localServerName: null,
    localServerUrlUsed: '',
    localServerModels: [],
    ollamaInstalled: true,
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
    apiKeysConfigured: { anthropic: false, gemini: true, openai: false, grok: false },
    cloudModels: { anthropic: [], gemini: [], openai: [], grok: [] },
    ...overrides
  }
}

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 'acc-1',
    name: 'Work',
    email: 'alex@example.com',
    provider: 'imap',
    color: '#3b82f6',
    icon: 'none',
    isEnabled: false,
    isDemo: false,
    signatureHtml: '',
    ...overrides
  } as Account
}

describe('SettingsModal modular tabs, palette swatches, switches, and semantic tokens', () => {
  const initialState = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root
  let saveSettingsMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    saveSettingsMock = vi.fn().mockResolvedValue({ ok: true })

    Object.defineProperty(window, 'glassmail', {
      configurable: true,
      writable: true,
      value: {
        saveSettings: saveSettingsMock,
        detectLocalAI: vi.fn().mockResolvedValue(makeLocalAI()),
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
        getContactCount: vi.fn().mockResolvedValue(12),
        listSenderRules: vi.fn().mockResolvedValue([]),
        copyMcpConfig: vi.fn().mockResolvedValue(undefined),
        testDecisionProvider: vi.fn().mockResolvedValue({ ok: true, latencyMs: 42, detail: 'OK', modelLabel: 'test' })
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

  it('uses the expanded modal container dimensions (max-w-[920px] and h-[min(700px,88vh)])', async () => {
    await act(async () => {
      useAppStore.setState({
        settingsOpen: true,
        settingsInitialTab: 'general',
        settings: makeSettings(),
        accounts: [],
        snippets: [],
        saveSettings: saveSettingsMock
      })
      root.render(React.createElement(SettingsModal))
    })

    const dialog = container.querySelector('[role="dialog"]') as HTMLDivElement | null
    expect(dialog).not.toBeNull()
    expect(dialog?.className).toContain('max-w-[920px]')
    expect(dialog?.className).toContain('h-[min(700px,88vh)]')
  })

  it('splits AI Providers into Engine, Autopilot & Sorter, and Voice & Privacy segmented sub-tabs', async () => {
    await act(async () => {
      useAppStore.setState({
        settingsOpen: true,
        settingsInitialTab: 'ai',
        settings: makeSettings(),
        accounts: [],
        snippets: [],
        saveSettings: saveSettingsMock
      })
      root.render(React.createElement(SettingsModal))
    })

    const engineTab = container.querySelector('[data-testid="ai-subtab-engine"]') as HTMLButtonElement | null
    const autopilotTab = container.querySelector('[data-testid="ai-subtab-autopilot"]') as HTMLButtonElement | null
    const voiceTab = container.querySelector('[data-testid="ai-subtab-voice-privacy"]') as HTMLButtonElement | null

    expect(engineTab?.getAttribute('aria-selected')).toBe('true')
    expect(autopilotTab?.getAttribute('aria-selected')).toBe('false')
    expect(voiceTab?.getAttribute('aria-selected')).toBe('false')

    // Engine shows local/cloud providers + background failover, not Fast Sorter
    expect(container.querySelector('#background-ai-provider-select')).not.toBeNull()
    expect(container.querySelector('#decision-provider-select')).toBeNull()

    // Switch to Autopilot & Sorter
    await act(async () => {
      autopilotTab?.click()
    })
    expect(autopilotTab?.getAttribute('aria-selected')).toBe('true')
    expect(container.querySelector('#decision-provider-select')).not.toBeNull()
    expect(container.querySelector('[data-testid="fast-sorter-enabled-toggle"]')?.getAttribute('role')).toBe('switch')
    expect(container.querySelector('[data-testid="gemini-decisions-privacy-note"]')).not.toBeNull()
    expect(container.querySelector('#background-ai-provider-select')).toBeNull()

    // Switch to Voice & Privacy
    await act(async () => {
      voiceTab?.click()
    })
    expect(voiceTab?.getAttribute('aria-selected')).toBe('true')
    const langSelect = container.querySelector('#ai-response-language-select') as HTMLSelectElement | null
    expect(langSelect).not.toBeNull()
    expect(container.textContent).toContain('Where Your Mail Data Goes')
  })

  it('renders mini 3-pane swatches on all 5 Color Palette buttons and shows shell pairing note for Outlook Classic and Gmail', async () => {
    await act(async () => {
      useAppStore.setState({
        settingsOpen: true,
        settingsInitialTab: 'general',
        settings: makeSettings({ theme: 'dark', uiTheme: 'everybox' }),
        accounts: [],
        snippets: [],
        saveSettings: saveSettingsMock
      })
      root.render(React.createElement(SettingsModal))
    })

    for (const id of ['dark', 'black', 'graphite', 'light', 'paper']) {
      expect(container.querySelector(`[data-testid="palette-option-${id}"]`)).not.toBeNull()
      expect(container.querySelector(`[data-testid="palette-swatch-${id}"]`)).not.toBeNull()
    }
    expect(container.querySelector('[data-testid="shell-theme-pairing-note"]')).toBeNull()

    // Clicking Paper saves paper theme
    const paperBtn = container.querySelector('[data-testid="palette-option-paper"]') as HTMLButtonElement | null
    await act(async () => {
      paperBtn?.click()
    })
    expect(saveSettingsMock).toHaveBeenCalledWith(expect.objectContaining({ theme: 'paper' }))

    // Outlook Classic shell shows pairing note
    await act(async () => {
      useAppStore.setState({
        settings: makeSettings({ theme: 'dark', uiTheme: 'outlook-classic' })
      })
    })
    const outlookNote = container.querySelector('[data-testid="shell-theme-pairing-note"]')
    expect(outlookNote?.textContent).toContain('Outlook Classic')
    expect(outlookNote?.textContent).toContain('Office Colorful')

    // Gmail shell shows pairing note
    await act(async () => {
      useAppStore.setState({
        settings: makeSettings({ theme: 'light', uiTheme: 'gmail' })
      })
    })
    const gmailNote = container.querySelector('[data-testid="shell-theme-pairing-note"]')
    expect(gmailNote?.textContent).toContain('Gmail')
    expect(gmailNote?.textContent).toContain('Light and Dark')
  })

  it('replaces raw checkboxes with unified EveryBox role="switch" toggles across Privacy, MCP, Appearance, and Accounts', async () => {
    // Privacy tab
    await act(async () => {
      useAppStore.setState({
        settingsOpen: true,
        settingsInitialTab: 'privacy',
        settings: makeSettings(),
        accounts: [makeAccount()],
        snippets: [],
        saveSettings: saveSettingsMock
      })
      root.render(React.createElement(SettingsModal))
    })

    expect(container.querySelectorAll('input[type="checkbox"]').length).toBe(0)
    const stripSwitch = container.querySelector('[data-testid="privacy-strip-tracking-toggle"]') as HTMLButtonElement | null
    const blockSwitch = container.querySelector('[data-testid="privacy-block-remote-images-toggle"]') as HTMLButtonElement | null
    expect(stripSwitch?.getAttribute('role')).toBe('switch')
    expect(stripSwitch?.getAttribute('aria-checked')).toBe('true')
    expect(blockSwitch?.getAttribute('role')).toBe('switch')
    expect(blockSwitch?.getAttribute('aria-checked')).toBe('false')

    await act(async () => {
      blockSwitch?.click()
    })
    expect(saveSettingsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        privacy: expect.objectContaining({ blockRemoteImages: true })
      })
    )

    // MCP Agents tab
    const mcpNavBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('MCP Agents')
    )
    await act(async () => {
      mcpNavBtn?.click()
    })
    expect(container.querySelectorAll('input[type="checkbox"]').length).toBe(0)
    const mcpSwitch = container.querySelector('[data-testid="mcp-enabled-toggle"]') as HTMLButtonElement | null
    expect(mcpSwitch?.getAttribute('role')).toBe('switch')
    expect(mcpSwitch?.getAttribute('aria-checked')).toBe('false')
    await act(async () => {
      mcpSwitch?.click()
    })
    expect(saveSettingsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        mcp: expect.objectContaining({ enabled: true })
      })
    )

    // Appearance tab
    const appearanceNavBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Appearance')
    )
    await act(async () => {
      appearanceNavBtn?.click()
    })
    expect(container.querySelectorAll('input[type="checkbox"]').length).toBe(0)
    expect(container.querySelector('[data-testid="appearance-date-groups-toggle"]')?.getAttribute('role')).toBe('switch')
    expect(container.querySelector('[data-testid="appearance-smart-intent-toggle"]')?.getAttribute('role')).toBe('switch')

    // Accounts tab
    const accountsNavBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Accounts')
    )
    await act(async () => {
      accountsNavBtn?.click()
    })
    expect(container.querySelectorAll('input[type="checkbox"]').length).toBe(0)
    expect(container.querySelector('[data-testid="signature-enabled-toggle"]')?.getAttribute('role')).toBe('switch')
  })

  it('uses semantic CSS tokens instead of hardcoded warning/success/amber colors in SettingsModal and modular tabs', () => {
    const repoRoot = resolve(__dirname, '..')
    const filesToCheck = [
      'src/renderer/src/components/SettingsModal.tsx',
      'src/renderer/src/components/AddAccountForm.tsx',
      'src/renderer/src/components/EditAccountForm.tsx',
      'src/renderer/src/components/MailServerFields.tsx',
      'src/renderer/src/components/settings/AccountsTab.tsx',
      'src/renderer/src/components/settings/AIProvidersTab.tsx',
      'src/renderer/src/components/settings/PrivacyTab.tsx',
      'src/renderer/src/components/settings/McpAgentsTab.tsx',
      'src/renderer/src/components/settings/UpdatesTab.tsx'
    ]
    const forbidden = [
      '#d99a1e',
      '#d97706',
      '#f59e0b',
      '#f5b841',
      '#e5a424',
      '#10b981',
      '#059669',
      'rgba(245, 184, 65',
      'rgba(52, 199, 123',
      'rgba(45, 212, 191'
    ]
    for (const relPath of filesToCheck) {
      const src = readFileSync(resolve(repoRoot, relPath), 'utf8')
      for (const token of forbidden) {
        expect(src, `${relPath} should not contain hardcoded color ${token}`).not.toContain(token)
      }
      expect(src, `${relPath} should not use raw native checkbox inputs`).not.toContain('type="checkbox"')
    }
  })
})
