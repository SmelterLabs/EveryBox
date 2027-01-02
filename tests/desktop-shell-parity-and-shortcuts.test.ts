// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, AppSettings, ThreadDetail, ThreadSummary, Workspace } from '../src/shared/types'

vi.mock('../src/renderer/src/components/EmailHtmlBody', () => ({
  EmailHtmlBody: () => React.createElement('div', { 'data-testid': 'mock-email-body' }, 'Body')
}))

vi.mock('../src/renderer/src/components/UpdateControls', () => ({
  RunningVersionBadge: () => null,
  UpdateAvailableButton: () => null,
  UpdateProgressBanner: () => null
}))

vi.mock('../src/renderer/src/components/DemoModeBanner', () => ({
  DemoModeBanner: () => null
}))

import { App } from '../src/renderer/src/App'
import { ThreadReader } from '../src/renderer/src/components/ThreadReader'
import { ShortcutHelpModal, buildShortcutHelpGroups } from '../src/renderer/src/components/ShortcutHelpModal'
import { GmailShell } from '../src/renderer/src/components/themes/GmailShell'
import { OutlookClassicShell } from '../src/renderer/src/components/themes/OutlookClassicShell'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import { spamActionFor } from '../src/renderer/src/utils/spamAction'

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
    accountSwitchBehavior: 'first-email',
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
    },
    ...overrides
  }
}

function makeAccount(id: string, email: string): Account {
  return {
    id,
    name: id === 'acc-1' ? 'Work' : 'Personal',
    email,
    provider: 'gmail',
    color: id === 'acc-1' ? '#3b82f6' : '#10b981',
    icon: 'briefcase',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    unreadCount: 1,
    totalCount: 3
  }
}

function makeThreadSummary(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id: 't-1',
    accountId: 'acc-1',
    accountName: 'Work',
    accountEmail: 'alex@example.com',
    accountColor: '#3b82f6',
    accountIcon: 'briefcase',
    subject: 'Quarterly status update',
    snippet: 'Here is the latest summary.',
    participants: [{ name: 'Jordan Lee', email: 'jordan@example.com' }],
    latestFrom: { name: 'Jordan Lee', email: 'jordan@example.com' },
    lastMessageAt: Date.now() - 60_000,
    messageCount: 1,
    isRead: true,
    isStarred: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    category: 'people',
    hasAttachments: false,
    labels: [],
    trackersBlocked: 0,
    ...overrides
  }
}

function makeThreadDetail(overrides: Partial<ThreadDetail> = {}): ThreadDetail {
  const summary = makeThreadSummary(overrides)
  return {
    ...summary,
    messages: [
      {
        id: `msg-${summary.id}`,
        threadId: summary.id,
        accountId: summary.accountId,
        remoteId: `rem-${summary.id}`,
        from: { name: 'Jordan Lee', email: 'jordan@example.com' },
        to: [{ name: 'Alex Rivera', email: 'alex@example.com' }],
        cc: [{ name: 'Sam Chen', email: 'sam@example.com' }],
        bcc: [],
        subject: summary.subject,
        snippet: summary.snippet,
        bodyText: 'Hello team, please review.',
        bodyHtml: '<p>Hello team, please review.</p>',
        date: summary.lastMessageAt,
        isRead: true,
        isStarred: false,
        isDraft: false,
        isSent: false,
        folderRole: summary.folderRole,
        folderName: summary.folderName,
        labels: [],
        category: 'people',
        hasAttachments: false,
        attachments: [],
        trackersBlocked: 0
      }
    ],
    ...overrides
  }
}

function installMockGlassmail(overrides: Record<string, unknown> = {}) {
  const base: Record<string, unknown> = {
    getSettings: vi.fn(async () => makeSettings()),
    listAccounts: vi.fn(async () => [makeAccount('acc-1', 'alex@example.com'), makeAccount('acc-2', 'home@example.com')]),
    listWorkspaces: vi.fn(async () => []),
    listFolders: vi.fn(async () => []),
    listSnippets: vi.fn(async () => []),
    listPreDrafts: vi.fn(async () => []),
    listVoiceProfiles: vi.fn(async () => []),
    listThreads: vi.fn(async () => []),
    listCalendarEvents: vi.fn(async () => []),
    getMailboxCounts: vi.fn(async () => ({})),
    getThread: vi.fn(async () => null),
    getThreadAiMeta: vi.fn(async () => null),
    getThreadAiMetaBatch: vi.fn(async () => ({})),
    getContactCount: vi.fn(async () => 0),
    searchContacts: vi.fn(async () => []),
    onDataUpdated: vi.fn(() => () => {}),
    onFocusThread: vi.fn(() => () => {}),
    onPopoutThreadDeleted: vi.fn(() => () => {}),
    onHabitSuggestion: vi.fn(() => () => {}),
    onUpdateProgress: vi.fn(() => () => {}),
    onUpdateStatus: vi.fn(() => () => {}),
    onAIStream: vi.fn(() => () => {}),
    getAppVersion: vi.fn(async () => '0.3.0'),
    getVersionInfo: vi.fn(async () => null),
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

describe('Desktop UI, shell parity, and shortcut fixes', () => {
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
    window.localStorage.clear()
    useAppStore.setState(initialState, true)
    installMockGlassmail()
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    window.localStorage.clear()
    useAppStore.setState(initialState, true)
    vi.restoreAllMocks()
  })

  it('keeps Spam / Not spam accessible via narrow-pane overflow menu fallback in ThreadReader', async () => {
    const markSpam = vi.fn(async () => undefined)
    const detail = makeThreadDetail({ id: 't-narrow', folderRole: 'inbox', folderName: 'Inbox' })

    useAppStore.setState({
      settings: makeSettings(),
      accounts: [makeAccount('acc-1', 'alex@example.com')],
      activeMailbox: 'inbox',
      selectedThreadId: detail.id,
      selectedThread: detail,
      markSpam
    })

    await act(async () => {
      root.render(React.createElement(ThreadReader))
    })

    const inlineSpamBtn = container.querySelector('button[aria-label="Spam"]') as HTMLButtonElement | null
    expect(inlineSpamBtn).not.toBeNull()
    expect(inlineSpamBtn!.className).toContain('@max-[380px]:hidden')

    const overflowBtn = container.querySelector('[data-testid="reader-toolbar-overflow-btn"]') as HTMLButtonElement | null
    expect(overflowBtn).not.toBeNull()
    expect(overflowBtn!.parentElement?.className).toContain('@max-[380px]:block')

    await act(async () => {
      overflowBtn!.click()
    })

    const menu = container.querySelector('[data-testid="reader-toolbar-overflow-menu"]')
    expect(menu).not.toBeNull()
    const spamItem = Array.from(menu!.querySelectorAll('button[role="menuitem"]')).find(
      (b) => b.textContent?.trim() === 'Spam'
    ) as HTMLButtonElement | undefined
    expect(spamItem).toBeDefined()

    await act(async () => {
      spamItem!.click()
    })

    expect(markSpam).toHaveBeenCalledWith(['t-narrow'], true, { isPopout: false })
    expect(container.querySelector('[data-testid="reader-toolbar-overflow-menu"]')).toBeNull()
  })

  it('passes activeMailbox into spamActionFor in ThreadReader and GmailShell for mixed-folder Junk threads', async () => {
    // Mixed-folder threads viewed inside Junk show Not spam even if summary folderRole is inbox or sent
    expect(spamActionFor([{ folderRole: 'inbox' }], 'junk')).toMatchObject({ spam: false, label: 'Not spam' })
    expect(spamActionFor([{ folderRole: 'sent' }], 'junk')).toMatchObject({ spam: false, label: 'Not spam' })
    expect(spamActionFor([{ folderRole: 'sent' }], 'inbox')).toBeUndefined()

    const markSpam = vi.fn(async () => undefined)
    const mixedJunkThread = makeThreadDetail({ id: 't-mixed', folderRole: 'sent', folderName: 'Sent' })

    // 1. ThreadReader in Junk
    useAppStore.setState({
      settings: makeSettings({ uiTheme: 'everybox' }),
      accounts: [makeAccount('acc-1', 'alex@example.com')],
      activeMailbox: 'junk',
      activeFolderName: null,
      searchQuery: '',
      selectedThreadId: mixedJunkThread.id,
      selectedThread: mixedJunkThread,
      markSpam
    })

    await act(async () => {
      root.render(React.createElement(ThreadReader))
    })

    const readerNotSpam = container.querySelector('button[aria-label="Not spam"]') as HTMLButtonElement | null
    expect(readerNotSpam).not.toBeNull()
    await act(async () => {
      readerNotSpam!.click()
    })
    expect(markSpam).toHaveBeenCalledWith(['t-mixed'], false, { isPopout: false })

    // 2. GmailShell in Junk
    markSpam.mockClear()
    await act(async () => {
      useAppStore.setState({
        settings: makeSettings({ uiTheme: 'gmail' }),
        accounts: [makeAccount('acc-1', 'alex@example.com')],
        activeView: 'mail',
        activeMailbox: 'junk',
        activeFolderName: null,
        searchQuery: '',
        threads: [makeThreadSummary({ id: 't-mixed', folderRole: 'inbox', folderName: 'Inbox' })],
        selectedThreadId: mixedJunkThread.id,
        selectedThread: mixedJunkThread,
        markSpam
      })
      root.render(React.createElement(GmailShell, { searchInputRef: { current: null } }))
    })

    const gmailNotSpam = container.querySelector('button[aria-label="Not spam"]') as HTMLButtonElement | null
    expect(gmailNotSpam).not.toBeNull()
    await act(async () => {
      gmailNotSpam!.click()
    })
    expect(markSpam).toHaveBeenCalledWith(['t-mixed'], false)
  })

  it('applies narrow reading-pane header wrap parity in GmailShell and OutlookClassicShell', async () => {
    const acc = makeAccount('acc-1', 'alex@example.com')
    const detail = makeThreadDetail({ id: 't-wrap' })
    const summary = makeThreadSummary({ id: 't-wrap' })

    for (const [theme, Shell] of [
      ['gmail', GmailShell],
      ['outlook-classic', OutlookClassicShell]
    ] as const) {
      if (theme === 'gmail') {
        window.localStorage.setItem('everybox:gmail:splitPane', '1')
      }
      await act(async () => {
        useAppStore.setState({
          settings: makeSettings({ uiTheme: theme }),
          accounts: [acc],
          activeView: 'mail',
          activeMailbox: 'inbox',
          threads: [summary],
          selectedThreadId: detail.id,
          selectedThread: detail,
          sidebarVisible: true
        })
        root.render(React.createElement(Shell, { searchInputRef: { current: null } }))
      })

      const readerPane = container.querySelector('[data-reading-pane="true"]') as HTMLElement | null
      expect(readerPane).not.toBeNull()
      expect(readerPane!.className).toContain('@container')

      const article = readerPane!.querySelector('article')
      expect(article).not.toBeNull()
      const headerRow = article!.firstElementChild as HTMLElement | null
      expect(headerRow).not.toBeNull()
      expect(headerRow!.className).toContain('flex-wrap')
      expect(headerRow!.className).toContain('@[420px]:flex-nowrap')

      const leftBlock = headerRow!.children[0] as HTMLElement | undefined
      const rightBlock = headerRow!.children[1] as HTMLElement | undefined
      expect(leftBlock?.className).toContain('w-full')
      expect(leftBlock?.className).toContain('min-w-0')
      expect(leftBlock?.className).toContain('@[420px]:w-auto')
      expect(rightBlock?.className).toContain('max-w-full')
      expect(rightBlock?.className).toContain('flex-wrap')
    }
  })

  it('supports Ctrl+A select-all-visible in GmailShell and OutlookClassicShell without hijacking editable elements or reading pane', async () => {
    const acc = makeAccount('acc-1', 'alex@example.com')
    const t1 = makeThreadSummary({ id: 't-1', subject: 'First' })
    const t2 = makeThreadSummary({ id: 't-2', subject: 'Second' })
    const detail = makeThreadDetail({ id: 't-1', subject: 'First' })

    for (const [theme, Shell] of [
      ['gmail', GmailShell],
      ['outlook-classic', OutlookClassicShell]
    ] as const) {
      window.localStorage.setItem('everybox:gmail:splitPane', '1')
      await act(async () => {
        useAppStore.setState({
          settings: makeSettings({ uiTheme: theme }),
          accounts: [acc],
          activeView: 'mail',
          activeMailbox: 'inbox',
          threads: [t1, t2],
          visibleThreadIds: ['t-1', 't-2'],
          checkedThreadIds: [],
          selectedThreadId: detail.id,
          selectedThread: detail,
          sidebarVisible: true
        })
        root.render(React.createElement(Shell, { searchInputRef: { current: null } }))
      })

      // 1. Inside an input: must NOT intercept Ctrl+A
      const input = document.createElement('input')
      container.appendChild(input)
      const inputEvent = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true })
      await act(async () => {
        input.dispatchEvent(inputEvent)
      })
      expect(inputEvent.defaultPrevented).toBe(false)
      expect(useAppStore.getState().checkedThreadIds).toEqual([])
      input.remove()

      // 2. Inside a textarea: must NOT intercept Ctrl+A
      const textarea = document.createElement('textarea')
      container.appendChild(textarea)
      const taEvent = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true })
      await act(async () => {
        textarea.dispatchEvent(taEvent)
      })
      expect(taEvent.defaultPrevented).toBe(false)
      expect(useAppStore.getState().checkedThreadIds).toEqual([])
      textarea.remove()

      // 3. Inside contenteditable: must NOT intercept Ctrl+A
      const editable = document.createElement('div')
      editable.setAttribute('contenteditable', 'true')
      Object.defineProperty(editable, 'isContentEditable', { value: true })
      container.appendChild(editable)
      const ceEvent = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true })
      await act(async () => {
        editable.dispatchEvent(ceEvent)
      })
      expect(ceEvent.defaultPrevented).toBe(false)
      expect(useAppStore.getState().checkedThreadIds).toEqual([])
      editable.remove()

      // 4. Inside reading pane: must NOT intercept Ctrl+A
      const readerPane = container.querySelector('[data-reading-pane="true"]') as HTMLElement
      const readerEvent = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true })
      await act(async () => {
        readerPane.dispatchEvent(readerEvent)
      })
      expect(readerEvent.defaultPrevented).toBe(false)
      expect(useAppStore.getState().checkedThreadIds).toEqual([])

      // 5. On window / thread list: selects all visible threads
      const listEvent = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true })
      await act(async () => {
        window.dispatchEvent(listEvent)
      })
      expect(listEvent.defaultPrevented).toBe(true)
      expect(useAppStore.getState().checkedThreadIds).toEqual(['t-1', 't-2'])
    }
  })

  it('lists Ctrl+Click and Shift+Arrow in ShortcutHelpModal and uses Settings › Shortcut Keys label', async () => {
    const groups = buildShortcutHelpGroups()
    const keysText = groups
      .flatMap((g) => g.items)
      .map((i) => `${i.keys} ${i.desc}`)
      .join('\n')

    expect(keysText).toMatch(/Ctrl\+Click|⌘Click/)
    expect(keysText).toContain('Shift+Arrow')

    await act(async () => {
      root.render(React.createElement(ShortcutHelpModal, { open: true, onClose: vi.fn() }))
    })

    expect(container.textContent).toContain('Settings › Shortcut Keys')
    expect(container.textContent).not.toContain('Settings › Shortcuts.')
  })

  it('passes outlookPrefixes on mouse Reply / Reply All / Forward in pop-out ThreadReader when using Classic Outlook theme', async () => {
    const openComposer = vi.fn()
    const detail = makeThreadDetail({ id: 't-pop', subject: 'Project kickoff' })

    useAppStore.setState({
      settings: makeSettings({ uiTheme: 'outlook-classic' }),
      accounts: [makeAccount('acc-1', 'alex@example.com')],
      selectedThreadId: detail.id,
      selectedThread: detail,
      openComposer
    })

    await act(async () => {
      root.render(React.createElement(ThreadReader, { isPopout: true }))
    })

    const replyBtn = container.querySelector('button[aria-label="Reply to this message"]') as HTMLButtonElement
    const replyAllBtn = container.querySelector('button[aria-label="Reply all to this message"]') as HTMLButtonElement
    const forwardBtn = container.querySelector('button[aria-label="Forward this message"]') as HTMLButtonElement

    await act(async () => {
      replyBtn.click()
      replyAllBtn.click()
      forwardBtn.click()
    })

    expect(openComposer).toHaveBeenNthCalledWith(1, expect.objectContaining({ mode: 'reply', subject: 'RE: Project kickoff' }))
    expect(openComposer).toHaveBeenNthCalledWith(2, expect.objectContaining({ mode: 'replyAll', subject: 'RE: Project kickoff' }))
    expect(openComposer).toHaveBeenNthCalledWith(3, expect.objectContaining({ mode: 'forward', subject: 'FW: Project kickoff' }))

    // Non-Outlook theme still uses standard Re: / Fwd:
    openComposer.mockClear()
    await act(async () => {
      useAppStore.setState({ settings: makeSettings({ uiTheme: 'everybox' }) })
    })
    await act(async () => {
      replyBtn.click()
      forwardBtn.click()
    })
    expect(openComposer).toHaveBeenNthCalledWith(1, expect.objectContaining({ subject: 'Re: Project kickoff' }))
    expect(openComposer).toHaveBeenNthCalledWith(2, expect.objectContaining({ subject: 'Fwd: Project kickoff' }))
  })

  it('keeps focus in GmailShell full-width thread list when extending multi-selection with Shift+Arrow', async () => {
    window.localStorage.setItem('everybox:gmail:splitPane', '0')
    const selectThread = vi.fn(async () => undefined)
    const threads = [
      makeThreadSummary({ id: 't-1', subject: 'One' }),
      makeThreadSummary({ id: 't-2', subject: 'Two' }),
      makeThreadSummary({ id: 't-3', subject: 'Three' })
    ]

    useAppStore.setState({
      bootstrap: vi.fn(async () => undefined),
      checkForUpdates: vi.fn(async () => null),
      settings: makeSettings({ uiTheme: 'gmail' }),
      accounts: [makeAccount('acc-1', 'alex@example.com')],
      activeView: 'mail',
      activeMailbox: 'inbox',
      threads,
      visibleThreadIds: ['t-1', 't-2', 't-3'],
      selectedThreadId: null,
      selectedThread: null,
      checkedThreadIds: [],
      lastCheckedThreadId: null,
      selectThread
    })

    await act(async () => {
      root.render(React.createElement(App))
    })

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true, cancelable: true }))
    })
    expect(selectThread).not.toHaveBeenCalled()
    expect(useAppStore.getState().selectedThreadId).toBeNull()
    expect(useAppStore.getState().checkedThreadIds).toEqual(['t-1'])

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true, cancelable: true }))
    })
    expect(selectThread).not.toHaveBeenCalled()
    expect(useAppStore.getState().selectedThreadId).toBeNull()
    expect(useAppStore.getState().checkedThreadIds).toEqual(['t-1', 't-2'])

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true, cancelable: true }))
    })
    expect(selectThread).not.toHaveBeenCalled()
    expect(useAppStore.getState().checkedThreadIds).toEqual(['t-1', 't-2', 't-3'])
    // Thread list remained mounted (did not jump to full-width reader)
    expect(container.querySelector('[data-reading-pane="true"]')).toBeNull()
  })

  it('honors accountSwitchBehavior across soloAccount, selectAllAccounts, selectWorkspace, and toggleAccountFilter', async () => {
    const t1 = makeThreadSummary({ id: 't-acc1-1', accountId: 'acc-1', subject: 'Work 1' })
    const t2 = makeThreadSummary({ id: 't-acc1-2', accountId: 'acc-1', subject: 'Work 2' })
    const t3 = makeThreadSummary({ id: 't-acc2-1', accountId: 'acc-2', subject: 'Personal 1' })
    const detailById: Record<string, ThreadDetail> = {
      't-acc1-1': makeThreadDetail({ id: 't-acc1-1', accountId: 'acc-1', subject: 'Work 1' }),
      't-acc1-2': makeThreadDetail({ id: 't-acc1-2', accountId: 'acc-1', subject: 'Work 2' }),
      't-acc2-1': makeThreadDetail({ id: 't-acc2-1', accountId: 'acc-2', subject: 'Personal 1' })
    }

    installMockGlassmail({
      listThreads: vi.fn(async ({ accountIds }: { accountIds?: string[] }) => {
        if (!accountIds || accountIds.length === 0) return [t1, t2, t3]
        return [t1, t2, t3].filter((t) => accountIds.includes(t.accountId))
      }),
      getThread: vi.fn(async (id: string) => detailById[id] || null)
    })

    const wsWork: Workspace = {
      id: 'ws-work',
      name: 'Work Focus',
      accountIds: ['acc-1'],
      color: '#3b82f6',
      shortcutIndex: 1
    }

    // 1. accountSwitchBehavior: 'home' stays on Inbox Home across every account/workspace switch
    useAppStore.setState({
      settings: makeSettings({ uiTheme: 'everybox', accountSwitchBehavior: 'home' }),
      accounts: [makeAccount('acc-1', 'alex@example.com'), makeAccount('acc-2', 'home@example.com')],
      activeView: 'mail',
      activeMailbox: 'inbox',
      selectedThreadId: 't-acc1-1',
      selectedThread: detailById['t-acc1-1'],
      inboxHomeRequested: false
    })

    await useAppStore.getState().soloAccount('acc-2')
    expect(useAppStore.getState().inboxHomeRequested).toBe(true)
    expect(useAppStore.getState().selectedThreadId).toBeNull()

    useAppStore.setState({ selectedThreadId: 't-acc2-1', selectedThread: detailById['t-acc2-1'], inboxHomeRequested: false })
    await useAppStore.getState().selectAllAccounts()
    expect(useAppStore.getState().inboxHomeRequested).toBe(true)
    expect(useAppStore.getState().selectedThreadId).toBeNull()

    useAppStore.setState({ selectedThreadId: 't-acc2-1', selectedThread: detailById['t-acc2-1'], inboxHomeRequested: false })
    await useAppStore.getState().selectWorkspace(wsWork)
    expect(useAppStore.getState().inboxHomeRequested).toBe(true)
    expect(useAppStore.getState().selectedThreadId).toBeNull()

    useAppStore.setState({ selectedThreadId: 't-acc1-1', selectedThread: detailById['t-acc1-1'], inboxHomeRequested: false })
    await useAppStore.getState().toggleAccountFilter('acc-2')
    expect(useAppStore.getState().inboxHomeRequested).toBe(true)
    expect(useAppStore.getState().selectedThreadId).toBeNull()

    // 2. If Inbox Home is already open, switching workspaces / All Accounts stays on Inbox Home even with 'first-email'
    useAppStore.setState({
      settings: makeSettings({ uiTheme: 'everybox', accountSwitchBehavior: 'first-email' }),
      inboxHomeRequested: true,
      selectedThreadId: null,
      selectedThread: null
    })
    await useAppStore.getState().selectWorkspace(wsWork)
    expect(useAppStore.getState().inboxHomeRequested).toBe(true)
    expect(useAppStore.getState().selectedThreadId).toBeNull()

    await useAppStore.getState().selectAllAccounts()
    expect(useAppStore.getState().inboxHomeRequested).toBe(true)
    expect(useAppStore.getState().selectedThreadId).toBeNull()

    // 3. 'last-email' restores last viewed thread when switching via soloAccount or single-account workspace
    useAppStore.setState({
      settings: makeSettings({ uiTheme: 'everybox', accountSwitchBehavior: 'last-email' }),
      activeAccountIds: ['acc-2'],
      inboxHomeRequested: false,
      selectedThreadId: 't-acc2-1',
      selectedThread: detailById['t-acc2-1'],
      lastSelectedThreadByAccount: { 'acc-1': 't-acc1-2' }
    })
    await useAppStore.getState().soloAccount('acc-1')
    expect(useAppStore.getState().selectedThreadId).toBe('t-acc1-2')

    useAppStore.setState({
      activeAccountIds: ['acc-2'],
      inboxHomeRequested: false,
      selectedThreadId: 't-acc2-1',
      selectedThread: detailById['t-acc2-1'],
      lastSelectedThreadByAccount: { 'acc-1': 't-acc1-2' }
    })
    await useAppStore.getState().selectWorkspace(wsWork)
    expect(useAppStore.getState().selectedThreadId).toBe('t-acc1-2')
  })
})
