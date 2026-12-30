// @vitest-environment jsdom
import React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, Folder, MailboxCounts, ThreadSummary } from '../packages/shared/src/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/renderer/src/components/EmailHtmlBody', () => ({
  EmailHtmlBody: ({ text }: { text?: string }) => React.createElement('div', null, text || '')
}))

import * as folderTreeModule from '../src/renderer/src/utils/folderTree'
import * as usePaneZoomModule from '../src/renderer/src/hooks/usePaneZoom'
import { Sidebar } from '../src/renderer/src/components/Sidebar'
import { MoveToFolderModal } from '../src/renderer/src/components/MoveToFolderModal'
import { GmailShell } from '../src/renderer/src/components/themes/GmailShell'
import { OutlookClassicShell } from '../src/renderer/src/components/themes/OutlookClassicShell'
import { flushSidebarTreeState, useAppStore } from '../src/renderer/src/store/useAppStore'

const EMPTY_COUNTS: MailboxCounts = {
  inbox: 1,
  inboxTotal: 1,
  inboxPrimary: 1,
  inboxNotifications: 0,
  inboxNewsletters: 0,
  starred: 0,
  sent: 0,
  drafts: 0,
  archive: 0,
  trash: 0,
  junk: 0,
  snoozed: 0,
  waiting: 0,
  scheduled: 0,
  actionNeeded: 0,
  subscriptions: 0
}

function makeAccount(id: string, name: string, overrides: Partial<Account> = {}): Account {
  return {
    id,
    provider: 'imap',
    name,
    email: `${id}@example.com`,
    color: '#3B82F6',
    isEnabled: true,
    isDemo: false,
    syncStatus: 'idle',
    lastSyncAt: Date.now() - 60_000,
    unreadCount: 1,
    totalCount: 5,
    ...overrides
  } as Account
}

function makeFolder(
  id: string,
  accountId: string,
  name: string,
  path: string,
  overrides: Partial<Folder> = {}
): Folder {
  return {
    id,
    accountId,
    name,
    path,
    role: 'custom',
    delimiter: '/',
    unreadCount: 0,
    totalCount: 1,
    isHidden: false,
    isPinned: false,
    ...overrides
  } as Folder
}

function makeThread(id: string, accountId = 'acc-1'): ThreadSummary {
  const now = Date.now()
  return {
    id,
    accountId,
    accountColor: '#3B82F6',
    accountName: 'Work',
    accountEmail: 'work@example.com',
    accountProvider: 'imap',
    subject: `Subject ${id}`,
    snippet: `Snippet ${id}`,
    participants: [{ name: 'Alex Morgan', email: 'alex@example.com' }],
    latestFrom: { name: 'Alex Morgan', email: 'alex@example.com' },
    messageCount: 1,
    unreadCount: 0,
    isStarred: false,
    hasAttachments: false,
    lastMessageAt: now,
    folderRole: 'inbox',
    labels: ['INBOX']
  } as ThreadSummary
}

function installGlassmailStub(): void {
  const stub = new Proxy(
    {
      onReminderDue: vi.fn(() => () => {}),
      onDataUpdated: vi.fn(() => () => {}),
      getMailboxCounts: vi.fn(async () => EMPTY_COUNTS),
      listThreads: vi.fn(async () => []),
      getThread: vi.fn(async () => null),
      getThreadAiMetaBatch: vi.fn(async () => ({})),
      getTodayEvents: vi.fn(async () => []),
      getWaitingOnYou: vi.fn(async () => []),
      syncFolder: vi.fn(async () => ({ ok: true, synced: 0, deleted: 0, changed: false })),
      triggerSync: vi.fn(async () => ({ ok: true })),
      listQuickSteps: vi.fn(async () => [])
    },
    {
      get(target, prop) {
        if (prop in target) return (target as Record<string | symbol, unknown>)[prop]
        return vi.fn(async () => ({ ok: true }))
      }
    }
  )
  ;(window as unknown as { glassmail: unknown }).glassmail = stub
}

function resetStore(overrides: Partial<ReturnType<typeof useAppStore.getState>> = {}): void {
  useAppStore.setState({
    accounts: [],
    folders: [],
    threads: [],
    selectedThreadId: null,
    selectedThread: null,
    checkedThreadIds: [],
    counts: EMPTY_COUNTS,
    reminders: [],
    autopilotRules: [],
    habitSuggestions: [],
    senderProfiles: [],
    threadAiMeta: {},
    recentMovedFolderIds: [],
    activeAccountIds: [],
    activeView: 'mail',
    assistantOpen: false,
    activeMailbox: 'inbox',
    activeFolderName: null,
    expandedAccountIds: {},
    expandedFolderIds: {},
    showHiddenFoldersByAccount: {},
    isSyncing: false,
    moveToPopover: null,
    searchQuery: '',
    settings: {
      theme: 'everybox-dark',
      accountRowStyle: 'gradient',
      listDensity: 'comfortable',
      splitRatio: 0.35
    } as ReturnType<typeof useAppStore.getState>['settings'],
    ...overrides
  })
}

let container: HTMLDivElement | null = null
let root: Root | null = null

beforeEach(() => {
  installGlassmailStub()
  if (!HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = vi.fn()
  }
  window.localStorage.clear()
  flushSidebarTreeState()
  resetStore()
  container = document.createElement('div')
  document.body.appendChild(container)
})

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount()
    })
    root = null
  }
  if (container && container.parentNode) {
    container.parentNode.removeChild(container)
  }
  container = null
  flushSidebarTreeState()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Hoisted Intl.Collator folder sorting parity', () => {
  it('matches localeCompare(..., undefined, { sensitivity: "base" }) across case, accents, and 400 folders without calling localeCompare', () => {
    const names = [
      'zeta',
      'Alpha',
      'alpha',
      'café',
      'Cafe',
      'Éclair',
      'eclair',
      'beta',
      'BETA',
      'über',
      'Under',
      '01-Invoices',
      '02-Archive',
      'Projects'
    ]
    const expected = [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
    const actual = [...names].sort(folderTreeModule.compareFolderNames)
    expect(actual).toEqual(expected)

    const folders: Folder[] = []
    for (let i = 0; i < 400; i++) {
      const group = names[i % names.length]
      const suffix = String(399 - i).padStart(3, '0')
      const path = i % 5 === 0 ? `${group}/Sub-${suffix}` : `${group}-${suffix}`
      folders.push(makeFolder(`f-${i}`, 'acc-1', path.split('/').pop()!, path))
    }

    const localeCompareSpy = vi.spyOn(String.prototype, 'localeCompare')
    const tree = folderTreeModule.buildFolderTree(folders)
    expect(localeCompareSpy).not.toHaveBeenCalled()
    expect(tree.length).toBeGreaterThan(0)

    const rootNames = tree.map((n) => n.name)
    localeCompareSpy.mockRestore()
    const expectedRoots = [...rootNames].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
    expect(rootNames).toEqual(expectedRoots)
  })

  it('respects explicit sortOrder before alphabetical collator order', () => {
    const folders: Folder[] = [
      makeFolder('f-z', 'acc-1', 'Zebra', 'Zebra', { sortOrder: 1 }),
      makeFolder('f-a', 'acc-1', 'Alpha', 'Alpha', { sortOrder: 2 }),
      makeFolder('f-m', 'acc-1', 'Mango', 'Mango')
    ]
    const tree = folderTreeModule.buildFolderTree(folders)
    expect(tree.map((n) => n.name)).toEqual(['Zebra', 'Alpha', 'Mango'])
  })

  it('sorts MoveToFolderModal custom, pinned, and search items without calling String.prototype.localeCompare', () => {
    const acc = makeAccount('acc-1', 'Work')
    const folders: Folder[] = [
      makeFolder('f-1', 'acc-1', 'Zebra', 'Zebra', { isPinned: true }),
      makeFolder('f-2', 'acc-1', 'alpha', 'alpha', { isPinned: true }),
      makeFolder('f-3', 'acc-1', 'Café', 'Café'),
      makeFolder('f-4', 'acc-1', 'Beta', 'Beta')
    ]
    resetStore({
      accounts: [acc],
      folders,
      threads: [makeThread('t-1', 'acc-1')],
      moveToPopover: { open: true, threadIds: ['t-1'], accountId: 'acc-1' }
    })

    const localeCompareSpy = vi.spyOn(String.prototype, 'localeCompare')
    root = createRoot(container!)
    act(() => {
      root!.render(React.createElement(MoveToFolderModal))
    })

    const input = container!.querySelector('input') as HTMLInputElement
    expect(input).toBeTruthy()
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, 'a')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })

    expect(localeCompareSpy).not.toHaveBeenCalled()
  })
})

describe('Memoized folder trees across Sidebar, GmailShell, and OutlookClassicShell', () => {
  it('Sidebar builds per-account folder trees once per folders change and does not rebuild when expanding accounts or toggling hidden folders', () => {
    const accounts = Array.from({ length: 6 }, (_, i) => makeAccount(`acc-${i + 1}`, `Account ${i + 1}`))
    const folders: Folder[] = []
    for (const acc of accounts) {
      folders.push(makeFolder(`${acc.id}:inbox`, acc.id, 'Inbox', 'Inbox', { role: 'inbox' }))
      for (let j = 0; j < 20; j++) {
        folders.push(
          makeFolder(`${acc.id}:c-${j}`, acc.id, `Folder-${j}`, `Parent-${j % 4}/Folder-${j}`, {
            isHidden: j === 19,
            isPinned: j === 0
          })
        )
      }
    }

    resetStore({ accounts, folders })
    const buildSpy = vi.spyOn(folderTreeModule, 'buildFolderTree')
    const localeCompareSpy = vi.spyOn(String.prototype, 'localeCompare')

    root = createRoot(container!)
    act(() => {
      root!.render(React.createElement(Sidebar))
    })

    const initialCalls = buildSpy.mock.calls.length
    expect(initialCalls).toBe(12) // 6 accounts * (visible + hidden custom trees)
    expect(localeCompareSpy).not.toHaveBeenCalled()
    buildSpy.mockClear()

    // Expand all 6 accounts and toggle hidden folders without changing `folders`
    for (const acc of accounts) {
      act(() => {
        useAppStore.getState().setAccountExpanded(acc.id, true)
      })
    }
    act(() => {
      useAppStore.getState().toggleShowHiddenFolders('acc-1')
      useAppStore.setState({ activeFolderName: 'Parent-0/Folder-0' })
    })

    expect(buildSpy).not.toHaveBeenCalled()

    // Updating `folders` recomputes memoized trees
    act(() => {
      useAppStore.setState({
        folders: [...folders, makeFolder('acc-1:new', 'acc-1', 'NewFolder', 'NewFolder')]
      })
    })
    expect(buildSpy.mock.calls.length).toBeGreaterThan(0)
  })

  it('GmailShell memoizes customLabelTree across unrelated renders and recomputes only when folders or activeAccountIds change', () => {
    const accounts = [makeAccount('acc-1', 'Work', { provider: 'gmail' }), makeAccount('acc-2', 'Home', { provider: 'gmail' })]
    const folders = [
      makeFolder('f-1', 'acc-1', 'Projects', 'Projects'),
      makeFolder('f-2', 'acc-1', 'Receipts', 'Finance/Receipts'),
      makeFolder('f-3', 'acc-2', 'Travel', 'Travel')
    ]
    const threads = [makeThread('t-1', 'acc-1'), makeThread('t-2', 'acc-1')]
    resetStore({
      accounts,
      folders,
      threads,
      selectedThreadId: 't-1',
      settings: {
        theme: 'gmail-light',
        accountRowStyle: 'gradient',
        listDensity: 'comfortable',
        splitRatio: 0.35
      } as ReturnType<typeof useAppStore.getState>['settings']
    })

    const buildSpy = vi.spyOn(folderTreeModule, 'buildFolderTree')
    root = createRoot(container!)
    act(() => {
      root!.render(React.createElement(GmailShell))
    })

    expect(buildSpy).toHaveBeenCalledTimes(1)
    buildSpy.mockClear()

    // Unrelated store updates (selection, counts, checked rows) must not rebuild customLabelTree
    act(() => {
      useAppStore.setState({
        selectedThreadId: 't-2',
        checkedThreadIds: ['t-1'],
        counts: { ...EMPTY_COUNTS, inbox: 4 }
      })
    })
    expect(buildSpy).not.toHaveBeenCalled()

    // Changing activeAccountIds recomputes once
    act(() => {
      useAppStore.setState({ activeAccountIds: ['acc-1'] })
    })
    expect(buildSpy).toHaveBeenCalledTimes(1)
  })

  it('OutlookClassicShell memoizes per-account folder trees across expand/collapse and unrelated renders', () => {
    const accounts = [makeAccount('acc-1', 'Work'), makeAccount('acc-2', 'Personal')]
    const folders = [
      makeFolder('f-1', 'acc-1', 'Clients', 'Clients'),
      makeFolder('f-2', 'acc-1', 'Invoices', 'Clients/Invoices'),
      makeFolder('f-3', 'acc-2', 'Family', 'Family')
    ]
    const threads = [makeThread('t-1', 'acc-1'), makeThread('t-2', 'acc-1')]
    resetStore({
      accounts,
      folders,
      threads,
      selectedThreadId: 't-1',
      settings: {
        theme: 'outlook-classic-light',
        accountRowStyle: 'gradient',
        listDensity: 'comfortable',
        splitRatio: 0.35
      } as ReturnType<typeof useAppStore.getState>['settings']
    })

    const buildSpy = vi.spyOn(folderTreeModule, 'buildFolderTree')
    root = createRoot(container!)
    act(() => {
      root!.render(React.createElement(OutlookClassicShell))
    })

    expect(buildSpy).toHaveBeenCalledTimes(2)
    buildSpy.mockClear()

    // Unrelated state updates (selection, counts, checked rows) must not rebuild trees
    act(() => {
      useAppStore.setState({
        selectedThreadId: 't-2',
        checkedThreadIds: ['t-1'],
        counts: { ...EMPTY_COUNTS, inbox: 9 }
      })
    })
    expect(buildSpy).not.toHaveBeenCalled()
  })
})

describe('Isolated 30-second sync footer timer in SidebarSyncFooterButton', () => {
  it('updates relative sync age every 30s without re-rendering Sidebar', () => {
    vi.useFakeTimers()
    const baseNow = new Date('2026-06-01T12:00:00Z').getTime()
    vi.setSystemTime(baseNow)

    const acc = makeAccount('acc-1', 'Work', { lastSyncAt: baseNow - 60_000 })
    const folders = Array.from({ length: 40 }, (_, i) =>
      makeFolder(`f-${i}`, 'acc-1', `Folder-${i}`, `Folder-${i}`)
    )
    resetStore({
      accounts: [acc],
      folders,
      expandedAccountIds: { 'acc-1': true }
    })

    const paneZoomSpy = vi.spyOn(usePaneZoomModule, 'usePaneZoom')

    root = createRoot(container!)
    act(() => {
      root!.render(React.createElement(Sidebar))
    })

    const syncBtn = container!.querySelector('button[aria-label="Send and Receive mail"]') as HTMLButtonElement
    expect(syncBtn).toBeTruthy()
    expect(syncBtn.textContent).toContain('1m')

    const sidebarRendersAfterMount = paneZoomSpy.mock.calls.length
    expect(sidebarRendersAfterMount).toBeGreaterThan(0)
    paneZoomSpy.mockClear()

    // Advance 60 seconds (two 30-second ticks): footer updates to 2m, Sidebar renders 0 times
    act(() => {
      vi.advanceTimersByTime(60_000)
    })

    expect(syncBtn.textContent).toContain('2m')
    expect(paneZoomSpy).not.toHaveBeenCalled()
  })
})

describe('Debounced saveSidebarTreeState and beforeunload flush', () => {
  it('coalesces rapid expand/collapse toggles into one localStorage write after 300ms', () => {
    vi.useFakeTimers()
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')

    useAppStore.getState().toggleAccountExpanded('acc-1')
    useAppStore.getState().setAccountExpanded('acc-2', true)
    useAppStore.getState().toggleFolderExpanded('folder-1')
    useAppStore.getState().setFolderExpanded('folder-2', true)
    useAppStore.getState().toggleShowHiddenFolders('acc-1')
    useAppStore.getState().toggleAccountExpanded('acc-3')

    expect(setItemSpy).not.toHaveBeenCalled()

    vi.advanceTimersByTime(299)
    expect(setItemSpy).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(setItemSpy).toHaveBeenCalledTimes(1)
    expect(setItemSpy.mock.calls[0][0]).toBe('everybox_sidebar_tree_v1')

    const saved = JSON.parse(setItemSpy.mock.calls[0][1]) as {
      expandedAccountIds: Record<string, boolean>
      expandedFolderIds: Record<string, boolean>
      showHiddenFoldersByAccount: Record<string, boolean>
    }
    expect(saved.expandedAccountIds).toEqual({ 'acc-1': true, 'acc-2': true, 'acc-3': true })
    expect(saved.expandedFolderIds).toEqual({ 'folder-1': true, 'folder-2': true })
    expect(saved.showHiddenFoldersByAccount).toEqual({ 'acc-1': true })
  })

  it('flushes pending sidebar tree state synchronously on beforeunload without duplicate writes later', () => {
    vi.useFakeTimers()
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')

    useAppStore.getState().setAccountExpanded('acc-urgent', true)
    useAppStore.getState().setFolderExpanded('folder-urgent', true)
    expect(setItemSpy).not.toHaveBeenCalled()

    window.dispatchEvent(new Event('beforeunload'))
    expect(setItemSpy).toHaveBeenCalledTimes(1)

    const saved = JSON.parse(setItemSpy.mock.calls[0][1]) as {
      expandedAccountIds: Record<string, boolean>
      expandedFolderIds: Record<string, boolean>
    }
    expect(saved.expandedAccountIds['acc-urgent']).toBe(true)
    expect(saved.expandedFolderIds['folder-urgent']).toBe(true)

    // Timer was cleared on flush: advancing past 300ms does not write again
    vi.advanceTimersByTime(500)
    expect(setItemSpy).toHaveBeenCalledTimes(1)

    // Calling flushSidebarTreeState with nothing pending is a no-op
    flushSidebarTreeState()
    expect(setItemSpy).toHaveBeenCalledTimes(1)
  })
})
