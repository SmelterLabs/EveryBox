// @vitest-environment jsdom
import React, { Profiler, act } from 'react'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/renderer/src/components/EmailHtmlBody', () => ({
  EmailHtmlBody: () => null
}))

import * as dateGroups from '../src/renderer/src/utils/dateGroups'
import { App } from '../src/renderer/src/App'
import { SearchBarInput, SEARCH_BAR_DEBOUNCE_MS } from '../src/renderer/src/components/SearchBarInput'
import { Sidebar } from '../src/renderer/src/components/Sidebar'
import { ThreadReader } from '../src/renderer/src/components/ThreadReader'
import {
  RunningVersionBadge,
  UpdateAvailableButton,
  UpdateProgressBanner
} from '../src/renderer/src/components/UpdateControls'
import { GmailShell } from '../src/renderer/src/components/themes/GmailShell'
import { OutlookClassicShell } from '../src/renderer/src/components/themes/OutlookClassicShell'
import {
  THREAD_AI_META_MAX_ENTRIES,
  mergeThreadAiMeta,
  useAppStore
} from '../src/renderer/src/store/useAppStore'
import type {
  Account,
  AppSettings,
  AppUpdateStatus,
  Folder,
  ThreadAIMeta,
  ThreadDetail,
  ThreadSummary,
  Workspace
} from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')
  descriptor?.set?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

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
      ollamaUrl: 'http://127.0.0.1:11434',
      ollamaModel: '',
      lmStudioUrl: 'http://127.0.0.1:1234',
      lmStudioModel: '',
      anthropicModel: 'claude-sonnet-4-5',
      geminiModel: 'gemini-2.5-flash',
      openaiModel: 'gpt-4.1-mini',
      grokModel: 'grok-3-mini',
      responseLanguage: 'auto'
    },
    privacy: {
      blockRemoteImages: true,
      stripTrackingPixels: true,
      trustedImageSenders: []
    },
    mcp: {
      enabled: false,
      allowMutations: false,
      hiddenAccountIds: [],
      hiddenFolders: [],
      hiddenSenders: []
    },
    ...overrides
  }
}

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 'acc-1',
    provider: 'gmail',
    name: 'Work Mail',
    email: 'alex@example.com',
    color: '#3B82F6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    unreadCount: 1,
    totalCount: 10,
    ...overrides
  }
}

function makeFolder(index: number): Folder {
  return {
    id: `folder-${index}`,
    accountId: 'acc-1',
    name: `Project ${index}`,
    path: `Projects/Project ${index}`,
    delimiter: '/',
    role: 'custom',
    unreadCount: index % 3,
    totalCount: 5,
    isHidden: false,
    isPinned: false,
    muteBadge: false
  }
}

function makeThreadSummary(id: string, subject = `Subject ${id}`): ThreadSummary {
  return {
    id,
    accountId: 'acc-1',
    accountColor: '#3B82F6',
    accountEmail: 'alex@example.com',
    subject,
    snippet: `Snippet for ${subject}`,
    participants: [{ name: 'Jordan Lee', email: 'jordan@example.com' }],
    latestFrom: { name: 'Jordan Lee', email: 'jordan@example.com' },
    lastMessageAt: Date.now() - 60_000,
    messageCount: 1,
    isRead: false,
    isStarred: false,
    hasAttachments: false,
    category: 'people',
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: [],
    trackersBlocked: 0
  }
}

function makeThreadDetail(id: string, subject = `Subject ${id}`): ThreadDetail {
  const summary = makeThreadSummary(id, subject)
  return {
    ...summary,
    messages: [
      {
        id: `msg-${id}`,
        accountId: 'acc-1',
        threadId: id,
        remoteId: `rem-${id}`,
        from: { name: 'Jordan Lee', email: 'jordan@example.com' },
        to: [{ name: 'Alex Taylor', email: 'alex@example.com' }],
        cc: [],
        bcc: [],
        subject,
        snippet: summary.snippet,
        bodyText: `Body for ${subject}`,
        bodyHtml: `<p>Body for ${subject}</p>`,
        date: summary.lastMessageAt,
        isRead: false,
        isStarred: false,
        isDraft: false,
        isSent: false,
        folderRole: 'inbox',
        labels: [],
        category: 'people',
        hasAttachments: false,
        attachments: [],
        trackersBlocked: 0
      }
    ]
  }
}

function makeMeta(threadId: string, label = 'fyi'): ThreadAIMeta {
  return {
    threadId,
    accountId: 'acc-1',
    bundle: label as ThreadAIMeta['bundle'],
    priority: 'normal',
    needsReply: false,
    confidence: 0.9,
    providerLabel: 'Local',
    classifiedAt: Date.now(),
    updatedAt: Date.now()
  }
}

function makeUpdateStatus(overrides: Partial<AppUpdateStatus> = {}): AppUpdateStatus {
  return {
    channel: 'stable',
    currentVersion: '0.5.0',
    runningVersionDisplay: 'EveryBox v0.5.0',
    baseTag: 'v0.5.0',
    commitsAhead: 0,
    isGitCheckout: false,
    latestVersion: '0.6.0',
    updateAvailable: true,
    commitsBehind: 0,
    targetVersion: 'v0.6.0',
    targetSummary: 'EveryBox v0.6.0',
    releaseName: 'EveryBox v0.6.0',
    releaseUrl: 'https://github.com/SmelterLabs/EveryBox/releases/tag/v0.6.0',
    canAutoApply: true,
    applyMode: 'installer',
    companionBridgeActive: false,
    checkedAt: Date.now(),
    ...overrides
  }
}

function installMockGlassmail(overrides: Record<string, unknown> = {}) {
  const base: Record<string, unknown> = {
    getSettings: vi.fn(async () => makeSettings()),
    listAccounts: vi.fn(async () => [makeAccount()]),
    listWorkspaces: vi.fn(async () => [] as Workspace[]),
    listFolders: vi.fn(async () => []),
    getMailboxCounts: vi.fn(async () => ({ inbox: 1, inboxTotal: 1 })),
    listSnippets: vi.fn(async () => []),
    listReminders: vi.fn(async () => []),
    listPreDrafts: vi.fn(async () => []),
    listAutopilotRules: vi.fn(async () => []),
    listAutopilotLogs: vi.fn(async () => []),
    listHabitSuggestions: vi.fn(async () => []),
    listSenderProfiles: vi.fn(async () => []),
    listVoiceProfiles: vi.fn(async () => []),
    listThreads: vi.fn(async () => []),
    searchMail: vi.fn(async () => ({ parsed: { raw: '', text: '', pills: [] }, threads: [] })),
    getThread: vi.fn(async () => null),
    getThreadAiMeta: vi.fn(async () => null),
    getThreadAiMetaBatch: vi.fn(async () => ({})),
    reclassifyThread: vi.fn(async () => null),
    listCalendarEvents: vi.fn(async () => []),
    listFailedRemoteMutations: vi.fn(async () => []),
    getContactCount: vi.fn(async () => 0),
    searchContacts: vi.fn(async () => []),
    getMcpConfig: vi.fn(async () => '{}'),
    hasSecret: vi.fn(async () => false),
    detectLocalAI: vi.fn(async () => ({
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
      codexCliAvailable: false,
      antigravityCliAvailable: false,
      apiKeysConfigured: { anthropic: false, gemini: false, openai: false, grok: false },
      cloudModels: { anthropic: [], gemini: [], openai: [], grok: [] }
    })),
    getCompanionStatus: vi.fn(async () => ({
      enabled: false,
      running: false,
      port: 47832,
      hostName: 'workstation',
      urls: [],
      addresses: [],
      hasPairedToken: false,
      devices: [],
      pairingLink: null,
      pairingExpiresAt: null
    })),
    getAppVersion: vi.fn(async () => '0.5.0'),
    getVersionInfo: vi.fn(async () => null),
    onDataUpdated: vi.fn(() => () => undefined),
    onFocusThread: vi.fn(() => () => undefined),
    onPopoutThreadDeleted: vi.fn(() => () => undefined),
    onHabitSuggestion: vi.fn(() => () => undefined),
    onReminderDue: vi.fn(() => () => undefined),
    onUpdateProgress: vi.fn(() => () => undefined),
    onUpdateStatus: vi.fn(() => () => undefined),
    ...overrides
  }
  const api = new Proxy(base, {
    get(target, prop: string) {
      if (prop in target) return target[prop]
      const fn = vi.fn(async () => null)
      target[prop] = fn
      return fn
    }
  })
  ;(window as unknown as { glassmail: typeof api }).glassmail = api
  return api
}

describe('SearchBarInput debounce, immediate Enter, Esc/clear, and external sync', () => {
  const initialState = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.useFakeTimers()
    installMockGlassmail()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    useAppStore.setState(initialState, true)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState(initialState, true)
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('holds local draft state and debounces runSearch calls by 180 ms', async () => {
    const runSearch = vi.fn().mockResolvedValue(undefined)
    const clearSearch = vi.fn().mockResolvedValue(undefined)
    useAppStore.setState({ searchQuery: '', runSearch, clearSearch })

    await act(async () => {
      root.render(React.createElement(SearchBarInput, { placeholder: 'Search emails' }))
    })

    const input = container.querySelector('input[aria-label="Search emails"]') as HTMLInputElement
    expect(input).not.toBeNull()
    expect(SEARCH_BAR_DEBOUNCE_MS).toBe(180)

    for (const partial of ['i', 'in', 'inv', 'invo', 'invoi', 'invoic', 'invoice']) {
      await act(async () => {
        setNativeInputValue(input, partial)
      })
      await act(async () => {
        vi.advanceTimersByTime(30)
      })
    }

    // Input reflects every keystroke immediately while store runSearch has not fired yet
    expect(input.value).toBe('invoice')
    expect(runSearch).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(149)
    })
    expect(runSearch).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(1)
    })
    expect(runSearch).toHaveBeenCalledTimes(1)
    expect(runSearch).toHaveBeenCalledWith('invoice', { immediate: true })
  })

  it('submits immediately on Enter and cancels the pending debounce timer', async () => {
    const runSearch = vi.fn().mockResolvedValue(undefined)
    useAppStore.setState({ searchQuery: '', runSearch })

    await act(async () => {
      root.render(React.createElement(SearchBarInput, { placeholder: 'Search emails' }))
    })

    const input = container.querySelector('input[aria-label="Search emails"]') as HTMLInputElement
    await act(async () => {
      setNativeInputValue(input, 'quarterly report')
    })
    expect(runSearch).not.toHaveBeenCalled()

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(runSearch).toHaveBeenCalledTimes(1)
    expect(runSearch).toHaveBeenCalledWith('quarterly report', { immediate: true })

    // Pending timer must have been cancelled (no duplicate call after 180 ms)
    await act(async () => {
      vi.advanceTimersByTime(300)
    })
    expect(runSearch).toHaveBeenCalledTimes(1)
  })

  it('clears immediately on Escape (blurring input) and on Clear button click without firing stale timers', async () => {
    const runSearch = vi.fn().mockResolvedValue(undefined)
    const clearSearch = vi.fn().mockResolvedValue(undefined)
    useAppStore.setState({ searchQuery: '', runSearch, clearSearch })

    await act(async () => {
      root.render(React.createElement(SearchBarInput, { placeholder: 'Search emails' }))
    })

    const input = container.querySelector('input[aria-label="Search emails"]') as HTMLInputElement
    input.focus()
    expect(document.activeElement).toBe(input)

    await act(async () => {
      setNativeInputValue(input, 'receipt')
    })
    expect(container.querySelector('button[aria-label="Clear search"]')).not.toBeNull()

    // Escape clears immediately, cancels debounce, and blurs
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(input.value).toBe('')
    expect(clearSearch).toHaveBeenCalledTimes(1)
    expect(document.activeElement).not.toBe(input)

    await act(async () => {
      vi.advanceTimersByTime(300)
    })
    expect(runSearch).not.toHaveBeenCalled()

    // Typing again and clicking Clear button also clears immediately and cancels debounce
    await act(async () => {
      setNativeInputValue(input, 'shipping')
    })
    const clearBtn = container.querySelector('button[aria-label="Clear search"]') as HTMLButtonElement
    expect(clearBtn).not.toBeNull()

    await act(async () => {
      clearBtn.click()
    })
    expect(input.value).toBe('')
    expect(clearSearch).toHaveBeenCalledTimes(2)

    await act(async () => {
      vi.advanceTimersByTime(300)
    })
    expect(runSearch).not.toHaveBeenCalled()
  })

  it('syncs local draft from store searchQuery when changed programmatically (sender click, pill dismiss, clear)', async () => {
    const runSearch = vi.fn().mockResolvedValue(undefined)
    useAppStore.setState({ searchQuery: '', runSearch })

    await act(async () => {
      root.render(React.createElement(SearchBarInput, { placeholder: 'Search emails' }))
    })

    const input = container.querySelector('input[aria-label="Search emails"]') as HTMLInputElement

    // Start typing locally (timer pending), then programmatic search arrives from clicking a sender
    await act(async () => {
      setNativeInputValue(input, 'partial')
    })
    await act(async () => {
      useAppStore.setState({ searchQuery: 'from:jordan@example.com' })
    })
    expect(input.value).toBe('from:jordan@example.com')

    // Pending debounce for 'partial' must have been cancelled
    await act(async () => {
      vi.advanceTimersByTime(300)
    })
    expect(runSearch).not.toHaveBeenCalled()

    // Pill dismissal updates store searchQuery -> input reflects new value
    await act(async () => {
      useAppStore.setState({ searchQuery: 'pdf "from jordan"' })
    })
    expect(input.value).toBe('pdf "from jordan"')

    // External clear (e.g. mailbox switch) resets draft to empty
    await act(async () => {
      useAppStore.setState({ searchQuery: '' })
    })
    expect(input.value).toBe('')
  })

  it('cancels a pending debounced search and resets uncommitted draft when switching mailbox, folder, or account within 180ms', async () => {
    const runSearch = vi.fn().mockResolvedValue(undefined)
    useAppStore.setState({
      searchQuery: '',
      activeMailbox: 'inbox',
      activeFolderName: null,
      activeAccountIds: [],
      switchingMailbox: false,
      runSearch
    })

    await act(async () => {
      root.render(React.createElement(SearchBarInput, { placeholder: 'Search emails' }))
    })

    const input = container.querySelector('input[aria-label="Search emails"]') as HTMLInputElement

    // Type query (store searchQuery is still ''), then switch mailbox before 180 ms elapses
    await act(async () => {
      setNativeInputValue(input, 'budget')
    })
    expect(input.value).toBe('budget')

    await act(async () => {
      useAppStore.setState({ activeMailbox: 'sent', switchingMailbox: true })
    })
    expect(input.value).toBe('')

    // Even after debounce window passes, runSearch must NOT fire on top of Sent
    await act(async () => {
      vi.advanceTimersByTime(300)
    })
    expect(runSearch).not.toHaveBeenCalled()

    // Typing while mailbox finish transition (switchingMailbox: true -> false) completes must NOT clobber the new draft
    await act(async () => {
      setNativeInputValue(input, 'report')
    })
    await act(async () => {
      useAppStore.setState({ switchingMailbox: false })
    })
    expect(input.value).toBe('report')

    // Switching to a custom folder cancels the pending draft as well
    await act(async () => {
      useAppStore.setState({ activeFolderName: 'Projects', switchingMailbox: true })
    })
    expect(input.value).toBe('')
    await act(async () => {
      vi.advanceTimersByTime(300)
    })
    expect(runSearch).not.toHaveBeenCalled()

    // Switching account filter also cancels pending uncommitted draft
    await act(async () => {
      useAppStore.setState({ switchingMailbox: false })
      setNativeInputValue(input, 'tax')
    })
    await act(async () => {
      useAppStore.setState({ activeAccountIds: ['acc-1'], switchingMailbox: true })
    })
    expect(input.value).toBe('')
    await act(async () => {
      vi.advanceTimersByTime(300)
    })
    expect(runSearch).not.toHaveBeenCalled()
  })
})

describe('Narrow Zustand selectors, React.memo panes, and search typing render isolation', () => {
  const initialState = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.useFakeTimers()
    installMockGlassmail()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    useAppStore.setState(initialState, true)
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn()
    })
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState(initialState, true)
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('has zero bare unselectorized useAppStore() calls in App, Sidebar, ThreadReader, UpdateControls, GmailShell, and OutlookClassicShell', () => {
    const files = [
      'src/renderer/src/App.tsx',
      'src/renderer/src/components/Sidebar.tsx',
      'src/renderer/src/components/ThreadReader.tsx',
      'src/renderer/src/components/UpdateControls.tsx',
      'src/renderer/src/components/themes/GmailShell.tsx',
      'src/renderer/src/components/themes/OutlookClassicShell.tsx'
    ]
    for (const relPath of files) {
      const src = readFileSync(resolve(process.cwd(), relPath), 'utf8')
      expect(src, `${relPath} must not contain bare useAppStore() calls`).not.toMatch(/useAppStore\(\s*\)/)
    }
  })

  it('does not re-render Sidebar (with expanded folders), ThreadReader, or UpdateControls on search typing or unrelated store updates', async () => {
    const acc = makeAccount()
    const folders = Array.from({ length: 60 }, (_, i) => makeFolder(i))
    const t1 = makeThreadDetail('t-1', 'Alpha')

    useAppStore.setState({
      settings: makeSettings(),
      accounts: [acc],
      folders,
      expandedAccountIds: { 'acc-1': true },
      threads: [makeThreadSummary('t-1', 'Alpha')],
      selectedThreadId: 't-1',
      selectedThread: t1,
      appVersion: '0.5.0',
      updateStatus: makeUpdateStatus(),
      searchQuery: ''
    })

    const onSidebarRender = vi.fn()
    const onReaderRender = vi.fn()
    const onUpdateControlsRender = vi.fn()

    await act(async () => {
      root.render(
        React.createElement(
          'div',
          null,
          React.createElement(SearchBarInput, { placeholder: 'Search emails' }),
          React.createElement(
            Profiler,
            { id: 'Sidebar', onRender: onSidebarRender },
            React.createElement(Sidebar, { width: 244 })
          ),
          React.createElement(
            Profiler,
            { id: 'ThreadReader', onRender: onReaderRender },
            React.createElement(ThreadReader)
          ),
          React.createElement(
            Profiler,
            { id: 'UpdateControls', onRender: onUpdateControlsRender },
            React.createElement(
              React.Fragment,
              null,
              React.createElement(RunningVersionBadge),
              React.createElement(UpdateAvailableButton),
              React.createElement(UpdateProgressBanner)
            )
          )
        )
      )
    })

    const sidebarAfterMount = onSidebarRender.mock.calls.length
    const readerAfterMount = onReaderRender.mock.calls.length
    const updateAfterMount = onUpdateControlsRender.mock.calls.length

    // Rapid 8-char typing inside SearchBarInput must trigger ZERO re-renders in Sidebar, ThreadReader, or UpdateControls
    const input = container.querySelector('input[aria-label="Search emails"]') as HTMLInputElement
    for (const q of ['q', 'qu', 'qua', 'quar', 'quart', 'quarte', 'quarter', 'quarterl']) {
      await act(async () => {
        setNativeInputValue(input, q)
      })
    }

    expect(onSidebarRender.mock.calls.length).toBe(sidebarAfterMount)
    expect(onReaderRender.mock.calls.length).toBe(readerAfterMount)
    expect(onUpdateControlsRender.mock.calls.length).toBe(updateAfterMount)

    // Even when searchQuery, threads, toast, and unrelated threadAiMeta update in store, Sidebar and UpdateControls stay idle,
    // and ThreadReader stays idle when unrelated threadAiMeta changes
    await act(async () => {
      useAppStore.setState({
        searchQuery: 'quarterl',
        threads: [makeThreadSummary('t-2', 'Beta')],
        toast: { id: 1, message: 'Toast', durationMs: 3000 },
        threadAiMeta: { 't-other': makeMeta('t-other', 'finance') }
      })
    })

    expect(onSidebarRender.mock.calls.length).toBe(sidebarAfterMount)
    expect(onReaderRender.mock.calls.length).toBe(readerAfterMount)
    expect(onUpdateControlsRender.mock.calls.length).toBe(updateAfterMount)
  })

  it('isolates search typing inside GmailShell and OutlookClassicShell so shells do not re-render per keystroke', async () => {
    const acc = makeAccount()
    const searchRef = React.createRef<HTMLInputElement | null>()

    for (const [uiTheme, Component, ariaLabel] of [
      ['gmail', GmailShell, 'Search mail'],
      ['outlook-classic', OutlookClassicShell, 'Search']
    ] as const) {
      await act(async () => {
        useAppStore.setState({
          ...initialState,
          settings: makeSettings({ uiTheme }),
          accounts: [acc],
          folders: Array.from({ length: 40 }, (_, i) => makeFolder(i)),
          threads: [makeThreadSummary('t-1', 'Quarterly plan')],
          selectedThreadId: null,
          selectedThread: null,
          searchQuery: ''
        })
      })

      const dateGroupsSpy = vi.spyOn(dateGroups, 'dateGroupsKey')
      await act(async () => {
        root.render(React.createElement(Component, { searchInputRef: searchRef }))
      })

      const rendersAfterMount = dateGroupsSpy.mock.calls.length
      expect(rendersAfterMount).toBeGreaterThan(0)
      const input = container.querySelector(`input[aria-label="${ariaLabel}"]`) as HTMLInputElement
      expect(input, `${uiTheme} search input should render`).not.toBeNull()

      for (const q of ['b', 'bu', 'bud', 'budg', 'budge', 'budget', 'budget ', 'budget2']) {
        await act(async () => {
          setNativeInputValue(input, q)
        })
      }

      expect(input.value).toBe('budget2')
      expect(dateGroupsSpy.mock.calls.length).toBe(rendersAfterMount)
      dateGroupsSpy.mockRestore()

      await act(async () => {
        root.render(null)
      })
    }
  })
})

describe('Conditional overlay mounting and global shortcut preservation in App', () => {
  const initialState = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    installMockGlassmail()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn()
    })
    useAppStore.setState(initialState, true)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState(initialState, true)
    vi.restoreAllMocks()
  })

  it('conditionally mounts closed overlays only when open while keeping Ctrl+K, Ctrl+,, ?, V, and UpdateModal working', async () => {
    const t1 = makeThreadDetail('t-1', 'Project kickoff')
    useAppStore.setState({
      bootstrap: vi.fn().mockResolvedValue(undefined),
      checkForUpdates: vi.fn().mockResolvedValue(null),
      settings: makeSettings(),
      accounts: [makeAccount()],
      threads: [makeThreadSummary('t-1', 'Project kickoff')],
      visibleThreadIds: ['t-1'],
      selectedThreadId: 't-1',
      selectedThread: t1,
      updateStatus: makeUpdateStatus(),
      commandPaletteOpen: false,
      settingsOpen: false,
      shortcutHelpOpen: false,
      updateDialogOpen: false,
      moveToPopover: null,
      confirmDialog: null
    })

    await act(async () => {
      root.render(React.createElement(App))
    })

    // All closed overlays are unmounted initially
    expect(container.querySelector('input[placeholder*="Type a command"]')).toBeNull()
    expect(container.querySelector('#shortcut-help-title')).toBeNull()
    expect(container.querySelector('[data-testid="update-modal"]')).toBeNull()
    expect(container.querySelector('#confirm-modal-title')).toBeNull()

    // Ctrl+K still opens CommandPalette even though CommandPalette was unmounted while closed
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))
    })
    expect(useAppStore.getState().commandPaletteOpen).toBe(true)
    const paletteInput = container.querySelector('input[placeholder*="Type a command"]') as HTMLInputElement | null
    expect(paletteInput).not.toBeNull()

    // Escape inside CommandPalette closes & unmounts it
    await act(async () => {
      paletteInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(useAppStore.getState().commandPaletteOpen).toBe(false)
    expect(container.querySelector('input[placeholder*="Type a command"]')).toBeNull()

    // '?' opens ShortcutHelpModal and mounts its dialog; '?' again unmounts it
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true }))
    })
    expect(useAppStore.getState().shortcutHelpOpen).toBe(true)
    expect(container.querySelector('#shortcut-help-title')).not.toBeNull()

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(useAppStore.getState().shortcutHelpOpen).toBe(false)
    expect(container.querySelector('#shortcut-help-title')).toBeNull()

    // 'v' opens MoveToFolderModal and mounts it
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true }))
    })
    expect(useAppStore.getState().moveToPopover?.open).toBe(true)
    expect(container.textContent).toContain('Move to')

    await act(async () => {
      useAppStore.getState().closeMoveToPopover()
    })
    expect(useAppStore.getState().moveToPopover).toBeNull()

    // Ctrl+, opens SettingsModal and mounts it
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, bubbles: true }))
    })
    expect(useAppStore.getState().settingsOpen).toBe(true)

    await act(async () => {
      useAppStore.getState().closeSettings()
    })
    expect(useAppStore.getState().settingsOpen).toBe(false)

    // Opening UpdateModal mounts it; closing unmounts it
    await act(async () => {
      useAppStore.getState().openUpdateDialog()
    })
    expect(container.querySelector('[data-testid="update-modal"]')).not.toBeNull()

    await act(async () => {
      useAppStore.getState().closeUpdateDialog()
    })
    expect(container.querySelector('[data-testid="update-modal"]')).toBeNull()
  })
})

describe('threadAiMeta 2,000-entry LRU/FIFO cap and eviction', () => {
  const initialState = useAppStore.getState()

  beforeEach(() => {
    useAppStore.setState(initialState, true)
  })

  afterEach(() => {
    useAppStore.setState(initialState, true)
    vi.restoreAllMocks()
  })

  it('caps threadAiMeta at 2,000 entries and evicts the oldest entries first', () => {
    expect(THREAD_AI_META_MAX_ENTRIES).toBe(2000)

    let cache: Record<string, ThreadAIMeta> = {}
    // Insert 2,050 entries in 41 batches of 50
    for (let batchIdx = 0; batchIdx < 41; batchIdx++) {
      const batch: Record<string, ThreadAIMeta> = {}
      for (let i = 0; i < 50; i++) {
        const id = `thread-${batchIdx * 50 + i}`
        batch[id] = makeMeta(id)
      }
      cache = mergeThreadAiMeta(cache, batch)
    }

    const keys = Object.keys(cache)
    expect(keys.length).toBe(2000)
    // Oldest 50 evicted
    for (let i = 0; i < 50; i++) {
      expect(cache[`thread-${i}`]).toBeUndefined()
    }
    // Newest 2,000 retained
    expect(cache['thread-50']).toBeDefined()
    expect(cache['thread-2049']).toBeDefined()
  })

  it('refreshes LRU recency on re-insertion and preserves insertion order for numeric-string IDs', () => {
    let cache: Record<string, ThreadAIMeta> = {}
    cache = mergeThreadAiMeta(
      cache,
      { '1': makeMeta('1'), '2': makeMeta('2'), '3': makeMeta('3') },
      3
    )
    // Touch '1' so '2' becomes the oldest entry
    cache = mergeThreadAiMeta(cache, { '1': makeMeta('1', 'action') }, 3)
    // Insert '4' -> should evict '2', keeping '1', '3', '4'
    cache = mergeThreadAiMeta(cache, { '4': makeMeta('4') }, 3)

    expect(Object.keys(cache)).toHaveLength(3)
    expect(cache['2']).toBeUndefined()
    expect(cache['1']?.bundle).toBe('action')
    expect(cache['3']).toBeDefined()
    expect(cache['4']).toBeDefined()

    // Empty batch returns exact same object reference
    expect(mergeThreadAiMeta(cache, {}, 3)).toBe(cache)
  })

  it('evicts old entries via loadThreadAiMetaBatch and transparently re-fetches evicted threads when revisited', async () => {
    const getThreadAiMetaBatch = vi.fn(async (ids: string[]) => {
      const out: Record<string, ThreadAIMeta> = {}
      for (const id of ids) out[id] = makeMeta(id)
      return out
    })
    const getThreadAiMeta = vi.fn(async (id: string) => makeMeta(id, 'action'))
    const getThread = vi.fn(async (id: string) => makeThreadDetail(id))

    installMockGlassmail({
      getThreadAiMetaBatch,
      getThreadAiMeta,
      getThread
    })

    // Fill store beyond 2,000 via batched loads
    const firstBatch = Array.from({ length: 1200 }, (_, i) => `t-${i}`)
    const secondBatch = Array.from({ length: 900 }, (_, i) => `t-${1200 + i}`)
    await useAppStore.getState().loadThreadAiMetaBatch(firstBatch)
    await useAppStore.getState().loadThreadAiMetaBatch(secondBatch)

    const afterOverflow = useAppStore.getState().threadAiMeta
    expect(Object.keys(afterOverflow)).toHaveLength(THREAD_AI_META_MAX_ENTRIES)
    expect(afterOverflow['t-0']).toBeUndefined()
    expect(afterOverflow['t-99']).toBeUndefined()
    expect(afterOverflow['t-100']).toBeDefined()
    expect(afterOverflow['t-2099']).toBeDefined()

    // Revisiting an evicted thread via selectThread re-fetches its metadata and keeps cache bounded at 2,000
    await useAppStore.getState().selectThread('t-0', { markRead: false })
    await Promise.resolve()
    await Promise.resolve()

    expect(getThreadAiMeta).toHaveBeenCalledWith('t-0')
    const afterRevisit = useAppStore.getState().threadAiMeta
    expect(Object.keys(afterRevisit)).toHaveLength(THREAD_AI_META_MAX_ENTRIES)
    expect(afterRevisit['t-0']?.bundle).toBe('action')
    expect(afterRevisit['t-100']).toBeUndefined()
  })
})
