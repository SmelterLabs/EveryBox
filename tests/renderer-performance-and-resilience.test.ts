// @vitest-environment jsdom
import React, { Profiler, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ErrorBoundary } from '../src/renderer/src/components/ErrorBoundary'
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
    copyText: vi.fn(async () => undefined)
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
})
