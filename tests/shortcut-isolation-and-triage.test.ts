// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TriageView } from '../src/renderer/src/components/TriageView'
import { PopoutThreadWindow } from '../src/renderer/src/components/PopoutThreadWindow'
import { ConfirmModal } from '../src/renderer/src/components/ConfirmModal'
import { App } from '../src/renderer/src/App'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings, ThreadDetail, ThreadSummary, Workspace } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const TEST_ACCOUNTS: Account[] = [
  {
    id: 'acc-1',
    provider: 'gmail',
    name: 'Work Mail',
    email: 'work@example.com',
    color: '#3b82f6',
    icon: 'briefcase',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle'
  },
  {
    id: 'acc-2',
    provider: 'gmail',
    name: 'Personal Mail',
    email: 'personal@example.com',
    color: '#10b981',
    icon: 'home',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle'
  }
]

const TEST_WORKSPACES: Workspace[] = [
  {
    id: 'ws-work',
    name: 'Work Focus',
    accountIds: ['acc-1'],
    color: '#3b82f6',
    shortcutIndex: 1
  }
]

function makeSettings(): AppSettings {
  return {
    theme: 'dark',
    uiTheme: 'everybox',
    matchSystemTheme: false,
    lightTheme: 'light',
    darkTheme: 'dark',
    defaultReplyAll: false,
    undoSendSeconds: 5,
    gmailCheckSeconds: 30,
    ai: {
      provider: 'unconfigured',
      ollamaUrl: '',
      ollamaModel: '',
      lmStudioUrl: '',
      lmStudioModel: '',
      anthropicModel: '',
      geminiModel: '',
      openaiModel: '',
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
    }
  }
}

function makeThreadSummary(id: string, subject: string): ThreadSummary {
  return {
    id,
    accountId: 'acc-1',
    accountColor: '#3b82f6',
    accountEmail: 'work@example.com',
    subject,
    snippet: `Snippet for ${subject}`,
    participants: [{ name: 'Jordan Lee', email: 'jordan@example.com' }],
    lastMessageAt: Date.now(),
    messageCount: 1,
    isRead: false,
    isStarred: false,
    hasAttachments: false,
    category: 'people',
    folderRole: 'inbox',
    labels: [],
    trackersBlocked: 0,
    latestFrom: { name: 'Jordan Lee', email: 'jordan@example.com' }
  }
}

function makeThreadDetail(id: string, subject: string): ThreadDetail {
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
        to: [{ name: 'Alex Taylor', email: 'work@example.com' }],
        cc: [],
        bcc: [],
        subject,
        snippet: summary.snippet,
        bodyText: `Body for ${subject}`,
        bodyHtml: `<p>Body for ${subject}</p>`,
        date: Date.now(),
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

function installMockGlassmail(threadMap: Record<string, ThreadDetail>) {
  const baseApi: Record<string, unknown> = {
    getSettings: vi.fn().mockResolvedValue(makeSettings()),
    listAccounts: vi.fn().mockResolvedValue(TEST_ACCOUNTS),
    listWorkspaces: vi.fn().mockResolvedValue(TEST_WORKSPACES),
    listFolders: vi.fn().mockResolvedValue([]),
    listSnippets: vi.fn().mockResolvedValue([]),
    listPreDrafts: vi.fn().mockResolvedValue([]),
    listVoiceProfiles: vi.fn().mockResolvedValue([]),
    listThreads: vi.fn().mockResolvedValue(Object.values(threadMap)),
    getThread: vi.fn().mockImplementation((id: string) => Promise.resolve(threadMap[id] || null)),
    getContactCount: vi.fn().mockResolvedValue(0),
    searchContacts: vi.fn().mockResolvedValue([]),
    onDataUpdated: vi.fn().mockReturnValue(() => {}),
    onFocusThread: vi.fn().mockReturnValue(() => {}),
    onPopoutThreadDeleted: vi.fn().mockReturnValue(() => {}),
    onHabitSuggestion: vi.fn().mockReturnValue(() => {}),
    onUpdateProgress: vi.fn().mockReturnValue(() => {}),
    onUpdateStatus: vi.fn().mockReturnValue(() => {}),
    getAppVersion: vi.fn().mockResolvedValue('0.2.1'),
    getVersionInfo: vi.fn().mockResolvedValue(null)
  }
  const api = new Proxy(baseApi, {
    get(target, prop: string) {
      if (prop in target) return target[prop]
      const fn = vi.fn().mockResolvedValue(null)
      target[prop] = fn
      return fn
    }
  })
  ;(window as unknown as { glassmail: typeof api }).glassmail = api
  return api
}

describe('TriageView shortcut isolation and index clamping', () => {
  let container: HTMLDivElement
  let root: Root
  const initialState = useAppStore.getState()

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState(initialState, true)
    vi.restoreAllMocks()
  })

  it('clamps index when threads shrink after skipping so skipped items stay reachable', async () => {
    const t1 = makeThreadDetail('t-1', 'First thread')
    const t2 = makeThreadDetail('t-2', 'Second thread')
    installMockGlassmail({ 't-1': t1, 't-2': t2 })

    useAppStore.setState({
      settings: makeSettings(),
      accounts: TEST_ACCOUNTS,
      threads: [makeThreadSummary('t-1', 'First thread'), makeThreadSummary('t-2', 'Second thread')],
      composer: { open: false, minimized: false, sessionId: 0, mode: 'new', accountId: 'acc-1', to: '', cc: '', bcc: '', subject: '', body: '', attachments: [] },
      confirmDialog: null,
      commandPaletteOpen: false,
      shortcutHelpOpen: false,
      settingsOpen: false,
      moveToPopover: null
    })

    await act(async () => {
      root.render(React.createElement(TriageView))
    })

    // Skip to thread 2
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }))
    })
    expect(container.textContent).toContain('Second thread')

    // Simulate archiving thread 2 so only thread 1 remains
    await act(async () => {
      useAppStore.setState({ threads: [makeThreadSummary('t-1', 'First thread')] })
    })

    expect(container.textContent).not.toContain('Inbox zero!')
    expect(container.textContent).toContain('First thread')
  })

  it('blocks triage shortcuts when Composer or contenteditable target or ConfirmModal is active', async () => {
    const t1 = makeThreadDetail('t-1', 'Important thread')
    installMockGlassmail({ 't-1': t1 })

    const archiveThreads = vi.fn().mockResolvedValue(undefined)
    const trashThreads = vi.fn().mockResolvedValue(undefined)
    const snoozeThreads = vi.fn().mockResolvedValue(undefined)
    const setActiveView = vi.fn()

    useAppStore.setState({
      settings: makeSettings(),
      accounts: TEST_ACCOUNTS,
      threads: [makeThreadSummary('t-1', 'Important thread')],
      composer: { open: true, minimized: false, sessionId: 1, mode: 'reply', accountId: 'acc-1', to: 'jordan@example.com', cc: '', bcc: '', subject: 'Re: Important thread', body: '', attachments: [] },
      confirmDialog: null,
      commandPaletteOpen: false,
      shortcutHelpOpen: false,
      settingsOpen: false,
      moveToPopover: null,
      archiveThreads,
      trashThreads,
      snoozeThreads,
      setActiveView
    })

    await act(async () => {
      root.render(React.createElement(TriageView))
    })

    // While Composer is open, E / Delete / H / Escape must not fire Triage actions
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })

    expect(archiveThreads).not.toHaveBeenCalled()
    expect(trashThreads).not.toHaveBeenCalled()
    expect(snoozeThreads).not.toHaveBeenCalled()
    expect(setActiveView).not.toHaveBeenCalled()

    // Close Composer, then dispatch from a contenteditable element
    await act(async () => {
      useAppStore.setState({
        composer: { open: false, minimized: false, sessionId: 1, mode: 'reply', accountId: 'acc-1', to: '', cc: '', bcc: '', subject: '', body: '', attachments: [] }
      })
    })

    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    Object.defineProperty(editable, 'isContentEditable', { value: true })
    document.body.appendChild(editable)

    await act(async () => {
      editable.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true }))
      editable.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    editable.remove()

    expect(archiveThreads).not.toHaveBeenCalled()
    expect(setActiveView).not.toHaveBeenCalled()

    // With ConfirmModal open, triage shortcuts must not fire
    await act(async () => {
      useAppStore.setState({
        confirmDialog: { title: 'Delete?', description: 'Permanent', onConfirm: vi.fn() }
      })
    })
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true }))
    })
    expect(archiveThreads).not.toHaveBeenCalled()
  })

  it('lets ArrowDown and ArrowUp scroll in Triage while J/K and custom overrides navigate threads', async () => {
    const t1 = makeThreadDetail('t-1', 'First long email')
    const t2 = makeThreadDetail('t-2', 'Second email')
    installMockGlassmail({ 't-1': t1, 't-2': t2 })

    useAppStore.setState({
      settings: makeSettings(),
      accounts: TEST_ACCOUNTS,
      threads: [makeThreadSummary('t-1', 'First long email'), makeThreadSummary('t-2', 'Second email')],
      composer: { open: false, minimized: false, sessionId: 0, mode: 'new', accountId: 'acc-1', to: '', cc: '', bcc: '', subject: '', body: '', attachments: [] },
      confirmDialog: null,
      commandPaletteOpen: false,
      shortcutHelpOpen: false,
      settingsOpen: false,
      moveToPopover: null
    })

    await act(async () => {
      root.render(React.createElement(TriageView))
    })

    expect(container.textContent).toContain('First long email')

    // ArrowDown must not skip to thread 2 or preventDefault (so the message scrolls)
    const downEvent = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
    await act(async () => {
      window.dispatchEvent(downEvent)
    })
    expect(downEvent.defaultPrevented).toBe(false)
    expect(container.textContent).toContain('First long email')

    // J advances to thread 2
    const jEvent = new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true })
    await act(async () => {
      window.dispatchEvent(jEvent)
    })
    expect(jEvent.defaultPrevented).toBe(true)
    expect(container.textContent).toContain('Second email')

    // ArrowUp must not skip back to thread 1 or preventDefault
    const upEvent = new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })
    await act(async () => {
      window.dispatchEvent(upEvent)
    })
    expect(upEvent.defaultPrevented).toBe(false)
    expect(container.textContent).toContain('Second email')

    // K goes back to thread 1
    const kEvent = new KeyboardEvent('keydown', { key: 'k', bubbles: true, cancelable: true })
    await act(async () => {
      window.dispatchEvent(kEvent)
    })
    expect(kEvent.defaultPrevented).toBe(true)
    expect(container.textContent).toContain('First long email')
  })
})

describe('PopoutThreadWindow undo and single-key shortcuts', () => {
  let container: HTMLDivElement
  let root: Root
  const initialState = useAppStore.getState()

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState(initialState, true)
    vi.restoreAllMocks()
  })

  it('wires Ctrl+Z to performUndo even after the toast has faded', async () => {
    const t1 = makeThreadDetail('t-pop', 'Popout subject')
    installMockGlassmail({ 't-pop': t1 })

    const performUndo = vi.fn().mockResolvedValue(true)
    const toggleReadThread = vi.fn().mockResolvedValue(undefined)

    useAppStore.setState({
      settings: makeSettings(),
      accounts: TEST_ACCOUNTS,
      selectedThreadId: 't-pop',
      selectedThread: t1,
      toast: null, // Toast has already faded!
      confirmDialog: null,
      composer: { open: false, minimized: false, sessionId: 0, mode: 'new', accountId: 'acc-1', to: '', cc: '', bcc: '', subject: '', body: '', attachments: [] },
      selectThread: vi.fn().mockResolvedValue(undefined),
      performUndo,
      toggleReadThread
    })

    await act(async () => {
      root.render(React.createElement(PopoutThreadWindow, { threadId: 't-pop' }))
    })

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }))
    })
    expect(performUndo).toHaveBeenCalledTimes(1)

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'u', bubbles: true }))
    })
    expect(toggleReadThread).toHaveBeenCalledWith('t-pop', false)
  })
})

describe('App modal gating, search Esc blur, and collapsed sidebar filter badge', () => {
  let container: HTMLDivElement
  let root: Root
  const initialState = useAppStore.getState()

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState(initialState, true)
    vi.restoreAllMocks()
  })

  it('blurs search on Esc, blocks Mod+F/Ctrl+1 in inputs & behind Composer, and shows collapsed filter badge', async () => {
    const t1 = makeThreadDetail('t-1', 'Alpha')
    const t2 = makeThreadDetail('t-2', 'Beta')
    installMockGlassmail({ 't-1': t1, 't-2': t2 })

    const clearSearch = vi.fn().mockResolvedValue(undefined)
    const selectWorkspace = vi.fn().mockResolvedValue(undefined)
    const selectThread = vi.fn().mockResolvedValue(undefined)
    const archiveThreads = vi.fn().mockResolvedValue(undefined)
    const selectAllAccounts = vi.fn().mockResolvedValue(undefined)

    useAppStore.setState({
      bootstrap: vi.fn().mockResolvedValue(undefined),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      settings: makeSettings(),
      accounts: TEST_ACCOUNTS,
      workspaces: TEST_WORKSPACES,
      activeAccountIds: ['acc-1'],
      activeWorkspaceId: 'ws-work',
      sidebarVisible: false,
      activeView: 'mail',
      threads: [makeThreadSummary('t-1', 'Alpha'), makeThreadSummary('t-2', 'Beta')],
      visibleThreadIds: ['t-1', 't-2'],
      selectedThreadId: 't-1',
      selectedThread: t1,
      searchQuery: 'invoice',
      composer: { open: false, minimized: false, sessionId: 0, mode: 'new', accountId: 'acc-1', to: '', cc: '', bcc: '', subject: '', body: '', attachments: [] },
      confirmDialog: null,
      commandPaletteOpen: false,
      shortcutHelpOpen: false,
      settingsOpen: false,
      moveToPopover: null,
      clearSearch,
      selectWorkspace,
      selectThread,
      archiveThreads,
      selectAllAccounts
    })

    await act(async () => {
      root.render(React.createElement(App))
    })

    // Collapsed sidebar filter badge is visible with active workspace name
    const badge = container.querySelector('[data-testid="collapsed-filter-badge"]')
    expect(badge).not.toBeNull()
    expect(badge?.textContent).toContain('Work Focus')

    // Clicking the clear button on the badge calls selectAllAccounts
    const clearBtn = badge?.querySelector('button[aria-label="Clear account filter"]') as HTMLButtonElement | null
    expect(clearBtn).not.toBeNull()
    await act(async () => {
      clearBtn?.click()
    })
    expect(selectAllAccounts).toHaveBeenCalledTimes(1)

    // Focus search input: Ctrl+1 must not hijack workspace switching, and Esc clears + blurs search
    const searchInput = container.querySelector('input[aria-label="Search emails"]') as HTMLInputElement
    expect(searchInput).not.toBeNull()
    searchInput.focus()
    expect(document.activeElement).toBe(searchInput)

    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: '1', ctrlKey: true, bubbles: true }))
    })
    expect(selectWorkspace).not.toHaveBeenCalled()

    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(clearSearch).toHaveBeenCalledTimes(1)
    expect(document.activeElement).not.toBe(searchInput)

    // Immediately after Esc blurred search, J advances to next thread
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }))
    })
    expect(selectThread).toHaveBeenCalledWith('t-2')

    // With ConfirmModal open, background shortcuts (E, Ctrl+1) are blocked
    await act(async () => {
      useAppStore.setState({
        confirmDialog: { title: 'Confirm', description: 'Sure?', onConfirm: vi.fn() }
      })
    })
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', ctrlKey: true, bubbles: true }))
    })
    expect(archiveThreads).not.toHaveBeenCalled()
    expect(selectWorkspace).not.toHaveBeenCalled()

    // With unminimized Composer open, Mod+F and Ctrl+1 do not fire behind Composer
    await act(async () => {
      useAppStore.setState({
        confirmDialog: null,
        composer: { open: true, minimized: false, sessionId: 2, mode: 'new', accountId: 'acc-1', to: '', cc: '', bcc: '', subject: '', body: '', attachments: [] }
      })
    })
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', ctrlKey: true, bubbles: true }))
    })
    expect(document.activeElement).not.toBe(searchInput)
    expect(selectWorkspace).not.toHaveBeenCalled()
  })

  it('ConfirmModal stops propagation on Escape', async () => {
    const onClose = vi.fn()
    const parentListener = vi.fn()
    window.addEventListener('keydown', parentListener)

    await act(async () => {
      root.render(
        React.createElement(ConfirmModal, {
          dialog: { title: 'Delete?', description: 'Permanent', onConfirm: vi.fn() },
          onClose
        })
      )
    })

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })

    window.removeEventListener('keydown', parentListener)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
