// @vitest-environment jsdom
import React, { act } from 'react'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB, DEFAULT_SETTINGS } from '../src/main/db/database'
import { seedDemoDataIfEmpty } from '../src/main/db/seed'
import { handleToolCall } from '../src/main/mcp/tools'
import { widenedMcpVisibility } from '../src/main/security/ipc-input'
import { SettingsModal } from '../src/renderer/src/components/SettingsModal'
import { DEFAULT_MCP_HIDDEN_FOLDERS } from '../src/renderer/src/components/settings/McpAgentsTab'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings, Folder, MCPSettings } from '../src/shared/types'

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
      ollamaUrl: 'http://localhost:11434',
      ollamaModel: '',
      lmStudioUrl: 'http://localhost:1234',
      lmStudioModel: '',
      anthropicModel: 'claude-sonnet-4-5',
      geminiModel: 'gemini-2.5-flash',
      openaiModel: 'gpt-4.1-mini',
      responseLanguage: 'auto'
    },
    privacy: {
      blockRemoteImages: true,
      stripTrackingPixels: true,
      trustedImageSenders: []
    },
    mcp: {
      enabled: true,
      hiddenAccountIds: [],
      hiddenFolders: [...DEFAULT_MCP_HIDDEN_FOLDERS],
      hiddenSenders: []
    },
    ...overrides
  }
}

function makeAccount(id: string, name: string, email: string): Account {
  return {
    id,
    name,
    email,
    provider: 'gmail',
    color: id === 'acc-1' ? '#3b82f6' : '#2563eb',
    icon: 'briefcase',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle'
  }
}

function makeFolder(id: string, accountId: string, name: string, role: Folder['role'] = 'custom'): Folder {
  return {
    id,
    accountId,
    name,
    path: name,
    role,
    unreadCount: 0,
    totalCount: 1,
    isHidden: false
  }
}

describe('MCP visibility Settings UI wiring & persistence', () => {
  const initialState = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root
  let saveSettingsMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    saveSettingsMock = vi.fn().mockImplementation(async (next: AppSettings) => {
      useAppStore.setState({ settings: next })
      return true
    })
    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      getMcpConfig: vi.fn().mockResolvedValue('{"mcpServers":{"everybox":{}}}'),
      copyMcpConfig: vi.fn().mockResolvedValue(undefined),
      getCompanionStatus: vi.fn().mockResolvedValue(null),
      detectLocalAI: vi.fn().mockResolvedValue(null),
      listSenderRules: vi.fn().mockResolvedValue([])
    }
    useAppStore.setState({
      ...initialState,
      settingsOpen: true,
      settingsInitialTab: 'mcp',
      settings: makeSettings(),
      accounts: [
        makeAccount('acc-1', 'Work', 'work@example.com'),
        makeAccount('acc-2', 'Personal', 'personal@example.com')
      ],
      folders: [
        makeFolder('f-legal', 'acc-1', 'Legal'),
        makeFolder('f-taxes', 'acc-2', 'Taxes')
      ],
      snippets: [],
      saveSettings: saveSettingsMock,
      refreshAll: vi.fn().mockResolvedValue(undefined),
      showToast: vi.fn()
    })
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState(initialState, true)
    vi.restoreAllMocks()
  })

  it('edits hiddenAccountIds, hiddenFolders (preserving defaults), and hiddenSenders via Settings › MCP Agents', async () => {
    await act(async () => {
      root.render(React.createElement(SettingsModal))
    })

    // Defaults: junk, trash, drafts start hidden (checked=true)
    for (const role of DEFAULT_MCP_HIDDEN_FOLDERS) {
      const sw = container.querySelector(`[data-testid="mcp-folder-toggle-${role}"]`)
      expect(sw?.getAttribute('aria-checked')).toBe('true')
    }
    expect(container.querySelector('[data-testid="mcp-restore-default-folders-btn"]')).toBeNull()

    // 1. Hide an account -> adds its id to hiddenAccountIds while preserving default hiddenFolders
    const personalToggle = container.querySelector('[data-testid="mcp-account-toggle-acc-2"]') as HTMLButtonElement
    expect(personalToggle.getAttribute('aria-checked')).toBe('true')
    await act(async () => {
      personalToggle.click()
    })
    expect(saveSettingsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mcp: expect.objectContaining({
          hiddenAccountIds: ['acc-2'],
          hiddenFolders: ['junk', 'trash', 'drafts']
        })
      })
    )

    // Re-share that account -> removes its id from hiddenAccountIds
    const personalToggleAfter = container.querySelector('[data-testid="mcp-account-toggle-acc-2"]') as HTMLButtonElement
    expect(personalToggleAfter.getAttribute('aria-checked')).toBe('false')
    await act(async () => {
      personalToggleAfter.click()
    })
    expect(saveSettingsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mcp: expect.objectContaining({ hiddenAccountIds: [] })
      })
    )

    // 2. Quick-hide a custom folder and add another custom folder via input
    const legalChip = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Legal'
    ) as HTMLButtonElement | undefined
    expect(legalChip).toBeDefined()
    await act(async () => {
      legalChip!.click()
    })
    expect(useAppStore.getState().settings?.mcp.hiddenFolders).toEqual(['junk', 'trash', 'drafts', 'Legal'])

    const folderInput = container.querySelector('[data-testid="mcp-hidden-folder-input"]') as HTMLInputElement
    const folderSubmit = container.querySelector('[data-testid="mcp-add-hidden-folder-btn"]') as HTMLButtonElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(folderInput, 'Board/Confidential')
      folderInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      folderSubmit.click()
    })
    expect(useAppStore.getState().settings?.mcp.hiddenFolders).toEqual([
      'junk',
      'trash',
      'drafts',
      'Legal',
      'Board/Confidential'
    ])

    // Unhide drafts -> Restore defaults button appears and restores only the missing default
    const draftsToggle = container.querySelector('[data-testid="mcp-folder-toggle-drafts"]') as HTMLButtonElement
    await act(async () => {
      draftsToggle.click()
    })
    expect(useAppStore.getState().settings?.mcp.hiddenFolders).toEqual(['junk', 'trash', 'Legal', 'Board/Confidential'])

    const restoreBtn = container.querySelector('[data-testid="mcp-restore-default-folders-btn"]') as HTMLButtonElement
    expect(restoreBtn).not.toBeNull()
    await act(async () => {
      restoreBtn.click()
    })
    expect(useAppStore.getState().settings?.mcp.hiddenFolders).toEqual([
      'junk',
      'trash',
      'Legal',
      'Board/Confidential',
      'drafts'
    ])

    // Remove a custom hidden folder
    const removeLegal = container.querySelector('button[aria-label="Unhide folder Legal"]') as HTMLButtonElement
    await act(async () => {
      removeLegal.click()
    })
    expect(useAppStore.getState().settings?.mcp.hiddenFolders).toEqual([
      'junk',
      'trash',
      'Board/Confidential',
      'drafts'
    ])

    // 3. Add and remove hidden senders/domains (with case-insensitive dedupe)
    const senderInput = container.querySelector('[data-testid="mcp-hidden-sender-input"]') as HTMLInputElement
    const senderSubmit = container.querySelector('[data-testid="mcp-add-hidden-sender-btn"]') as HTMLButtonElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(senderInput, '@legal.example')
      senderInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      senderSubmit.click()
    })
    expect(useAppStore.getState().settings?.mcp.hiddenSenders).toEqual(['@legal.example'])

    const removeSender = container.querySelector('button[aria-label="Unhide sender @legal.example"]') as HTMLButtonElement
    await act(async () => {
      removeSender.click()
    })
    expect(useAppStore.getState().settings?.mcp.hiddenSenders).toEqual([])
  })

  it('reverts draft UI state cleanly when a visibility-widening save is declined', async () => {
    saveSettingsMock.mockResolvedValueOnce(false)
    useAppStore.setState({
      settings: makeSettings({
        mcp: {
          enabled: true,
          hiddenAccountIds: ['acc-2'],
          hiddenFolders: ['junk', 'trash', 'drafts'],
          hiddenSenders: []
        }
      })
    })

    await act(async () => {
      root.render(React.createElement(SettingsModal))
    })

    const toggle = container.querySelector('[data-testid="mcp-account-toggle-acc-2"]') as HTMLButtonElement
    expect(toggle.getAttribute('aria-checked')).toBe('false')

    await act(async () => {
      toggle.click()
    })

    // Since main-process confirmation was declined, switch snaps back to Hidden (false)
    const toggleAfter = container.querySelector('[data-testid="mcp-account-toggle-acc-2"]') as HTMLButtonElement
    expect(toggleAfter.getAttribute('aria-checked')).toBe('false')
    expect(useAppStore.getState().settings?.mcp.hiddenAccountIds).toEqual(['acc-2'])
  })
})

describe('MCP CSPRNG boundary tags and dead write-permission cleanup', () => {
  let dir: string
  let db: GlassmailDB

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'everybox-mcp-sec-'))
    db = new GlassmailDB(dir)
    seedDemoDataIfEmpty(db)
  })

  afterEach(() => {
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('generates 16-hex-char CSPRNG boundary tags without calling Math.random()', () => {
    const toolsSrc = readFileSync(resolve(__dirname, '../src/main/mcp/tools.ts'), 'utf8')
    expect(toolsSrc).not.toContain('Math.random')
    expect(toolsSrc).toContain('randomBytes')

    const s = db.getSettings()
    db.saveSettings({ ...s, mcp: { ...s.mcp, enabled: true, hiddenFolders: [] } })

    const mathRandomSpy = vi.spyOn(Math, 'random')
    const first = handleToolCall(db, 'search_mail', { query: '' }) as { threads: { subject: string }[] }
    const second = handleToolCall(db, 'search_mail', { query: '' }) as { threads: { subject: string }[] }

    expect(mathRandomSpy).not.toHaveBeenCalled()
    expect(first.threads.length).toBeGreaterThan(0)

    const tag1 = /^<(email_content_[0-9a-f]{16})>.*<\/\1>$/.exec(first.threads[0].subject)?.[1]
    const tag2 = /^<(email_content_[0-9a-f]{16})>.*<\/\1>$/.exec(second.threads[0].subject)?.[1]
    expect(tag1).toBeTruthy()
    expect(tag2).toBeTruthy()
    expect(tag1).not.toBe(tag2)
  })

  it('removes dead allowMutations from defaults, strips legacy persisted keys, and preserves visibility-widening consent', () => {
    expect('allowMutations' in DEFAULT_SETTINGS.mcp).toBe(false)
    expect(DEFAULT_SETTINGS.mcp.hiddenFolders).toEqual(['junk', 'trash', 'drafts'])

    // Simulate a legacy app_settings row containing allowMutations: true
    db.setRawKv(
      'app_settings',
      JSON.stringify({
        mcp: {
          enabled: true,
          allowMutations: true,
          hiddenAccountIds: ['acc-1'],
          hiddenFolders: ['junk', 'trash', 'drafts'],
          hiddenSenders: ['@secret.example']
        }
      })
    )
    const loaded = db.getSettings()
    expect('allowMutations' in (loaded.mcp as unknown as Record<string, unknown>)).toBe(false)
    expect(loaded.mcp).toEqual({
      enabled: true,
      hiddenAccountIds: ['acc-1'],
      hiddenFolders: ['junk', 'trash', 'drafts'],
      hiddenSenders: ['@secret.example']
    })

    // widenedMcpVisibility still flags enabling MCP or unhiding accounts/folders/senders,
    // and ignores any legacy allowMutations property cleanly.
    const prev: MCPSettings = {
      enabled: false,
      hiddenAccountIds: ['acc-1'],
      hiddenFolders: ['junk', 'trash', 'drafts'],
      hiddenSenders: ['@secret.example']
    }
    expect(
      widenedMcpVisibility(
        prev,
        { ...prev, allowMutations: true } as unknown as MCPSettings
      )
    ).toEqual([])
    expect(widenedMcpVisibility(prev, { ...prev, enabled: true })).toEqual([
      'enabling local AI agent (MCP) access'
    ])
    expect(widenedMcpVisibility(prev, { ...prev, hiddenFolders: ['junk', 'trash'] })).toEqual([
      'unhiding folder drafts'
    ])
  })
})
