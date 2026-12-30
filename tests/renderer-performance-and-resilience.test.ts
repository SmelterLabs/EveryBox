// @vitest-environment jsdom
import React, { Profiler, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ErrorBoundary } from '../src/renderer/src/components/ErrorBoundary'
import { SettingsModal } from '../src/renderer/src/components/SettingsModal'
import { Sidebar, classifyAccountSyncError } from '../src/renderer/src/components/Sidebar'
import { ThreadList, computeVirtualWindow } from '../src/renderer/src/components/ThreadList'
import { normalizeDataUpdateTopics, useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, ThreadSummary } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 'acc-1',
    provider: 'gmail',
    name: 'Work',
    email: 'alex@example.com',
    color: '#3B82F6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    unreadCount: 0,
    totalCount: 0,
    ...overrides
  }
}

function makeThread(index: number, overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  const now = Date.now()
  return {
    id: `thread-${index}`,
    accountId: 'acc-1',
    accountEmail: 'alex@example.com',
    accountColor: '#3B82F6',
    subject: `Project update #${index}`,
    snippet: `Summary snippet for conversation ${index}`,
    participants: [{ name: `Sender ${index}`, email: `sender${index}@example.org` }],
    latestFrom: { name: `Sender ${index}`, email: `sender${index}@example.org` },
    lastMessageAt: now - index * 60_000,
    messageCount: 1,
    isRead: index % 2 === 0,
    isStarred: false,
    hasAttachments: false,
    hasDraft: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    category: 'people',
    ...overrides
  }
}

function createMockGlassmail() {
  return {
    onDataUpdated: vi.fn(() => () => undefined),
    onFocusThread: vi.fn(() => () => undefined),
    onReminderDue: vi.fn(() => () => undefined),
    onHabitSuggestion: vi.fn(() => () => undefined),
    getSettings: vi.fn(async () => ({ theme: 'dark', uiTheme: 'everybox' })),
    listAccounts: vi.fn(async () => []),
    listWorkspaces: vi.fn(async () => []),
    listFolders: vi.fn(async () => []),
    getMailboxCounts: vi.fn(async () => ({})),
    listSnippets: vi.fn(async () => []),
    listReminders: vi.fn(async () => []),
    listPreDrafts: vi.fn(async () => []),
    listAutopilotRules: vi.fn(async () => []),
    listAutopilotLogs: vi.fn(async () => []),
    listHabitSuggestions: vi.fn(async () => []),
    listSenderProfiles: vi.fn(async () => []),
    listVoiceProfiles: vi.fn(async () => []),
    listThreads: vi.fn(async () => []),
    getThreadAiMetaBatch: vi.fn(async () => ({})),
    listCalendarEvents: vi.fn(async () => []),
    syncAll: vi.fn(async () => ({ ok: true })),
    syncCalendars: vi.fn(async () => ({ ok: true, synced: 0 })),
    connectGmail: vi.fn(async () => ({ ok: true, accountId: 'acc-1', email: 'alex@example.com' })),
    getThread: vi.fn(async () => null),
    listFailedRemoteMutations: vi.fn(async () => []),
    copyText: vi.fn(async () => undefined),
    hasSecret: vi.fn(async () => false),
    detectLocalAI: vi.fn(async () => ({ ollamaRunning: false, lmStudioRunning: false, localOpenAiRunning: false, claudeCliAvailable: false, codexCliAvailable: false, antigravityCliAvailable: false, models: [] })),
    getContactCount: vi.fn(async () => 0),
    getMcpConfig: vi.fn(async () => '{}'),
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
      pairingExpiresAt: null,
      bindError: null,
      bindErrorCode: null,
      bindRetrying: false
    })),
    revokeCompanionDevice: vi.fn(async () => ({
      enabled: true,
      running: true,
      port: 47832,
      hostName: 'workstation',
      urls: ['http://192.168.1.50:47832'],
      addresses: [{ url: 'http://192.168.1.50:47832', label: 'Wi-Fi / Local Network', kind: 'lan' as const, interfaceName: 'Ethernet' }],
      hasPairedToken: true,
      devices: [{ id: 'dev-2', deviceName: 'Tablet', pairedAt: Date.now(), lastSeenAt: Date.now() }],
      pairingLink: null,
      pairingExpiresAt: null,
      bindError: null,
      bindErrorCode: null,
      bindRetrying: false
    }))
  }
}

describe('Granular glassmail:data-updated topics', () => {
  const initialState = useAppStore.getState()
  let mockGlassmail: ReturnType<typeof createMockGlassmail>

  beforeEach(() => {
    mockGlassmail = createMockGlassmail()
    ;(window as unknown as { glassmail: unknown }).glassmail = mockGlassmail
    useAppStore.setState({
      ...initialState,
      activeAccountIds: [],
      activeMailbox: 'inbox',
      activeCategory: 'all',
      activeFolderName: null,
      searchQuery: '',
      selectedThreadId: null,
      selectedThread: null
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('normalizes topic strings, arrays, objects, aliases, and full-refresh fallbacks', () => {
    expect(normalizeDataUpdateTopics(undefined)).toBe('all')
    expect(normalizeDataUpdateTopics(null)).toBe('all')
    expect(normalizeDataUpdateTopics([])).toBe('all')
    expect(normalizeDataUpdateTopics('all')).toBe('all')
    expect(normalizeDataUpdateTopics('*')).toBe('all')
    expect(normalizeDataUpdateTopics('unknown-future-topic')).toBe('all')

    expect(Array.from(normalizeDataUpdateTopics('calendar') as Set<string>)).toEqual(['calendar'])
    expect(Array.from(normalizeDataUpdateTopics('events') as Set<string>)).toEqual(['calendar'])
    expect(Array.from(normalizeDataUpdateTopics(['accounts', 'reminders']) as Set<string>)).toEqual([
      'accounts',
      'reminders'
    ])
    expect(
      Array.from(normalizeDataUpdateTopics({ topics: ['messages', 'habits'] }) as Set<string>)
    ).toEqual(['mail', 'habits'])
    expect(Array.from(normalizeDataUpdateTopics({ scope: 'predrafts' }) as Set<string>)).toEqual([
      'predrafts'
    ])
  })

  it('refreshTopics("calendar") only refreshes calendar events without firing mail or sidebar IPCs', async () => {
    await useAppStore.getState().refreshTopics('calendar')

    expect(mockGlassmail.listCalendarEvents).toHaveBeenCalledTimes(1)
    expect(mockGlassmail.listAccounts).not.toHaveBeenCalled()
    expect(mockGlassmail.listFolders).not.toHaveBeenCalled()
    expect(mockGlassmail.listThreads).not.toHaveBeenCalled()
    expect(mockGlassmail.getMailboxCounts).not.toHaveBeenCalled()
    expect(mockGlassmail.listSnippets).not.toHaveBeenCalled()
    expect(mockGlassmail.listReminders).not.toHaveBeenCalled()
    expect(mockGlassmail.listAutopilotRules).not.toHaveBeenCalled()
  })

  it('refreshTopics(["accounts"]) only refreshes accounts', async () => {
    const updatedAcc = makeAccount({ syncStatus: 'error', syncError: 'ETIMEDOUT' })
    mockGlassmail.listAccounts.mockResolvedValueOnce([updatedAcc])

    await useAppStore.getState().refreshTopics(['accounts'])

    expect(mockGlassmail.listAccounts).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().accounts).toEqual([updatedAcc])
    expect(mockGlassmail.listThreads).not.toHaveBeenCalled()
    expect(mockGlassmail.listCalendarEvents).not.toHaveBeenCalled()
    expect(mockGlassmail.listSnippets).not.toHaveBeenCalled()
  })

  it('refreshTopics({ topics: ["mail"] }) refreshes mail slices without unrelated slices', async () => {
    await useAppStore.getState().refreshTopics({ topics: ['mail'] })

    expect(mockGlassmail.listAccounts).toHaveBeenCalledTimes(1)
    expect(mockGlassmail.listFolders).toHaveBeenCalledTimes(1)
    expect(mockGlassmail.getMailboxCounts).toHaveBeenCalledTimes(1)
    expect(mockGlassmail.listThreads).toHaveBeenCalledTimes(1)

    expect(mockGlassmail.listWorkspaces).not.toHaveBeenCalled()
    expect(mockGlassmail.listSnippets).not.toHaveBeenCalled()
    expect(mockGlassmail.listReminders).not.toHaveBeenCalled()
    expect(mockGlassmail.listAutopilotRules).not.toHaveBeenCalled()
    expect(mockGlassmail.listCalendarEvents).not.toHaveBeenCalled()
  })
})

describe('ThreadList virtualization and granular Zustand selectors', () => {
  const initialState = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(window as unknown as { glassmail: unknown }).glassmail = createMockGlassmail()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState(initialState)
    vi.restoreAllMocks()
  })

  it('computes accurate virtual window bounds and spacers for thousands of items', () => {
    expect(computeVirtualWindow([], 0, 600)).toEqual({
      startIndex: 0,
      endIndex: 0,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeight: 0
    })

    const heights = Array.from({ length: 2000 }, () => 80)
    const topWin = computeVirtualWindow(heights, 0, 640, 4)
    expect(topWin.startIndex).toBe(0)
    expect(topWin.endIndex).toBe(12)
    expect(topWin.topSpacerPx).toBe(0)
    expect(topWin.totalHeight).toBe(160_000)
    expect(topWin.bottomSpacerPx).toBe(160_000 - 12 * 80)

    const midWin = computeVirtualWindow(heights, 80_000, 640, 4)
    expect(midWin.startIndex).toBe(996)
    expect(midWin.endIndex).toBe(1012)
    expect(midWin.topSpacerPx).toBe(996 * 80)
    expect(midWin.bottomSpacerPx).toBe((2000 - 1012) * 80)
  })

  it('virtualizes large thread lists and uses checkedSet for checked rows', async () => {
    const manyThreads = Array.from({ length: 500 }, (_, i) => makeThread(i))
    useAppStore.setState({
      ...initialState,
      accounts: [makeAccount()],
      threads: manyThreads,
      checkedThreadIds: ['thread-1', 'thread-3'],
      activeView: 'mail',
      activeMailbox: 'inbox'
    })

    await act(async () => {
      root.render(React.createElement(ThreadList, { width: 360 }))
    })

    const renderedRows = container.querySelectorAll('[data-thread-id]')
    expect(renderedRows.length).toBeGreaterThan(0)
    expect(renderedRows.length).toBeLessThan(40)

    const checkedRow = container.querySelector('[data-thread-id="thread-1"] [role="checkbox"]')
    const uncheckedRow = container.querySelector('[data-thread-id="thread-0"] [role="checkbox"]')
    expect(checkedRow?.getAttribute('aria-checked')).toBe('true')
    expect(uncheckedRow?.getAttribute('aria-checked')).toBe('false')
  })

  it('does not re-render ThreadList on unrelated toast, composer typing, or calendar updates', async () => {
    const threads = Array.from({ length: 12 }, (_, i) => makeThread(i))
    useAppStore.setState({
      ...initialState,
      accounts: [makeAccount()],
      threads,
      activeView: 'mail',
      activeMailbox: 'inbox'
    })

    const onRender = vi.fn()
    await act(async () => {
      root.render(
        React.createElement(
          Profiler,
          { id: 'ThreadList', onRender },
          React.createElement(ThreadList, { width: 360 })
        )
      )
    })

    const rendersAfterMount = onRender.mock.calls.length

    await act(async () => {
      useAppStore.setState({
        toast: { id: 99, message: 'Background sync complete', durationMs: 4000 }
      })
    })
    await act(async () => {
      useAppStore.setState((s) => ({
        composer: { ...s.composer, body: 'Drafting a reply without opening composer' }
      }))
    })
    await act(async () => {
      useAppStore.setState({
        todayEvents: [
          {
            id: 'ev-1',
            accountId: 'acc-1',
            accountEmail: 'alex@example.com',
            accountColor: '#3B82F6',
            title: 'Standup',
            startAt: Date.now(),
            endAt: Date.now() + 1800_000,
            allDay: false,
            attendees: []
          }
        ]
      })
    })

    expect(onRender.mock.calls.length).toBe(rendersAfterMount)
  })
})

describe('Pane-level ErrorBoundary isolation', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    vi.restoreAllMocks()
  })

  it('isolates a crashed pane with a Reload pane button while keeping siblings alive', async () => {
    let shouldCrash = true
    const onReset = vi.fn()

    const FlakyPane: React.FC = () => {
      if (shouldCrash) throw new Error('Malformed email body')
      return React.createElement('div', { 'data-testid': 'recovered-pane' }, 'Pane recovered')
    }

    await act(async () => {
      root.render(
        React.createElement(
          'div',
          null,
          React.createElement('div', { 'data-testid': 'sibling-pane' }, 'Composer draft intact'),
          React.createElement(
            ErrorBoundary,
            { paneName: 'Message Reader', onReset },
            React.createElement(FlakyPane)
          )
        )
      )
    })

    expect(container.querySelector('[data-testid="sibling-pane"]')?.textContent).toBe('Composer draft intact')
    const alert = container.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('Message Reader ran into an error')
    expect(alert?.textContent).toContain('Malformed email body')

    shouldCrash = false
    const reloadBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Reload pane'
    )
    expect(reloadBtn).toBeTruthy()

    await act(async () => {
      reloadBtn!.click()
    })

    expect(onReset).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="recovered-pane"]')?.textContent).toBe('Pane recovered')
  })

  it('automatically recovers when resetKey changes', async () => {
    const ReaderByThread: React.FC<{ threadId: string }> = ({ threadId }) => {
      if (threadId === 'bad-thread') throw new Error('Corrupt MIME tree')
      return React.createElement('div', { 'data-testid': 'reader-ok' }, `Reading ${threadId}`)
    }

    await act(async () => {
      root.render(
        React.createElement(
          ErrorBoundary,
          { paneName: 'Message Reader', resetKey: 'bad-thread' },
          React.createElement(ReaderByThread, { threadId: 'bad-thread' })
        )
      )
    })
    expect(container.querySelector('[role="alert"]')).toBeTruthy()

    await act(async () => {
      root.render(
        React.createElement(
          ErrorBoundary,
          { paneName: 'Message Reader', resetKey: 'good-thread' },
          React.createElement(ReaderByThread, { threadId: 'good-thread' })
        )
      )
    })
    expect(container.querySelector('[data-testid="reader-ok"]')?.textContent).toBe('Reading good-thread')
  })
})

describe('Sidebar per-account sync error classification and Retry / Reconnect UI', () => {
  const initialState = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root
  let mockGlassmail: ReturnType<typeof createMockGlassmail>

  beforeEach(() => {
    mockGlassmail = createMockGlassmail()
    ;(window as unknown as { glassmail: unknown }).glassmail = mockGlassmail
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState(initialState)
    vi.restoreAllMocks()
  })

  it('classifies auth errors vs transient errors accurately', () => {
    expect(classifyAccountSyncError(undefined)).toBeNull()
    expect(classifyAccountSyncError('')).toBeNull()
    expect(classifyAccountSyncError('invalid_grant: Token has been expired or revoked.')).toBe('auth')
    expect(classifyAccountSyncError('Gmail authorization expired. Please reconnect account.')).toBe('auth')
    expect(classifyAccountSyncError('401 Unauthorized')).toBe('auth')
    expect(classifyAccountSyncError('IMAP login failed: Invalid credentials')).toBe('auth')
    expect(classifyAccountSyncError('connect ETIMEDOUT 198.51.100.10:993')).toBe('transient')
    expect(classifyAccountSyncError('Gmail rate-limited — paused until 10:15 AM')).toBe('transient')
  })

  it('renders Reconnect for auth errors and Retry for transient errors with working 1-click actions', async () => {
    const authAccount = makeAccount({
      id: 'acc-auth',
      provider: 'gmail',
      name: 'Primary Gmail',
      email: 'primary@example.com',
      syncStatus: 'error',
      syncError: 'invalid_grant: Token has been expired or revoked.'
    })
    const transientAccount = makeAccount({
      id: 'acc-net',
      provider: 'imap',
      name: 'Team Mail',
      email: 'team@example.org',
      syncStatus: 'error',
      syncError: 'connect ETIMEDOUT'
    })

    mockGlassmail.listAccounts.mockResolvedValue([authAccount, transientAccount])

    useAppStore.setState({
      ...initialState,
      accounts: [authAccount, transientAccount],
      activeView: 'mail',
      activeMailbox: 'inbox'
    })

    await act(async () => {
      root.render(React.createElement(Sidebar, { width: 260 }))
    })

    const reconnectBtn = container.querySelector('button[aria-label="Reconnect Primary Gmail"]') as HTMLButtonElement | null
    const retryBtn = container.querySelector('button[aria-label="Retry sync for Team Mail"]') as HTMLButtonElement | null

    expect(reconnectBtn).toBeTruthy()
    expect(reconnectBtn?.textContent).toContain('Reconnect')
    expect(retryBtn).toBeTruthy()
    expect(retryBtn?.textContent).toContain('Retry')

    await act(async () => {
      reconnectBtn!.click()
    })
    expect(mockGlassmail.connectGmail).toHaveBeenCalledTimes(1)

    await act(async () => {
      retryBtn!.click()
    })
    expect(mockGlassmail.syncAll).toHaveBeenCalledTimes(1)
  })

  it('honors authoritative syncErrorKind from main process even when message text is generic', () => {
    expect(classifyAccountSyncError('Sync failed', 'auth')).toBe('auth')
    expect(classifyAccountSyncError(null, 'auth')).toBe('auth')
    expect(classifyAccountSyncError('Temporary failure', 'network')).toBe('transient')
    expect(classifyAccountSyncError('Paused', 'rate_limit')).toBe('transient')
  })
})

describe('Wave 2 integration: topic alignment, virtualized ThreadList interactions & Companion Bridge wiring', () => {
  const initialState = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root
  let mockGlassmail: ReturnType<typeof createMockGlassmail>

  beforeEach(() => {
    mockGlassmail = createMockGlassmail()
    ;(window as unknown as { glassmail: unknown }).glassmail = mockGlassmail
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState(initialState)
    vi.restoreAllMocks()
  })

  it('refreshes settings, habits/autopilot, and threads/predrafts granularly for main-process topic payloads', async () => {
    expect(Array.from(normalizeDataUpdateTopics({ topics: ['settings'] }) as Set<string>)).toEqual(['settings'])

    await useAppStore.getState().refreshTopics({ topics: ['settings'] })
    expect(mockGlassmail.getSettings).toHaveBeenCalledTimes(1)
    expect(mockGlassmail.listVoiceProfiles).toHaveBeenCalledTimes(1)
    expect(mockGlassmail.listSnippets).toHaveBeenCalledTimes(1)
    expect(mockGlassmail.listThreads).not.toHaveBeenCalled()
    expect(mockGlassmail.listCalendarEvents).not.toHaveBeenCalled()

    vi.clearAllMocks()

    await useAppStore.getState().refreshTopics({ topics: ['habits'] })
    expect(mockGlassmail.listHabitSuggestions).toHaveBeenCalledTimes(1)
    expect(mockGlassmail.listAutopilotRules).toHaveBeenCalledTimes(1)
    expect(mockGlassmail.listAutopilotLogs).toHaveBeenCalledTimes(1)
    expect(mockGlassmail.listSenderProfiles).toHaveBeenCalledTimes(1)
    expect(mockGlassmail.listThreads).not.toHaveBeenCalled()

    vi.clearAllMocks()

    await useAppStore.getState().refreshTopics({ topics: ['threads'] })
    expect(mockGlassmail.listThreads).toHaveBeenCalledTimes(1)
    expect(mockGlassmail.getMailboxCounts).toHaveBeenCalledTimes(1)
    expect(mockGlassmail.listPreDrafts).toHaveBeenCalledTimes(1)
    expect(mockGlassmail.listFailedRemoteMutations).toHaveBeenCalledTimes(1)
    expect(mockGlassmail.listCalendarEvents).not.toHaveBeenCalled()
    expect(mockGlassmail.listAccounts).not.toHaveBeenCalled()

    vi.clearAllMocks()
    const failedItem = {
      id: 'mut-1',
      accountId: 'acc-1',
      threadId: 'thread-1',
      action: 'archive',
      status: 'failed',
      attempts: 3,
      lastError: 'IMAP authentication failed',
      errorKind: 'auth',
      createdAt: Date.now(),
      updatedAt: Date.now()
    }
    mockGlassmail.listFailedRemoteMutations.mockResolvedValueOnce([failedItem])
    await useAppStore.getState().refreshTopics({
      topics: ['threads', 'counts', 'accounts', 'folders', 'calendar', 'habits', 'reminders', 'settings']
    })
    expect(useAppStore.getState().failedRemoteMutations).toEqual([failedItem])
  })

  it('supports off-screen J/K selection scrolling, preserves manual scroll, Shift+Click range select, hover tracking, and group collapse/expand', async () => {
    const now = Date.now()
    const manyThreads = Array.from({ length: 120 }, (_, i) =>
      makeThread(i, {
        // First 60 today, next 60 older so multiple date groups exist
        lastMessageAt: i < 60 ? now - i * 10_000 : now - 10 * 86_400_000 - i * 10_000
      })
    )

    useAppStore.setState({
      ...initialState,
      accounts: [makeAccount()],
      threads: manyThreads,
      selectedThreadId: 'thread-0',
      checkedThreadIds: [],
      lastCheckedThreadId: null,
      activeView: 'mail',
      activeMailbox: 'inbox'
    })

    await act(async () => {
      root.render(React.createElement(ThreadList, { width: 340 }))
    })

    // 1. Virtualized list renders only a bounded slice, not all 120 threads
    const initialRows = container.querySelectorAll('[data-thread-id]')
    expect(initialRows.length).toBeGreaterThan(0)
    expect(initialRows.length).toBeLessThan(35)
    expect(container.querySelector('[data-thread-id="thread-80"]')).toBeNull()

    // 2. Selecting an off-screen thread (as via repeated J/K navigation) scrolls the virtual container to mount it
    await act(async () => {
      useAppStore.setState({ selectedThreadId: 'thread-80' })
    })
    expect(container.querySelector('[data-thread-id="thread-80"]')).not.toBeNull()

    // 3. Selecting back near the top (K navigation) mounts thread-0 again
    await act(async () => {
      useAppStore.setState({ selectedThreadId: 'thread-0' })
    })
    expect(container.querySelector('[data-thread-id="thread-0"]')).not.toBeNull()

    // 4. Multi-select Shift+Click selects the contiguous range across rows
    const row0Checkbox = container.querySelector('[data-thread-id="thread-0"] button[role="checkbox"]') as HTMLButtonElement | null
    const row4Checkbox = container.querySelector('[data-thread-id="thread-4"] button[role="checkbox"]') as HTMLButtonElement | null
    expect(row0Checkbox).toBeTruthy()
    expect(row4Checkbox).toBeTruthy()

    await act(async () => {
      row0Checkbox!.click()
    })
    expect(useAppStore.getState().checkedThreadIds).toEqual(['thread-0'])

    await act(async () => {
      row4Checkbox!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    })
    expect(useAppStore.getState().checkedThreadIds).toEqual([
      'thread-0',
      'thread-1',
      'thread-2',
      'thread-3',
      'thread-4'
    ])

    // 5. Instant row hover resolves the row under a stationary pointer after scroll
    const row1 = container.querySelector('[data-thread-id="thread-1"]') as HTMLElement | null
    const row2 = container.querySelector('[data-thread-id="thread-2"]') as HTMLElement | null
    expect(row1).toBeTruthy()
    expect(row2).toBeTruthy()
    const origElementFromPoint = document.elementFromPoint
    document.elementFromPoint = vi.fn(() => row2)
    try {
      await act(async () => {
        row1!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 50, clientY: 120 }))
      })
      const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement | null
      expect(scroller).toBeTruthy()
      await act(async () => {
        scroller!.scrollTop = 100
        scroller!.dispatchEvent(new Event('scroll'))
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      })
      // Hover actions container on row2 becomes visible (`flex` instead of `hidden`) with bulk target count
      const hoverBar = row2!.querySelector('.shadow-lg')
      expect(hoverBar?.className).toContain('flex')
      expect(hoverBar?.className).not.toContain('hidden')
      expect(row2!.innerHTML).toContain('Archive 5 selected conversations')
    } finally {
      document.elementFromPoint = origElementFromPoint
    }

    // 6. Date-group collapse & expand hides/restores group rows and updates visibleThreadIds
    const countBeforeCollapse = useAppStore.getState().visibleThreadIds.length
    expect(countBeforeCollapse).toBe(120)
    const firstGroupBtn = container.querySelector('[role="list"] button') as HTMLButtonElement | null
    expect(firstGroupBtn).toBeTruthy()
    await act(async () => {
      firstGroupBtn!.click()
    })
    const countAfterCollapse = useAppStore.getState().visibleThreadIds.length
    expect(countAfterCollapse).toBeLessThan(countBeforeCollapse)
    await act(async () => {
      firstGroupBtn!.click()
    })
    expect(useAppStore.getState().visibleThreadIds.length).toBe(countBeforeCollapse)
  })

  it('wires Settings > Phone Sync bindError banner and per-device revocation through window.glassmail', async () => {
    const initialStatus = {
      enabled: true,
      running: false,
      port: 47832,
      hostName: 'workstation',
      urls: [],
      addresses: [],
      hasPairedToken: true,
      devices: [
        { id: 'dev-1', deviceName: 'Work Phone', pairedAt: Date.now() - 86_400_000, lastSeenAt: Date.now() - 60_000 },
        { id: 'dev-2', deviceName: 'Tablet', pairedAt: Date.now() - 3_600_000, lastSeenAt: null }
      ],
      pairingLink: null,
      pairingExpiresAt: null,
      bindError: 'Port 47832 is already in use by another app.',
      bindErrorCode: 'EADDRINUSE',
      bindRetrying: false
    }
    mockGlassmail.getCompanionStatus.mockResolvedValue(initialStatus)

    useAppStore.setState({
      ...initialState,
      settings: {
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
        }
      },
      settingsOpen: true,
      settingsInitialTab: 'phone',
      accounts: [makeAccount()]
    })

    await act(async () => {
      root.render(React.createElement(SettingsModal))
    })

    expect(mockGlassmail.getCompanionStatus).toHaveBeenCalled()
    expect(container.textContent).toContain('Port unavailable')
    expect(container.textContent).toContain('Port 47832 is already in use by another app.')
    expect(container.textContent).toContain('Work Phone')
    expect(container.textContent).toContain('Tablet')

    const unpairButtons = Array.from(container.querySelectorAll('button')).filter(
      (btn) => btn.textContent?.trim() === 'Unpair'
    )
    expect(unpairButtons).toHaveLength(2)

    await act(async () => {
      unpairButtons[0].click()
    })
    expect(mockGlassmail.revokeCompanionDevice).toHaveBeenCalledWith('dev-1')
    expect(container.textContent).not.toContain('Work Phone')
    expect(container.textContent).toContain('Tablet')
  })

  it('wraps Sidebar, Message List, Triage, Autopilot, and theme shell panes in ErrorBoundary', async () => {
    const { readFileSync } = await import('fs')
    const { resolve } = await import('path')

    const appSrc = readFileSync(resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
    expect(appSrc).toContain('paneName="Sidebar"')
    expect(appSrc).toContain('paneName="Message List"')
    expect(appSrc).toContain('paneName="Triage"')
    expect(appSrc).toContain('paneName="Autopilot"')
    expect(appSrc).toContain('paneName="Today Brief"')
    expect(appSrc).toContain('resetKey={`${activeMailbox}:${activeFolderName ?? \'\'}`}')

    const gmailSrc = readFileSync(resolve(process.cwd(), 'src/renderer/src/components/themes/GmailShell.tsx'), 'utf8')
    expect(gmailSrc).toContain('<ErrorBoundary paneName="Calendar">')
    expect(gmailSrc).toContain('<ErrorBoundary paneName="Triage">')
    expect(gmailSrc).toContain('<ErrorBoundary paneName="Message Reader"')
    expect(gmailSrc).toContain('paneName="AI Assistant"')

    const outlookSrc = readFileSync(
      resolve(process.cwd(), 'src/renderer/src/components/themes/OutlookClassicShell.tsx'),
      'utf8'
    )
    expect(outlookSrc).toContain('<ErrorBoundary paneName="Calendar">')
    expect(outlookSrc).toContain('<ErrorBoundary paneName="Triage">')
    expect(outlookSrc).toContain('<ErrorBoundary paneName="Today Brief">')
    expect(outlookSrc).toContain('paneName="AI Assistant"')
  })
})
