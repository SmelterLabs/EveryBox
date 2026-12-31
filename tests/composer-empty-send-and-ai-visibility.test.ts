// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isAIUnconfigured as sharedIsAIUnconfigured } from '../packages/shared/src/ai-config'
import { isAIUnconfigured as mainIsAIUnconfigured } from '../src/main/ai/provider'
import { isAIUnconfigured as rendererIsAIUnconfigured } from '../src/renderer/src/components/AISetupCard'
import { Composer } from '../src/renderer/src/components/Composer'
import { ThreadReader } from '../src/renderer/src/components/ThreadReader'
import { ThreadList } from '../src/renderer/src/components/ThreadList'
import { TriageView } from '../src/renderer/src/components/TriageView'
import { GmailShell } from '../src/renderer/src/components/themes/GmailShell'
import { OutlookClassicShell } from '../src/renderer/src/components/themes/OutlookClassicShell'
import { isComposerBodyEmpty } from '../src/renderer/src/utils/composerHtml'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings, ThreadDetail, ThreadSummary } from '../src/shared/types'

vi.mock('../src/renderer/src/components/EmailHtmlBody', () => ({
  EmailHtmlBody: () => null
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ACCOUNT: Account = {
  id: 'acc-1',
  provider: 'gmail',
  name: 'Work',
  email: 'alex@example.com',
  color: '#3b82f6',
  icon: 'briefcase',
  signatureHtml: '<p>Best,<br>Alex</p>',
  signatureEnabled: true,
  isEnabled: true,
  calendarEnabled: true,
  syncStatus: 'idle'
}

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
    ai: {
      provider: 'unconfigured',
      localOpenAiUrl: '',
      localOpenAiModel: '',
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

function configuredSettings(uiTheme: AppSettings['uiTheme'] = 'everybox'): AppSettings {
  const base = makeSettings({ uiTheme })
  return {
    ...base,
    ai: {
      ...base.ai,
      provider: 'ollama',
      ollamaUrl: 'http://127.0.0.1:11434',
      ollamaModel: 'llama3.2'
    }
  }
}

function makeThread(id = 'thread-1', overrides: Partial<ThreadDetail> = {}): ThreadDetail {
  return {
    id,
    accountId: 'acc-1',
    accountName: 'Work',
    accountEmail: 'alex@example.com',
    accountColor: '#3b82f6',
    accountIcon: 'briefcase',
    subject: 'Project timeline',
    snippet: 'Can we confirm Tuesday?',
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
    messages: [
      {
        id: 'msg-1',
        threadId: id,
        accountId: 'acc-1',
        remoteId: 'rem-1',
        from: { name: 'Jordan Lee', email: 'jordan@example.com' },
        to: [{ name: 'Alex', email: 'alex@example.com' }],
        cc: [],
        bcc: [],
        subject: 'Project timeline',
        snippet: 'Can we confirm Tuesday?',
        bodyText: 'Can we confirm Tuesday at 2pm?',
        bodyHtml: '<p>Can we confirm Tuesday at 2pm?</p>',
        date: Date.now() - 60_000,
        isRead: true,
        isStarred: false,
        isSent: false,
        isDraft: false,
        hasAttachments: false,
        attachments: [],
        folderRole: 'inbox',
        folderName: 'Inbox',
        category: 'people',
        trackingBlockedCount: 0
      }
    ],
    ...overrides
  }
}

function makeThreadSummary(id = 'thread-1'): ThreadSummary {
  return {
    id,
    accountId: 'acc-1',
    accountColor: '#3b82f6',
    accountIcon: 'briefcase',
    accountEmail: 'alex@example.com',
    subject: 'Project timeline',
    snippet: 'Can we confirm Tuesday?',
    participants: [{ name: 'Jordan Lee', email: 'jordan@example.com' }],
    latestFrom: { name: 'Jordan Lee', email: 'jordan@example.com' },
    lastMessageAt: Date.now() - 60_000,
    messageCount: 1,
    isRead: false,
    isStarred: false,
    hasAttachments: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    category: 'people'
  }
}

let container: HTMLDivElement
let root: Root
const sendEmail = vi.fn().mockResolvedValue({ ok: true })
const saveDraft = vi.fn().mockResolvedValue({ ok: true })
const queueSendWithUndo = vi.fn()
const refreshAll = vi.fn().mockResolvedValue(undefined)
const showToast = vi.fn()
const openConfirm = vi.fn()

function installGlassmailMock(): void {
  ;(window as unknown as { glassmail: unknown }).glassmail = new Proxy(
    {
      sendEmail,
      saveDraft,
      getComposerAutosave: vi.fn().mockResolvedValue(null),
      saveComposerAutosave: vi.fn().mockResolvedValue(undefined),
      deleteComposerAutosave: vi.fn().mockResolvedValue(undefined),
      listCalendarEvents: vi.fn().mockResolvedValue([]),
      getThread: vi.fn().mockResolvedValue(makeThread()),
      onAIStream: () => () => {}
    },
    { get: (own: Record<string, unknown>, name: string) => own[name] ?? (() => Promise.resolve(undefined)) }
  )
}

function findButton(label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label
  )
}

function findButtonContaining(text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(text)
  )
}

async function clickButton(label: string): Promise<void> {
  const btn = findButton(label)
  expect(btn, `Expected button "${label}" to exist`).toBeDefined()
  await act(async () => {
    btn!.click()
  })
}

async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

beforeEach(() => {
  sendEmail.mockClear()
  saveDraft.mockClear()
  queueSendWithUndo.mockClear()
  refreshAll.mockClear()
  showToast.mockClear()
  openConfirm.mockClear()
  installGlassmailMock()
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0)
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  if (!window.ResizeObserver) {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      }
    )
  }
  useAppStore.setState({
    accounts: [ACCOUNT],
    activeAccountIds: [],
    activeView: 'mail',
    activeMailbox: 'inbox',
    activeCategory: 'all',
    activeFolderName: null,
    folders: [],
    threads: [makeThreadSummary()],
    selectedThreadId: 'thread-1',
    selectedThread: makeThread(),
    checkedThreadIds: [],
    preDrafts: [],
    threadAiMeta: {},
    voiceProfiles: [],
    snippets: [],
    settings: makeSettings(),
    settingsOpen: false,
    settingsInitialTab: 'accounts',
    confirmDialog: null,
    openConfirm,
    queueSendWithUndo,
    refreshAll,
    showToast
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  container.remove()
  useAppStore.getState().closeComposer()
  useAppStore.setState({ settingsOpen: false, confirmDialog: null })
  vi.unstubAllGlobals()
})

describe('shared isAIUnconfigured single check & empty-body detection', () => {
  it('uses one single isAIUnconfigured implementation across shared, main, and renderer', () => {
    expect(mainIsAIUnconfigured).toBe(sharedIsAIUnconfigured)
    expect(rendererIsAIUnconfigured).toBe(sharedIsAIUnconfigured)
    expect(sharedIsAIUnconfigured(undefined)).toBe(true)
    expect(sharedIsAIUnconfigured(makeSettings().ai)).toBe(true)
    expect(
      sharedIsAIUnconfigured({
        ...makeSettings().ai,
        provider: 'local-openai',
        localOpenAiUrl: '   ',
        localOpenAiModel: ''
      })
    ).toBe(true)
    expect(sharedIsAIUnconfigured(configuredSettings().ai)).toBe(false)
  })

  it('treats blank HTML, signature blocks, and quoted blocks alone as empty message text', () => {
    expect(isComposerBodyEmpty('', '')).toBe(true)
    expect(isComposerBodyEmpty('<p><br></p><div>&nbsp;</div>', '\u00a0 \n')).toBe(true)
    expect(isComposerBodyEmpty('<div data-everybox-signature="true"><p>Best, Alex</p></div>', '')).toBe(true)
    expect(isComposerBodyEmpty('<div data-everybox-quote="true"><p>On Mon, Jordan wrote:</p></div>', '')).toBe(true)
    expect(isComposerBodyEmpty('<blockquote type="cite">Previous email text</blockquote>', '')).toBe(true)
    expect(isComposerBodyEmpty('<p>Sounds good!</p><blockquote type="cite">Old</blockquote>', '')).toBe(false)
  })
})

describe('AI controls hidden when AI is not set up, preserved when AI is set up', () => {
  it('hides AI line and AI buttons in Composer when unconfigured and offers one unobtrusive Settings > AI Providers link', async () => {
    useAppStore.setState({ settings: makeSettings() })
    await act(async () => {
      root.render(React.createElement(Composer))
    })
    await act(async () => {
      useAppStore.getState().openComposer({
        mode: 'reply',
        accountId: 'acc-1',
        to: 'jordan@example.com',
        subject: 'Re: Project timeline',
        body: '',
        replyToThreadId: 'thread-1',
        quotedMessage: {
          fromName: 'Jordan Lee',
          fromEmail: 'jordan@example.com',
          date: Date.now() - 60_000,
          bodyHtml: '<p>Can we confirm Tuesday?</p>'
        }
      })
    })

    expect(container.querySelector('[aria-label="AI drafting instruction"]')).toBeNull()
    expect(container.textContent).not.toContain('Draft in your voice')
    expect(findButton('Auto-draft')).toBeUndefined()
    expect(findButton('Draft')).toBeUndefined()
    expect(findButton('Draft reply')).toBeUndefined()
    expect(findButton('Sounds good')).toBeUndefined()
    expect(findButton('Ask details')).toBeUndefined()

    const setupLink = container.querySelector<HTMLButtonElement>('[data-testid="composer-ai-settings-link"]')
    expect(setupLink).not.toBeNull()
    await act(async () => {
      setupLink!.click()
    })
    expect(useAppStore.getState().settingsOpen).toBe(true)
    expect(useAppStore.getState().settingsInitialTab).toBe('ai')
  })

  it('shows the AI line and its buttons in Composer when AI is configured', async () => {
    useAppStore.setState({ settings: configuredSettings() })
    await act(async () => {
      root.render(React.createElement(Composer))
    })
    await act(async () => {
      useAppStore.getState().openComposer({
        mode: 'reply',
        accountId: 'acc-1',
        to: 'jordan@example.com',
        subject: 'Re: Project timeline',
        body: '',
        replyToThreadId: 'thread-1'
      })
    })

    const instruction = container.querySelector<HTMLInputElement>('[aria-label="AI drafting instruction"]')!
    expect(findButton('Auto-draft')).toBeDefined()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(instruction, 'Say yes')
      instruction.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(findButton('Draft')).toBeDefined()
    expect(findButton('Draft reply')).toBeDefined()
    expect(findButton('Sounds good')).toBeDefined()
    expect(findButton('Ask details')).toBeDefined()
    expect(container.querySelector('[data-testid="composer-ai-settings-link"]')).toBeNull()
  })

  it('hides Summarize and Draft Reply buttons in EveryBox, Gmail, Outlook Classic, ThreadList, and Triage when unconfigured, and shows them when configured', async () => {
    // 1. EveryBox ThreadReader
    useAppStore.setState({ settings: makeSettings({ uiTheme: 'everybox' }) })
    await act(async () => {
      root.render(React.createElement(ThreadReader))
    })
    expect(findButtonContaining('Summarize')).toBeUndefined()
    expect(findButtonContaining('Draft Reply')).toBeUndefined()

    await act(async () => {
      useAppStore.setState({ settings: configuredSettings('everybox') })
    })
    expect(findButtonContaining('Summarize')).toBeDefined()
    expect(findButtonContaining('Draft Reply with AI')).toBeDefined()

    // 2. GmailShell
    useAppStore.setState({ settings: makeSettings({ uiTheme: 'gmail' }) })
    await act(async () => {
      root.render(React.createElement(GmailShell))
    })
    expect(findButtonContaining('Summarize')).toBeUndefined()
    expect(findButtonContaining('AI Draft')).toBeUndefined()

    await act(async () => {
      useAppStore.setState({ settings: configuredSettings('gmail') })
    })
    expect(findButtonContaining('Summarize')).toBeDefined()
    expect(findButtonContaining('AI Draft')).toBeDefined()

    // 3. OutlookClassicShell
    useAppStore.setState({ settings: makeSettings({ uiTheme: 'outlook-classic' }) })
    await act(async () => {
      root.render(React.createElement(OutlookClassicShell))
    })
    expect(findButtonContaining('AI Summary')).toBeUndefined()
    expect(findButtonContaining('AI Draft')).toBeUndefined()

    await act(async () => {
      useAppStore.setState({ settings: configuredSettings('outlook-classic') })
    })
    expect(findButtonContaining('AI Summary')).toBeDefined()
    expect(findButtonContaining('AI Draft')).toBeDefined()

    // 4. ThreadList hover AI draft button
    useAppStore.setState({ settings: makeSettings({ uiTheme: 'everybox' }) })
    await act(async () => {
      root.render(React.createElement(ThreadList))
    })
    expect(container.querySelector('[aria-label="Draft reply with AI"]')).toBeNull()

    await act(async () => {
      useAppStore.setState({ settings: configuredSettings('everybox') })
    })
    expect(container.querySelector('[aria-label="Draft reply with AI"]')).not.toBeNull()

    // 5. TriageView Draft reply button
    useAppStore.setState({ settings: makeSettings({ uiTheme: 'everybox' }) })
    await act(async () => {
      root.render(React.createElement(TriageView))
    })
    expect(findButtonContaining('Draft reply')).toBeUndefined()

    await act(async () => {
      useAppStore.setState({ settings: configuredSettings('everybox') })
    })
    expect(findButtonContaining('Draft reply')).toBeDefined()
  })
})

describe('Never lose text typed in the AI line or send an empty message by accident', () => {
  async function openComposerForTest(
    overrides: Partial<Parameters<ReturnType<typeof useAppStore.getState>['openComposer']>[0]> = {},
    appSettings: AppSettings = configuredSettings()
  ): Promise<void> {
    useAppStore.setState({ settings: appSettings })
    await act(async () => {
      root.render(React.createElement(Composer))
    })
    await act(async () => {
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: 'acc-1',
        to: 'jordan@example.com',
        subject: 'Quick note',
        body: '',
        ...overrides
      })
    })
  }

  it('asks whether to move text typed in the AI line when Send is clicked with an empty message', async () => {
    await openComposerForTest()
    const aiInput = container.querySelector<HTMLInputElement>('[aria-label="AI drafting instruction"]')!
    await setInputValue(aiInput, 'See you at 3pm tomorrow!')

    // 1. Click Send -> asks the AI-line question, does NOT send
    await clickButton('Send')
    expect(queueSendWithUndo).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Your message is empty. Did you mean to write this in the message?')
    expect(findButton('Move it into the message')).toBeDefined()
    expect(findButton('Send without text')).toBeDefined()
    expect(findButton('Cancel')).toBeDefined()

    // 2. Cancel keeps text in AI box and keeps composer open
    await clickButton('Cancel')
    expect(container.textContent).not.toContain('Your message is empty. Did you mean to write this in the message?')
    expect(aiInput.value).toBe('See you at 3pm tomorrow!')
    expect(queueSendWithUndo).not.toHaveBeenCalled()

    // 3. Move it into the message moves text into body editor, clears AI box, focuses editor, and does not send yet
    await clickButton('Send')
    await clickButton('Move it into the message')
    const editor = container.querySelector<HTMLDivElement>('[aria-label="Message body"]')!
    expect(editor.textContent).toContain('See you at 3pm tomorrow!')
    expect(aiInput.value).toBe('')
    expect(document.activeElement).toBe(editor)
    expect(queueSendWithUndo).not.toHaveBeenCalled()

    // 4. Clicking Send now sends immediately with the moved text
    await clickButton('Send')
    expect(queueSendWithUndo).toHaveBeenCalledTimes(1)
    expect(queueSendWithUndo.mock.calls[0][0].bodyText).toContain('See you at 3pm tomorrow!')
  })

  it('lets "Send without text" send once without asking a second confirmation (also via Ctrl+Enter and Schedule send)', async () => {
    // Immediate send via Ctrl+Enter keyboard shortcut
    await openComposerForTest()
    const aiInput = container.querySelector<HTMLInputElement>('[aria-label="AI drafting instruction"]')!
    await setInputValue(aiInput, 'Draft note')

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
    })
    expect(container.textContent).toContain('Your message is empty. Did you mean to write this in the message?')
    expect(queueSendWithUndo).not.toHaveBeenCalled()

    await clickButton('Send without text')
    expect(queueSendWithUndo).toHaveBeenCalledTimes(1)
    expect(container.textContent).not.toContain('Send this message without any text?')

    // Scheduled send
    await openComposerForTest()
    const aiInput2 = container.querySelector<HTMLInputElement>('[aria-label="AI drafting instruction"]')!
    await setInputValue(aiInput2, 'Schedule note')

    await clickButton('Schedule send')
    await clickButton('In 3 hours')
    expect(sendEmail).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Your message is empty. Did you mean to write this in the message?')

    await clickButton('Send without text')
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail.mock.calls[0][0].scheduleAt).toBeTypeOf('number')
  })

  it('asks "Send this message without any text?" once for empty messages, including signature-only and quoted-only replies, across button, shortcut, and schedule', async () => {
    // Reply with BOTH signature enabled AND quoted original message, across all 3 looks
    for (const uiTheme of ['everybox', 'outlook-classic', 'gmail'] as const) {
      queueSendWithUndo.mockClear()
      sendEmail.mockClear()

      await openComposerForTest(
        {
          mode: 'reply',
          replyToThreadId: 'thread-1',
          quotedMessage: {
            fromName: 'Jordan Lee',
            fromEmail: 'jordan@example.com',
            date: Date.now() - 60_000,
            bodyHtml: '<p>Original message text</p>'
          }
        },
        makeSettings({ uiTheme })
      )

      // Signature & quote previews are present, yet body counts as empty
      expect(container.querySelector('[data-testid="composer-signature-preview"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="composer-quoted-section"]')).not.toBeNull()

      // Send button asks once
      await clickButton('Send')
      expect(queueSendWithUndo).not.toHaveBeenCalled()
      expect(container.textContent).toContain('Send this message without any text?')

      // Escape dismisses ONLY the confirm dialog, not the composer
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      expect(container.textContent).not.toContain('Send this message without any text?')
      expect(useAppStore.getState().composer.open).toBe(true)

      // Ctrl+Enter asks once, then confirming sends once
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
      })
      expect(container.textContent).toContain('Send this message without any text?')
      await clickButton('Send without text')
      expect(queueSendWithUndo).toHaveBeenCalledTimes(1)

      // Scheduled send asks once, then confirming schedules once
      await openComposerForTest(
        {
          mode: 'reply',
          replyToThreadId: 'thread-1',
          quotedMessage: {
            fromName: 'Jordan Lee',
            fromEmail: 'jordan@example.com',
            date: Date.now() - 60_000,
            bodyHtml: '<p>Original message text</p>'
          }
        },
        makeSettings({ uiTheme })
      )
      await clickButton('Schedule send')
      await clickButton('In 3 hours')
      expect(sendEmail).not.toHaveBeenCalled()
      expect(container.textContent).toContain('Send this message without any text?')
      await clickButton('Schedule without text')
      expect(sendEmail).toHaveBeenCalledTimes(1)
      expect(sendEmail.mock.calls[0][0].scheduleAt).toBeTypeOf('number')
    }
  })

  it('sends forwards and messages with attachments without asking', async () => {
    // 1. Forward with empty body
    await openComposerForTest(
      {
        mode: 'forward',
        subject: 'Fwd: Project timeline',
        quotedMessage: {
          fromName: 'Jordan Lee',
          fromEmail: 'jordan@example.com',
          to: 'alex@example.com',
          subject: 'Project timeline',
          date: Date.now() - 60_000,
          bodyHtml: '<p>Forwarded content</p>',
          bodyText: 'Forwarded content',
          isForward: true
        }
      },
      makeSettings()
    )
    await clickButton('Send')
    expect(container.textContent).not.toContain('Send this message without any text?')
    expect(queueSendWithUndo).toHaveBeenCalledTimes(1)

    // 2. Message with attachment and empty body (immediate + scheduled)
    queueSendWithUndo.mockClear()
    await openComposerForTest(
      {
        mode: 'new',
        attachments: [
          {
            id: 'att-1',
            filename: 'report.pdf',
            mimeType: 'application/pdf',
            size: 4096,
            localPath: 'report.pdf'
          }
        ]
      },
      makeSettings()
    )
    await clickButton('Send')
    expect(container.textContent).not.toContain('Send this message without any text?')
    expect(queueSendWithUndo).toHaveBeenCalledTimes(1)

    await openComposerForTest(
      {
        mode: 'new',
        attachments: [
          {
            id: 'att-2',
            filename: 'photo.png',
            mimeType: 'image/png',
            size: 2048,
            localPath: 'photo.png'
          }
        ]
      },
      makeSettings()
    )
    await clickButton('Schedule send')
    await clickButton('In 3 hours')
    expect(container.textContent).not.toContain('Send this message without any text?')
    expect(sendEmail).toHaveBeenCalledTimes(1)
  })

  it('asks before directly sending an empty saved draft from ThreadReader', async () => {
    const emptyDraftThread = makeThread('draft-thread-1', {
      folderRole: 'drafts',
      folderName: 'Drafts',
      messages: [
        {
          id: 'draft-msg-1',
          threadId: 'draft-thread-1',
          accountId: 'acc-1',
          remoteId: 'rem-draft-1',
          from: { name: 'Alex', email: 'alex@example.com' },
          to: [{ name: 'Jordan', email: 'jordan@example.com' }],
          cc: [],
          bcc: [],
          subject: 'Blank draft',
          snippet: '',
          bodyText: '',
          bodyHtml: '<div data-everybox-signature="true"><p>Best, Alex</p></div>',
          date: Date.now() - 10_000,
          isRead: true,
          isStarred: false,
          isSent: false,
          isDraft: true,
          hasAttachments: false,
          attachments: [],
          folderRole: 'drafts',
          folderName: 'Drafts',
          category: 'people',
          trackingBlockedCount: 0
        }
      ]
    })
    useAppStore.setState({
      settings: makeSettings(),
      selectedThreadId: emptyDraftThread.id,
      selectedThread: emptyDraftThread
    })

    await act(async () => {
      root.render(React.createElement(ThreadReader))
    })

    const sendDraftBtn = findButtonContaining('Send')
    expect(sendDraftBtn).toBeDefined()
    await act(async () => {
      sendDraftBtn!.click()
    })

    expect(queueSendWithUndo).not.toHaveBeenCalled()
    expect(openConfirm).toHaveBeenCalledTimes(1)
    expect(openConfirm.mock.calls[0][0].title).toBe('Send this message without any text?')
  })
})
