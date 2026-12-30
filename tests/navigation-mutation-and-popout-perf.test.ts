// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/renderer/src/components/EmailHtmlBody', () => ({
  EmailHtmlBody: () => null
}))

import {
  DataUpdateBroadcaster,
  resolveMutationBroadcastOptions,
  shouldBroadcastSyncFolder
} from '../src/main/data-update-broadcaster'
import { ThreadContentRevisionTracker, buildThreadStateFingerprint } from '../src/main/thread-state'
import { App } from '../src/renderer/src/App'
import { TodayBrief } from '../src/renderer/src/components/TodayBrief'
import { PopoutThreadWindow } from '../src/renderer/src/components/PopoutThreadWindow'
import {
  areValuesDeepEqual,
  preserveRefIfEqual,
  useAppStore,
  type DataUpdatePayload
} from '../src/renderer/src/store/useAppStore'
import type {
  Account,
  AppSettings,
  DataUpdateTopic,
  Folder,
  ThreadDetail,
  ThreadSummary,
  Workspace
} from '../src/shared/types'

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

function makeAccount(id = 'acc-1', overrides: Partial<Account> = {}): Account {
  return {
    id,
    provider: 'imap',
    name: id === 'acc-1' ? 'Work Mail' : 'Personal Mail',
    email: id === 'acc-1' ? 'alex@example.com' : 'personal@example.org',
    color: id === 'acc-1' ? '#3B82F6' : '#10B981',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    unreadCount: 2,
    totalCount: 10,
    ...overrides
  }
}

function makeFolder(id: string, name: string, accountId = 'acc-1'): Folder {
  return {
    id,
    accountId,
    name,
    path: name,
    delimiter: '/',
    role: 'custom',
    unreadCount: 1,
    totalCount: 4,
    isHidden: false,
    isPinned: false,
    muteBadge: false
  }
}

function makeThreadSummary(id: string, overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id,
    accountId: 'acc-1',
    accountColor: '#3B82F6',
    accountEmail: 'alex@example.com',
    subject: `Subject ${id}`,
    snippet: `Snippet for ${id}`,
    participants: [{ name: 'Jordan Lee', email: 'jordan@example.com' }],
    latestFrom: { name: 'Jordan Lee', email: 'jordan@example.com' },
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
    ...overrides
  }
}

function makeThreadDetail(id: string, overrides: Partial<ThreadDetail> = {}): ThreadDetail {
  const summary = makeThreadSummary(id, overrides)
  return {
    ...summary,
    messages: [
      {
        id: `msg-${id}`,
        accountId: summary.accountId,
        threadId: id,
        remoteId: `rem-${id}`,
        from: { name: 'Jordan Lee', email: 'jordan@example.com' },
        to: [{ name: 'Alex Taylor', email: 'alex@example.com' }],
        cc: [],
        bcc: [],
        subject: summary.subject,
        snippet: summary.snippet,
        bodyText: `Body for ${id}`,
        bodyHtml: `<p>Body for ${id}</p>`,
        date: summary.lastMessageAt,
        isRead: summary.isRead,
        isStarred: summary.isStarred,
        isDraft: false,
        isSent: false,
        folderRole: summary.folderRole,
        folderName: summary.folderName,
        labels: summary.labels || [],
        category: summary.category,
        hasAttachments: summary.hasAttachments,
        attachments: [],
        trackersBlocked: 0
      }
    ],
    ...overrides
  }
}

function installMockGlassmail(overrides: Record<string, unknown> = {}) {
  const base: Record<string, unknown> = {
    systemLocale: 'en-US',
    getSettings: vi.fn(async () => makeSettings()),
    listAccounts: vi.fn(async () => [makeAccount('acc-1'), makeAccount('acc-2')]),
    listWorkspaces: vi.fn(async () => [] as Workspace[]),
    listFolders: vi.fn(async () => [makeFolder('f-1', 'Projects/Alpha')]),
    getMailboxCounts: vi.fn(async () => ({ inbox: 2, inboxTotal: 10, people: 2, updates: 0, starred: 1, starredUnread: 0, archive: 3, archiveUnread: 0, trash: 0, trashUnread: 0 })),
    listSnippets: vi.fn(async () => []),
    listReminders: vi.fn(async () => []),
    listPreDrafts: vi.fn(async () => []),
    listAutopilotRules: vi.fn(async () => []),
    listAutopilotLogs: vi.fn(async () => []),
    listHabitSuggestions: vi.fn(async () => []),
    listSenderProfiles: vi.fn(async () => []),
    listVoiceProfiles: vi.fn(async () => []),
    listThreads: vi.fn(async () => [makeThreadSummary('t-1')]),
    getThread: vi.fn(async (id: string) => makeThreadDetail(id)),
    getThreadState: vi.fn(async (id: string) => buildThreadStateFingerprint(makeThreadDetail(id), 0)),
    getThreadAiMeta: vi.fn(async () => null),
    getThreadAiMetaBatch: vi.fn(async () => ({})),
    listCalendarEvents: vi.fn(async () => []),
    listFailedRemoteMutations: vi.fn(async () => []),
    getWaitingOnYou: vi.fn(async () => []),
    syncFolder: vi.fn(async () => ({ ok: true, synced: 0, changed: false })),
    setRead: vi.fn(async (threadIds: string[], isRead: boolean) => ({ ok: true, threadIds, isRead })),
    setStarred: vi.fn(async (threadIds: string[], isStarred: boolean) => ({ ok: true, threadIds, isStarred })),
    moveThreads: vi.fn(async (threadIds: string[], folderRole: Folder['role'], folderName?: string) => ({
      ok: true,
      threadIds,
      folderRole,
      folderName: folderName ?? null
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
  return api as Record<string, ReturnType<typeof vi.fn>>
}

describe('refreshActiveScope and non-blocking syncFolder', () => {
  const initialState = useAppStore.getState()

  beforeEach(() => {
    useAppStore.setState(initialState, true)
  })

  afterEach(() => {
    useAppStore.setState(initialState, true)
    vi.restoreAllMocks()
  })

  it('uses scoped refreshActiveScope (not refreshAll) for folder clicks, account focus pills, and workspaces', async () => {
    const api = installMockGlassmail()
    useAppStore.setState({
      settings: makeSettings(),
      accounts: [makeAccount('acc-1'), makeAccount('acc-2')],
      activeView: 'mail',
      inboxHomeRequested: false
    })

    const ws: Workspace = {
      id: 'ws-work',
      name: 'Work',
      accountIds: ['acc-1'],
      color: '#3B82F6',
      shortcutIndex: 1
    }

    await useAppStore.getState().setActiveFolder('Projects/Alpha')
    await useAppStore.getState().soloAccount('acc-1')
    await useAppStore.getState().selectAllAccounts()
    await useAppStore.getState().toggleAccountFilter('acc-2')
    await useAppStore.getState().selectWorkspace(ws)
    await useAppStore.getState().selectAccountMailbox('acc-1', 'inbox', 'Projects/Alpha')

    // Scoped IPCs fired
    expect(api.getMailboxCounts).toHaveBeenCalled()
    expect(api.listThreads).toHaveBeenCalled()

    // Heavy refreshAll-only IPCs must NEVER be called by navigation
    expect(api.listAccounts).not.toHaveBeenCalled()
    expect(api.listWorkspaces).not.toHaveBeenCalled()
    expect(api.listFolders).not.toHaveBeenCalled()
    expect(api.listSnippets).not.toHaveBeenCalled()
    expect(api.listReminders).not.toHaveBeenCalled()
    expect(api.listPreDrafts).not.toHaveBeenCalled()
    expect(api.listAutopilotRules).not.toHaveBeenCalled()
    expect(api.listAutopilotLogs).not.toHaveBeenCalled()
    expect(api.listHabitSuggestions).not.toHaveBeenCalled()
    expect(api.listSenderProfiles).not.toHaveBeenCalled()
    expect(api.listVoiceProfiles).not.toHaveBeenCalled()

    // Calendar events are skipped when activeView is mail and inboxHomeRequested is false
    expect(api.listCalendarEvents).not.toHaveBeenCalled()
  })

  it('refreshes todayEvents in refreshActiveScope only when Calendar or Inbox Home is active', async () => {
    const api = installMockGlassmail()
    useAppStore.setState({
      settings: makeSettings(),
      accounts: [makeAccount('acc-1')],
      activeView: 'mail',
      inboxHomeRequested: false
    })

    await useAppStore.getState().refreshActiveScope()
    expect(api.listCalendarEvents).not.toHaveBeenCalled()

    useAppStore.setState({ activeView: 'calendar' })
    await useAppStore.getState().refreshActiveScope()
    expect(api.listCalendarEvents).toHaveBeenCalledTimes(1)

    useAppStore.setState({ activeView: 'mail', inboxHomeRequested: true })
    await useAppStore.getState().refreshActiveScope()
    expect(api.listCalendarEvents).toHaveBeenCalledTimes(2)
  })

  it('keeps syncFolder non-blocking on custom folder click and does not call refreshAll twice', async () => {
    let resolveSync!: (v: { ok: boolean; synced: number; changed: boolean }) => void
    const syncFolderPromise = new Promise<{ ok: boolean; synced: number; changed: boolean }>((r) => {
      resolveSync = r
    })
    const api = installMockGlassmail({
      syncFolder: vi.fn(() => syncFolderPromise)
    })
    useAppStore.setState({
      settings: makeSettings(),
      accounts: [makeAccount('acc-1')],
      activeView: 'mail'
    })

    // setActiveFolder resolves before the background syncFolder finishes
    await useAppStore.getState().setActiveFolder('Projects/Alpha')
    expect(useAppStore.getState().activeFolderName).toBe('Projects/Alpha')
    expect(useAppStore.getState().switchingMailbox).toBe(false)
    expect(useAppStore.getState().isSyncing).toBe(true)
    expect(api.syncFolder).toHaveBeenCalledTimes(1)
    expect(api.listThreads).toHaveBeenCalledTimes(1)

    // Completing background syncFolder clears isSyncing without triggering refreshAll
    resolveSync({ ok: true, synced: 0, changed: false })
    await syncFolderPromise
    await Promise.resolve()
    expect(useAppStore.getState().isSyncing).toBe(false)
    expect(api.listThreads).toHaveBeenCalledTimes(1)
    expect(api.listAccounts).not.toHaveBeenCalled()
  })
})

describe('switchingMailbox guard and TodayBrief mail:waiting-on-you deduplication', () => {
  const initialState = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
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

  it('suppresses transient TodayBrief mount (0 waiting-on-you IPCs) during mailbox switch and shows TodayBrief for empty folders or Inbox Home', async () => {
    let resolveList!: (threads: ThreadSummary[]) => void
    const api = installMockGlassmail({
      listThreads: vi.fn(
        () =>
          new Promise<ThreadSummary[]>((r) => {
            resolveList = r
          })
      )
    })

    const initialThread = makeThreadDetail('t-1')
    useAppStore.setState({
      bootstrap: vi.fn().mockResolvedValue(undefined),
      checkForUpdates: vi.fn().mockResolvedValue(null),
      settings: makeSettings(),
      accounts: [makeAccount('acc-1'), makeAccount('acc-2')],
      activeView: 'mail',
      activeMailbox: 'inbox',
      threads: [makeThreadSummary('t-1')],
      selectedThreadId: 't-1',
      selectedThread: initialThread,
      switchingMailbox: false,
      inboxHomeRequested: false
    })

    await act(async () => {
      root.render(React.createElement(App))
    })
    expect(api.getWaitingOnYou).not.toHaveBeenCalled()

    // Start switching to another account while listThreads is still pending
    let switchPromise!: Promise<void>
    await act(async () => {
      switchPromise = useAppStore.getState().soloAccount('acc-1')
    })
    expect(useAppStore.getState().switchingMailbox).toBe(true)
    expect(useAppStore.getState().selectedThreadId).toBeNull()
    expect(container.querySelector('[data-testid="mailbox-switch-placeholder"]')).not.toBeNull()
    expect(api.getWaitingOnYou).not.toHaveBeenCalled()

    // Resolve with non-empty thread list -> ThreadReader mounts, TodayBrief never mounted
    await act(async () => {
      resolveList([makeThreadSummary('t-2')])
      await switchPromise
    })
    expect(useAppStore.getState().switchingMailbox).toBe(false)
    expect(useAppStore.getState().selectedThreadId).toBe('t-2')
    expect(api.getWaitingOnYou).not.toHaveBeenCalled()

    // Switching to an EMPTY folder clears switchingMailbox in finally and shows TodayBrief
    await act(async () => {
      const emptySwitch = useAppStore.getState().setActiveFolder('EmptyFolder')
      resolveList([])
      await emptySwitch
    })
    expect(useAppStore.getState().switchingMailbox).toBe(false)
    expect(useAppStore.getState().selectedThreadId).toBeNull()
    expect(api.getWaitingOnYou).toHaveBeenCalledTimes(1)
  })

  it('clears switchingMailbox in finally even when listThreads rejects', async () => {
    installMockGlassmail({
      listThreads: vi.fn(async () => {
        throw new Error('IPC error')
      })
    })
    useAppStore.setState({
      settings: makeSettings(),
      accounts: [makeAccount('acc-1')]
    })

    await expect(useAppStore.getState().setActiveMailbox('archive')).rejects.toThrow('IPC error')
    expect(useAppStore.getState().switchingMailbox).toBe(false)
  })

  it('guards TodayBrief against redundant mail:waiting-on-you calls on unrelated thread list updates', async () => {
    const api = installMockGlassmail()
    useAppStore.setState({
      settings: makeSettings(),
      accounts: [makeAccount('acc-1')],
      activeAccountIds: [],
      counts: { inbox: 2, people: 2, updates: 0 },
      threads: [makeThreadSummary('t-1')],
      switchingMailbox: false
    })

    await act(async () => {
      root.render(React.createElement(TodayBrief))
    })
    expect(api.getWaitingOnYou).toHaveBeenCalledTimes(1)

    // Unrelated thread list updates or switchingMailbox transitions must not re-fire getWaitingOnYou
    await act(async () => {
      useAppStore.setState({
        threads: [makeThreadSummary('t-1'), makeThreadSummary('t-2')]
      })
    })
    expect(api.getWaitingOnYou).toHaveBeenCalledTimes(1)

    // Changing activeAccountIds scope DOES trigger a fresh query
    await act(async () => {
      useAppStore.setState({ activeAccountIds: ['acc-1'] })
    })
    expect(api.getWaitingOnYou).toHaveBeenCalledTimes(2)
  })
})

describe('Structural-sharing equality on empty background sync refreshes', () => {
  const initialState = useAppStore.getState()

  beforeEach(() => {
    useAppStore.setState(initialState, true)
  })

  afterEach(() => {
    useAppStore.setState(initialState, true)
    vi.restoreAllMocks()
  })

  it('preserves exact references for deep-equal values and skips subscriber notifications on unchanged refreshAll/refreshTopics', async () => {
    const a = { inbox: 3, nested: [{ id: '1', flags: [true, false] }] }
    const b = { inbox: 3, nested: [{ id: '1', flags: [true, false] }] }
    const c = { inbox: 4, nested: [{ id: '1', flags: [true, false] }] }
    expect(areValuesDeepEqual(a, b)).toBe(true)
    expect(areValuesDeepEqual(a, c)).toBe(false)
    expect(preserveRefIfEqual(a, b)).toBe(a)
    expect(preserveRefIfEqual(a, c)).toBe(c)

    installMockGlassmail()
    useAppStore.setState({
      settings: makeSettings(),
      activeView: 'mail',
      inboxHomeRequested: true
    })

    // First refresh populates store
    await useAppStore.getState().refreshAll()
    const snapBefore = useAppStore.getState()

    const listener = vi.fn()
    const unsub = useAppStore.subscribe(listener)
    try {
      // Second refresh returns identical cloned IPC snapshots -> zero store updates, all references preserved
      await useAppStore.getState().refreshAll()
      await useAppStore.getState().refreshTopics({ topics: ['mail', 'calendar'] })
    } finally {
      unsub()
    }

    const snapAfter = useAppStore.getState()
    expect(listener).not.toHaveBeenCalled()
    expect(snapAfter.accounts).toBe(snapBefore.accounts)
    expect(snapAfter.folders).toBe(snapBefore.folders)
    expect(snapAfter.counts).toBe(snapBefore.counts)
    expect(snapAfter.threads).toBe(snapBefore.threads)
    expect(snapAfter.todayEvents).toBe(snapBefore.todayEvents)
  })
})

describe('Non-echoing mutation broadcasts, sync-folder gating, and optimistic store mutations', () => {
  const initialState = useAppStore.getState()

  beforeEach(() => {
    vi.useFakeTimers()
    useAppStore.setState(initialState, true)
  })

  afterEach(() => {
    useAppStore.setState(initialState, true)
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('gates mail:sync-folder broadcasts on actual changes', () => {
    expect(shouldBroadcastSyncFolder(null)).toBe(false)
    expect(shouldBroadcastSyncFolder({ ok: true, synced: 0, changed: false })).toBe(false)
    expect(shouldBroadcastSyncFolder({ ok: true, synced: 0, deleted: 0, changed: false })).toBe(false)
    expect(shouldBroadcastSyncFolder({ ok: true, synced: 1, changed: false })).toBe(true)
    expect(shouldBroadcastSyncFolder({ ok: true, synced: 0, deleted: 2, changed: false })).toBe(true)
    expect(shouldBroadcastSyncFolder({ ok: true, synced: 0, changed: true })).toBe(true)
  })

  it('broadcasts mutation topics to other windows while excluding event.sender, unless a global sync also fires', () => {
    const mainWin = { id: 'main' }
    const popoutA = { id: 'popout-a' }
    const popoutB = { id: 'popout-b' }
    const delivered: Record<string, DataUpdateTopic[][]> = { main: [], 'popout-a': [], 'popout-b': [] }

    const broadcaster = new DataUpdateBroadcaster((_payload, meta) => {
      for (const target of [mainWin, popoutA, popoutB]) {
        const topics = meta.topicsForTarget(target)
        if (topics.length > 0) delivered[target.id].push(topics)
      }
    }, 150)

    // Main window stars a thread -> popouts receive ['threads', 'counts'], main receives nothing (no self-echo)
    broadcaster.schedule(['threads', 'counts'], { excludeSender: mainWin })
    vi.advanceTimersByTime(150)
    expect(delivered.main).toEqual([])
    expect(delivered['popout-a']).toEqual([['threads', 'counts']])
    expect(delivered['popout-b']).toEqual([['threads', 'counts']])

    // Popout A marks read AND a background sync updates threads in the same window -> main & popoutB get both, popoutA still gets global sync
    broadcaster.schedule(['threads', 'counts'], { excludeSender: popoutA })
    broadcaster.schedule(['threads'])
    vi.advanceTimersByTime(150)
    expect(delivered.main).toEqual([['threads', 'counts']])
    expect(delivered['popout-a']).toEqual([['threads', 'counts'], ['threads']])
    expect(delivered['popout-b']).toEqual([['threads', 'counts'], ['threads', 'counts']])
    broadcaster.stop()
  })

  it('applies optimistic star/read/archive/move updates without refreshAll and falls back to refreshAll if IPC returns ok: false', async () => {
    const api = installMockGlassmail()
    const t1 = makeThreadSummary('t-1', { isRead: false, isStarred: false, folderRole: 'inbox', category: 'people' })
    const t2 = makeThreadSummary('t-2', { isRead: true, isStarred: false, folderRole: 'inbox', category: 'updates' })
    useAppStore.setState({
      settings: makeSettings(),
      accounts: [makeAccount('acc-1', { unreadCount: 2, totalCount: 10 })],
      threads: [t1, t2],
      visibleThreadIds: ['t-1', 't-2'],
      selectedThreadId: 't-1',
      selectedThread: makeThreadDetail('t-1', { isRead: false, isStarred: false }),
      counts: { inbox: 2, inboxTotal: 10, people: 2, updates: 0, starred: 0, starredUnread: 0, archive: 0, archiveUnread: 0 }
    })

    // Star t-1 -> optimistic update, ZERO refreshAll / listThreads IPCs
    await useAppStore.getState().toggleStarThread('t-1', false)
    expect(api.setStarred).toHaveBeenCalledWith(['t-1'], true)
    expect(useAppStore.getState().threads[0].isStarred).toBe(true)
    expect(useAppStore.getState().selectedThread?.isStarred).toBe(true)
    expect(useAppStore.getState().counts.starred).toBe(1)
    expect(useAppStore.getState().counts.starredUnread).toBe(1)
    expect(api.listThreads).not.toHaveBeenCalled()
    expect(api.listAccounts).not.toHaveBeenCalled()

    // Mark t-1 read -> optimistic update, ZERO refreshAll / listThreads IPCs
    await useAppStore.getState().toggleReadThread('t-1', false)
    expect(api.setRead).toHaveBeenCalledWith(['t-1'], true)
    expect(useAppStore.getState().threads[0].isRead).toBe(true)
    expect(useAppStore.getState().counts.inbox).toBe(1)
    expect(useAppStore.getState().counts.people).toBe(1)
    expect(useAppStore.getState().counts.starredUnread).toBe(0)
    expect(api.listThreads).not.toHaveBeenCalled()

    // Multi-thread move triggers debounced counts reconciliation (getMailboxCounts only, no listThreads)
    await useAppStore.getState().moveThreadsToFolder(['t-1', 't-2'], 'archive', 'Archive')
    expect(api.moveThreads).toHaveBeenCalledWith(['t-1', 't-2'], 'archive', 'Archive')
    expect(api.listThreads).not.toHaveBeenCalled()
    expect(api.getMailboxCounts).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(500)
    expect(api.getMailboxCounts).toHaveBeenCalledTimes(1)
    expect(api.listThreads).not.toHaveBeenCalled()

    // Failure fallback: if setStarred returns { ok: false }, store falls back to refreshAll
    api.setStarred.mockResolvedValueOnce({ ok: false })
    await useAppStore.getState().toggleStarThread('t-1', true)
    expect(api.listAccounts).toHaveBeenCalledTimes(1)
    expect(api.listThreads).toHaveBeenCalledTimes(1)
  })
})

describe('mail:thread-state fingerprint and PopoutThreadWindow topic/fingerprint filtering', () => {
  const initialState = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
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

  it('produces stable fingerprints for unchanged metadata and updates when metadata or inline-CID content revision changes', () => {
    const tracker = new ThreadContentRevisionTracker()
    const base = makeThreadDetail('t-1', { isStarred: false })
    const fp1 = buildThreadStateFingerprint(base, tracker.get('t-1'))
    const fp2 = buildThreadStateFingerprint(makeThreadDetail('t-1', { isStarred: false }), tracker.get('t-1'))
    expect(fp1).not.toBeNull()
    expect(fp1!.fingerprint).toBe(fp2!.fingerprint)

    // Star change alters fingerprint
    const fpStarred = buildThreadStateFingerprint(makeThreadDetail('t-1', { isStarred: true }), tracker.get('t-1'))
    expect(fpStarred!.fingerprint).not.toBe(fp1!.fingerprint)

    // Inline CID resolution revision bump alters fingerprint even with identical metadata
    const rev = tracker.bump('t-1')
    expect(rev).toBe(1)
    const fpCid = buildThreadStateFingerprint(base, tracker.get('t-1'))
    expect(fpCid!.contentRevision).toBe(1)
    expect(fpCid!.fingerprint).not.toBe(fp1!.fingerprint)

    expect(buildThreadStateFingerprint(null, 0)).toBeNull()
  })

  it('skips full reloads in PopoutThreadWindow for irrelevant topics and unchanged fingerprints, and reloads on fingerprint change or deletion', async () => {
    let emitDataUpdated!: (payload?: DataUpdatePayload) => void
    const tracker = new ThreadContentRevisionTracker()
    let currentThread: ThreadDetail | null = makeThreadDetail('t-pop', { isRead: true, isStarred: false })

    const api = installMockGlassmail({
      onDataUpdated: vi.fn((cb: (payload?: DataUpdatePayload) => void) => {
        emitDataUpdated = cb
        return () => undefined
      }),
      getThreadState: vi.fn(async (id: string) =>
        currentThread && currentThread.id === id
          ? buildThreadStateFingerprint(currentThread, tracker.get(id))
          : null
      ),
      getThread: vi.fn(async () => currentThread)
    })

    await act(async () => {
      root.render(React.createElement(PopoutThreadWindow, { threadId: 't-pop' }))
    })
    expect(api.getThreadState).toHaveBeenCalledTimes(1)
    expect(api.getThread).toHaveBeenCalledTimes(1)

    // Clear initial mount calls
    for (const fn of Object.values(api)) {
      if (typeof fn?.mockClear === 'function') fn.mockClear()
    }

    // 1. Unrelated topics (calendar, reminders, habits, counts) -> ZERO IPCs
    await act(async () => {
      emitDataUpdated({ topics: ['calendar', 'reminders', 'habits', 'counts'] })
    })
    expect(api.getThreadState).not.toHaveBeenCalled()
    expect(api.getThread).not.toHaveBeenCalled()
    expect(api.getSettings).not.toHaveBeenCalled()
    expect(api.listAccounts).not.toHaveBeenCalled()
    expect(api.listFolders).not.toHaveBeenCalled()
    expect(api.listSnippets).not.toHaveBeenCalled()
    expect(api.listPreDrafts).not.toHaveBeenCalled()
    expect(api.listVoiceProfiles).not.toHaveBeenCalled()

    // 2. Another thread starred elsewhere -> broadcast ['threads', 'counts'] arrives:
    // Popout checks lightweight getThreadState ONLY and skips full getThread / settings / folders reload!
    await act(async () => {
      emitDataUpdated({ topics: ['threads', 'counts'] })
    })
    expect(api.getThreadState).toHaveBeenCalledTimes(1)
    expect(api.getThread).not.toHaveBeenCalled()
    expect(api.getSettings).not.toHaveBeenCalled()
    expect(api.listAccounts).not.toHaveBeenCalled()
    expect(api.listFolders).not.toHaveBeenCalled()
    expect(api.listPreDrafts).not.toHaveBeenCalled()

    // 3. Inline CID image resolves for THIS thread -> contentRevision bumps -> fingerprint changes -> reloads body!
    tracker.bump('t-pop')
    await act(async () => {
      emitDataUpdated({ topics: ['threads'] })
    })
    expect(api.getThreadState).toHaveBeenCalledTimes(2)
    expect(api.getThread).toHaveBeenCalledTimes(1)
    expect(api.getSettings).not.toHaveBeenCalled()
    expect(api.listAccounts).not.toHaveBeenCalled()

    // 4. Thread is permanently deleted -> getThreadState returns null -> popout clears selectedThread without calling getThread
    currentThread = null
    api.getThread.mockClear()
    await act(async () => {
      emitDataUpdated({ topics: ['threads'] })
    })
    expect(api.getThread).not.toHaveBeenCalled()
    expect(useAppStore.getState().selectedThread).toBeNull()
    expect(container.textContent).toContain('This conversation is no longer available.')
  })

  it('excludes only the main window from mutation broadcasts so pop-out windows still receive their own reload echoes', () => {
    const mainWin = { id: 'main-wc' }
    const popoutWin = { id: 'popout-wc' }

    expect(resolveMutationBroadcastOptions(mainWin, mainWin)).toEqual({ excludeSender: mainWin })
    expect(resolveMutationBroadcastOptions(popoutWin, mainWin)).toBeUndefined()
    expect(resolveMutationBroadcastOptions(popoutWin, null)).toBeUndefined()
  })

  it('keeps conversation visible after Archive + Undo in PopoutThreadWindow and updates folderRole after Delete while replying so a second Delete asks for permanent deletion', async () => {
    let emitDataUpdated!: (payload?: DataUpdatePayload) => void
    let currentThread: ThreadDetail = makeThreadDetail('t-pop-act', {
      folderRole: 'inbox',
      folderName: 'Inbox',
      isRead: true
    })

    const api = installMockGlassmail({
      onDataUpdated: vi.fn((cb: (payload?: DataUpdatePayload) => void) => {
        emitDataUpdated = cb
        return () => undefined
      }),
      getThreadState: vi.fn(async () => buildThreadStateFingerprint(currentThread, 0)),
      getThread: vi.fn(async () => ({ ...currentThread })),
      moveThreads: vi.fn(async (_ids: string[], role: Folder['role'], folderName?: string) => {
        currentThread = { ...currentThread, folderRole: role, folderName: folderName || role }
        // Pop-out sender is NOT excluded by main process -> broadcast arrives back at pop-out
        emitDataUpdated({ topics: ['threads', 'counts'] })
        return { ok: true }
      }),
      deleteThreadsPermanently: vi.fn(async () => ({ ok: true })),
      closeThreadWindowAfterDelete: vi.fn(async () => ({ ok: true }))
    })

    await act(async () => {
      root.render(React.createElement(PopoutThreadWindow, { threadId: 't-pop-act' }))
    })
    expect(useAppStore.getState().selectedThread?.folderRole).toBe('inbox')

    // 1. Archive via toolbar button in PopoutThreadWindow -> stays on conversation (not "no longer available")
    const archiveBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Archive"]')
    expect(archiveBtn).not.toBeNull()
    await act(async () => {
      archiveBtn!.click()
    })
    expect(api.moveThreads).toHaveBeenCalledWith(['t-pop-act'], 'archive', 'Archive')
    expect(container.textContent).not.toContain('This conversation is no longer available.')
    expect(useAppStore.getState().selectedThread?.id).toBe('t-pop-act')
    expect(useAppStore.getState().selectedThread?.folderRole).toBe('archive')

    // Undo restores folderRole back to 'inbox' and keeps the conversation loaded
    await act(async () => {
      await useAppStore.getState().performUndo()
    })
    expect(api.moveThreads).toHaveBeenLastCalledWith(['t-pop-act'], 'inbox', 'Inbox', true)
    expect(useAppStore.getState().selectedThread?.folderRole).toBe('inbox')

    // 2. Delete while composer keeps pop-out window open -> folderRole updates to 'trash' immediately
    await act(async () => {
      useAppStore.getState().openComposer({ mode: 'reply', replyToThreadId: 't-pop-act', body: 'Draft' })
    })
    api.moveThreads.mockClear()
    await act(async () => {
      await useAppStore.getState().deletePopoutThread()
    })
    expect(api.moveThreads).toHaveBeenCalledWith(['t-pop-act'], 'trash', 'Trash')
    expect(api.closeThreadWindowAfterDelete).not.toHaveBeenCalled()
    expect(useAppStore.getState().selectedThread?.folderRole).toBe('trash')

    // A second Delete must go through deleteThreadsPermanently (confirm dialog), NOT send another move-to-Trash
    api.moveThreads.mockClear()
    await act(async () => {
      await useAppStore.getState().deletePopoutThread()
    })
    expect(api.deleteThreadsPermanently).toHaveBeenCalledWith(['t-pop-act'])
    expect(api.moveThreads).not.toHaveBeenCalled()
  })
})

describe('Sidebar account/folder badge accuracy and Include-Trash search row updates', () => {
  const initialState = useAppStore.getState()

  beforeEach(() => {
    vi.useFakeTimers()
    useAppStore.setState(initialState, true)
  })

  afterEach(() => {
    useAppStore.setState(initialState, true)
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('restores account and folder badges on Undo after archiving/trashing an unread Inbox thread', async () => {
    const restoredAccount = makeAccount('acc-1', { unreadCount: 2, totalCount: 10 })
    const restoredInboxFolder: Folder = {
      id: 'f-inbox',
      accountId: 'acc-1',
      name: 'Inbox',
      path: 'Inbox',
      role: 'inbox',
      unreadCount: 2,
      totalCount: 10
    }
    const api = installMockGlassmail({
      listAccounts: vi.fn(async () => [restoredAccount]),
      listFolders: vi.fn(async () => [restoredInboxFolder])
    })

    const unreadInbox = makeThreadSummary('t-unread', {
      accountId: 'acc-1',
      isRead: false,
      folderRole: 'inbox',
      folderName: 'Inbox'
    })
    useAppStore.setState({
      settings: makeSettings(),
      accounts: [makeAccount('acc-1', { unreadCount: 2, totalCount: 10 })],
      folders: [{ ...restoredInboxFolder }],
      threads: [unreadInbox],
      visibleThreadIds: ['t-unread'],
      counts: { inbox: 2, inboxTotal: 10, archive: 0, archiveUnread: 0 }
    })

    await useAppStore.getState().archiveThreads(['t-unread'])
    expect(useAppStore.getState().accounts[0].unreadCount).toBe(1)
    expect(useAppStore.getState().accounts[0].totalCount).toBe(9)
    expect(useAppStore.getState().folders[0].unreadCount).toBe(1)

    // Undo restores both accounts and folders via refreshAccountsAndFolders
    await useAppStore.getState().performUndo()
    expect(api.listAccounts).toHaveBeenCalledTimes(1)
    expect(api.listFolders).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().accounts[0].unreadCount).toBe(2)
    expect(useAppStore.getState().accounts[0].totalCount).toBe(10)
    expect(useAppStore.getState().folders[0].unreadCount).toBe(2)
  })

  it('optimistically updates custom-folder unread/total badges on read toggle and move, then reconciles folders', async () => {
    const customFolder: Folder = {
      id: 'f-projects',
      accountId: 'acc-1',
      name: 'Projects',
      path: 'Projects',
      role: 'custom',
      unreadCount: 3,
      totalCount: 5
    }
    const targetFolder: Folder = {
      id: 'f-clients',
      accountId: 'acc-1',
      name: 'Clients',
      path: 'Clients',
      role: 'custom',
      unreadCount: 1,
      totalCount: 2
    }
    const api = installMockGlassmail({
      listFolders: vi.fn(async () => [
        { ...customFolder, unreadCount: 2, totalCount: 4 },
        { ...targetFolder, unreadCount: 1, totalCount: 3 }
      ])
    })

    const customThread = makeThreadSummary('t-custom', {
      accountId: 'acc-1',
      isRead: false,
      folderRole: 'custom',
      folderName: 'Projects'
    })
    useAppStore.setState({
      settings: makeSettings(),
      accounts: [makeAccount('acc-1')],
      folders: [customFolder, targetFolder],
      threads: [customThread],
      visibleThreadIds: ['t-custom'],
      activeFolderName: 'Projects',
      counts: { inbox: 0, inboxTotal: 0 }
    })

    // Mark read inside custom folder -> optimistic folder badge decrements immediately
    await useAppStore.getState().toggleReadThread('t-custom', false)
    expect(useAppStore.getState().folders.find((f) => f.id === 'f-projects')?.unreadCount).toBe(2)

    // Move to another custom folder -> source totalCount decrements and destination totalCount increments immediately
    await useAppStore.getState().moveThreadsToFolder(['t-custom'], 'custom', 'Clients', 'f-clients')
    expect(useAppStore.getState().folders.find((f) => f.id === 'f-projects')?.totalCount).toBe(4)
    expect(useAppStore.getState().folders.find((f) => f.id === 'f-clients')?.totalCount).toBe(3)

    // Debounced reconcile refreshes folders from SQLite
    await vi.advanceTimersByTimeAsync(500)
    expect(api.listFolders).toHaveBeenCalledTimes(1)
  })

  it('updates folderRole/folderName on kept rows and selectedThread when trashing during search with Include Trash enabled', async () => {
    const searchRow = makeThreadSummary('t-search', {
      accountId: 'acc-1',
      folderRole: 'inbox',
      folderName: 'Inbox',
      isRead: true
    })
    installMockGlassmail({
      searchMail: vi.fn(async () => ({ parsed: null, threads: [searchRow] }))
    })
    useAppStore.setState({
      settings: makeSettings(),
      accounts: [makeAccount('acc-1', { unreadCount: 0, totalCount: 5 })],
      threads: [searchRow],
      visibleThreadIds: ['t-search'],
      selectedThreadId: 't-search',
      selectedThread: makeThreadDetail('t-search', { folderRole: 'inbox', folderName: 'Inbox' }),
      searchQuery: 'invoice',
      searchIncludeTrash: true,
      counts: { inbox: 0, inboxTotal: 5, trash: 0, trashUnread: 0 }
    })

    await useAppStore.getState().trashThreads(['t-search'])
    // Row stays visible in Include-Trash search, with updated Trash folder state
    expect(useAppStore.getState().threads).toHaveLength(1)
    expect(useAppStore.getState().threads[0].folderRole).toBe('trash')
    expect(useAppStore.getState().threads[0].folderName).toBe('Trash')
    expect(useAppStore.getState().selectedThread?.folderRole).toBe('trash')
    expect(useAppStore.getState().selectedThread?.folderName).toBe('Trash')

    // Undo restores selectedThread folderRole back to 'inbox'
    await useAppStore.getState().performUndo()
    expect(useAppStore.getState().selectedThread?.folderRole).toBe('inbox')
    expect(useAppStore.getState().selectedThread?.folderName).toBe('Inbox')
  })
})
