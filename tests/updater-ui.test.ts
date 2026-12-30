// @vitest-environment jsdom
import React, { act } from 'react'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RunningVersionBadge, UpdateAvailableButton, UpdateProgressBanner } from '../src/renderer/src/components/UpdateControls'
import { UpdateModal } from '../src/renderer/src/components/UpdateModal'
import { SettingsModal } from '../src/renderer/src/components/SettingsModal'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { AppSettings, AppUpdateStatus, AppVersionInfo } from '../src/shared/types'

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
    ...overrides
  }
}

function makeStableStatus(overrides: Partial<AppUpdateStatus> = {}): AppUpdateStatus {
  return {
    channel: 'stable',
    currentVersion: '0.2.1',
    runningVersionDisplay: 'EveryBox v0.2.1',
    baseTag: 'v0.2.1',
    commitsAhead: 0,
    isGitCheckout: false,
    latestVersion: '0.3.0',
    updateAvailable: true,
    commitsBehind: 0,
    targetVersion: 'v0.3.0',
    targetSummary: 'EveryBox v0.3.0 — Calendar Polish',
    releaseName: 'EveryBox v0.3.0 — Calendar Polish',
    releaseUrl: 'https://github.com/SmelterLabs/EveryBox/releases/tag/v0.3.0',
    installerAssetName: 'EveryBox-Setup-0.3.0.exe',
    installerDownloadUrl:
      'https://github.com/SmelterLabs/EveryBox/releases/download/v0.3.0/EveryBox-Setup-0.3.0.exe',
    canAutoApply: true,
    applyMode: 'installer',
    companionBridgeActive: false,
    checkedAt: Date.now(),
    ...overrides
  }
}

function makeMainStatus(overrides: Partial<AppUpdateStatus> = {}): AppUpdateStatus {
  return {
    channel: 'main',
    currentVersion: '0.2.1',
    runningVersionDisplay: 'EveryBox v0.2.1+4 · a1b2c3d',
    baseTag: 'v0.2.1',
    commitsAhead: 4,
    shortSha: 'a1b2c3d',
    isGitCheckout: true,
    updateAvailable: true,
    commitsBehind: 3,
    targetVersion: 'main (f9e8d7c)',
    targetSha: 'f9e8d7c',
    targetSummary: 'Fix calendar recurrence · Add updater modal',
    recentCommits: [
      { sha: 'f9e8d7c', subject: 'Fix calendar recurrence' },
      { sha: '1112223', subject: 'Add updater modal' }
    ],
    releaseUrl: 'https://github.com/SmelterLabs/EveryBox/commits/main',
    canAutoApply: true,
    applyMode: 'git-rebuild',
    companionBridgeActive: true,
    checkedAt: Date.now(),
    ...overrides
  }
}

describe('Updater UI components', () => {
  let container: HTMLDivElement
  let root: Root
  let mockGlassmail: {
    saveSettings: ReturnType<typeof vi.fn>
    checkForUpdates: ReturnType<typeof vi.fn>
    applyUpdate: ReturnType<typeof vi.fn>
    openExternal: ReturnType<typeof vi.fn>
    getCompanionStatus: ReturnType<typeof vi.fn>
    getContactCount: ReturnType<typeof vi.fn>
    getMcpConfig: ReturnType<typeof vi.fn>
    listAccounts: ReturnType<typeof vi.fn>
    detectLocalAI: ReturnType<typeof vi.fn>
    hasSecret: ReturnType<typeof vi.fn>
  }

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    mockGlassmail = {
      saveSettings: vi.fn().mockResolvedValue({ ok: true }),
      checkForUpdates: vi.fn().mockResolvedValue(makeMainStatus({ updateAvailable: false, commitsBehind: 0 })),
      applyUpdate: vi.fn().mockResolvedValue({ ok: true, applyMode: 'installer', relaunching: true }),
      openExternal: vi.fn().mockResolvedValue({ ok: true }),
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
      getMcpConfig: vi.fn().mockResolvedValue('{}'),
      listAccounts: vi.fn().mockResolvedValue([]),
      detectLocalAI: vi.fn().mockResolvedValue({
        localOpenAiRunning: false,
        localOpenAiUrlUsed: '',
        localOpenAiModels: [],
        ollamaRunning: false,
        ollamaUrlUsed: '',
        ollamaModels: [],
        lmStudioRunning: false,
        lmStudioUrlUsed: '',
        lmStudioModels: [],
        claudeCliAvailable: false,
        claudeCliTierVersions: { sonnet: null, haiku: null, opus: null },
        codexCliAvailable: false,
        codexCliModels: [],
        antigravityCliAvailable: false,
        antigravityCliModels: [],
        apiKeysConfigured: { anthropic: false, gemini: false, openai: false, grok: false },
        cloudModels: { anthropic: [], gemini: [], openai: [], grok: [] }
      }),
      hasSecret: vi.fn().mockResolvedValue(false)
    }
    ;(window as unknown as { glassmail: typeof mockGlassmail }).glassmail = mockGlassmail

    useAppStore.setState({
      settings: makeSettings(),
      settingsOpen: false,
      settingsInitialTab: 'updates',
      accounts: [],
      snippets: [],
      counts: {},
      isSyncing: false,
      appVersion: '0.2.1',
      versionInfo: null,
      updateStatus: null,
      updateProgress: null,
      updateDialogOpen: false,
      checkingForUpdates: false,
      applyingUpdate: false,
      composer: {
        open: false,
        minimized: false,
        sessionId: 0,
        mode: 'new',
        accountId: '',
        to: '',
        cc: '',
        bcc: '',
        subject: '',
        body: '',
        bodyHtml: '',
        attachments: []
      }
    })
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    vi.restoreAllMocks()
  })

  it('renders UpdateAvailableButton ONLY when an update is available and opens UpdateModal on click', () => {
    act(() => {
      root.render(React.createElement(UpdateAvailableButton))
    })
    expect(container.querySelector('[data-testid="update-available-button"]')).toBeNull()

    // Up-to-date status should still render nothing
    act(() => {
      useAppStore.setState({ updateStatus: makeStableStatus({ updateAvailable: false }) })
    })
    expect(container.querySelector('[data-testid="update-available-button"]')).toBeNull()

    // Available update renders bright clickable button with tooltip
    act(() => {
      useAppStore.setState({ updateStatus: makeStableStatus({ updateAvailable: true }) })
    })
    const btn = container.querySelector('[data-testid="update-available-button"]') as HTMLButtonElement | null
    expect(btn).not.toBeNull()
    expect(btn?.textContent).toContain('Update available')
    expect(btn?.title).toContain('EveryBox v0.2.1')
    expect(btn?.title).toContain('v0.3.0')

    act(() => {
      btn?.click()
    })
    expect(useAppStore.getState().updateDialogOpen).toBe(true)
  })

  it('shows UpdateProgressBanner only for active progress or errors, never for routine availability', () => {
    act(() => {
      useAppStore.setState({ updateStatus: makeStableStatus({ updateAvailable: true }), updateProgress: null })
      root.render(React.createElement(UpdateProgressBanner))
    })
    expect(container.querySelector('[data-testid="update-progress-banner"]')).toBeNull()

    act(() => {
      useAppStore.setState({
        updateProgress: {
          stage: 'downloading',
          channel: 'stable',
          message: 'Downloading installer…',
          percent: 64,
          timestamp: Date.now()
        }
      })
    })
    const banner = container.querySelector('[data-testid="update-progress-banner"]')
    expect(banner?.textContent).toContain('Downloading installer…')
    expect(banner?.textContent).toContain('64%')

    act(() => {
      useAppStore.setState({
        updateProgress: {
          stage: 'error',
          channel: 'main',
          message: 'git pull failed',
          error: 'git pull failed',
          timestamp: Date.now()
        }
      })
    })
    expect(container.textContent).toContain('git pull failed')
    expect(container.textContent).toContain('Retry')
  })

  it('renders all 4 doctrine disclosures in UpdateModal for Main channel with active work and Companion Bridge', async () => {
    act(() => {
      useAppStore.setState({
        updateDialogOpen: true,
        updateStatus: makeMainStatus(),
        isSyncing: true,
        counts: { scheduled: 2 },
        composer: {
          ...useAppStore.getState().composer,
          open: true,
          subject: 'Quarterly review',
          to: 'team@example.com'
        }
      })
      root.render(React.createElement(UpdateModal))
    })

    const modal = container.querySelector('[data-testid="update-modal"]')
    expect(modal).not.toBeNull()
    const text = modal?.textContent || ''

    // 1. Current -> target version + commit count & recent commit subjects
    expect(text).toContain('EveryBox v0.2.1+4 · a1b2c3d')
    expect(text).toContain('main (f9e8d7c)')
    expect(text).toContain('3 commits behind')
    expect(text).toContain('Fix calendar recurrence')

    // 2. What happens next
    expect(text).toContain('git pull --ff-only')
    expect(text).toContain('relaunch automatically')

    // 3. Connected services (Mobile Companion Bridge active)
    expect(text).toContain('Mobile Companion Bridge is active and will restart')

    // 4. Active work warnings (composer draft, active sync, scheduled emails)
    expect(text).toContain('unsent draft is open')
    expect(text).toContain('background mail sync is currently running')
    expect(text).toContain('2 scheduled emails queued')

    // Confirm triggers applyUpdate
    const buttons = Array.from(modal!.querySelectorAll('button'))
    const confirmBtn = buttons.find((b) => b.textContent?.includes('Update & Restart'))
    expect(confirmBtn).toBeDefined()
    await act(async () => {
      confirmBtn?.click()
    })
    expect(mockGlassmail.applyUpdate).toHaveBeenCalledWith({ channel: 'main' })
  })

  it('displays Stable installer details and closes on Later', () => {
    act(() => {
      useAppStore.setState({
        updateDialogOpen: true,
        updateStatus: makeStableStatus()
      })
      root.render(React.createElement(UpdateModal))
    })

    const text = container.textContent || ''
    expect(text).toContain('EveryBox v0.2.1')
    expect(text).toContain('v0.3.0')
    expect(text).toContain('download the Windows installer')
    expect(text).toContain('Mobile Companion Bridge is off')
    expect(text).toContain('No active unsent drafts')
    expect(text).toContain('Download & Install')

    const laterBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Later')
    act(() => {
      laterBtn?.click()
    })
    expect(useAppStore.getState().updateDialogOpen).toBe(false)
  })

  it('says that Linux asks for a password before it installs the package', () => {
    act(() => {
      useAppStore.setState({
        updateDialogOpen: true,
        updateStatus: makeStableStatus({ installerAssetName: 'everybox_0.3.0_amd64.deb' })
      })
      root.render(React.createElement(UpdateModal))
    })
    const text = container.textContent || ''
    expect(text).toContain('Linux then asks for your password')
    expect(text).not.toContain('Windows installer')
    expect(text).toContain('Download & Install')
  })

  it('renders Updates & Version in SettingsModal, shows running version, and re-checks when switching channel', async () => {
    const versionInfo: AppVersionInfo = {
      appVersion: '0.2.1',
      baseTag: 'v0.2.1',
      commitsAhead: 5,
      shortSha: 'be1bd1a',
      runningVersionDisplay: 'EveryBox v0.2.1+5 · be1bd1a',
      isGitCheckout: true,
      isPackaged: false,
      gitBranch: 'main',
      companionBridgeActive: false
    }

    await act(async () => {
      useAppStore.setState({
        settingsOpen: true,
        settingsInitialTab: 'updates',
        settings: makeSettings({ updateChannel: 'stable' }),
        versionInfo,
        updateStatus: makeStableStatus({ updateAvailable: false })
      })
      root.render(React.createElement(SettingsModal))
    })

    const runningVer = container.querySelector('[data-testid="settings-running-version"]')
    expect(runningVer?.textContent).toBe('EveryBox v0.2.1+5 · be1bd1a')

    const stableBtn = container.querySelector('[data-testid="update-channel-stable"]') as HTMLButtonElement | null
    const mainBtn = container.querySelector('[data-testid="update-channel-main"]') as HTMLButtonElement | null
    expect(stableBtn?.getAttribute('aria-pressed')).toBe('true')
    expect(mainBtn?.getAttribute('aria-pressed')).toBe('false')

    await act(async () => {
      mainBtn?.click()
    })

    expect(mockGlassmail.saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ updateChannel: 'main' })
    )
    expect(mockGlassmail.checkForUpdates).toHaveBeenCalledWith({
      channel: 'main',
      force: true
    })
  })

  it('renders RunningVersionBadge with tagged or ahead-of-tag format and opens Settings > Updates on click', () => {
    act(() => {
      useAppStore.setState({
        settingsOpen: false,
        settingsInitialTab: 'accounts',
        settings: makeSettings({ updateChannel: 'main' }),
        versionInfo: {
          appVersion: '0.2.1',
          baseTag: 'v0.2.1',
          commitsAhead: 96,
          shortSha: 'd5316a7',
          runningVersionDisplay: 'EveryBox v0.2.1+96 · d5316a7',
          isGitCheckout: true,
          isPackaged: false,
          gitBranch: 'main',
          companionBridgeActive: false
        }
      })
      root.render(React.createElement(RunningVersionBadge))
    })

    const badge = container.querySelector('[data-testid="running-version-badge"]') as HTMLButtonElement | null
    expect(badge).not.toBeNull()
    expect(badge?.textContent).toBe('EveryBox v0.2.1+96 · d5316a7')
    expect(badge?.className).toContain('whitespace-nowrap')
    expect(badge?.className).toContain('shrink-0')
    expect(badge?.getAttribute('title')).toContain('Channel: Main')

    act(() => {
      badge?.click()
    })
    expect(useAppStore.getState().settingsOpen).toBe(true)
    expect(useAppStore.getState().settingsInitialTab).toBe('updates')
  })

  it('reserves pixel-based Windows titleBarOverlay clearance across all titlebar headers', () => {
    const repoRoot = resolve(__dirname, '..')
    const themesCss = readFileSync(resolve(repoRoot, 'src/renderer/src/styles/themes.css'), 'utf8')
    expect(themesCss).toMatch(/\.app-titlebar-right-inset\s*\{[^}]*padding-right:\s*max\(152px,\s*calc\(100vw - env\(titlebar-area-x, 0px\) - env\(titlebar-area-width, 100vw\) \+ 12px\)\)/)

    const headerFiles = [
      'src/renderer/src/App.tsx',
      'src/renderer/src/components/themes/GmailShell.tsx',
      'src/renderer/src/components/themes/OutlookClassicShell.tsx',
      'src/renderer/src/components/PopoutThreadWindow.tsx'
    ]
    for (const relPath of headerFiles) {
      const source = readFileSync(resolve(repoRoot, relPath), 'utf8')
      expect(source, `${relPath} should use app-titlebar-right-inset`).toContain('app-titlebar-right-inset')
      expect(source, `${relPath} should not use rem-based pr-36 for titlebar clearance`).not.toContain('pr-36')
    }
  })

  it('keeps UpdateAvailableButton single-line (whitespace-nowrap) and never swaps blocked git-rebuild modal to View on GitHub', async () => {
    act(() => {
      useAppStore.setState({
        updateStatus: makeMainStatus()
      })
      root.render(React.createElement(UpdateAvailableButton))
    })
    const topBtn = container.querySelector('[data-testid="update-available-button"]') as HTMLButtonElement | null
    expect(topBtn?.className).toContain('whitespace-nowrap')
    expect(topBtn?.className).toContain('shrink-0')

    act(() => {
      useAppStore.setState({
        updateDialogOpen: true,
        updateStatus: makeMainStatus({
          canAutoApply: false,
          applyMode: 'git-rebuild',
          applyBlockedReason: 'Local git working tree has uncommitted changes (src/main/updater.ts).'
        })
      })
      root.render(React.createElement(UpdateModal))
    })

    const modal = container.querySelector('[data-testid="update-modal"]')
    const buttons = Array.from(modal?.querySelectorAll('button') || [])
    expect(buttons.some((b) => b.textContent?.includes('View on GitHub'))).toBe(false)
    const updateBtn = buttons.find((b) => b.textContent?.includes('Update & Restart'))
    expect(updateBtn).toBeDefined()
    expect(updateBtn?.disabled).toBe(true)

    const recheckBtn = buttons.find((b) => b.textContent?.includes('Re-check'))
    expect(recheckBtn).toBeDefined()
    await act(async () => {
      recheckBtn?.click()
    })
    expect(mockGlassmail.checkForUpdates).toHaveBeenCalledWith({
      channel: 'main',
      force: true
    })
  })
})
