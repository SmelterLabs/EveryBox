import { readFileSync } from 'fs'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import type {
  Account,
  AISettings,
  AppSettings,
  ThreadDetail,
  ThreadPreDraft,
  ThreadSummary
} from '../src/shared/types'

vi.mock('../src/renderer/src/components/EmailHtmlBody', () => ({
  EmailHtmlBody: () => null
}))

vi.mock('../src/renderer/src/components/AutopilotView', () => ({
  AutopilotView: () => React.createElement('div', { 'data-testid': 'mock-autopilot-view' }, 'Autopilot View')
}))

vi.mock('../src/renderer/src/components/UpdateControls', () => ({
  RunningVersionBadge: () => null,
  UpdateAvailableButton: () => null,
  UpdateProgressBanner: () => null
}))

vi.mock('../src/renderer/src/components/DemoModeBanner', () => ({
  DemoModeBanner: () => null
}))

import { useAppStore } from '../src/renderer/src/store/useAppStore'
import { OutlookClassicShell } from '../src/renderer/src/components/themes/OutlookClassicShell'
import { GmailShell } from '../src/renderer/src/components/themes/GmailShell'
import { PopoutThreadWindow } from '../src/renderer/src/components/PopoutThreadWindow'

const CUSTOM_ICON_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' as const

function makeAiSettings(): AISettings {
  return {
    provider: 'ollama',
    ollamaUrl: 'http://127.0.0.1:11434',
    ollamaModel: 'llama3.2',
    lmStudioUrl: 'http://127.0.0.1:1234',
    lmStudioModel: 'local-model',
    anthropicModel: 'claude-sonnet-4-5',
    geminiModel: 'gemini-2.5-flash',
    openaiModel: 'gpt-4.1-mini',
    grokModel: 'grok-3-mini',
    responseLanguage: 'auto',
    decision: {
      enabled: true,
      provider: 'auto',
      autoDraftMinConfidence: 0.8
    }
  }
}

function makeAppSettings(uiTheme: 'outlook-classic' | 'gmail'): AppSettings {
  return {
    theme: 'dark',
    uiTheme,
    matchSystemTheme: false,
    lightTheme: 'light',
    darkTheme: 'dark',
    defaultReplyAll: false,
    undoSendSeconds: 5,
    gmailCheckSeconds: 15,
    ai: makeAiSettings(),
    privacy: {
      blockRemoteImages: false,
      stripTrackingPixels: true,
      trustedImageSenders: []
    },
    mcp: {
      enabled: false,
      hiddenAccountIds: [],
      hiddenFolders: [],
      hiddenSenders: []
    }
  }
}

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 'acc-1',
    name: 'Work',
    email: 'alex@example.com',
    provider: 'gmail',
    color: '#3b82f6',
    icon: CUSTOM_ICON_DATA_URL,
    isEnabled: true,
    isDemo: false,
    unreadCount: 2,
    totalCount: 5,
    ...overrides
  }
}

function makeThreadSummary(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id: 'thread-1',
    accountId: 'acc-1',
    accountName: 'Work',
    accountEmail: 'alex@example.com',
    accountColor: '#3b82f6',
    accountIcon: CUSTOM_ICON_DATA_URL,
    subject: 'Quarterly review',
    snippet: 'Can we meet Thursday?',
    participants: [{ name: 'Jordan Lee', email: 'jordan@example.com' }],
    latestFrom: { name: 'Jordan Lee', email: 'jordan@example.com' },
    lastMessageAt: Date.now() - 60_000,
    messageCount: 1,
    isRead: false,
    isStarred: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    category: 'people',
    hasAttachments: false,
    ...overrides
  }
}

function makeThreadDetail(overrides: Partial<ThreadDetail> = {}, isDraft = false): ThreadDetail {
  const summary = makeThreadSummary(overrides)
  return {
    ...summary,
    messages: [
      {
        id: 'msg-1',
        threadId: summary.id,
        accountId: summary.accountId,
        remoteId: 'remote-draft-1',
        from: { name: 'Alex Rivera', email: 'alex@example.com' },
        to: [{ name: 'Jordan Lee', email: 'jordan@example.com' }],
        cc: [],
        bcc: [],
        subject: summary.subject,
        snippet: summary.snippet,
        bodyText: 'Draft reply text',
        bodyHtml: '<p>Draft reply text</p>',
        date: summary.lastMessageAt,
        isRead: true,
        isStarred: false,
        isDraft,
        hasAttachments: false,
        attachments: [],
        folderRole: isDraft ? 'drafts' : 'inbox',
        folderName: isDraft ? 'Drafts' : 'Inbox'
      }
    ],
    ...overrides
  }
}

function makePreDraft(threadId = 'thread-1'): ThreadPreDraft {
  return {
    threadId,
    accountId: 'acc-1',
    subject: 'Re: Quarterly review',
    body: 'Thursday at 2pm works great for me.',
    status: 'ready',
    providerLabel: 'Ollama',
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
}

describe('OutlookClassicShell and GmailShell parity', () => {
  let dom: JSDOM
  let container: HTMLDivElement
  let root: Root
  const initialStoreState = useAppStore.getState()

  beforeEach(() => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'http://localhost/'
    })
    vi.stubGlobal('window', dom.window)
    vi.stubGlobal('document', dom.window.document)
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement)
    vi.stubGlobal('Node', dom.window.Node)
    vi.stubGlobal('MouseEvent', dom.window.MouseEvent)
    vi.stubGlobal('WheelEvent', dom.window.WheelEvent)
    vi.stubGlobal('DOMParser', dom.window.DOMParser)
    vi.stubGlobal('localStorage', dom.window.localStorage)
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })
    vi.stubGlobal('cancelAnimationFrame', () => {})

    Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn()
    })

    ;(dom.window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      getThread: vi.fn(async () =>
        makeThreadDetail(
          { id: 'thread-draft-1', subject: 'Draft proposal', folderRole: 'drafts', folderName: 'Drafts' },
          true
        )
      ),
      onAIStream: vi.fn(() => () => {}),
      generatePreDraft: vi.fn(async () => ({ ok: true, preDraft: makePreDraft() })),
      deletePreDraft: vi.fn(async () => undefined),
      summarizeThread: vi.fn(async () => ({ gist: 'Summary', actionItems: [], providerLabel: 'Ollama' })),
      openThreadWindow: vi.fn(async () => undefined),
      restoreDemoAccounts: vi.fn(async () => undefined)
    }

    container = dom.window.document.getElementById('root') as HTMLDivElement
    root = createRoot(container)
    useAppStore.setState(initialStoreState, true)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    useAppStore.setState(initialStoreState, true)
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('contains zero broken hover:bg-black/* classes in OutlookClassicShell and GmailShell', () => {
    const outlookSrc = readFileSync(
      join(process.cwd(), 'src/renderer/src/components/themes/OutlookClassicShell.tsx'),
      'utf8'
    )
    const gmailSrc = readFileSync(
      join(process.cwd(), 'src/renderer/src/components/themes/GmailShell.tsx'),
      'utf8'
    )

    expect(outlookSrc).not.toMatch(/hover:bg-black\//)
    expect(gmailSrc).not.toMatch(/hover:bg-black\//)
    expect(outlookSrc).toContain('hover:bg-[var(--bg-hover)]')
    expect(gmailSrc).toContain('hover:bg-[var(--bg-hover)]')
  })

  it('renders AutopilotView when activeView is autopilot in both shells', () => {
    const acc = makeAccount()
    for (const theme of ['outlook-classic', 'gmail'] as const) {
      act(() => {
        useAppStore.setState({
          settings: makeAppSettings(theme),
          accounts: [acc],
          activeView: 'autopilot',
          sidebarVisible: true
        })
        root.render(
          theme === 'outlook-classic'
            ? React.createElement(OutlookClassicShell, { searchInputRef: { current: null } })
            : React.createElement(GmailShell, { searchInputRef: { current: null } })
        )
      })

      expect(container.querySelector('[data-testid="mock-autopilot-view"]')).not.toBeNull()
    }
  })

  it('renders EmptyAccountsWelcome when accounts.length === 0 in both shells', () => {
    for (const theme of ['outlook-classic', 'gmail'] as const) {
      act(() => {
        useAppStore.setState({
          settings: makeAppSettings(theme),
          accounts: [],
          threads: [],
          activeView: 'mail',
          sidebarVisible: true
        })
        root.render(
          theme === 'outlook-classic'
            ? React.createElement(OutlookClassicShell, { searchInputRef: { current: null } })
            : React.createElement(GmailShell, { searchInputRef: { current: null } })
        )
      })

      expect(container.textContent).toContain('Welcome to EveryBox')
      expect(container.textContent).toContain('What is your email address?')
    }
  })

  it('renders AIDraftCard and custom AccountBadge icons in both shells', () => {
    const acc = makeAccount()
    const threadSummary = makeThreadSummary()
    const threadDetail = makeThreadDetail()
    const preDraft = makePreDraft(threadDetail.id)

    for (const theme of ['outlook-classic', 'gmail'] as const) {
      act(() => {
        useAppStore.setState({
          settings: makeAppSettings(theme),
          accounts: [acc],
          activeAccountIds: [],
          activeView: 'mail',
          activeMailbox: 'inbox',
          threads: [threadSummary],
          selectedThreadId: threadDetail.id,
          selectedThread: threadDetail,
          preDrafts: [preDraft],
          voiceProfiles: [],
          sidebarVisible: true
        })
        root.render(
          theme === 'outlook-classic'
            ? React.createElement(OutlookClassicShell, { searchInputRef: { current: null } })
            : React.createElement(GmailShell, { searchInputRef: { current: null } })
        )
      })

      expect(container.textContent).toContain('Thursday at 2pm works great for me.')
      expect(container.textContent).toContain('Open in Composer')
      const customImgs = Array.from(container.querySelectorAll('img')).filter(
        (img) => img.getAttribute('src') === CUSTOM_ICON_DATA_URL
      )
      expect(customImgs.length).toBeGreaterThan(0)
    }
  })

  it('answers the organizer of a meeting invitation in both shells, and says when that failed', async () => {
    const acc = makeAccount()
    const detail = makeThreadDetail()
    detail.messages[0].accountId = acc.id
    detail.messages[0].calendarInvite = {
      uid: 'm1@example.com', summary: 'Site visit', startIso: '2027-01-02T14:00:00Z', endIso: '2027-01-02T15:00:00Z',
      organizerEmail: 'jordan@example.org', attendees: [{ email: acc.email }], method: 'REQUEST', status: 'NEEDS-ACTION', rawIcs: 'x'
    } as unknown as NonNullable<(typeof detail.messages)[number]['calendarInvite']>
    const api = (window as unknown as { glassmail: Record<string, unknown> }).glassmail
    api.getThread = vi.fn(async () => detail)
    for (const [theme, Shell] of [['outlook-classic', OutlookClassicShell], ['gmail', GmailShell]] as const) {
      const respond = vi.fn().mockResolvedValueOnce({ ok: false, error: 'Not sent' }).mockResolvedValue({ ok: true })
      api.respondToInvite = respond
      api.addInviteToCalendar = vi.fn()
      act(() => {
        useAppStore.setState({
          settings: makeAppSettings(theme), accounts: [acc], activeAccountIds: [], activeView: 'mail', activeMailbox: 'inbox',
          threads: [makeThreadSummary()], selectedThreadId: detail.id, selectedThread: detail, sidebarVisible: true,
          selectThread: vi.fn(async () => undefined), refreshTodayEvents: vi.fn(async () => undefined)
        })
        root.render(React.createElement(Shell, { searchInputRef: { current: null } }))
      })
      const button = (label: string) => Array.from(container.querySelectorAll('button')).find((b) => b.textContent === label)!
      await act(async () => button('Accept').click())
      expect(useAppStore.getState().toast?.message).toBe('Not sent')
      await act(async () => button('Decline').click())
      expect(respond.mock.calls.map((c) => c[2])).toEqual(['accepted', 'declined'])
      expect(useAppStore.getState().toast?.message).toBe('Declined invite')
      expect(api.addInviteToCalendar).not.toHaveBeenCalled()
    }
  })

  it('reads received mail that a search started in Drafts finds, in every look', async () => {
    const api = (window as unknown as { glassmail: Record<string, unknown> }).glassmail
    const detail = makeThreadDetail()
    api.getThread = vi.fn(async () => detail)
    dom.window.localStorage.setItem('everybox:gmail:splitPane', '1')
    for (const [theme, Shell] of [['outlook-classic', OutlookClassicShell], ['gmail', GmailShell]] as const) {
      const openComposer = vi.fn()
      const selectThread = vi.fn(async () => undefined)
      act(() => {
        useAppStore.setState({
          settings: makeAppSettings(theme), accounts: [makeAccount()], activeAccountIds: [], activeView: 'mail', activeMailbox: 'drafts',
          threads: [makeThreadSummary()], openComposer, selectThread, sidebarVisible: true
        })
        root.render(React.createElement(Shell, { searchInputRef: { current: null } }))
      })
      const row = container.querySelector(`[data-thread-id="${makeThreadSummary().id}"]`) as HTMLElement
      await act(async () => row.click())
      expect(openComposer).not.toHaveBeenCalled()
      expect(selectThread).toHaveBeenCalledWith(makeThreadSummary().id)
    }
  })

  it('selects a clicked draft row like any other and renders Edit & Send on draft messages in both shells', async () => {
    const acc = makeAccount()
    const draftSummary = makeThreadSummary({
      id: 'thread-draft-1',
      subject: 'Draft proposal',
      folderRole: 'drafts',
      folderName: 'Drafts'
    })
    const draftDetail = makeThreadDetail(
      {
        id: 'thread-draft-1',
        subject: 'Draft proposal',
        folderRole: 'drafts',
        folderName: 'Drafts'
      },
      true
    )

    for (const theme of ['outlook-classic', 'gmail'] as const) {
      const openComposer = vi.fn()
      const selectThread = vi.fn(async () => undefined)
      if (theme === 'gmail') {
        dom.window.localStorage.setItem('everybox:gmail:splitPane', '1')
      }

      act(() => {
        useAppStore.setState({
          settings: makeAppSettings(theme),
          accounts: [acc],
          activeAccountIds: [],
          activeView: 'mail',
          activeMailbox: 'drafts',
          threads: [draftSummary],
          selectedThreadId: draftDetail.id,
          selectedThread: draftDetail,
          openComposer,
          selectThread,
          sidebarVisible: true
        })
        root.render(
          theme === 'outlook-classic'
            ? React.createElement(OutlookClassicShell, { searchInputRef: { current: null } })
            : React.createElement(GmailShell, { searchInputRef: { current: null } })
        )
      })

      const row = container.querySelector('[data-thread-id="thread-draft-1"]') as HTMLElement | null
      expect(row).not.toBeNull()
      await act(async () => {
        row!.click()
      })
      expect(selectThread).toHaveBeenCalledWith('thread-draft-1')
      expect(openComposer).not.toHaveBeenCalled()

      expect(container.textContent).toContain('Unsent Draft')
      const editBtn = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Edit & Send'
      )
      expect(editBtn).toBeDefined()
      act(() => {
        editBtn!.click()
      })
      expect(openComposer).toHaveBeenCalledTimes(1)
      expect(openComposer).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: 'acc-1',
          to: 'jordan@example.com',
          subject: 'Draft proposal',
          body: 'Draft reply text',
          draftRemoteId: 'remote-draft-1'
        })
      )
    }
  })

  it('supports drag-to-resize split pane in GmailShell with localStorage persistence and double-click reset', () => {
    dom.window.localStorage.setItem('everybox:gmail:splitPane', '1')
    dom.window.localStorage.setItem('everybox:gmail:listWidth', '440')
    Object.defineProperty(dom.window, 'innerWidth', { configurable: true, value: 1400 })

    const acc = makeAccount()
    const threadSummary = makeThreadSummary()
    const threadDetail = makeThreadDetail()

    useAppStore.setState({
      settings: makeAppSettings('gmail'),
      accounts: [acc],
      activeView: 'mail',
      activeMailbox: 'inbox',
      threads: [threadSummary],
      selectedThreadId: threadDetail.id,
      selectedThread: threadDetail,
      sidebarVisible: true
    })

    act(() => {
      root.render(React.createElement(GmailShell, { searchInputRef: { current: null } }))
    })

    const resizer = container.querySelector('[data-testid="gmail-split-resizer"]') as HTMLElement | null
    expect(resizer).not.toBeNull()

    const listSection = resizer!.previousElementSibling as HTMLElement | null
    expect(listSection).not.toBeNull()
    expect(listSection!.style.width).toBe('440px')

    act(() => {
      resizer!.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, clientX: 500 }))
      dom.window.dispatchEvent(new dom.window.MouseEvent('mousemove', { bubbles: true, clientX: 580 }))
      dom.window.dispatchEvent(new dom.window.MouseEvent('mouseup', { bubbles: true }))
    })

    expect(listSection!.style.width).toBe('520px')
    expect(dom.window.localStorage.getItem('everybox:gmail:listWidth')).toBe('520')

    act(() => {
      resizer!.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }))
    })

    expect(listSection!.style.width).toBe('440px')
    expect(dom.window.localStorage.getItem('everybox:gmail:listWidth')).toBe('440')
  })

  it('supports drag-to-resize and double-click reset of the message list in OutlookClassicShell', () => {
    dom.window.localStorage.setItem('everybox:outlook:listWidth', '400')

    const acc = makeAccount()
    const threadSummary = makeThreadSummary()
    const threadDetail = makeThreadDetail()

    useAppStore.setState({
      settings: makeAppSettings('outlook-classic'),
      accounts: [acc],
      activeView: 'mail',
      activeMailbox: 'inbox',
      threads: [threadSummary],
      selectedThreadId: threadDetail.id,
      selectedThread: threadDetail,
      sidebarVisible: true
    })

    act(() => {
      root.render(React.createElement(OutlookClassicShell, { searchInputRef: { current: null } }))
    })

    const resizer = container.querySelector('[data-testid="outlook-list-resizer"]') as HTMLElement | null
    expect(resizer).not.toBeNull()
    expect(resizer!.classList.contains('pane-splitter')).toBe(true)
    expect(resizer!.getAttribute('title')).toContain('double-click to reset')

    const listSection = resizer!.previousElementSibling as HTMLElement | null
    expect(listSection).not.toBeNull()
    expect(listSection!.style.width).toBe('400px')

    act(() => {
      resizer!.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, clientX: 500 }))
      dom.window.dispatchEvent(new dom.window.MouseEvent('mousemove', { bubbles: true, clientX: 560 }))
      dom.window.dispatchEvent(new dom.window.MouseEvent('mouseup', { bubbles: true }))
    })

    expect(listSection!.style.width).toBe('460px')
    expect(dom.window.localStorage.getItem('everybox:outlook:listWidth')).toBe('460')

    act(() => {
      resizer!.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }))
    })

    expect(listSection!.style.width).toBe('344px')
    expect(dom.window.localStorage.getItem('everybox:outlook:listWidth')).toBe('344')
  })

  it('supports Ctrl+wheel usePaneZoom on the reading pane in both shells', () => {
    const acc = makeAccount()
    const threadSummary = makeThreadSummary()
    const threadDetail = makeThreadDetail()

    for (const theme of ['outlook-classic', 'gmail'] as const) {
      dom.window.localStorage.removeItem('everybox:zoom:reader')
      if (theme === 'gmail') {
        dom.window.localStorage.setItem('everybox:gmail:splitPane', '1')
      }

      act(() => {
        useAppStore.setState({
          settings: makeAppSettings(theme),
          accounts: [acc],
          activeView: 'mail',
          activeMailbox: 'inbox',
          threads: [threadSummary],
          selectedThreadId: threadDetail.id,
          selectedThread: threadDetail,
          sidebarVisible: true
        })
        root.render(
          theme === 'outlook-classic'
            ? React.createElement(OutlookClassicShell, { searchInputRef: { current: null } })
            : React.createElement(GmailShell, { searchInputRef: { current: null } })
        )
      })

      const readerPane = container.querySelector('[data-reading-pane="true"]') as HTMLElement | null
      expect(readerPane).not.toBeNull()

      act(() => {
        readerPane!.dispatchEvent(
          new dom.window.WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -100 })
        )
      })

      expect(dom.window.localStorage.getItem('everybox:zoom:reader')).toBe('1.05')
      expect(container.textContent).toContain('105%')
    }
  })

  it('renders SchedulingHoldsBanner with parity across GmailShell, OutlookClassicShell, and PopoutThreadWindow', async () => {
    const acc = makeAccount()
    const threadSummary = makeThreadSummary({ id: 'thread-holds-1', subject: 'Project Sync' })
    const threadDetail = makeThreadDetail({ id: 'thread-holds-1', subject: 'Project Sync' })
    const now = Date.now()
    const holdBatch = {
      id: 'hold-shell-1',
      accountId: acc.id,
      threadId: threadDetail.id,
      subject: 'Project Sync',
      recipients: ['jordan@example.com'],
      title: '[Hold] Project Sync',
      timeZone: 'UTC',
      status: 'active' as const,
      slots: [
        { eventId: 'ev-hold-1', startAt: now + 3_600_000, endAt: now + 5_400_000, status: 'held' as const },
        { eventId: 'ev-hold-2', startAt: now + 7_200_000, endAt: now + 9_000_000, status: 'held' as const }
      ],
      createdAt: now - 60_000,
      updatedAt: now - 60_000
    }

    const listSchedulingHolds = vi.fn(async () => [holdBatch])
    const confirmSchedulingHold = vi.fn(async () => ({
      ok: true,
      confirmedEventId: 'ev-hold-1',
      releasedCount: 1
    }))
    let dataUpdatedListener: ((payload?: { topics?: string[] }) => void) | null = null

    const glassmail = (dom.window as unknown as { glassmail: Record<string, unknown> }).glassmail
    glassmail.listSchedulingHolds = listSchedulingHolds
    glassmail.confirmSchedulingHold = confirmSchedulingHold
    glassmail.releaseSchedulingHolds = vi.fn(async () => ({ ok: true, releasedCount: 2, failedCount: 0 }))
    glassmail.getSettings = vi.fn(async () => makeAppSettings('gmail'))
    glassmail.listAccounts = vi.fn(async () => [acc])
    glassmail.listFolders = vi.fn(async () => [])
    glassmail.listSnippets = vi.fn(async () => [])
    glassmail.listPreDrafts = vi.fn(async () => [])
    glassmail.listVoiceProfiles = vi.fn(async () => [])
    glassmail.getThreadState = vi.fn(async () => ({ fingerprint: 'fp-1' }))
    glassmail.getThread = vi.fn(async () => threadDetail)
    glassmail.setThreadRead = vi.fn(async () => ({ ok: true }))
    glassmail.listCalendarEvents = vi.fn(async () => [])
    glassmail.onDataUpdated = vi.fn((cb: (payload?: { topics?: string[] }) => void) => {
      dataUpdatedListener = cb
      return () => {
        if (dataUpdatedListener === cb) dataUpdatedListener = null
      }
    })

    for (const theme of ['gmail', 'outlook-classic'] as const) {
      if (theme === 'gmail') {
        dom.window.localStorage.setItem('everybox:gmail:splitPane', '1')
      }
      await act(async () => {
        useAppStore.setState({
          settings: makeAppSettings(theme),
          accounts: [acc],
          activeView: 'mail',
          activeMailbox: 'inbox',
          threads: [threadSummary],
          selectedThreadId: threadDetail.id,
          selectedThread: threadDetail,
          sidebarVisible: true
        })
        root.render(
          theme === 'outlook-classic'
            ? React.createElement(OutlookClassicShell, { searchInputRef: { current: null } })
            : React.createElement(GmailShell, { searchInputRef: { current: null } })
        )
        await Promise.resolve()
        await Promise.resolve()
      })

      const banner = container.querySelector('[data-testid="scheduling-holds-banner"]')
      expect(banner).not.toBeNull()
      expect(banner!.textContent).toContain('2 tentative holds')
      expect(banner!.textContent).toContain('Book')
    }

    // PopoutThreadWindow mounts ThreadReader (with SchedulingHoldsBanner) and propagates calendar updates to it
    listSchedulingHolds.mockClear()
    await act(async () => {
      useAppStore.setState(initialStoreState, true)
      root.render(React.createElement(PopoutThreadWindow, { threadId: threadDetail.id }))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    const popoutBanner = container.querySelector('[data-testid="scheduling-holds-banner"]')
    expect(popoutBanner).not.toBeNull()
    expect(popoutBanner!.textContent).toContain('2 tentative holds')
    const callsBeforeUpdate = listSchedulingHolds.mock.calls.length
    expect(callsBeforeUpdate).toBeGreaterThanOrEqual(1)
    expect(dataUpdatedListener).not.toBeNull()

    await act(async () => {
      dataUpdatedListener!({ topics: ['calendar'] })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(listSchedulingHolds.mock.calls.length).toBeGreaterThan(callsBeforeUpdate)
  })
})
