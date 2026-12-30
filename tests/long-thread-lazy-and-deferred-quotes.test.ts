// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, AppSettings, Message, ThreadDetail, ThreadSummary } from '../src/shared/types'
import { EmailHtmlBody } from '../src/renderer/src/components/EmailHtmlBody'
import { ThreadReader } from '../src/renderer/src/components/ThreadReader'
import { TriageView } from '../src/renderer/src/components/TriageView'
import { GmailShell } from '../src/renderer/src/components/themes/GmailShell'
import { OutlookClassicShell } from '../src/renderer/src/components/themes/OutlookClassicShell'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import {
  DEFERRED_PLACEHOLDER_HEIGHT_PX,
  getPendingDeferredEmailBodyCount,
  hydrateAllDeferredEmailBodies,
  INITIAL_IDLE_HYDRATION_DELAY_MS,
  OFFSCREEN_ROOT_MARGIN
} from '../src/renderer/src/utils/emailBodyHydration'
import {
  contrastRatio,
  normalizeEmailDarkMode,
  parseCssColor,
  type DarkModePalette,
  type RGB
} from '../src/renderer/src/utils/emailDarkMode'
import { collapseQuotedReplies, containQuotes } from '../src/renderer/src/utils/quoteCollapse'
import * as sanitizeMod from '../src/renderer/src/utils/sanitizeHtml'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const DARK_BG: RGB = { r: 24, g: 30, b: 41 }
const WHITE_BG: RGB = { r: 255, g: 255, b: 255 }
const DARK_PALETTE: DarkModePalette = {
  bg: DARK_BG,
  text: { r: 238, g: 242, b: 249 },
  mutedText: { r: 154, g: 167, b: 188 },
  accentText: { r: 96, g: 165, b: 250 },
  border: { r: 82, g: 96, b: 120 }
}

function parseRgbOrThrow(value: string): RGB {
  const parsed = parseCssColor(value)
  if (!parsed) throw new Error(`Expected parseable CSS color, got "${value}"`)
  return { r: parsed.r, g: parsed.g, b: parsed.b }
}

class MockIntersectionObserver implements IntersectionObserver {
  static instances: MockIntersectionObserver[] = []

  readonly root: Element | Document | null
  readonly rootMargin: string
  readonly thresholds: ReadonlyArray<number>
  readonly observed = new Set<Element>()
  disconnected = false
  private readonly callback: IntersectionObserverCallback

  constructor(callback: IntersectionObserverCallback, options: IntersectionObserverInit = {}) {
    this.callback = callback
    this.root = options.root ?? null
    this.rootMargin = options.rootMargin ?? '0px'
    const t = options.threshold ?? 0
    this.thresholds = Array.isArray(t) ? t : [t]
    MockIntersectionObserver.instances.push(this)
  }

  observe(target: Element): void {
    this.observed.add(target)
  }

  unobserve(target: Element): void {
    this.observed.delete(target)
  }

  disconnect(): void {
    this.disconnected = true
    this.observed.clear()
  }

  takeRecords(): IntersectionObserverEntry[] {
    return []
  }

  trigger(targets: Element[], isIntersecting = true): void {
    const entries = targets
      .filter((el) => this.observed.has(el))
      .map(
        (target) =>
          ({
            target,
            isIntersecting,
            intersectionRatio: isIntersecting ? 1 : 0,
            boundingClientRect: target.getBoundingClientRect(),
            intersectionRect: target.getBoundingClientRect(),
            rootBounds: null,
            time: Date.now()
          }) as IntersectionObserverEntry
      )
    if (entries.length > 0) {
      this.callback(entries, this)
    }
  }
}

function makeMessage(id: string, index: number, overrides: Partial<Message> = {}): Message {
  return {
    id,
    accountId: 'acc-1',
    threadId: 'thread-1',
    remoteId: `remote-${id}`,
    from: { name: `Sender ${index}`, email: `sender${index}@example.com` },
    to: [{ name: 'Reader', email: 'reader@example.com' }],
    cc: [],
    bcc: [],
    subject: 'Long conversation',
    snippet: `Snippet for message ${index}`,
    bodyText: `Plain text body ${index}`,
    bodyHtml: `<p id="body-${id}">HTML body for message ${index}</p>`,
    date: 1_700_000_000_000 + index * 60_000,
    isRead: false,
    isStarred: false,
    isDraft: false,
    isSent: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: [],
    category: 'people',
    hasAttachments: false,
    attachments: [],
    trackersBlocked: 0,
    ...overrides
  }
}

function makeThreadDetail(id: string, count: number, overrides: Partial<ThreadDetail> = {}): ThreadDetail {
  const messages = Array.from({ length: count }, (_, idx) => makeMessage(`${id}-m${idx}`, idx, { threadId: id }))
  const last = messages[messages.length - 1]
  return {
    id,
    accountId: 'acc-1',
    accountEmail: 'reader@example.com',
    accountColor: '#3b82f6',
    accountIcon: 'mail',
    subject: `Thread ${id}`,
    snippet: last.snippet,
    participants: [last.from],
    latestFrom: last.from,
    lastMessageAt: last.date,
    messageCount: messages.length,
    isRead: false,
    isStarred: false,
    hasAttachments: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: [],
    category: 'people',
    trackersBlocked: 0,
    messages,
    ...overrides
  }
}

function installStubGlassmail(overrides: Record<string, unknown> = {}): void {
  ;(window as unknown as { glassmail: unknown }).glassmail = new Proxy(overrides, {
    get: (target, prop: string) => {
      if (prop in target) return target[prop]
      if (prop.startsWith('on')) return () => () => {}
      if (prop === 'listCalendarEvents') return () => Promise.resolve([])
      if (prop === 'getWaitingOnYou') return () => Promise.resolve([])
      return () => Promise.resolve({ ok: true })
    }
  })
}

const initialStoreState = useAppStore.getState()

const baseAccount: Account = {
  id: 'acc-1',
  provider: 'gmail',
  name: 'Primary',
  email: 'reader@example.com',
  color: '#3b82f6',
  isEnabled: true,
  calendarEnabled: true
} as Account

const baseSettings: AppSettings = {
  theme: 'dark',
  uiTheme: 'everybox',
  readerWidth: 'comfortable',
  privacy: { blockRemoteImages: false, stripTrackingPixels: false, trustedImageSenders: [] },
  ai: {
    provider: 'ollama',
    ollamaUrl: 'http://localhost:11434',
    ollamaModel: 'test',
    lmStudioUrl: '',
    localOpenAiUrl: '',
    localOpenAiModel: '',
    decision: { enabled: false, provider: 'auto' }
  },
  autopilot: {
    autoPreDraftPeople: false,
    preDraftDisabledAccountIds: [],
    preDraftAlwaysSenders: [],
    preDraftExcludedSenders: [],
    waitingDismissedThreadIds: [],
    autoClean2FAHours: null
  }
} as unknown as AppSettings

describe('Plan K Step 1: Deferred off-screen message bodies', () => {
  let root: Root | null = null
  let container: HTMLDivElement
  const origIO = window.IntersectionObserver
  const origRIC = window.requestIdleCallback
  const origCIC = window.cancelIdleCallback
  let idleCallbacks: Map<number, IdleRequestCallback>
  let nextIdleId: number

  beforeEach(() => {
    MockIntersectionObserver.instances = []
    idleCallbacks = new Map()
    nextIdleId = 1
    window.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver
    window.requestIdleCallback = vi.fn((cb: IdleRequestCallback) => {
      const id = nextIdleId++
      idleCallbacks.set(id, cb)
      return id
    })
    window.cancelIdleCallback = vi.fn((id: number) => {
      idleCallbacks.delete(id)
    })

    document.documentElement.setAttribute('data-theme', 'dark')
    installStubGlassmail()
    useAppStore.setState({
      ...initialStoreState,
      accounts: [baseAccount],
      settings: baseSettings,
      threads: [],
      folders: [],
      counts: { inbox: 0, starred: 0, snoozed: 0, sent: 0, drafts: 0, archive: 0, junk: 0, trash: 0 }
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => root!.unmount())
      root = null
    }
    container.remove()
    window.IntersectionObserver = origIO
    window.requestIdleCallback = origRIC
    window.cancelIdleCallback = origCIC
    document.documentElement.removeAttribute('data-theme')
    useAppStore.setState(initialStoreState, true)
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('defers off-screen EmailHtmlBody with a 240px placeholder and 800px IntersectionObserver rootMargin, skipping sanitization until visible', async () => {
    const sanitizeSpy = vi.spyOn(sanitizeMod, 'sanitizeEmailHtml')
    const scrollRootRef = React.createRef<HTMLDivElement>()

    const Harness: React.FC = () =>
      React.createElement(
        'div',
        { ref: scrollRootRef, 'data-reading-pane': 'true', style: { overflowY: 'auto', height: 600 } },
        React.createElement(EmailHtmlBody, {
          html: "<p id='deferred-msg'>Offscreen content</p>",
          deferOffscreen: true,
          scrollRootRef,
          hydrationScopeKey: 't-1'
        }),
        React.createElement(EmailHtmlBody, {
          html: "<p id='primary-msg'>Primary content</p>",
          deferOffscreen: false,
          scrollRootRef,
          hydrationScopeKey: 't-1'
        })
      )

    await act(async () => {
      root!.render(React.createElement(Harness))
    })

    // Primary message sanitized & rendered Shadow DOM immediately; deferred message skipped sanitization
    expect(sanitizeSpy).toHaveBeenCalledTimes(1)
    expect(sanitizeSpy.mock.calls[0][0]).toContain('primary-msg')

    const placeholders = container.querySelectorAll<HTMLElement>('[data-deferred-email-body="true"]')
    expect(placeholders).toHaveLength(1)
    expect(placeholders[0].style.minHeight).toBe(`${DEFERRED_PLACEHOLDER_HEIGHT_PX}px`)
    expect(placeholders[0].style.minHeight).toBe('240px')

    // IntersectionObserver uses 800px rootMargin and the scroll container root
    expect(MockIntersectionObserver.instances).toHaveLength(1)
    const io = MockIntersectionObserver.instances[0]
    expect(io.rootMargin).toBe(OFFSCREEN_ROOT_MARGIN)
    expect(io.rootMargin).toContain('800px')
    expect(io.root).toBe(scrollRootRef.current)
    expect(io.observed.has(placeholders[0])).toBe(true)

    // Only the primary message has a ShadowRoot right now
    const initialShadows = Array.from(container.querySelectorAll('div')).filter((d) => d.shadowRoot)
    expect(initialShadows).toHaveLength(1)
    expect(initialShadows[0].shadowRoot!.querySelector('#primary-msg')).not.toBeNull()

    // Simulate scrolling near the deferred placeholder (entering 800px rootMargin)
    await act(async () => {
      io.trigger([placeholders[0]], true)
    })

    expect(sanitizeSpy).toHaveBeenCalledTimes(2)
    expect(container.querySelectorAll('[data-deferred-email-body="true"]')).toHaveLength(0)
    const afterShadows = Array.from(container.querySelectorAll('div')).filter((d) => d.shadowRoot)
    expect(afterShadows).toHaveLength(2)
    expect(afterShadows.some((d) => d.shadowRoot!.querySelector('#deferred-msg') !== null)).toBe(true)
  })

  it('hydrates deferred bodies progressively via requestIdleCallback and cancels pending callbacks on unmount', async () => {
    vi.useFakeTimers()

    const Harness: React.FC<{ scope: string }> = ({ scope }) =>
      React.createElement(
        'div',
        null,
        React.createElement(EmailHtmlBody, { html: '<p>M1</p>', deferOffscreen: true, hydrationScopeKey: scope }),
        React.createElement(EmailHtmlBody, { html: '<p>M2</p>', deferOffscreen: true, hydrationScopeKey: scope }),
        React.createElement(EmailHtmlBody, { html: '<p>M3</p>', deferOffscreen: true, hydrationScopeKey: scope })
      )

    await act(async () => {
      root!.render(React.createElement(Harness, { scope: 'thread-a' }))
    })

    expect(container.querySelectorAll('[data-deferred-email-body="true"]')).toHaveLength(3)
    expect(getPendingDeferredEmailBodyCount()).toBe(3)
    expect(window.requestIdleCallback).not.toHaveBeenCalled()

    // Advance past initial settle delay -> first idle callback scheduled
    await act(async () => {
      vi.advanceTimersByTime(INITIAL_IDLE_HYDRATION_DELAY_MS + 10)
    })
    expect(window.requestIdleCallback).toHaveBeenCalledTimes(1)
    expect(idleCallbacks.size).toBe(1)

    // Execute first idle slice -> hydrates ONLY 1 body and schedules the next idle slice
    const firstId = Array.from(idleCallbacks.keys())[0]
    const firstCb = idleCallbacks.get(firstId)!
    idleCallbacks.delete(firstId)
    await act(async () => {
      firstCb({ didTimeout: false, timeRemaining: () => 20 })
    })
    expect(container.querySelectorAll('[data-deferred-email-body="true"]')).toHaveLength(2)
    expect(getPendingDeferredEmailBodyCount()).toBe(2)
    expect(idleCallbacks.size).toBe(1)

    // Unmount before remaining idle callbacks fire -> cancels pending requestIdleCallback cleanly
    await act(async () => {
      root!.unmount()
      root = null
    })
    expect(window.cancelIdleCallback).toHaveBeenCalled()
    expect(getPendingDeferredEmailBodyCount()).toBe(0)
    expect(idleCallbacks.size).toBe(0)
  })

  it('never defers the newest message in ThreadReader, GmailShell, and OutlookClassicShell while deferring older expanded/unread messages', async () => {
    const thread = makeThreadDetail('long-unread', 8)
    // All 8 messages unread -> all 8 expand on open; only index 7 (newest) is primary

    // 1. ThreadReader
    useAppStore.setState({ selectedThreadId: thread.id, selectedThread: thread })
    await act(async () => {
      root!.render(React.createElement(ThreadReader))
    })
    expect(container.querySelectorAll('[data-deferred-email-body="true"]')).toHaveLength(7)
    const trShadows = Array.from(container.querySelectorAll('div')).filter((d) => d.shadowRoot)
    expect(trShadows).toHaveLength(1)
    expect(trShadows[0].shadowRoot!.querySelector('#body-long-unread-m7')).not.toBeNull()

    // 2. GmailShell
    await act(async () => {
      root!.unmount()
    })
    root = createRoot(container)
    useAppStore.setState({
      settings: { ...baseSettings, uiTheme: 'gmail' } as AppSettings,
      threads: [thread as unknown as ThreadSummary],
      selectedThreadId: thread.id,
      selectedThread: thread
    })
    await act(async () => {
      root!.render(React.createElement(GmailShell))
    })
    expect(container.querySelectorAll('[data-deferred-email-body="true"]')).toHaveLength(7)
    const gmailShadows = Array.from(container.querySelectorAll('div')).filter((d) => d.shadowRoot)
    expect(gmailShadows).toHaveLength(1)
    expect(gmailShadows[0].shadowRoot!.querySelector('#body-long-unread-m7')).not.toBeNull()

    // 3. OutlookClassicShell
    await act(async () => {
      root!.unmount()
    })
    root = createRoot(container)
    useAppStore.setState({
      settings: { ...baseSettings, uiTheme: 'outlook-classic' } as AppSettings,
      threads: [thread as unknown as ThreadSummary],
      selectedThreadId: thread.id,
      selectedThread: thread
    })
    await act(async () => {
      root!.render(React.createElement(OutlookClassicShell))
    })
    expect(container.querySelectorAll('[data-deferred-email-body="true"]')).toHaveLength(7)
    const outlookShadows = Array.from(container.querySelectorAll('div')).filter((d) => d.shadowRoot)
    expect(outlookShadows).toHaveLength(1)
    expect(outlookShadows[0].shadowRoot!.querySelector('#body-long-unread-m7')).not.toBeNull()
  })

  it('never defers the first message in TriageView and cancels stale idle work when stepping with J', async () => {
    vi.useFakeTimers()
    const threadA = makeThreadDetail('triage-a', 6)
    const threadB = makeThreadDetail('triage-b', 4)

    installStubGlassmail({
      getThread: vi.fn((id: string) => Promise.resolve(id === threadA.id ? threadA : threadB))
    })
    useAppStore.setState({
      threads: [threadA as unknown as ThreadSummary, threadB as unknown as ThreadSummary]
    })

    await act(async () => {
      root!.render(React.createElement(TriageView))
    })
    await act(async () => {
      await Promise.resolve()
    })

    // First message (m0) rendered immediately; remaining 5 messages deferred
    expect(container.querySelectorAll('[data-deferred-email-body="true"]')).toHaveLength(5)
    const shadowsA = Array.from(container.querySelectorAll('div')).filter((d) => d.shadowRoot)
    expect(shadowsA).toHaveLength(1)
    expect(shadowsA[0].shadowRoot!.querySelector('#body-triage-a-m0')).not.toBeNull()

    // Let idle scheduling arm, then press J to step to threadB
    await act(async () => {
      vi.advanceTimersByTime(INITIAL_IDLE_HYDRATION_DELAY_MS + 10)
    })
    expect(idleCallbacks.size).toBe(1)

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true }))
    })
    await act(async () => {
      await Promise.resolve()
    })

    // Old threadA idle callback was cancelled and replaced cleanly by threadB (3 deferred, m0 immediate)
    expect(window.cancelIdleCallback).toHaveBeenCalled()
    expect(container.querySelectorAll('[data-deferred-email-body="true"]')).toHaveLength(3)
    const shadowsB = Array.from(container.querySelectorAll('div')).filter((d) => d.shadowRoot)
    expect(shadowsB).toHaveLength(1)
    expect(shadowsB[0].shadowRoot!.querySelector('#body-triage-b-m0')).not.toBeNull()
  })

  it('hydrates cleanly on Print (beforeprint), Find (Ctrl+F), Select-All (Ctrl+A in reader), and Expand All', async () => {
    const readThread = makeThreadDetail('expand-all-thread', 5)
    readThread.messages.forEach((m, idx) => {
      m.isRead = idx < 4
    })
    useAppStore.setState({ selectedThreadId: readThread.id, selectedThread: readThread })

    await act(async () => {
      root!.render(React.createElement(ThreadReader))
    })

    // Initially older read messages are collapsed; newest message is rendered immediately
    expect(container.querySelectorAll('[data-deferred-email-body="true"]')).toHaveLength(0)

    // Click Expand all (5) -> older 4 messages mount deferred, newest stays immediate
    const expandAllBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Expand all')
    )!
    expect(expandAllBtn).toBeDefined()
    await act(async () => {
      expandAllBtn.click()
    })
    expect(container.querySelectorAll('[data-deferred-email-body="true"]')).toHaveLength(4)

    // 1. Find (Ctrl+F) hydrates all deferred bodies
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }))
    })
    expect(container.querySelectorAll('[data-deferred-email-body="true"]')).toHaveLength(0)
    expect(Array.from(container.querySelectorAll('div')).filter((d) => d.shadowRoot)).toHaveLength(5)

    // 2. Test beforeprint on a fresh deferred render
    await act(async () => {
      root!.render(
        React.createElement(
          'div',
          { key: 'print-pane', 'data-reading-pane': 'true' },
          React.createElement(EmailHtmlBody, {
            key: 'p1',
            html: '<p id="p1">Print 1</p>',
            deferOffscreen: true,
            hydrationScopeKey: 'print-test'
          }),
          React.createElement(EmailHtmlBody, {
            key: 'p2',
            html: '<p id="p2">Print 2</p>',
            deferOffscreen: true,
            hydrationScopeKey: 'print-test'
          })
        )
      )
    })
    expect(container.querySelectorAll('[data-deferred-email-body="true"]')).toHaveLength(2)

    await act(async () => {
      window.dispatchEvent(new Event('beforeprint'))
    })
    expect(container.querySelectorAll('[data-deferred-email-body="true"]')).toHaveLength(0)
    expect(Array.from(container.querySelectorAll('div')).filter((d) => d.shadowRoot)).toHaveLength(2)

    // 3. Test Ctrl+A inside reading pane hydrates deferred bodies for Copy-all
    await act(async () => {
      root!.render(
        React.createElement(
          'div',
          { key: 'copy-pane', 'data-reading-pane': 'true', id: 'pane-target' },
          React.createElement(EmailHtmlBody, {
            key: 'c1',
            html: '<p id="c1">Copy 1</p>',
            deferOffscreen: true,
            hydrationScopeKey: 'copy-test'
          })
        )
      )
    })
    expect(container.querySelectorAll('[data-deferred-email-body="true"]')).toHaveLength(1)
    const paneTarget = container.querySelector('#pane-target')!
    await act(async () => {
      paneTarget.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }))
    })
    expect(container.querySelectorAll('[data-deferred-email-body="true"]')).toHaveLength(0)
  })

  it('anchors scrollTop when above-viewport deferred messages hydrate and change height, without shifting for below-viewport messages', async () => {
    const scrollRootRef = React.createRef<HTMLDivElement>()

    const Harness: React.FC = () =>
      React.createElement(
        'div',
        { ref: scrollRootRef, style: { overflowY: 'auto', height: 600 } },
        React.createElement(
          'div',
          { id: 'above-grow' },
          React.createElement(EmailHtmlBody, {
            html: '<p>Tall above</p>',
            deferOffscreen: true,
            scrollRootRef,
            hydrationScopeKey: 'anchor'
          })
        ),
        React.createElement(
          'div',
          { id: 'above-shrink' },
          React.createElement(EmailHtmlBody, {
            html: '<p>Short above</p>',
            deferOffscreen: true,
            scrollRootRef,
            hydrationScopeKey: 'anchor'
          })
        ),
        React.createElement(
          'div',
          { id: 'below-grow' },
          React.createElement(EmailHtmlBody, {
            html: '<p>Tall below</p>',
            deferOffscreen: true,
            scrollRootRef,
            hydrationScopeKey: 'anchor'
          })
        )
      )

    await act(async () => {
      root!.render(React.createElement(Harness))
    })

    const scrollEl = scrollRootRef.current!
    scrollEl.scrollTop = 1000

    const aboveGrowWrapper = container.querySelector('#above-grow') as HTMLElement
    const aboveShrinkWrapper = container.querySelector('#above-shrink') as HTMLElement
    const belowGrowWrapper = container.querySelector('#below-grow') as HTMLElement

    const mockRect = (top: number, height: number): DOMRect =>
      ({
        top,
        bottom: top + height,
        left: 0,
        right: 600,
        width: 600,
        height,
        x: 0,
        y: top,
        toJSON: () => ({})
      }) as DOMRect

    vi.spyOn(scrollEl, 'getBoundingClientRect').mockReturnValue(mockRect(100, 600))

    // Mock bounding rects on placeholders (240px) AND hydrated wrappers (600px / 90px / 500px)
    const origGetRect = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === scrollEl) return mockRect(100, 600)
      const isPlaceholder = this.hasAttribute('data-deferred-email-body')
      if (aboveGrowWrapper.contains(this)) {
        return isPlaceholder ? mockRect(-500, 240) : mockRect(-500, 600) // +360px above viewport
      }
      if (aboveShrinkWrapper.contains(this)) {
        return isPlaceholder ? mockRect(-200, 240) : mockRect(-200, 90) // -150px above viewport
      }
      if (belowGrowWrapper.contains(this)) {
        return isPlaceholder ? mockRect(400, 240) : mockRect(400, 500) // +260px BELOW viewport top (ignored!)
      }
      return origGetRect.call(this)
    })

    // Hydrate all three in one batch: net above-viewport delta = (+360) + (-150) = +210px
    await act(async () => {
      hydrateAllDeferredEmailBodies({ scopeKey: 'anchor' })
    })

    expect(scrollEl.scrollTop).toBe(1210)
  })
})

describe('Plan K Step 1: Deferred hidden quote folding, expansion parity & <style>-outside-blockquote fallback', () => {
  let root: Root | null = null
  let container: HTMLDivElement

  beforeEach(() => {
    document.documentElement.setAttribute('data-theme', 'dark')
    installStubGlassmail()
    useAppStore.setState({
      ...initialStoreState,
      accounts: [baseAccount],
      settings: baseSettings
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => root!.unmount())
      root = null
    }
    container.remove()
    document.documentElement.removeAttribute('data-theme')
    useAppStore.setState(initialStoreState, true)
    vi.restoreAllMocks()
  })

  function buildDeepQuotedHtml(depth: number): string {
    let inner = '<p id="deep-leaf" style="color: #111111;">Deepest quoted paragraph</p>'
    for (let i = depth - 1; i >= 0; i--) {
      inner = `<blockquote id="bq-depth-${i}" style="position:static!important;margin-top:-200px!important;border-left:2px solid #111111;"><p style="color:#222222;">Level ${i}</p>${inner}</blockquote>`
    }
    return `
      <div id="visible-top" style="color: #111111;">Latest visible reply</div>
      <div class="gmail_quote" style="margin-bottom:-90px;color:#111111!important;">
        <div class="gmail_attr">On Mon, Jan 5, 2026 Alex wrote:</div>
        ${inner}
        <table id="quoted-card" style="background-color:#ffffff;">
          <tr><td>
            <p id="quoted-card-p">Inherited text on white inside quote</p>
            <a id="quoted-card-a" href="https://example.com">Link on white</a>
            <div id="quoted-dark-banner" style="background-color:#0f172a;"><p>Dark banner</p></div>
          </td></tr>
        </table>
        <div style="display:none;"><p id="author-hidden-in-quote" style="color:#111111;">Author hidden</p></div>
        <blockquote id="hidden-bq" style="display:none;">Hidden quote</blockquote>
      </div>
    `
  }

  it('defers containQuotes and normalizeEmailDarkMode on hidden collapsed quotes until expanded, runs both while visible, and matches eager output identically', async () => {
    const html = buildDeepQuotedHtml(12)

    const csReadTargets: Element[] = []
    const origGetCS = window.getComputedStyle.bind(window)
    const hiddenStatesDuringExpand: boolean[] = []
    let trackingExpand = false

    const csSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
      csReadTargets.push(el)
      if (trackingExpand) {
        const qc = el.closest?.('.eb-quote-content') as HTMLElement | null
        if (qc) hiddenStatesDuringExpand.push(qc.hidden)
      }
      return origGetCS(el, pseudo)
    })

    await act(async () => {
      root!.render(React.createElement(EmailHtmlBody, { html }))
    })

    const host = Array.from(container.querySelectorAll('div')).find((d) => d.shadowRoot)!
    const shadow = host.shadowRoot!
    const quoteContent = shadow.querySelector('.eb-quote-content') as HTMLElement
    const toggle = shadow.querySelector('.eb-quote-toggle') as HTMLButtonElement
    const visibleTop = shadow.querySelector('#visible-top') as HTMLElement
    const deepLeaf = shadow.querySelector('#deep-leaf') as HTMLElement
    const topBq = shadow.querySelector('#bq-depth-0') as HTMLElement

    // 1. Before expansion: visible reply is normalized, hidden quote is deferred & untouched
    expect(quoteContent.hidden).toBe(true)
    expect(quoteContent.getAttribute('data-eb-quote-deferred')).toBe('true')
    expect(contrastRatio(parseRgbOrThrow(visibleTop.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
    expect(parseRgbOrThrow(deepLeaf.style.color)).toEqual({ r: 17, g: 17, b: 17 })
    expect(topBq.style.marginTop).toBe('-200px')
    // Zero getComputedStyle reads on any of the 12 nested blockquotes during initial render!
    const quoteReadsBeforeExpand = csReadTargets.filter((el) => quoteContent.contains(el))
    expect(quoteReadsBeforeExpand).toHaveLength(0)

    // 2. Click toggle to expand -> containment & dark-mode normalization run AFTER content.hidden = false
    trackingExpand = true
    await act(async () => {
      toggle.click()
    })
    trackingExpand = false
    csSpy.mockRestore()

    expect(quoteContent.hidden).toBe(false)
    expect(quoteContent.hasAttribute('data-eb-quote-deferred')).toBe(false)
    expect(hiddenStatesDuringExpand.length).toBeGreaterThan(0)
    expect(hiddenStatesDuringExpand.every((h) => h === false)).toBe(true)

    // Security containment invariants applied on expand
    expect(topBq.style.marginTop).toBe('0px')
    expect(topBq.style.display).toBe('block')
    expect(topBq.style.getPropertyPriority('position')).toBe('')
    const hiddenBq = shadow.querySelector('#hidden-bq') as HTMLElement
    expect(hiddenBq.style.display).toBe('none')

    // Dark-mode contrast invariants applied on expand
    expect(contrastRatio(parseRgbOrThrow(deepLeaf.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
    const quotedCard = shadow.querySelector('#quoted-card') as HTMLElement
    expect(contrastRatio(parseRgbOrThrow(quotedCard.style.color), WHITE_BG)).toBeGreaterThanOrEqual(4.5)
    const quotedCardLink = shadow.querySelector('#quoted-card-a') as HTMLElement
    expect(contrastRatio(parseRgbOrThrow(quotedCardLink.style.color), WHITE_BG)).toBeGreaterThanOrEqual(4.5)
    const quotedBanner = shadow.querySelector('#quoted-dark-banner') as HTMLElement
    expect(contrastRatio(parseRgbOrThrow(quotedBanner.style.color), { r: 15, g: 23, b: 42 })).toBeGreaterThanOrEqual(4.5)
    // Author display:none element inside quote stays untouched
    const authorHidden = shadow.querySelector('#author-hidden-in-quote') as HTMLElement
    expect(parseRgbOrThrow(authorHidden.style.color)).toEqual({ r: 17, g: 17, b: 17 })

    // 3. Exact parity check vs eager path (containQuotes -> normalizeEmailDarkMode -> collapseQuotedReplies -> expand)
    const eagerHost = document.createElement('div')
    const eagerShadow = eagerHost.attachShadow({ mode: 'open' })
    const sanitized = sanitizeMod.sanitizeEmailHtml(html, { blockRemote: false }).html
    const baseStyleText = shadow.querySelector('style[data-everybox-base-style]')!.textContent!
    eagerShadow.innerHTML = `<style data-everybox-base-style>${baseStyleText}</style><div class="email-root">${sanitized}</div>`
    document.body.appendChild(eagerHost)
    try {
      const eagerRoot = eagerShadow.querySelector('.email-root') as HTMLElement
      containQuotes(eagerRoot)
      normalizeEmailDarkMode(eagerRoot, DARK_PALETTE)
      collapseQuotedReplies(eagerRoot)
      ;(eagerShadow.querySelector('.eb-quote-toggle') as HTMLButtonElement).click()

      const deferredQuoteEls = Array.from(quoteContent.querySelectorAll('*')) as HTMLElement[]
      const eagerQuoteEls = Array.from(eagerShadow.querySelector('.eb-quote-content')!.querySelectorAll('*')) as HTMLElement[]
      expect(deferredQuoteEls.length).toBe(eagerQuoteEls.length)

      const styleProps = [
        'color',
        'borderTopColor',
        'borderRightColor',
        'borderBottomColor',
        'borderLeftColor',
        'display',
        'marginTop',
        'marginBottom'
      ] as const
      for (let i = 0; i < deferredQuoteEls.length; i++) {
        const a = deferredQuoteEls[i]
        const b = eagerQuoteEls[i]
        for (const prop of styleProps) {
          expect(a.style[prop], `mismatch on <${a.tagName} id="${a.id}">.${prop}`).toBe(b.style[prop])
        }
      }
    } finally {
      eagerHost.remove()
    }

    // 4. Subsequent Dark -> Light -> Dark toggle reuses Shadow DOM and restores/replays expanded quote cleanly
    const toLightBtn = container.querySelector('button[aria-label="View message on light background"]') as HTMLButtonElement
    await act(async () => {
      toLightBtn.click()
    })
    expect(shadow.querySelector('.eb-quote-content')).toBe(quoteContent)
    expect(quoteContent.hidden).toBe(false)
    expect(parseRgbOrThrow(deepLeaf.style.color)).toEqual({ r: 17, g: 17, b: 17 })
    expect(quotedCard.style.color).toBe('')

    const replayCsSpy = vi.spyOn(window, 'getComputedStyle')
    const toDarkBtn = container.querySelector('button[aria-label="View message in dark mode"]') as HTMLButtonElement
    await act(async () => {
      toDarkBtn.click()
    })
    expect(shadow.querySelector('.eb-quote-content')).toBe(quoteContent)
    expect(contrastRatio(parseRgbOrThrow(deepLeaf.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(parseRgbOrThrow(quotedCard.style.color), WHITE_BG)).toBeGreaterThanOrEqual(4.5)
    // Only documentElement palette lookup should run; zero per-element getComputedStyle calls on replay
    expect(replayCsSpy.mock.calls.every(([el]) => el === document.documentElement)).toBe(true)
    replayCsSpy.mockRestore()
  })

  it('invalidates stale dark-mode cache when a deferred quote is expanded while on a light canvas, then toggled back to dark', async () => {
    const html = `
      <div id="top-reply" style="color: #222222;">Top reply</div>
      <div class="gmail_quote">
        <div class="gmail_attr">On Mon, Jan 5, 2026 Sam wrote:</div>
        <blockquote><p id="late-expand" style="color: #111111;">Quoted text</p></blockquote>
      </div>
    `
    await act(async () => {
      root!.render(React.createElement(EmailHtmlBody, { html }))
    })
    const host = Array.from(container.querySelectorAll('div')).find((d) => d.shadowRoot)!
    const shadow = host.shadowRoot!
    const toggle = shadow.querySelector('.eb-quote-toggle') as HTMLButtonElement
    const lateExpand = shadow.querySelector('#late-expand') as HTMLElement

    // Dark -> Light while quote is still collapsed
    const toLightBtn = container.querySelector('button[aria-label="View message on light background"]') as HTMLButtonElement
    await act(async () => {
      toLightBtn.click()
    })

    // Expand quote while on Light background
    await act(async () => {
      toggle.click()
    })
    expect(parseRgbOrThrow(lateExpand.style.color)).toEqual({ r: 17, g: 17, b: 17 })

    // Toggle back Light -> Dark: newly expanded quote MUST now be normalized!
    const toDarkBtn = container.querySelector('button[aria-label="View message in dark mode"]') as HTMLButtonElement
    await act(async () => {
      toDarkBtn.click()
    })
    expect(contrastRatio(parseRgbOrThrow(lateExpand.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
  })

  it('keeps the eager path when a collapsed quote subtree contains a <style> outside a blockquote', async () => {
    const html = `
      <p id="visible-styled" class="legacy-dark">Visible reply styled by quoted sheet</p>
      <div id="divRplyFwdMsg">
        <style>.legacy-dark { color: #111111; } .quoted-dark { color: #222222; }</style>
        <p>From: Alex &lt;alex@example.com&gt;</p>
        <p id="quoted-styled" class="quoted-dark">Earlier reply</p>
        <blockquote id="quoted-bq" style="margin-top:-120px!important;">Old quote</blockquote>
      </div>
    `
    await act(async () => {
      root!.render(React.createElement(EmailHtmlBody, { html }))
    })

    const host = Array.from(container.querySelectorAll('div')).find((d) => d.shadowRoot)!
    const shadow = host.shadowRoot!
    const quoteContent = shadow.querySelector('.eb-quote-content') as HTMLElement
    const visibleStyled = shadow.querySelector('#visible-styled') as HTMLElement
    const quotedStyled = shadow.querySelector('#quoted-styled') as HTMLElement
    const quotedBq = shadow.querySelector('#quoted-bq') as HTMLElement

    // Quote is collapsed, but NOT deferred because of the <style> outside <blockquote>
    expect(quoteContent.hidden).toBe(true)
    expect(quoteContent.hasAttribute('data-eb-quote-deferred')).toBe(false)

    // Both the visible reply (affected by that stylesheet) and the collapsed quote were eagerly normalized & contained
    expect(contrastRatio(parseRgbOrThrow(visibleStyled.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(parseRgbOrThrow(quotedStyled.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
    expect(quotedBq.style.marginTop).toBe('0px')
    expect(quotedBq.style.display).toBe('block')
  })

  it('still defers box containment & dark mode when <style> is strictly inside a blockquote, while scoping that <style> immediately for security', async () => {
    const html = `
      <p id="safe-visible" style="color: #111111;">Safe visible text</p>
      <blockquote>
        <div><style>span.hide-me { display: none; }</style></div>
        <div id="scoped-quoted" style="color: #111111;">Old quoted text</div>
      </blockquote>
    `
    await act(async () => {
      root!.render(React.createElement(EmailHtmlBody, { html }))
    })

    const host = Array.from(container.querySelectorAll('div')).find((d) => d.shadowRoot)!
    const shadow = host.shadowRoot!
    const quoteContent = shadow.querySelector('.eb-quote-content') as HTMLElement
    const bq = shadow.querySelector('blockquote') as HTMLElement
    const style = bq.querySelector('style') as HTMLStyleElement
    const scopedQuoted = shadow.querySelector('#scoped-quoted') as HTMLElement

    // Deferred attribute is set AND <style> inside <blockquote> was scoped immediately so it cannot leak to #safe-visible
    expect(quoteContent.getAttribute('data-eb-quote-deferred')).toBe('true')
    expect(style.parentElement).toBe(bq)
    expect(style.textContent).toMatch(/^@scope \{[^]*display: none[^]*\}$/)
    // Quoted element not yet dark-mode normalized while collapsed
    expect(parseRgbOrThrow(scopedQuoted.style.color)).toEqual({ r: 17, g: 17, b: 17 })

    // Expanding runs containment & dark mode cleanly without corrupting the already-scoped <style>
    const toggle = shadow.querySelector('.eb-quote-toggle') as HTMLButtonElement
    await act(async () => {
      toggle.click()
    })
    expect(style.textContent).toMatch(/^@scope \{[^]*display: none[^]*\}$/)
    expect(bq.style.display).toBe('block')
    expect(contrastRatio(parseRgbOrThrow(scopedQuoted.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)
  })
})
