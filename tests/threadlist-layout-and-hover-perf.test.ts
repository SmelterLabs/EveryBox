// @vitest-environment jsdom
import React, { Profiler, act } from 'react'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/renderer/src/components/EmailHtmlBody', () => ({
  EmailHtmlBody: () => null
}))

vi.mock('../src/renderer/src/components/UpdateControls', () => ({
  RunningVersionBadge: () => null,
  UpdateAvailableButton: () => null,
  UpdateProgressBanner: () => null
}))

vi.mock('../src/renderer/src/components/DemoModeBanner', () => ({
  DemoModeBanner: () => null
}))

import {
  configureRegion,
  formatGmailRowDate,
  formatOutlookRowDate,
  formatThreadListDate,
  regionLocale
} from '../packages/shared/src/region'
import * as dateGroups from '../src/renderer/src/utils/dateGroups'
import { ThreadList, computeScrollTopForIndex } from '../src/renderer/src/components/ThreadList'
import { GmailShell } from '../src/renderer/src/components/themes/GmailShell'
import { OutlookClassicShell } from '../src/renderer/src/components/themes/OutlookClassicShell'
import { INSTANT_HOVER_ATTR, useInstantRowHover, useInstantRowHoverDom } from '../src/renderer/src/hooks/useInstantRowHover'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings, ThreadSummary } from '../src/shared/types'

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

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 'acc-1',
    provider: 'imap',
    name: 'Work Mail',
    email: 'alex@example.com',
    color: '#3B82F6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    unreadCount: 3,
    totalCount: 15,
    ...overrides
  }
}

function makeThread(index: number, overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  // Midday, so the mail stays in one date group also when the tests run just after midnight
  const now = new Date().setHours(12, 0, 0, 0)
  return {
    id: `thread-${index}`,
    accountId: 'acc-1',
    accountColor: '#3B82F6',
    accountEmail: 'alex@example.com',
    subject: `Update #${index}`,
    snippet: `Snippet for update #${index}`,
    participants: [{ name: `Sender ${index}`, email: `sender${index}@example.org` }],
    latestFrom: { name: `Sender ${index}`, email: `sender${index}@example.org` },
    lastMessageAt: now - index * 60_000,
    messageCount: 1,
    isRead: index % 2 === 0,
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

function installMockGlassmail() {
  const api = new Proxy(
    {
      getThread: vi.fn(async () => null),
      openThreadWindow: vi.fn(async () => undefined),
      setStarred: vi.fn(async () => ({ ok: true })),
      setRead: vi.fn(async () => ({ ok: true })),
      moveThreads: vi.fn(async () => ({ ok: true })),
      snoozeThreads: vi.fn(async () => ({ ok: true })),
      listThreads: vi.fn(async () => []),
      getMailboxCounts: vi.fn(async () => ({}))
    } as Record<string, unknown>,
    {
      get(target, prop: string) {
        if (prop in target) return target[prop]
        const fn = prop.startsWith('on') ? vi.fn(() => () => undefined) : vi.fn(async () => null)
        target[prop] = fn
        return fn
      }
    }
  )
  ;(window as unknown as { glassmail: unknown }).glassmail = api
  return api as Record<string, ReturnType<typeof vi.fn>>
}

describe('Cached thread-list row date formatters and region switching', () => {
  afterEach(() => {
    configureRegion({ dateFormat: 'system', firstDayOfWeek: 'system' }, 'en-US')
    vi.restoreAllMocks()
  })

  it('matches native toLocaleTimeString/toLocaleDateString across today, recent, same-year, and prior-year dates while reusing cached formatters', () => {
    configureRegion({ dateFormat: 'system' }, 'en-US')
    const now = new Date(2026, 5, 15, 14, 30, 0)
    const todayTs = new Date(2026, 5, 15, 9, 15, 0).getTime()
    const recentTs = new Date(2026, 5, 12, 11, 0, 0).getTime()
    const sameYearTs = new Date(2026, 1, 4, 8, 0, 0).getTime()
    const priorYearTs = new Date(2025, 10, 20, 16, 45, 0).getTime()

    const loc = regionLocale()
    expect(formatThreadListDate(todayTs, loc, now)).toBe(
      new Date(todayTs).toLocaleTimeString(loc, { hour: 'numeric', minute: '2-digit' })
    )
    expect(formatThreadListDate(sameYearTs, loc, now)).toBe(
      new Date(sameYearTs).toLocaleDateString(loc, { month: 'short', day: 'numeric' })
    )

    expect(formatGmailRowDate(todayTs, loc, now)).toBe(
      new Date(todayTs).toLocaleTimeString(loc, { hour: 'numeric', minute: '2-digit' })
    )
    expect(formatGmailRowDate(sameYearTs, loc, now)).toBe(
      new Date(sameYearTs).toLocaleDateString(loc, { month: 'short', day: 'numeric' })
    )
    expect(formatGmailRowDate(priorYearTs, loc, now)).toBe(
      new Date(priorYearTs).toLocaleDateString(loc, { month: 'numeric', day: 'numeric', year: '2-digit' })
    )

    expect(formatOutlookRowDate(todayTs, loc, now)).toBe(
      new Date(todayTs).toLocaleTimeString(loc, { hour: 'numeric', minute: '2-digit' })
    )
    expect(formatOutlookRowDate(recentTs, loc, now)).toBe(
      new Date(recentTs).toLocaleDateString(loc, { weekday: 'short', month: 'numeric', day: 'numeric' })
    )
    expect(formatOutlookRowDate(priorYearTs, loc, now)).toBe(
      new Date(priorYearTs).toLocaleDateString(loc, { month: 'numeric', day: 'numeric', year: '2-digit' })
    )

    // Warm cache: formatting hundreds of rows must not construct new Intl.DateTimeFormat instances
    const OriginalDTF = Intl.DateTimeFormat
    const ctorSpy = vi.fn((...args: ConstructorParameters<typeof Intl.DateTimeFormat>) => new OriginalDTF(...args))
    vi.stubGlobal('Intl', { ...Intl, DateTimeFormat: ctorSpy })
    try {
      for (let i = 0; i < 200; i++) {
        formatThreadListDate(sameYearTs + i * 3600_000, loc, now)
        formatGmailRowDate(priorYearTs + i * 3600_000, loc, now)
        formatOutlookRowDate(recentTs + i * 60_000, loc, now)
      }
      expect(ctorSpy).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('updates formatted output immediately when region settings change', () => {
    const now = new Date(2026, 5, 15, 14, 30, 0)
    const priorYearTs = new Date(2025, 10, 20, 16, 45, 0).getTime()

    configureRegion({ dateFormat: 'system' }, 'en-GB')
    const gbDate = formatGmailRowDate(priorYearTs, regionLocale(), now)
    expect(gbDate).toBe(
      new Date(priorYearTs).toLocaleDateString('en-GB', { month: 'numeric', day: 'numeric', year: '2-digit' })
    )

    configureRegion({ dateFormat: 'system' }, 'en-US')
    const usDate = formatGmailRowDate(priorYearTs, regionLocale(), now)
    expect(usDate).toBe(
      new Date(priorYearTs).toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: '2-digit' })
    )
    expect(gbDate).not.toBe(usDate)
  })
})

describe('Offset-based scroll math, shared ResizeObserver cleanup, and zero forced layouts', () => {
  const initialState = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    installMockGlassmail()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    useAppStore.setState(initialState, true)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState(initialState, true)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('computes exact offset scroll targets without touching the DOM', () => {
    const heights = [36, 80, 80, 80, 80, 80, 80, 80, 80, 80] // total = 756
    // Out-of-range
    expect(computeScrollTopForIndex(heights, -1, 0, 240)).toBeNull()
    expect(computeScrollTopForIndex(heights, 10, 0, 240)).toBeNull()

    // Already fully visible (index 1: top=36, bottom=116 inside [0, 240])
    expect(computeScrollTopForIndex(heights, 1, 0, 240)).toBeNull()

    // Below viewport (index 5: top=356, bottom=436 > 240 -> scrollTop = 436 - 240 = 196)
    expect(computeScrollTopForIndex(heights, 5, 0, 240)).toBe(196)

    // Above viewport (index 1: top=36 < currentScrollTop=200 -> scrollTop = 36)
    expect(computeScrollTopForIndex(heights, 1, 200, 240)).toBe(36)
  })

  it('uses a single shared ResizeObserver with clean unobserve/disconnect, zero getBoundingClientRect, and zero scrollIntoView on J/K stepping', async () => {
    interface MockRO {
      callback: ResizeObserverCallback
      observed: Set<Element>
      observe: ReturnType<typeof vi.fn>
      unobserve: ReturnType<typeof vi.fn>
      disconnect: ReturnType<typeof vi.fn>
    }
    const instances: MockRO[] = []
    class FakeResizeObserver {
      callback: ResizeObserverCallback
      observed = new Set<Element>()
      observe = vi.fn((el: Element) => {
        this.observed.add(el)
      })
      unobserve = vi.fn((el: Element) => {
        this.observed.delete(el)
      })
      disconnect = vi.fn(() => {
        this.observed.clear()
      })
      constructor(cb: ResizeObserverCallback) {
        this.callback = cb
        instances.push(this)
      }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)

    const bcrSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    const scrollIntoViewSpy = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoViewSpy
    })

    const threads = Array.from({ length: 80 }, (_, i) => makeThread(i))
    useAppStore.setState({
      settings: makeSettings(),
      accounts: [makeAccount()],
      threads,
      selectedThreadId: 'thread-0',
      activeView: 'mail',
      activeMailbox: 'inbox'
    })

    await act(async () => {
      root.render(React.createElement(ThreadList, { width: 340 }))
    })

    // Only 2 ResizeObservers total (1 viewport observer + 1 shared row observer), never 1 per row
    expect(instances.length).toBe(2)
    const rowObserver = instances[1]
    expect(rowObserver.observed.size).toBeGreaterThan(0)
    expect(bcrSpy).not.toHaveBeenCalled()

    // Stepping selection to an off-screen row uses offset math (never scrollIntoView, never getBoundingClientRect)
    // and unobserves rows scrolled out of the virtual window
    await act(async () => {
      useAppStore.setState({ selectedThreadId: 'thread-60' })
    })
    expect(scrollIntoViewSpy).not.toHaveBeenCalled()
    expect(bcrSpy).not.toHaveBeenCalled()
    expect(rowObserver.unobserve).toHaveBeenCalled()
    expect(container.querySelector('[data-thread-id="thread-60"]')).not.toBeNull()

    // Unmounting disconnects every ResizeObserver cleanly
    await act(async () => {
      root.unmount()
    })
    for (const ro of instances) {
      expect(ro.disconnect).toHaveBeenCalledTimes(1)
    }
    // Re-create root for afterEach
    root = createRoot(container)
  })

  it('coalesces onScroll via rAF and skips React re-renders when virtual window bounds do not change', async () => {
    const rafQueue: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())

    const threads = Array.from({ length: 100 }, (_, i) => makeThread(i))
    useAppStore.setState({
      settings: makeSettings(),
      accounts: [makeAccount()],
      threads,
      selectedThreadId: 'thread-0',
      activeView: 'mail',
      activeMailbox: 'inbox'
    })

    const onRender = vi.fn()
    await act(async () => {
      root.render(
        React.createElement(
          Profiler,
          { id: 'ThreadList', onRender },
          React.createElement(ThreadList, { width: 340 })
        )
      )
    })

    const rendersAfterMount = onRender.mock.calls.length
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    expect(scroller).not.toBeNull()

    // Small 10px scrolls within the same virtual [startIndex, endIndex] window must NOT re-render ThreadList
    await act(async () => {
      scroller.scrollTop = 5
      scroller.dispatchEvent(new Event('scroll'))
      scroller.scrollTop = 10
      scroller.dispatchEvent(new Event('scroll'))
      scroller.scrollTop = 15
      scroller.dispatchEvent(new Event('scroll'))
    })
    expect(rafQueue.length).toBe(1)

    await act(async () => {
      while (rafQueue.length > 0) rafQueue.shift()!(16)
    })
    expect(onRender.mock.calls.length).toBe(rendersAfterMount)

    // Large scroll that advances [startIndex, endIndex] updates once per frame
    await act(async () => {
      scroller.scrollTop = 1200
      scroller.dispatchEvent(new Event('scroll'))
      while (rafQueue.length > 0) rafQueue.shift()!(32)
    })
    expect(onRender.mock.calls.length).toBeGreaterThan(rendersAfterMount)
  })

  it('contains zero document.documentElement.clientWidth forced-layout reads in App.tsx and useAppStore.ts', () => {
    const appSrc = readFileSync(resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
    const storeSrc = readFileSync(resolve(process.cwd(), 'src/renderer/src/store/useAppStore.ts'), 'utf8')
    expect(appSrc).not.toContain('document.documentElement.clientWidth')
    expect(appSrc).not.toContain('document.documentElement?.clientWidth')
    expect(storeSrc).not.toContain('document.documentElement.clientWidth')
    expect(storeSrc).not.toContain('document.documentElement?.clientWidth')
  })
})

describe('useInstantRowHover rAF scroll coalescing and Gmail/Outlook hover + selection invariants', () => {
  const initialState = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    installMockGlassmail()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    useAppStore.setState(initialState, true)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useAppStore.setState(initialState, true)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('coalesces rapid scroll events into a single elementFromPoint call per animation frame in both hooks', async () => {
    const rafQueue: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())

    const rowEl = document.createElement('div')
    rowEl.setAttribute('data-thread-id', 't-2')
    const efpSpy = vi.fn(() => rowEl)
    const origEfp = document.elementFromPoint
    document.elementFromPoint = efpSpy

    const Harness: React.FC<{ mode: 'state' | 'dom' }> = ({ mode }) => {
      const stateHook = useInstantRowHover('k1')
      const domHook = useInstantRowHoverDom('k1')
      const cp = mode === 'state' ? stateHook.containerProps : domHook.containerProps
      return React.createElement(
        'div',
        { 'data-testid': 'scroller', ...cp },
        React.createElement('div', { 'data-thread-id': 't-1' })
      )
    }

    try {
      for (const mode of ['state', 'dom'] as const) {
        efpSpy.mockClear()
        rafQueue.length = 0
        await act(async () => {
          root.render(React.createElement(Harness, { mode }))
        })

        const scroller = container.querySelector('[data-testid="scroller"]') as HTMLDivElement
        await act(async () => {
          scroller.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 50, clientY: 80 }))
          for (let i = 0; i < 10; i++) {
            scroller.dispatchEvent(new Event('scroll'))
          }
        })
        // Never called synchronously during scroll burst; only 1 rAF scheduled
        expect(efpSpy).not.toHaveBeenCalled()
        expect(rafQueue.length).toBe(1)

        await act(async () => {
          while (rafQueue.length > 0) rafQueue.shift()!(16)
        })
        expect(efpSpy).toHaveBeenCalledTimes(1)
      }
    } finally {
      document.elementFromPoint = origEfp
    }
  })

  it('isolates row hover in GmailShell and OutlookClassicShell (0 shell re-renders), preserves stationary-pointer hover after archive, bulk hover labels, drag, and Shift/Ctrl multi-select', async () => {
    const searchRef = React.createRef<HTMLInputElement | null>()
    const accounts = [makeAccount()]
    const origEfp = document.elementFromPoint

    // Gmail rows must not carry per-row CSS `transition` repaint class
    const gmailSrc = readFileSync(
      resolve(process.cwd(), 'src/renderer/src/components/themes/GmailShell.tsx'),
      'utf8'
    )
    expect(gmailSrc).toContain('group-data-[instant-hover=true]:flex')

    for (const [uiTheme, ShellComponent] of [
      ['gmail', GmailShell],
      ['outlook-classic', OutlookClassicShell]
    ] as const) {
      const threads = Array.from({ length: 15 }, (_, i) => makeThread(i))
      await act(async () => {
        useAppStore.setState({
          ...initialState,
          settings: makeSettings({ uiTheme }),
          accounts,
          threads,
          selectedThreadId: null,
          selectedThread: null,
          checkedThreadIds: [],
          activeView: 'mail',
          activeMailbox: 'inbox'
        })
      })

      const dateGroupsSpy = vi.spyOn(dateGroups, 'dateGroupsKey')
      await act(async () => {
        root.render(React.createElement(ShellComponent, { searchInputRef: searchRef }))
      })

      const rendersAfterMount = dateGroupsSpy.mock.calls.length
      expect(rendersAfterMount).toBeGreaterThan(0)

      // Hover across 12 rows -> ZERO shell re-renders, DOM attribute tracks active hovered row cleanly
      for (let i = 0; i < 12; i++) {
        const row = container.querySelector(`[data-thread-id="thread-${i}"]`) as HTMLElement
        expect(row).not.toBeNull()
        await act(async () => {
          row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 80, clientY: 120 }))
        })
        expect(row.getAttribute(INSTANT_HOVER_ATTR)).toBe('true')
        if (i > 0) {
          const prevRow = container.querySelector(`[data-thread-id="thread-${i - 1}"]`) as HTMLElement
          expect(prevRow.getAttribute(INSTANT_HOVER_ATTR)).toBeNull()
        }
      }
      expect(dateGroupsSpy.mock.calls.length).toBe(rendersAfterMount)

      // Stationary pointer after archive/removal: removing thread-11 slides thread-12 under pointer -> instant hover stamped synchronously
      const row12 = container.querySelector('[data-thread-id="thread-12"]') as HTMLElement
      document.elementFromPoint = vi.fn(() => row12)
      try {
        await act(async () => {
          useAppStore.setState({
            threads: threads.filter((t) => t.id !== 'thread-11')
          })
        })
        expect(row12.getAttribute(INSTANT_HOVER_ATTR)).toBe('true')
      } finally {
        document.elementFromPoint = origEfp
      }

      // Ctrl+Click multi-select + Shift+Click range-select + bulk hover labels + bulk drag payload
      const row0 = container.querySelector('[data-thread-id="thread-0"]') as HTMLElement
      const row2 = container.querySelector('[data-thread-id="thread-2"]') as HTMLElement
      await act(async () => {
        row0.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }))
      })
      expect(useAppStore.getState().checkedThreadIds).toEqual(['thread-0'])

      await act(async () => {
        row2.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
      })
      expect(useAppStore.getState().checkedThreadIds).toEqual(['thread-0', 'thread-1', 'thread-2'])

      // Bulk hover action titles reflect 3 selected conversations
      expect(row2.innerHTML).toContain('3 selected')

      // Dragging a checked row carries all 3 checked thread IDs
      const dragData: Record<string, string> = {}
      const dragEvent = new Event('dragstart', { bubbles: true, cancelable: true }) as unknown as DragEvent
      Object.defineProperty(dragEvent, 'dataTransfer', {
        value: {
          setData: (type: string, val: string) => {
            dragData[type] = val
          },
          effectAllowed: ''
        }
      })
      await act(async () => {
        row2.dispatchEvent(dragEvent)
      })
      expect(JSON.parse(dragData['application/x-everybox-threads'])).toEqual({
        threadIds: ['thread-0', 'thread-1', 'thread-2'],
        accountId: 'acc-1'
      })

      dateGroupsSpy.mockRestore()
      await act(async () => {
        root.render(null)
      })
    }
  })
})
