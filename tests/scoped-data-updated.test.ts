// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DataUpdateBroadcaster, normalizeDataUpdateScopes } from '../src/main/data-update-broadcaster'
import { CalendarView } from '../src/renderer/src/components/CalendarView'
import { PopoutThreadWindow } from '../src/renderer/src/components/PopoutThreadWindow'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type {
  Account,
  AppSettings,
  DataUpdateScope,
  Folder,
  Reminder,
  ThreadDetail,
  ThreadSummary
} from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const TEST_ACCOUNT: Account = {
  id: 'acc-1',
  provider: 'gmail',
  name: 'Work Mail',
  email: 'alex@example.com',
  color: '#3b82f6',
  signatureHtml: '',
  isEnabled: true,
  calendarEnabled: true,
  syncStatus: 'idle'
}

const TEST_FOLDER: Folder = {
  id: 'folder-1',
  accountId: 'acc-1',
  remoteId: 'Projects',
  name: 'Projects',
  path: 'Projects',
  role: 'custom',
  unreadCount: 1,
  totalCount: 3,
  isPinned: false
}

const TEST_SETTINGS: AppSettings = {
  theme: 'dark',
  uiTheme: 'everybox',
  matchSystemTheme: false,
  lightTheme: 'light',
  darkTheme: 'dark',
  defaultReplyAll: false,
  undoSendSeconds: 5,
  gmailCheckSeconds: 60,
  ai: {
    provider: 'ollama',
    ollamaUrl: 'http://localhost:11434',
    ollamaModel: 'llama3',
    lmStudioUrl: 'http://localhost:1234',
    lmStudioModel: '',
    anthropicModel: 'claude-sonnet-4-20250514',
    geminiModel: 'gemini-2.5-flash',
    openaiModel: 'gpt-4o-mini',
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

function makeThreadSummary(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id: 'thread-1',
    accountId: 'acc-1',
    accountColor: '#3b82f6',
    accountEmail: 'alex@example.com',
    subject: 'Quarterly review',
    snippet: 'Please review the attached notes',
    participants: [{ name: 'Sam', email: 'sam@example.com' }],
    lastMessageAt: 1_700_000_000_000,
    messageCount: 1,
    isRead: false,
    isStarred: false,
    hasAttachments: false,
    category: 'people',
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: [],
    trackersBlocked: 0,
    latestFrom: { name: 'Sam', email: 'sam@example.com' },
    ...overrides
  }
}

function makeThreadDetail(overrides: Partial<ThreadDetail> = {}): ThreadDetail {
  const summary = makeThreadSummary(overrides)
  return {
    ...summary,
    messages: [
      {
        id: 'msg-1',
        accountId: summary.accountId,
        threadId: summary.id,
        remoteId: 'remote-1',
        from: summary.latestFrom,
        to: [{ name: 'Alex', email: 'alex@example.com' }],
        cc: [],
        bcc: [],
        subject: summary.subject,
        snippet: summary.snippet,
        bodyText: 'Hello world',
        bodyHtml: '<p>Hello world</p>',
        date: summary.lastMessageAt,
        isRead: summary.isRead,
        isStarred: summary.isStarred,
        isDraft: false,
        isSent: false,
        folderRole: summary.folderRole,
        folderName: summary.folderName,
        labels: [],
        category: summary.category,
        hasAttachments: false,
        attachments: [],
        trackersBlocked: 0
      }
    ],
    ...overrides
  }
}

function installMockGlassmail() {
  const dataListeners = new Set<(scopes: DataUpdateScope[]) => void>()

  const threadSummary = makeThreadSummary()
  const threadDetail = makeThreadDetail()

  const api = {
    onDataUpdated: vi.fn((cb: (scopes: DataUpdateScope[]) => void) => {
      dataListeners.add(cb)
      return () => {
        dataListeners.delete(cb)
      }
    }),
    getSettings: vi.fn().mockResolvedValue(TEST_SETTINGS),
    listAccounts: vi.fn().mockResolvedValue([TEST_ACCOUNT]),
    listWorkspaces: vi.fn().mockResolvedValue([]),
    listFolders: vi.fn().mockResolvedValue([TEST_FOLDER]),
    getMailboxCounts: vi.fn().mockResolvedValue({ inbox: 1, starred: 0 }),
    listSnippets: vi.fn().mockResolvedValue([]),
    listReminders: vi.fn().mockResolvedValue([] as Reminder[]),
    listPreDrafts: vi.fn().mockResolvedValue([]),
    listAutopilotRules: vi.fn().mockResolvedValue([]),
    listAutopilotLogs: vi.fn().mockResolvedValue([]),
    listHabitSuggestions: vi.fn().mockResolvedValue([]),
    listSenderProfiles: vi.fn().mockResolvedValue([]),
    listVoiceProfiles: vi.fn().mockResolvedValue([]),
    listThreads: vi.fn().mockResolvedValue([threadSummary]),
    getThread: vi.fn().mockResolvedValue(threadDetail),
    getThreadAiMeta: vi.fn().mockResolvedValue(null),
    getThreadAiMetaBatch: vi.fn().mockResolvedValue({}),
    listCalendarEvents: vi.fn().mockResolvedValue([]),
    setStarred: vi.fn().mockResolvedValue({ ok: true }),
    setRead: vi.fn().mockResolvedValue({ ok: true }),
    moveThreads: vi.fn().mockResolvedValue({ ok: true }),
    snoozeThreads: vi.fn().mockResolvedValue({ ok: true }),
    updateFolderPrefs: vi.fn().mockResolvedValue({ ok: true, folder: { ...TEST_FOLDER, isPinned: true } }),
    createReminder: vi.fn().mockResolvedValue({
      id: 'rem-1',
      title: 'Follow up',
      dueAt: Date.now() + 3600_000,
      createdAt: Date.now()
    }),
    completeReminder: vi.fn().mockResolvedValue({ ok: true }),
    deleteReminder: vi.fn().mockResolvedValue({ ok: true }),
    copyText: vi.fn().mockResolvedValue({ ok: true }),
    openExternal: vi.fn().mockResolvedValue({ ok: true })
  }

  ;(window as unknown as { glassmail: typeof api }).glassmail = api

  const emitDataUpdated = (scopes: DataUpdateScope[]) => {
    for (const listener of dataListeners) {
      listener(scopes)
    }
  }

  const refreshEndpoints = [
    api.getSettings,
    api.listAccounts,
    api.listWorkspaces,
    api.listFolders,
    api.getMailboxCounts,
    api.listSnippets,
    api.listReminders,
    api.listPreDrafts,
    api.listAutopilotRules,
    api.listAutopilotLogs,
    api.listHabitSuggestions,
    api.listSenderProfiles,
    api.listVoiceProfiles,
    api.listThreads,
    api.getThread,
    api.getThreadAiMetaBatch,
    api.listCalendarEvents
  ]

  const clearRefreshMocks = () => {
    for (const fn of refreshEndpoints) {
      fn.mockClear()
    }
  }

  const totalRefreshCalls = () =>
    refreshEndpoints.reduce((sum, fn) => sum + fn.mock.calls.length, 0)

  return { api, emitDataUpdated, clearRefreshMocks, totalRefreshCalls }
}

describe('DataUpdateBroadcaster (main process coalescing)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('defaults zero-arg and empty calls to ["all"] after the 150 ms coalesce window', () => {
    const emitted: DataUpdateScope[][] = []
    const broadcaster = new DataUpdateBroadcaster((scopes) => emitted.push(scopes), 150)

    broadcaster.schedule()
    vi.advanceTimersByTime(149)
    expect(emitted).toHaveLength(0)

    vi.advanceTimersByTime(1)
    expect(emitted).toEqual([['all']])

    broadcaster.schedule([])
    vi.advanceTimersByTime(150)
    expect(emitted).toEqual([['all'], ['all']])
  })

  it('coalesces multiple narrow scopes within 150 ms into one unioned broadcast', () => {
    const emitted: DataUpdateScope[][] = []
    const broadcaster = new DataUpdateBroadcaster((scopes) => emitted.push(scopes), 150)

    broadcaster.schedule(['mail', 'counts'])
    vi.advanceTimersByTime(50)
    broadcaster.schedule(['habits'])
    vi.advanceTimersByTime(50)
    broadcaster.schedule(['mail'])

    expect(emitted).toHaveLength(0)
    vi.advanceTimersByTime(50)
    expect(emitted).toHaveLength(1)
    expect(new Set(emitted[0])).toEqual(new Set(['mail', 'counts', 'habits']))
  })

  it('collapses to ["all"] when an unscoped broadcast arrives in the same window', () => {
    const emitted: DataUpdateScope[][] = []
    const broadcaster = new DataUpdateBroadcaster((scopes) => emitted.push(scopes), 150)

    broadcaster.schedule(['mail', 'counts'])
    broadcaster.schedule()
    vi.advanceTimersByTime(150)

    expect(emitted).toEqual([['all']])
  })

  it('normalizes invalid or non-array runtime values safely to ["all"]', () => {
    expect(normalizeDataUpdateScopes(undefined)).toEqual(['all'])
    expect(normalizeDataUpdateScopes([])).toEqual(['all'])
    expect(normalizeDataUpdateScopes({ synced: 2 } as unknown as DataUpdateScope[])).toEqual(['all'])
    expect(normalizeDataUpdateScopes(['folders'])).toEqual(['folders'])
  })
})

describe('useAppStore scoped refreshes and IPC call counts', () => {
  beforeEach(() => {
    useAppStore.setState({
      settings: TEST_SETTINGS,
      accounts: [TEST_ACCOUNT],
      folders: [TEST_FOLDER],
      activeAccountIds: [],
      activeView: 'mail',
      activeMailbox: 'inbox',
      activeCategory: 'all',
      activeFolderName: null,
      searchQuery: '',
      threads: [makeThreadSummary()],
      visibleThreadIds: ['thread-1'],
      selectedThreadId: 'thread-1',
      selectedThread: makeThreadDetail(),
      checkedThreadIds: [],
      lastCheckedThreadId: null,
      toast: null,
      undoStack: []
    })
  })

  it('minor mail mutations and their undo callbacks do not call refreshAll and use <= 4 refresh IPCs on scoped broadcast', async () => {
    const { api, clearRefreshMocks, totalRefreshCalls } = installMockGlassmail()
    const store = useAppStore.getState()

    // 1. Star toggle
    clearRefreshMocks()
    await store.toggleStarThread('thread-1', false)
    expect(api.setStarred).toHaveBeenCalledWith(['thread-1'], true)
    expect(totalRefreshCalls()).toBe(0)

    // Simulated main broadcast for mail:set-starred
    api.listThreads.mockResolvedValueOnce([makeThreadSummary({ isStarred: true })])
    api.getThread.mockResolvedValueOnce(makeThreadDetail({ isStarred: true }))
    await store.refreshScopes(['mail', 'counts'])

    expect(api.getMailboxCounts).toHaveBeenCalledTimes(1)
    expect(api.listThreads).toHaveBeenCalledTimes(1)
    expect(api.getThreadAiMetaBatch).toHaveBeenCalledTimes(1)
    expect(api.getThread).toHaveBeenCalledTimes(1)
    expect(totalRefreshCalls()).toBeLessThanOrEqual(4)
    expect(api.listFolders).not.toHaveBeenCalled()
    expect(api.listReminders).not.toHaveBeenCalled()
    expect(api.listCalendarEvents).not.toHaveBeenCalled()
    expect(api.listAccounts).not.toHaveBeenCalled()

    // Undo star toggle -> single scoped refresh, no direct refreshAll
    clearRefreshMocks()
    await store.performUndo()
    expect(api.setStarred).toHaveBeenLastCalledWith(['thread-1'], false)
    expect(totalRefreshCalls()).toBe(0)

    api.listThreads.mockResolvedValueOnce([makeThreadSummary({ isStarred: false })])
    api.getThread.mockResolvedValueOnce(makeThreadDetail({ isStarred: false }))
    await store.refreshScopes(['mail', 'counts'])
    expect(totalRefreshCalls()).toBeLessThanOrEqual(4)
    expect(useAppStore.getState().selectedThread?.isStarred).toBe(false)

    // 2. Read toggle + undo
    clearRefreshMocks()
    await store.toggleReadThread('thread-1', false)
    expect(api.setRead).toHaveBeenCalledWith(['thread-1'], true)
    expect(totalRefreshCalls()).toBe(0)
    await store.performUndo()
    expect(api.setRead).toHaveBeenLastCalledWith(['thread-1'], false)
    expect(totalRefreshCalls()).toBe(0)

    // 3. Snooze + undo
    clearRefreshMocks()
    await store.snoozeThreads(['thread-1'], Date.now() + 3600_000, 'Later today')
    expect(api.snoozeThreads).toHaveBeenCalledTimes(1)
    expect(totalRefreshCalls()).toBe(0)
    await store.refreshScopes(['mail', 'counts'])
    expect(totalRefreshCalls()).toBeLessThanOrEqual(4)

    clearRefreshMocks()
    await store.performUndo()
    expect(api.snoozeThreads).toHaveBeenLastCalledWith(['thread-1'], null)
    expect(totalRefreshCalls()).toBe(0)

    // 4. Move to folder + undo
    clearRefreshMocks()
    await store.moveThreadsToFolder(['thread-1'], 'archive', 'Archive')
    expect(api.moveThreads).toHaveBeenCalledWith(['thread-1'], 'archive', 'Archive')
    expect(totalRefreshCalls()).toBe(0)
    await store.refreshScopes(['mail', 'counts'])
    expect(totalRefreshCalls()).toBeLessThanOrEqual(4)

    clearRefreshMocks()
    await store.performUndo()
    expect(api.moveThreads).toHaveBeenLastCalledWith(['thread-1'], 'inbox', 'Inbox')
    expect(totalRefreshCalls()).toBe(0)
  })

  it('folder preference update invokes only listFolders once on ["folders"] broadcast', async () => {
    const { api, clearRefreshMocks, totalRefreshCalls } = installMockGlassmail()
    const store = useAppStore.getState()

    clearRefreshMocks()
    await store.updateFolderPrefs({ folderId: 'folder-1', isPinned: true })
    expect(api.updateFolderPrefs).toHaveBeenCalledTimes(1)
    expect(totalRefreshCalls()).toBe(0)

    await store.refreshScopes(['folders'])
    expect(api.listFolders).toHaveBeenCalledTimes(1)
    expect(totalRefreshCalls()).toBe(1)
    expect(api.listThreads).not.toHaveBeenCalled()
    expect(api.getMailboxCounts).not.toHaveBeenCalled()
    expect(api.listCalendarEvents).not.toHaveBeenCalled()
  })

  it('reminder mutations invoke only listReminders once on ["reminders"] broadcast', async () => {
    const { api, clearRefreshMocks, totalRefreshCalls } = installMockGlassmail()
    const store = useAppStore.getState()

    clearRefreshMocks()
    await store.completeReminder('rem-1')
    expect(api.completeReminder).toHaveBeenCalledWith('rem-1')
    expect(totalRefreshCalls()).toBe(0)

    await store.refreshScopes(['reminders'])
    expect(api.listReminders).toHaveBeenCalledTimes(1)
    expect(totalRefreshCalls()).toBe(1)
    expect(api.listThreads).not.toHaveBeenCalled()
    expect(api.listFolders).not.toHaveBeenCalled()
    expect(api.listCalendarEvents).not.toHaveBeenCalled()
  })

  it('merges incoming scopes into pending set while a refresh is already in flight', async () => {
    const { api, clearRefreshMocks } = installMockGlassmail()
    let resolveCounts!: (value: Record<string, number>) => void
    api.getMailboxCounts.mockImplementationOnce(
      () =>
        new Promise<Record<string, number>>((resolve) => {
          resolveCounts = resolve
        })
    )

    clearRefreshMocks()
    const first = useAppStore.getState().refreshScopes(['counts'])
    // While counts refresh is in flight, folders and reminders invalidations arrive
    const second = useAppStore.getState().refreshScopes(['folders'])
    const third = useAppStore.getState().refreshScopes(['reminders'])

    expect(api.listFolders).not.toHaveBeenCalled()
    expect(api.listReminders).not.toHaveBeenCalled()

    resolveCounts({ inbox: 5 })
    await Promise.all([first, second, third])

    expect(api.getMailboxCounts).toHaveBeenCalledTimes(1)
    expect(api.listFolders).toHaveBeenCalledTimes(1)
    expect(api.listReminders).toHaveBeenCalledTimes(1)
    expect(api.listThreads).not.toHaveBeenCalled()
    expect(api.listCalendarEvents).not.toHaveBeenCalled()
  })
})

describe('CalendarView scoped data-updated listener', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    useAppStore.setState({
      settings: TEST_SETTINGS,
      accounts: [TEST_ACCOUNT],
      activeAccountIds: [],
      pendingCalendarDraft: null
    })
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  })

  it('ignores mail, folders, and reminders broadcasts and reloads only on calendar or all', async () => {
    const { api, emitDataUpdated } = installMockGlassmail()

    await act(async () => {
      root.render(React.createElement(CalendarView))
    })

    // Initial mount loads events once
    expect(api.listCalendarEvents).toHaveBeenCalledTimes(1)
    api.listCalendarEvents.mockClear()

    // Unrelated mutations must not reload calendar events
    await act(async () => {
      emitDataUpdated(['mail', 'counts'])
      emitDataUpdated(['folders'])
      emitDataUpdated(['reminders'])
      emitDataUpdated(['habits'])
    })
    expect(api.listCalendarEvents).not.toHaveBeenCalled()

    // Calendar scope reloads once
    await act(async () => {
      emitDataUpdated(['calendar'])
    })
    expect(api.listCalendarEvents).toHaveBeenCalledTimes(1)

    // Full 'all' scope also reloads once
    api.listCalendarEvents.mockClear()
    await act(async () => {
      emitDataUpdated(['all'])
    })
    expect(api.listCalendarEvents).toHaveBeenCalledTimes(1)
  })
})

describe('PopoutThreadWindow scoped data-updated listener', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    useAppStore.setState({
      settings: TEST_SETTINGS,
      accounts: [TEST_ACCOUNT],
      folders: [TEST_FOLDER],
      selectedThreadId: null,
      selectedThread: null,
      toast: null
    })
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  })

  it('reloads only getThread on ["mail", "counts"] and reloads metadata on ["all"]', async () => {
    const { api, emitDataUpdated, clearRefreshMocks } = installMockGlassmail()

    await act(async () => {
      root.render(React.createElement(PopoutThreadWindow, { threadId: 'thread-1' }))
    })

    expect(api.getThread).toHaveBeenCalledWith('thread-1')
    clearRefreshMocks()

    // Simulate main window starring the thread -> ['mail', 'counts'] broadcast
    const starredDetail = makeThreadDetail({ isStarred: true, isRead: true })
    api.getThread.mockResolvedValueOnce(starredDetail)

    await act(async () => {
      emitDataUpdated(['mail', 'counts'])
    })

    expect(api.getThread).toHaveBeenCalledTimes(1)
    expect(api.getSettings).not.toHaveBeenCalled()
    expect(api.listAccounts).not.toHaveBeenCalled()
    expect(api.listFolders).not.toHaveBeenCalled()
    expect(api.listSnippets).not.toHaveBeenCalled()
    expect(api.listPreDrafts).not.toHaveBeenCalled()
    expect(api.listVoiceProfiles).not.toHaveBeenCalled()
    expect(useAppStore.getState().selectedThread?.isStarred).toBe(true)

    // Full 'all' broadcast refreshes metadata + thread
    clearRefreshMocks()
    await act(async () => {
      emitDataUpdated(['all'])
    })
    expect(api.getSettings).toHaveBeenCalledTimes(1)
    expect(api.listAccounts).toHaveBeenCalledTimes(1)
    expect(api.listFolders).toHaveBeenCalledTimes(1)
    expect(api.listSnippets).toHaveBeenCalledTimes(1)
    expect(api.listPreDrafts).toHaveBeenCalledTimes(1)
    expect(api.listVoiceProfiles).toHaveBeenCalledTimes(1)
    expect(api.getThread).toHaveBeenCalledTimes(1)
  })
})
