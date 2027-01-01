// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, AppSettings, Message, ThreadDetail, ThreadSummary } from '../src/shared/types'
import { arrangeConversation, shouldExpandQuotedByDefault } from '../packages/shared/src/message-folder'
import { collapseQuotedReplies } from '../src/renderer/src/utils/quoteCollapse'
import { contrastRatio, parseCssColor, type RGB } from '../src/renderer/src/utils/emailDarkMode'
import { EmailHtmlBody } from '../src/renderer/src/components/EmailHtmlBody'
import { ThreadReader } from '../src/renderer/src/components/ThreadReader'
import { TriageView } from '../src/renderer/src/components/TriageView'
import { GmailShell } from '../src/renderer/src/components/themes/GmailShell'
import { OutlookClassicShell } from '../src/renderer/src/components/themes/OutlookClassicShell'
import { useAppStore } from '../src/renderer/src/store/useAppStore'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const DARK_BG: RGB = { r: 24, g: 30, b: 41 }

function parseRgbOrThrow(value: string): RGB {
  const parsed = parseCssColor(value)
  if (!parsed) throw new Error(`Expected parseable CSS color, got "${value}"`)
  return { r: parsed.r, g: parsed.g, b: parsed.b }
}

const FORWARDED_SIGNATURE_HTML = `
  <div>--<br><strong>Alex Rivera</strong> — Account Lead<br>example.com</div>
  <div class="gmail_quote gmail_quote_container">
    <div class="gmail_attr">---------- Forwarded message ---------<br>From: Sam &lt;sam@example.com&gt;<br>Subject: Q2 notes</div>
    <blockquote id="fwd-body" style="position:static!important;margin-top:-180px!important;">
      <style>p { color: red; }</style>
      <p id="fwd-text" style="color:#111111;">Here are the forwarded details below the signature.</p>
    </blockquote>
  </div>
`

const SINGLE_REPLY_HTML = `
  <div><p>Adding you for visibility on this thread.</p></div>
  <div>On Tue, Feb 3, 2026 at 10:00 AM Taylor &lt;taylor@example.com&gt; wrote:</div>
  <blockquote type="cite">
    <p id="reply-quoted-text" style="color:#111111;">Original question from an earlier external conversation.</p>
  </blockquote>
`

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
    subject: 'Fwd: Quarterly notes',
    snippet: `Snippet ${index}`,
    bodyText: `Plain text ${index}`,
    bodyHtml: FORWARDED_SIGNATURE_HTML,
    date: 1_700_000_000_000 + index * 60_000,
    isRead: true,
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

function makeThreadDetail(id: string, messages: Message[], overrides: Partial<ThreadDetail> = {}): ThreadDetail {
  const last = messages[messages.length - 1]
  return {
    id,
    accountId: 'acc-1',
    accountEmail: 'reader@example.com',
    accountColor: '#3b82f6',
    accountIcon: 'mail',
    subject: last.subject,
    snippet: last.snippet,
    participants: [last.from],
    latestFrom: last.from,
    lastMessageAt: last.date,
    messageCount: messages.length,
    isRead: true,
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

function getShadows(container: HTMLElement): ShadowRoot[] {
  return Array.from(container.querySelectorAll('div'))
    .map((el) => el.shadowRoot)
    .filter((sr): sr is ShadowRoot => sr !== null)
}

describe('collapseQuotedReplies defaultExpanded option', () => {
  it('starts expanded with accessible toggle metadata and toggles closed and back open', () => {
    const root = document.createElement('div')
    root.innerHTML = FORWARDED_SIGNATURE_HTML
    const onExpand = vi.fn()

    expect(collapseQuotedReplies(root, { defaultExpanded: true, onExpand })).toBe(1)

    const toggle = root.querySelector('.eb-quote-toggle') as HTMLButtonElement
    const content = root.querySelector('.eb-quote-content') as HTMLElement
    expect(toggle).not.toBeNull()
    expect(toggle.textContent).toBe('...')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.getAttribute('aria-label')).toBe('Hide quoted text')
    expect(toggle.title).toBe('Hide quoted text')
    expect(content.hidden).toBe(false)
    expect(content.textContent).toContain('forwarded details below the signature')
    expect(onExpand).not.toHaveBeenCalled()

    // Collapse on first click
    toggle.click()
    expect(content.hidden).toBe(true)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.getAttribute('aria-label')).toBe('Show quoted text')
    expect(toggle.title).toBe('Show quoted text')
    expect(onExpand).not.toHaveBeenCalled()

    // Re-expand on second click
    toggle.click()
    expect(content.hidden).toBe(false)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.getAttribute('aria-label')).toBe('Hide quoted text')
    expect(onExpand).toHaveBeenCalledTimes(1)
    expect(onExpand).toHaveBeenCalledWith(content)
  })
})

describe('shouldExpandQuotedByDefault', () => {
  it('returns true only when there are no earlier messages in the conversation', () => {
    const single = makeMessage('m1', 0)
    expect(shouldExpandQuotedByDefault(arrangeConversation([single], false), single)).toBe(true)

    const m1 = makeMessage('m1', 0)
    const m2 = makeMessage('m2', 1)
    const multiLayout = arrangeConversation([m1, m2], false)
    expect(shouldExpandQuotedByDefault(multiLayout, m1)).toBe(false)
    expect(shouldExpandQuotedByDefault(multiLayout, m2)).toBe(false)

    // Single message with an open reply draft: original message stays expanded, draft stays collapsed
    const draft = makeMessage('d1', 1, { isDraft: true, folderRole: 'drafts', folderName: 'Drafts' })
    const withDraftLayout = arrangeConversation([m1, draft], false)
    expect(shouldExpandQuotedByDefault(withDraftLayout, m1)).toBe(true)
    expect(shouldExpandQuotedByDefault(withDraftLayout, draft)).toBe(false)

    // Standalone open draft (e.g. a saved forward draft)
    const soloDraftLayout = arrangeConversation([draft], false)
    expect(shouldExpandQuotedByDefault(soloDraftLayout, draft)).toBe(true)

    // Single active message alongside a trashed message (outside Trash view)
    const trashed = makeMessage('t1', 0, { folderRole: 'trash', folderName: 'Trash' })
    const activeWithTrash = arrangeConversation([trashed, m2], false)
    expect(shouldExpandQuotedByDefault(activeWithTrash, m2)).toBe(true)
    expect(shouldExpandQuotedByDefault(activeWithTrash, trashed)).toBe(false)

    // Inside Trash view: 1 trashed message expands; 2 trashed messages stay collapsed
    const soloTrash = arrangeConversation([trashed], true)
    expect(shouldExpandQuotedByDefault(soloTrash, trashed)).toBe(true)
    const trashed2 = makeMessage('t2', 1, { folderRole: 'trash', folderName: 'Trash' })
    const multiTrash = arrangeConversation([trashed, trashed2], true)
    expect(shouldExpandQuotedByDefault(multiTrash, trashed)).toBe(false)
    expect(shouldExpandQuotedByDefault(multiTrash, trashed2)).toBe(false)
  })
})

describe('Single-message auto-expanded quotes across readers and dark mode', () => {
  let root: Root | null = null
  let container: HTMLDivElement

  beforeEach(() => {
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
    document.documentElement.removeAttribute('data-theme')
    useAppStore.setState(initialStoreState, true)
    vi.restoreAllMocks()
  })

  it('applies dark-mode normalization and quote style containment immediately when expandQuotesByDefault is true', async () => {
    await act(async () => {
      root!.render(
        React.createElement(EmailHtmlBody, {
          html: FORWARDED_SIGNATURE_HTML,
          expandQuotesByDefault: true
        })
      )
    })

    const [shadow] = getShadows(container)
    const toggle = shadow.querySelector('.eb-quote-toggle') as HTMLButtonElement
    const content = shadow.querySelector('.eb-quote-content') as HTMLElement
    const fwdBody = shadow.querySelector('#fwd-body') as HTMLElement
    const fwdText = shadow.querySelector('#fwd-text') as HTMLElement
    const innerStyle = fwdBody.querySelector('style') as HTMLStyleElement

    // Visible immediately on load and never deferred
    expect(content.hidden).toBe(false)
    expect(content.hasAttribute('data-eb-quote-deferred')).toBe(false)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')

    // Quote containment ran immediately
    expect(fwdBody.style.marginTop).toBe('0px')
    expect(fwdBody.style.display).toBe('block')
    expect(fwdBody.style.getPropertyPriority('position')).toBe('')
    expect(innerStyle.textContent).toMatch(/^@scope \{/)

    // Dark-mode contrast ran immediately on the visible forwarded text
    expect(contrastRatio(parseRgbOrThrow(fwdText.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)

    // User can still collapse and re-expand via the '...' button
    await act(async () => {
      toggle.click()
    })
    expect(content.hidden).toBe(true)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    await act(async () => {
      toggle.click()
    })
    expect(content.hidden).toBe(false)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(contrastRatio(parseRgbOrThrow(fwdText.style.color), DARK_BG)).toBeGreaterThanOrEqual(4.5)

    // brief mode still keeps quotes collapsed even if expandQuotesByDefault were passed
    await act(async () => {
      root!.render(
        React.createElement(EmailHtmlBody, {
          html: FORWARDED_SIGNATURE_HTML,
          brief: true,
          expandQuotesByDefault: true
        })
      )
    })
    const [briefShadow] = getShadows(container)
    expect((briefShadow.querySelector('.eb-quote-content') as HTMLElement).hidden).toBe(true)
  })

  it.each([
    ['forwarded email with only a signature', FORWARDED_SIGNATURE_HTML, '#fwd-text'],
    ['single-message reply', SINGLE_REPLY_HTML, '#reply-quoted-text']
  ])(
    'starts expanded on load for a single-message %s across EveryBox, Gmail, Classic Outlook, and Triage',
    async (_label, html, contentSelector) => {
      const msg = makeMessage('single-m0', 0, { threadId: 'single-thread', bodyHtml: html })
      const singleThread = makeThreadDetail('single-thread', [msg])

      const assertExpandedAndToggleable = async (shadow: ShadowRoot) => {
        const toggle = shadow.querySelector('.eb-quote-toggle') as HTMLButtonElement
        const content = shadow.querySelector('.eb-quote-content') as HTMLElement
        expect(toggle).not.toBeNull()
        expect(content).not.toBeNull()
        expect(content.hidden).toBe(false)
        expect(toggle.getAttribute('aria-expanded')).toBe('true')
        expect(content.querySelector(contentSelector)).not.toBeNull()

        await act(async () => {
          toggle.click()
        })
        expect(content.hidden).toBe(true)
        expect(toggle.getAttribute('aria-expanded')).toBe('false')

        await act(async () => {
          toggle.click()
        })
        expect(content.hidden).toBe(false)
        expect(toggle.getAttribute('aria-expanded')).toBe('true')
      }

      // 1. EveryBox ThreadReader
      useAppStore.setState({ selectedThreadId: singleThread.id, selectedThread: singleThread })
      await act(async () => {
        root!.render(React.createElement(ThreadReader))
      })
      await assertExpandedAndToggleable(getShadows(container)[0])

      // 2. GmailShell
      await act(async () => {
        root!.unmount()
      })
      root = createRoot(container)
      useAppStore.setState({
        settings: { ...baseSettings, uiTheme: 'gmail' } as AppSettings,
        threads: [singleThread as unknown as ThreadSummary],
        selectedThreadId: singleThread.id,
        selectedThread: singleThread
      })
      await act(async () => {
        root!.render(React.createElement(GmailShell))
      })
      await assertExpandedAndToggleable(getShadows(container)[0])

      // 3. OutlookClassicShell
      await act(async () => {
        root!.unmount()
      })
      root = createRoot(container)
      useAppStore.setState({
        settings: { ...baseSettings, uiTheme: 'outlook-classic' } as AppSettings,
        threads: [singleThread as unknown as ThreadSummary],
        selectedThreadId: singleThread.id,
        selectedThread: singleThread
      })
      await act(async () => {
        root!.render(React.createElement(OutlookClassicShell))
      })
      await assertExpandedAndToggleable(getShadows(container)[0])

      // 4. TriageView
      await act(async () => {
        root!.unmount()
      })
      root = createRoot(container)
      installStubGlassmail({
        getThread: vi.fn(() => Promise.resolve(singleThread))
      })
      useAppStore.setState({
        settings: baseSettings,
        threads: [singleThread as unknown as ThreadSummary]
      })
      await act(async () => {
        root!.render(React.createElement(TriageView))
      })
      await act(async () => {
        await Promise.resolve()
      })
      await assertExpandedAndToggleable(getShadows(container)[0])
    }
  )

  it('keeps quoted content collapsed behind ... in multi-message conversations across EveryBox, Gmail, Classic Outlook, and Triage', async () => {
    const earlierMsg = makeMessage('multi-m0', 0, {
      threadId: 'multi-thread',
      bodyHtml: '<p id="earlier-msg">Initial message in the thread.</p>'
    })
    const latestMsg = makeMessage('multi-m1', 1, {
      threadId: 'multi-thread',
      bodyHtml: SINGLE_REPLY_HTML
    })
    const multiThread = makeThreadDetail('multi-thread', [earlierMsg, latestMsg])

    const assertCollapsedAndToggleable = async (shadow: ShadowRoot) => {
      const toggle = shadow.querySelector('.eb-quote-toggle') as HTMLButtonElement
      const content = shadow.querySelector('.eb-quote-content') as HTMLElement
      expect(toggle).not.toBeNull()
      expect(content).not.toBeNull()
      expect(content.hidden).toBe(true)
      expect(toggle.getAttribute('aria-expanded')).toBe('false')

      await act(async () => {
        toggle.click()
      })
      expect(content.hidden).toBe(false)
      expect(toggle.getAttribute('aria-expanded')).toBe('true')

      await act(async () => {
        toggle.click()
      })
      expect(content.hidden).toBe(true)
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
    }

    // 1. EveryBox ThreadReader (newest message is first card)
    useAppStore.setState({ selectedThreadId: multiThread.id, selectedThread: multiThread })
    await act(async () => {
      root!.render(React.createElement(ThreadReader))
    })
    const trLatestShadow = getShadows(container).find((sr) => sr.querySelector('.eb-quote-toggle'))!
    await assertCollapsedAndToggleable(trLatestShadow)

    // 2. GmailShell (only latest message is expanded on open)
    await act(async () => {
      root!.unmount()
    })
    root = createRoot(container)
    useAppStore.setState({
      settings: { ...baseSettings, uiTheme: 'gmail' } as AppSettings,
      threads: [multiThread as unknown as ThreadSummary],
      selectedThreadId: multiThread.id,
      selectedThread: multiThread
    })
    await act(async () => {
      root!.render(React.createElement(GmailShell))
    })
    const gmailShadow = getShadows(container).find((sr) => sr.querySelector('.eb-quote-toggle'))!
    await assertCollapsedAndToggleable(gmailShadow)

    // 3. OutlookClassicShell
    await act(async () => {
      root!.unmount()
    })
    root = createRoot(container)
    useAppStore.setState({
      settings: { ...baseSettings, uiTheme: 'outlook-classic' } as AppSettings,
      threads: [multiThread as unknown as ThreadSummary],
      selectedThreadId: multiThread.id,
      selectedThread: multiThread
    })
    await act(async () => {
      root!.render(React.createElement(OutlookClassicShell))
    })
    const outlookShadow = getShadows(container).find((sr) => sr.querySelector('.eb-quote-toggle'))!
    await assertCollapsedAndToggleable(outlookShadow)

    // 4. TriageView (shows both messages; quoted block on latest stays collapsed)
    await act(async () => {
      root!.unmount()
    })
    root = createRoot(container)
    installStubGlassmail({
      getThread: vi.fn(() => Promise.resolve(multiThread))
    })
    useAppStore.setState({
      settings: baseSettings,
      threads: [multiThread as unknown as ThreadSummary]
    })
    await act(async () => {
      root!.render(React.createElement(TriageView))
    })
    await act(async () => {
      await Promise.resolve()
    })
    const triageShadow = getShadows(container).find((sr) => sr.querySelector('.eb-quote-toggle'))!
    await assertCollapsedAndToggleable(triageShadow)
  })

  it('keeps a single forwarded message expanded in ThreadReader even when an open reply draft exists', async () => {
    const forwarded = makeMessage('m-fwd', 0, {
      threadId: 'fwd-with-draft',
      bodyHtml: FORWARDED_SIGNATURE_HTML
    })
    const draft = makeMessage('m-draft', 1, {
      threadId: 'fwd-with-draft',
      isDraft: true,
      folderRole: 'drafts',
      folderName: 'Drafts',
      bodyHtml: SINGLE_REPLY_HTML
    })
    const thread = makeThreadDetail('fwd-with-draft', [forwarded, draft])

    useAppStore.setState({ selectedThreadId: thread.id, selectedThread: thread })
    await act(async () => {
      root!.render(React.createElement(ThreadReader))
    })

    const shadows = getShadows(container)
    const draftShadow = shadows.find((sr) => sr.querySelector('#reply-quoted-text'))!
    const fwdShadow = shadows.find((sr) => sr.querySelector('#fwd-text'))!
    expect(draftShadow).toBeDefined()
    expect(fwdShadow).toBeDefined()
    expect((draftShadow.querySelector('.eb-quote-content') as HTMLElement).hidden).toBe(true)
    expect((fwdShadow.querySelector('.eb-quote-content') as HTMLElement).hidden).toBe(false)
  })

  it('keeps quotes collapsed in Gmail, Classic Outlook, and Triage when a trashed message or draft is also rendered in the pane', async () => {
    const trashedEarlier = makeMessage('m-trash', 0, {
      threadId: 'inbox-plus-trash',
      folderRole: 'trash',
      folderName: 'Trash',
      bodyHtml: '<p>Trashed earlier note.</p>'
    })
    const activeFwd = makeMessage('m-active', 1, {
      threadId: 'inbox-plus-trash',
      bodyHtml: FORWARDED_SIGNATURE_HTML
    })
    const inboxPlusTrash = makeThreadDetail('inbox-plus-trash', [trashedEarlier, activeFwd])

    // 1. GmailShell renders both messages in the thread list -> quote stays collapsed
    useAppStore.setState({
      settings: { ...baseSettings, uiTheme: 'gmail' } as AppSettings,
      threads: [inboxPlusTrash as unknown as ThreadSummary],
      selectedThreadId: inboxPlusTrash.id,
      selectedThread: inboxPlusTrash
    })
    await act(async () => {
      root!.render(React.createElement(GmailShell))
    })
    const gmailFwdShadow = getShadows(container).find((sr) => sr.querySelector('#fwd-text'))!
    expect(gmailFwdShadow).toBeDefined()
    expect((gmailFwdShadow.querySelector('.eb-quote-content') as HTMLElement).hidden).toBe(true)

    // 2. OutlookClassicShell renders both rows -> quote stays collapsed
    await act(async () => {
      root!.unmount()
    })
    root = createRoot(container)
    useAppStore.setState({
      settings: { ...baseSettings, uiTheme: 'outlook-classic' } as AppSettings,
      threads: [inboxPlusTrash as unknown as ThreadSummary],
      selectedThreadId: inboxPlusTrash.id,
      selectedThread: inboxPlusTrash
    })
    await act(async () => {
      root!.render(React.createElement(OutlookClassicShell))
    })
    const outlookFwdShadow = getShadows(container).find((sr) => sr.querySelector('#fwd-text'))!
    expect(outlookFwdShadow).toBeDefined()
    expect((outlookFwdShadow.querySelector('.eb-quote-content') as HTMLElement).hidden).toBe(true)

    // 3. TriageView renders both messages in full -> quote stays collapsed (for both trashed and draft companions)
    const draftCompanion = makeMessage('m-draft-2', 1, {
      threadId: 'inbox-plus-draft',
      isDraft: true,
      folderRole: 'drafts',
      folderName: 'Drafts',
      bodyHtml: '<p>Draft reply text.</p>'
    })
    const inboxPlusDraft = makeThreadDetail('inbox-plus-draft', [
      makeMessage('m-fwd-2', 0, { threadId: 'inbox-plus-draft', bodyHtml: FORWARDED_SIGNATURE_HTML }),
      draftCompanion
    ])

    for (const thread of [inboxPlusTrash, inboxPlusDraft]) {
      await act(async () => {
        root!.unmount()
      })
      root = createRoot(container)
      installStubGlassmail({
        getThread: vi.fn(() => Promise.resolve(thread))
      })
      useAppStore.setState({
        settings: baseSettings,
        threads: [thread as unknown as ThreadSummary]
      })
      await act(async () => {
        root!.render(React.createElement(TriageView))
      })
      await act(async () => {
        await Promise.resolve()
      })
      const triageFwdShadow = getShadows(container).find((sr) => sr.querySelector('#fwd-text'))!
      expect(triageFwdShadow).toBeDefined()
      expect((triageFwdShadow.querySelector('.eb-quote-content') as HTMLElement).hidden).toBe(true)
    }
  })

  it('does not rebuild Shadow DOM or abruptly collapse an expanded quote when expandQuotesByDefault flips from true to false', async () => {
    await act(async () => {
      root!.render(
        React.createElement(EmailHtmlBody, {
          html: FORWARDED_SIGNATURE_HTML,
          expandQuotesByDefault: true
        })
      )
    })

    const [shadow] = getShadows(container)
    const initialContent = shadow.querySelector('.eb-quote-content') as HTMLElement
    const initialToggle = shadow.querySelector('.eb-quote-toggle') as HTMLButtonElement
    expect(initialContent.hidden).toBe(false)
    expect(initialToggle.getAttribute('aria-expanded')).toBe('true')

    // Simulate a second message arriving in the open thread while the reader is viewing this body
    await act(async () => {
      root!.render(
        React.createElement(EmailHtmlBody, {
          html: FORWARDED_SIGNATURE_HTML,
          expandQuotesByDefault: false
        })
      )
    })

    expect(shadow.querySelector('.eb-quote-content')).toBe(initialContent)
    expect(shadow.querySelector('.eb-quote-toggle')).toBe(initialToggle)
    expect(initialContent.hidden).toBe(false)
    expect(initialToggle.getAttribute('aria-expanded')).toBe('true')
  })
})
