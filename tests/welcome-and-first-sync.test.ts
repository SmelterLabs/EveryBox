// @vitest-environment jsdom
import React, { act } from 'react'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { seedDemoDataIfEmpty } from '../src/main/db/seed'
import { handleToolCall } from '../src/main/mcp/tools'
import { App } from '../src/renderer/src/App'
import { DemoModeBanner } from '../src/renderer/src/components/DemoModeBanner'
import { EmptyAccountsWelcome } from '../src/renderer/src/components/EmptyAccountsWelcome'
import { ThreadList } from '../src/renderer/src/components/ThreadList'
import { TodayBrief } from '../src/renderer/src/components/TodayBrief'
import { GmailShell } from '../src/renderer/src/components/themes/GmailShell'
import { OutlookClassicShell } from '../src/renderer/src/components/themes/OutlookClassicShell'
import { useAddAccountDraft } from '../src/renderer/src/store/addAccountDraft'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings, ThreadSummary } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeSettings(uiTheme: AppSettings['uiTheme'] = 'everybox'): AppSettings {
  return {
    theme: 'dark',
    uiTheme,
    matchSystemTheme: false,
    lightTheme: 'light',
    darkTheme: 'dark',
    defaultReplyAll: false,
    undoSendSeconds: 5,
    gmailCheckSeconds: 15,
    accountRowStyle: 'gradient',
    listDensity: 'expanded',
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

function makeRealAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 'acc-real-1',
    provider: 'imap',
    name: 'Work',
    email: 'jordan@fastmail.com',
    color: '#3b82f6',
    icon: 'none',
    signatureHtml: '',
    isEnabled: true,
    isDemo: false,
    calendarEnabled: true,
    syncStatus: 'syncing',
    ...overrides
  }
}

function makeThread(id: string): ThreadSummary {
  return {
    id,
    accountId: 'acc-real-1',
    accountColor: '#3b82f6',
    accountEmail: 'jordan@fastmail.com',
    subject: 'Welcome aboard',
    snippet: 'First message arrived',
    participants: [{ name: 'Sam', email: 'sam@example.com' }],
    lastMessageAt: Date.now(),
    messageCount: 1,
    isRead: false,
    isStarred: false,
    hasAttachments: false,
    category: 'people',
    folderRole: 'inbox',
    labels: [],
    trackersBlocked: 0,
    latestFrom: { name: 'Sam', email: 'sam@example.com' }
  }
}

function installMockGlassmail(overrides: Record<string, unknown> = {}) {
  const base: Record<string, unknown> = {
    systemLocale: 'en-US',
    onDataUpdated: vi.fn().mockReturnValue(() => {}),
    onSyncProgress: vi.fn().mockReturnValue(() => {}),
    onFocusThread: vi.fn().mockReturnValue(() => {}),
    onPopoutThreadDeleted: vi.fn().mockReturnValue(() => {}),
    onHabitSuggestion: vi.fn().mockReturnValue(() => {}),
    onReminderDue: vi.fn().mockReturnValue(() => {}),
    onUpdateProgress: vi.fn().mockReturnValue(() => {}),
    onUpdateStatus: vi.fn().mockReturnValue(() => {}),
    onAIStream: vi.fn().mockReturnValue(() => {}),
    getSettings: vi.fn().mockResolvedValue(makeSettings()),
    listAccounts: vi.fn().mockResolvedValue([]),
    listWorkspaces: vi.fn().mockResolvedValue([]),
    listSnippets: vi.fn().mockResolvedValue([]),
    listFolders: vi.fn().mockResolvedValue([]),
    getMailboxCounts: vi.fn().mockResolvedValue({}),
    listThreads: vi.fn().mockResolvedValue([]),
    listCalendarEvents: vi.fn().mockResolvedValue([]),
    listReminders: vi.fn().mockResolvedValue([]),
    listPreDrafts: vi.fn().mockResolvedValue([]),
    listScheduledEmails: vi.fn().mockResolvedValue([]),
    listFailedRemoteMutations: vi.fn().mockResolvedValue([]),
    listHabitSuggestions: vi.fn().mockResolvedValue([]),
    getWaitingOnYou: vi.fn().mockResolvedValue([]),
    getAppVersion: vi.fn().mockResolvedValue('0.7.1'),
    getVersionInfo: vi.fn().mockResolvedValue(null),
    checkForUpdates: vi.fn().mockResolvedValue({ updateAvailable: false }),
    restoreDemoAccounts: vi.fn().mockResolvedValue({ ok: true }),
    clearDemoAccounts: vi.fn().mockResolvedValue({ ok: true }),
    ...overrides
  }
  const proxy = new Proxy(base, {
    get(target, prop: string) {
      if (prop in target) return target[prop]
      const fn = vi.fn().mockResolvedValue(null)
      target[prop] = fn
      return fn
    }
  })
  ;(window as unknown as { glassmail: typeof proxy }).glassmail = proxy
  return proxy
}

describe('fresh profile startup, on-demand samples, and MCP safety', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('does not auto-seed demo accounts on app startup, while keeping on-demand seeding via accounts:restore-demo', () => {
    const mainSrc = readFileSync(resolve(process.cwd(), 'src/main/index.ts'), 'utf8')
    const calls = [...mainSrc.matchAll(/seedDemoDataIfEmpty\s*\(/g)]
    // Only the on-demand accounts:restore-demo handler calls seedDemoDataIfEmpty
    expect(calls).toHaveLength(1)

    // Fresh DB stays empty until explicitly seeded; MCP handles 0 accounts cleanly
    const dir = mkdtempSync(join(tmpdir(), 'everybox-fresh-profile-'))
    tempDirs.push(dir)
    const db = new GlassmailDB(dir)
    expect(db.listAccounts()).toHaveLength(0)

    db.saveSettings({ ...db.getSettings(), mcp: { ...db.getSettings().mcp, enabled: true } })
    expect(handleToolCall(db, 'get_context', {})).toEqual({
      error: 'No accounts are shared with agents. Choose them in EveryBox › Settings › MCP.'
    })

    // On-demand sample loading populates demo accounts and leaves an existing profile intact
    seedDemoDataIfEmpty(db)
    expect(db.listAccounts().filter((a) => a.isDemo)).toHaveLength(3)
    ;(db as unknown as { db: { close(): void } }).db.close()
  })

  it('reports live message counts through beginSyncThreadCapture during initial sync', () => {
    const dir = mkdtempSync(join(tmpdir(), 'everybox-sync-progress-'))
    tempDirs.push(dir)
    const db = new GlassmailDB(dir)
    db.upsertAccount(makeRealAccount())
    const counts: number[] = []
    db.beginSyncThreadCapture('acc-real-1', (count) => counts.push(count))
    for (let i = 1; i <= 3; i++) {
      db.upsertMessageAndThread(
        {
          id: `m-${i}`,
          accountId: 'acc-real-1',
          threadId: `acc-real-1|t-${i}`,
          remoteId: `rem-${i}`,
          from: { name: 'Sam', email: 'sam@example.com' },
          to: [{ name: 'Jordan', email: 'jordan@fastmail.com' }],
          cc: [],
          bcc: [],
          subject: `Message ${i}`,
          snippet: 'Hello',
          bodyText: 'Hello',
          bodyHtml: '<p>Hello</p>',
          date: Date.now() - i * 1000,
          isRead: false,
          isStarred: false,
          isDraft: false,
          isSent: false,
          folderRole: 'inbox',
          labels: ['Inbox'],
          category: 'people',
          hasAttachments: false,
          attachments: [],
          trackersBlocked: 0
        },
        `t-${i}`
      )
    }
    expect(counts).toEqual([1, 2, 3])
    expect(db.endSyncThreadCapture('acc-real-1')).toHaveLength(3)
    ;(db as unknown as { db: { close(): void } }).db.close()
  })
})

describe('welcome page across all three looks, plain-English copy, sample banner, and mail arriving state', () => {
  let container: HTMLDivElement
  let root: Root
  const initialState = useAppStore.getState()

  beforeEach(() => {
    useAddAccountDraft.getState().reset()
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    installMockGlassmail()
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useAddAccountDraft.getState().reset()
    useAppStore.setState(initialState, true)
    vi.restoreAllMocks()
  })

  it('opens on the welcome page with no empty inbox ghost in EveryBox, Outlook Classic, and Gmail shells', async () => {
    useAppStore.setState({
      settings: makeSettings('everybox'),
      accounts: [],
      threads: [],
      activeView: 'mail',
      bootstrap: vi.fn().mockResolvedValue(undefined)
    })

    await act(async () => root.render(React.createElement(App)))
    expect(container.textContent).toContain('Welcome to EveryBox')
    expect(container.textContent).toContain('What is your email address?')
    expect(container.textContent).not.toContain('All clear here')

    for (const uiTheme of ['outlook-classic', 'gmail'] as const) {
      await act(async () => {
        useAppStore.setState({ settings: makeSettings(uiTheme), accounts: [], threads: [], activeView: 'mail' })
        root.render(
          uiTheme === 'outlook-classic'
            ? React.createElement(OutlookClassicShell, { searchInputRef: { current: null } })
            : React.createElement(GmailShell, { searchInputRef: { current: null } })
        )
      })
      expect(container.textContent).toContain('Welcome to EveryBox')
      expect(container.textContent).toContain('What is your email address?')
    }
  })

  it('uses plain-English copy on the welcome page and loads samples only when asked', async () => {
    const api = installMockGlassmail()
    const refreshAll = vi.fn().mockResolvedValue(undefined)
    useAppStore.setState({
      settings: makeSettings('everybox'),
      accounts: [],
      refreshAll,
      showToast: vi.fn()
    })

    await act(async () => root.render(React.createElement(EmptyAccountsWelcome)))
    const text = container.textContent || ''
    expect(text).not.toContain('Google OAuth')
    expect(text).not.toContain('Blend or solo')
    expect(text).not.toContain('Local models')
    expect(text).not.toContain('API keys')

    const sampleBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Look around with sample mail first')
    )
    expect(sampleBtn).toBeDefined()
    expect(api.restoreDemoAccounts).not.toHaveBeenCalled()

    await act(async () => sampleBtn!.click())
    expect(api.restoreDemoAccounts).toHaveBeenCalledTimes(1)
    expect(refreshAll).toHaveBeenCalledTimes(1)
  })

  it('explains made-up sample mail in DemoModeBanner, routes Connect your email to add-account, and returns to welcome on clear', async () => {
    const api = installMockGlassmail()
    const openSettings = vi.fn()
    const setActiveView = vi.fn()
    const refreshAll = vi.fn().mockImplementation(async () => {
      useAppStore.setState({ accounts: [] })
    })
    useAppStore.setState({
      accounts: [makeRealAccount({ id: 'demo-1', isDemo: true, syncStatus: 'idle' })],
      activeView: 'calendar',
      openSettings,
      setActiveView,
      refreshAll,
      showToast: vi.fn()
    })

    await act(async () => root.render(React.createElement(DemoModeBanner)))
    expect(container.textContent).toContain('made-up sample mail')
    expect(container.textContent).toContain('Nothing here is from a real account')

    const connectBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Connect your email')
    )!
    await act(async () => connectBtn.click())
    expect(openSettings).toHaveBeenCalledWith('accounts', 'add')

    const clearBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Clear sample mail')
    )!
    await act(async () => clearBtn.click())
    expect(api.clearDemoAccounts).toHaveBeenCalledTimes(1)
    expect(setActiveView).toHaveBeenCalledWith('mail')
  })

  it('shows that mail is arriving (which account and how far) instead of an empty finished inbox in all three looks', async () => {
    const syncingAccount = makeRealAccount({ syncStatus: 'syncing', lastSyncAt: undefined })
    useAppStore.setState({
      settings: makeSettings('everybox'),
      accounts: [syncingAccount],
      activeAccountIds: [],
      activeMailbox: 'inbox',
      activeView: 'mail',
      threads: [],
      counts: { inbox: 0, people: 0, updates: 0 },
      accountSyncProgress: {
        [syncingAccount.id]: {
          accountId: syncingAccount.id,
          email: syncingAccount.email,
          name: syncingAccount.name,
          stage: 'downloading',
          messagesArrived: 14
        }
      }
    })

    // 1. EveryBox ThreadList
    await act(async () => root.render(React.createElement(ThreadList)))
    expect(container.querySelector('[data-testid="mail-arriving-state"]')).not.toBeNull()
    expect(container.textContent).toContain('Your mail is arriving')
    expect(container.textContent).toContain('jordan@fastmail.com')
    expect(container.textContent).toContain('14 messages so far')
    expect(container.textContent).not.toContain('All clear here')

    // 2. EveryBox TodayBrief
    await act(async () => root.render(React.createElement(TodayBrief)))
    expect(container.querySelector('[data-testid="today-brief-arriving"]')?.textContent).toContain('jordan@fastmail.com')
    expect(container.textContent).not.toContain('0 conversations from people need you')

    // 3. GmailShell & OutlookClassicShell when empty, then with streaming messages
    for (const uiTheme of ['gmail', 'outlook-classic'] as const) {
      await act(async () => {
        useAppStore.setState({ settings: makeSettings(uiTheme), threads: [] })
        root.render(
          uiTheme === 'gmail'
            ? React.createElement(GmailShell, { searchInputRef: { current: null } })
            : React.createElement(OutlookClassicShell, { searchInputRef: { current: null } })
        )
      })
      expect(container.querySelector('[data-testid="mail-arriving-state"]')).not.toBeNull()
      expect(container.textContent).toContain('jordan@fastmail.com')
      expect(container.textContent).not.toContain('No conversations in inbox.')
      expect(container.textContent).not.toContain("We didn't find anything to show here.")

      // Once messages start streaming in, show the compact arrival banner above the list
      await act(async () => {
        useAppStore.setState({ threads: [makeThread('t-1')] })
      })
      expect(container.querySelector('[data-testid="mail-arriving-banner"]')?.textContent).toContain('14 messages so far')

      // Once initial sync finishes, arrival notice disappears cleanly
      await act(async () => {
        useAppStore.setState({
          accounts: [makeRealAccount({ syncStatus: 'idle', lastSyncAt: Date.now() })],
          accountSyncProgress: {}
        })
      })
      expect(container.querySelector('[data-testid="mail-arriving-banner"]')).toBeNull()
      // Restore syncing account for next iteration
      await act(async () => {
        useAppStore.setState({
          accounts: [syncingAccount],
          accountSyncProgress: {
            [syncingAccount.id]: {
              accountId: syncingAccount.id,
              email: syncingAccount.email,
              name: syncingAccount.name,
              stage: 'downloading',
              messagesArrived: 14
            }
          }
        })
      })
    }
  })
})
