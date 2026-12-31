// @vitest-environment jsdom
import React, { act } from 'react'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadList } from '../src/renderer/src/components/ThreadList'
import { ThreadReader } from '../src/renderer/src/components/ThreadReader'
import { TodayBrief } from '../src/renderer/src/components/TodayBrief'
import { TriageView } from '../src/renderer/src/components/TriageView'
import { SubscriptionsView } from '../src/renderer/src/components/SubscriptionsView'
import { EmptyAccountsWelcome } from '../src/renderer/src/components/EmptyAccountsWelcome'
import { DemoModeBanner } from '../src/renderer/src/components/DemoModeBanner'
import { useAddAccountDraft } from '../src/renderer/src/store/addAccountDraft'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings, ThreadDetail, ThreadSummary } from '../src/shared/types'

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
    provider: 'imap',
    name: 'Personal',
    email: 'personal@example.com',
    color: '#2dd4bf',
    icon: 'home',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle'
  }
]

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    theme: 'light',
    uiTheme: 'everybox',
    matchSystemTheme: false,
    lightTheme: 'light',
    darkTheme: 'dark',
    defaultReplyAll: false,
    undoSendSeconds: 5,
    gmailCheckSeconds: 30,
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
    },
    ...overrides
  }
}

function makeThreadSummary(id: string, overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id,
    accountId: 'acc-1',
    accountColor: '#3b82f6',
    accountIcon: 'briefcase',
    accountEmail: 'work@example.com',
    subject: `Subject ${id}`,
    snippet: `Preview text for ${id}`,
    participants: [{ name: 'Alex Morgan', email: 'alex@example.com' }],
    lastMessageAt: Date.now(),
    messageCount: 2,
    isRead: false,
    isStarred: false,
    hasAttachments: false,
    category: 'people',
    folderRole: 'inbox',
    labels: [],
    trackersBlocked: 0,
    latestFrom: { name: 'Alex Morgan', email: 'alex@example.com' },
    ...overrides
  }
}

function makeThreadDetail(id: string, overrides: Partial<ThreadDetail> = {}): ThreadDetail {
  const summary = makeThreadSummary(id)
  return {
    ...summary,
    messages: [
      {
        id: `msg-${id}-1`,
        accountId: 'acc-1',
        threadId: id,
        remoteId: `rem-${id}-1`,
        from: { name: 'Alex Morgan', email: 'alex@example.com' },
        to: [{ name: 'Jordan Lee', email: 'work@example.com' }],
        cc: [],
        bcc: [],
        subject: summary.subject,
        snippet: 'Earlier message',
        bodyText: 'Earlier message body',
        bodyHtml: '<p>Earlier message body</p>',
        date: Date.now() - 60_000,
        isRead: true,
        isStarred: false,
        isDraft: false,
        isSent: false,
        folderRole: 'inbox',
        labels: [],
        category: 'people',
        hasAttachments: false,
        attachments: [],
        trackersBlocked: 0
      },
      {
        id: `msg-${id}-2`,
        accountId: 'acc-1',
        threadId: id,
        remoteId: `rem-${id}-2`,
        from: { name: 'Alex Morgan', email: 'alex@example.com' },
        to: [{ name: 'Jordan Lee', email: 'work@example.com' }],
        cc: [],
        bcc: [],
        subject: summary.subject,
        snippet: 'Latest message',
        bodyText: 'Latest message body',
        bodyHtml: '<p>Latest message body</p>',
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
    ],
    ...overrides
  }
}

function installMockGlassmail(overrides: Record<string, unknown> = {}) {
  const baseApi: Record<string, unknown> = {
    getThread: vi.fn().mockResolvedValue(null),
    getWaitingOnYou: vi.fn().mockResolvedValue([]),
    listCalendarEvents: vi.fn().mockResolvedValue([]),
    connectGmail: vi.fn().mockResolvedValue({ ok: true, email: 'user@example.com' }),
    importGoogleOAuthJson: vi.fn().mockResolvedValue({ ok: true }),
    addImapAccount: vi.fn().mockResolvedValue({ ok: true, accountId: 'acc-imap' }),
    listOutlookStores: vi.fn().mockResolvedValue({
      available: true,
      stores: [
        {
          storeId: 'store-1',
          displayName: 'Work Outlook',
          email: 'work@example.com',
          storeType: 'exchange',
          inboxCount: 12,
          unreadCount: 2
        }
      ]
    }),
    connectOutlookLocalAccount: vi.fn().mockResolvedValue({ ok: true, accountId: 'acc-outlook' }),
    clearDemoAccounts: vi.fn().mockResolvedValue({ ok: true }),
    restoreDemoAccounts: vi.fn().mockResolvedValue({ ok: true }),
    onAIStream: vi.fn().mockReturnValue(() => {}),
    ...overrides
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

describe('Loading skeletons, visual hierarchy, semantic tokens, and onboarding', () => {
  let container: HTMLDivElement
  let root: Root
  const initialState = useAppStore.getState()

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    installMockGlassmail()
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useAddAccountDraft.getState().reset()
    useAppStore.setState(initialState, true)
    vi.restoreAllMocks()
  })

  it('shows ThreadListSkeleton while bootstrapping or syncing instead of flashing All clear here', async () => {
    useAppStore.setState({
      settings: null,
      accounts: [],
      threads: [],
      counts: {},
      isSyncing: false,
      activeMailbox: 'inbox'
    })

    await act(async () => {
      root.render(React.createElement(ThreadList))
    })

    expect(container.querySelector('[data-testid="thread-list-skeleton"]')).not.toBeNull()
    expect(container.textContent).not.toContain('All clear here')

    // Once hydrated and genuinely empty, show empty state
    await act(async () => {
      useAppStore.setState({ settings: makeSettings(), isSyncing: false, counts: { inbox: 0 }, threads: [] })
    })
    expect(container.querySelector('[data-testid="thread-list-skeleton"]')).toBeNull()
    expect(container.textContent).toContain('All clear here')
  })

  it('shows TriageSkeleton instead of flashing Inbox zero! while threads or details are loading', async () => {
    // Pending thread list during bootstrap
    useAppStore.setState({
      settings: null,
      accounts: [],
      threads: [],
      counts: {},
      isSyncing: false
    })

    await act(async () => {
      root.render(React.createElement(TriageView))
    })

    expect(container.querySelector('[data-testid="triage-skeleton"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Inbox zero!')

    // Progress bar uses semantic --border-strong track (not invisible bg-white/10)
    const track = container.querySelector('[data-triage-progress-track="true"]') as HTMLElement | null
    expect(track).not.toBeNull()
    expect(track!.className).not.toContain('bg-white/10')
    expect(track!.style.background).toContain('var(--border-strong)')

    // Pending thread detail fetch shows skeleton
    let resolveDetail!: (val: ThreadDetail) => void
    installMockGlassmail({
      getThread: vi.fn().mockImplementation(
        () =>
          new Promise<ThreadDetail>((res) => {
            resolveDetail = res
          })
      )
    })

    await act(async () => {
      useAppStore.setState({
        settings: makeSettings(),
        accounts: TEST_ACCOUNTS,
        threads: [makeThreadSummary('t-1')],
        counts: { inbox: 1 }
      })
    })
    expect(container.querySelector('[data-testid="triage-skeleton"]')).not.toBeNull()

    await act(async () => {
      resolveDetail(makeThreadDetail('t-1'))
    })
    expect(container.querySelector('[data-testid="triage-skeleton"]')).toBeNull()
    expect(container.textContent).toContain('Subject t-1')
  })

  it('shows ThreadReaderSkeleton when selectedThreadId is loading, groups utility buttons, and toggles scroll hairline', async () => {
    const baseSettings = makeSettings()
    useAppStore.setState({
      settings: makeSettings({ ai: { ...baseSettings.ai, provider: 'ollama', ollamaModel: 'llama3.2' } }),
      accounts: TEST_ACCOUNTS,
      selectedThreadId: 't-1',
      selectedThread: null
    })

    await act(async () => {
      root.render(React.createElement(ThreadReader))
    })

    expect(container.querySelector('[data-testid="thread-reader-skeleton"]')).not.toBeNull()

    // Once thread loads, utility strip is rendered separately and scroll hairline responds to scrollTop
    await act(async () => {
      useAppStore.setState({ selectedThread: makeThreadDetail('t-1') })
    })

    expect(container.querySelector('[data-testid="thread-reader-skeleton"]')).toBeNull()
    const utilityStrip = container.querySelector('[data-reader-utility-strip="true"]')
    expect(utilityStrip).not.toBeNull()
    expect(utilityStrip!.textContent).toContain('Summarize')
    expect(utilityStrip!.textContent).toContain('Re-classify')
    expect(utilityStrip!.textContent).toContain('Draft Reply with AI')

    const toolbar = container.querySelector('[data-reader-toolbar="true"]') as HTMLElement
    expect(toolbar.getAttribute('data-scrolled')).toBe('false')

    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    Object.defineProperty(scroller, 'scrollTop', { value: 48, writable: true })
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    expect(toolbar.getAttribute('data-scrolled')).toBe('true')
  })

  it('shows TodayBriefSkeleton during bootstrap and TodayWaitingSkeleton while waiting items load', async () => {
    useAppStore.setState({
      settings: null,
      accounts: [],
      threads: [],
      todayEvents: [],
      counts: {}
    })

    await act(async () => {
      root.render(React.createElement(TodayBrief))
    })
    expect(container.querySelector('[data-testid="today-brief-skeleton"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Welcome to EveryBox')

    let resolveWaiting!: (val: unknown[]) => void
    installMockGlassmail({
      getWaitingOnYou: vi.fn().mockImplementation(
        () =>
          new Promise<unknown[]>((res) => {
            resolveWaiting = res
          })
      )
    })

    await act(async () => {
      useAppStore.setState({
        settings: makeSettings(),
        accounts: TEST_ACCOUNTS,
        counts: { people: 2, updates: 1 }
      })
    })
    expect(container.querySelector('[data-testid="today-waiting-skeleton"]')).not.toBeNull()

    await act(async () => {
      resolveWaiting([])
    })
    expect(container.querySelector('[data-testid="today-waiting-skeleton"]')).toBeNull()
    expect(container.textContent).toContain('Nobody is waiting on a reply right now.')
  })

  it('shows SubscriptionsSkeleton when subscriptions are loading', async () => {
    useAppStore.setState({
      subscriptions: [],
      subscriptionsLoading: true
    })

    await act(async () => {
      root.render(React.createElement(SubscriptionsView))
    })

    expect(container.querySelector('[data-testid="subscriptions-skeleton"]')).not.toBeNull()
  })

  it('fades right-side row metadata on hover and deduplicates Draft ready + Needs reply pills in ThreadList', async () => {
    const t1 = makeThreadSummary('t-1', { subject: 'Quarterly Review' })
    useAppStore.setState({
      settings: makeSettings(),
      accounts: TEST_ACCOUNTS,
      threads: [t1],
      counts: { inbox: 1 },
      activeMailbox: 'inbox',
      preDrafts: [
        {
          threadId: 't-1',
          accountId: 'acc-1',
          subject: 'Re: Quarterly Review',
          body: 'Sounds good!',
          status: 'ready',
          createdAt: Date.now(),
          updatedAt: Date.now()
        }
      ],
      threadAiMeta: {
        't-1': {
          threadId: 't-1',
          bundle: 'action',
          urgency: 2,
          needsReply: true,
          classifiedAt: Date.now()
        }
      }
    })

    await act(async () => {
      root.render(React.createElement(ThreadList))
    })

    // "Draft ready" shown, redundant "Needs reply" suppressed
    expect(container.textContent).toContain('Draft ready')
    expect(container.textContent).not.toContain('Needs reply')

    // Right-side metadata has group-hover fade-out classes
    const metaRight = container.querySelector('[data-row-meta-right="true"]') as HTMLElement | null
    expect(metaRight).not.toBeNull()
    expect(metaRight!.className).toContain('group-hover:opacity-0')
  })

  it('upgrades EmptyAccountsWelcome with Nordic Prism mark, 3-point value strip, and address-first quick-connect', async () => {
    useAddAccountDraft.getState().reset()
    const api = installMockGlassmail()
    const openSettings = vi.fn()
    const refreshAll = vi.fn().mockResolvedValue(undefined)
    useAppStore.setState({ openSettings, refreshAll })

    await act(async () => {
      root.render(React.createElement(EmptyAccountsWelcome))
    })

    // Nordic Prism brand mark, 3-point plain-English value strip, and address-first prompt
    const logo = container.querySelector('img[alt="EveryBox"]')
    expect(logo).not.toBeNull()
    expect(container.textContent).toContain('All your inboxes together')
    expect(container.textContent).toContain('One calendar for everything')
    expect(container.textContent).toContain('Optional writing help')
    expect(container.textContent).toContain('What is your email address?')
    expect(container.textContent).toContain('Look around with sample mail first')

    // Clicking direct "Google" opens inline sign-in instead of dumping into Settings
    const googleBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Google'
    )
    expect(googleBtn).toBeDefined()
    await act(async () => {
      googleBtn!.click()
    })
    expect(openSettings).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Sign in with Google')

    const signInBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Sign in with Google')
    )
    await act(async () => {
      signInBtn!.click()
    })
    expect(api.connectGmail).toHaveBeenCalledTimes(1)
  })

  it('renders DemoModeBanner as a cobalt-tinted --accent-soft ribbon explaining made-up sample mail', async () => {
    useAppStore.setState({
      accounts: [{ ...TEST_ACCOUNTS[0], isDemo: true }]
    })

    await act(async () => {
      root.render(React.createElement(DemoModeBanner))
    })

    const region = container.querySelector('[role="region"][aria-label="Sample mail notice"]') as HTMLElement | null
    expect(region).not.toBeNull()
    expect(region!.style.background).toContain('var(--accent-soft)')
    expect(region!.textContent).toContain('Sample Mail')
    expect(region!.textContent).toContain('made-up sample mail')
  })

  it('keeps scoped components free of hardcoded danger/amber/mint rgba or light-mode-breaking classes', () => {
    const scopedFiles = [
      'src/renderer/src/components/ThreadList.tsx',
      'src/renderer/src/components/ThreadReader.tsx',
      'src/renderer/src/components/TriageView.tsx',
      'src/renderer/src/components/AISetupCard.tsx',
      'src/renderer/src/components/DemoModeBanner.tsx',
      'src/renderer/src/components/EmptyAccountsWelcome.tsx',
      'src/renderer/src/components/AddAccountForm.tsx',
      'src/renderer/src/components/EditAccountForm.tsx',
      'src/renderer/src/components/MailServerFields.tsx',
      'src/renderer/src/components/MailArrivingNotice.tsx'
    ]
    const forbidden = [
      /rgba\(\s*229\s*,\s*83\s*,\s*75/i,
      /rgba\(\s*240\s*,\s*96\s*,\s*96/i,
      /rgba\(\s*239\s*,\s*68\s*,\s*68/i,
      /rgba\(\s*245\s*,\s*184\s*,\s*65/i,
      /rgba\(\s*45\s*,\s*212\s*,\s*191/i,
      /\bbg-white\/10\b/,
      /\bhover:bg-black\/15\b/
    ]
    for (const rel of scopedFiles) {
      const content = readFileSync(resolve(process.cwd(), rel), 'utf8')
      for (const pattern of forbidden) {
        expect(content, `${rel} matched forbidden pattern ${pattern}`).not.toMatch(pattern)
      }
    }
  })
})
