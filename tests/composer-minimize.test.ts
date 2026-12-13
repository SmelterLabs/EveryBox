// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../src/renderer/src/components/Composer'
import { isSameComposerDraft, useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings, ComposerAttachment } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const TEST_ACCOUNT: Account = {
  id: 'acc-1',
  name: 'Work Mail',
  email: 'alex@example.com',
  provider: 'gmail',
  color: '#3b82f6',
  icon: 'mail',
  enabled: true,
  lastSyncedAt: null
}

const TEST_ATTACHMENT: ComposerAttachment = {
  id: 'att-1',
  filename: 'report.pdf',
  mimeType: 'application/pdf',
  size: 20480,
  localPath: '/tmp/report.pdf'
}

function makeSettings(uiTheme: AppSettings['uiTheme'] = 'everybox'): AppSettings {
  return {
    theme: 'dark',
    uiTheme,
    density: 'comfortable',
    aiProvider: 'none',
    ollamaUrl: '',
    ollamaModel: '',
    localOpenAiUrl: '',
    localOpenAiModel: '',
    anthropicModel: '',
    geminiModel: '',
    openaiModel: '',
    decisionProvider: 'auto',
    decisionModel: '',
    undoSendSeconds: 5,
    autoTriageEnabled: false,
    privacy: {
      blockRemoteImages: true,
      stripTrackingPixels: true,
      trustedImageSenders: []
    },
    autopilot: {
      autoPreDraftPeople: false,
      preDraftDisabledAccountIds: [],
      preDraftAlwaysSenders: [],
      preDraftExcludedSenders: [],
      waitingDismissedThreadIds: [],
      autoClean2FAHours: null
    }
  }
}

function installMockGlassmail() {
  const saveDraft = vi.fn().mockResolvedValue({ ok: true })
  const refreshMocks = {
    saveDraft,
    searchContacts: vi.fn().mockResolvedValue([]),
    listAccounts: vi.fn().mockResolvedValue([TEST_ACCOUNT]),
    listWorkspaces: vi.fn().mockResolvedValue([]),
    listFolders: vi.fn().mockResolvedValue([]),
    getMailboxCounts: vi.fn().mockResolvedValue({}),
    listSnippets: vi.fn().mockResolvedValue([]),
    listReminders: vi.fn().mockResolvedValue([]),
    listPreDrafts: vi.fn().mockResolvedValue([]),
    listAutopilotRules: vi.fn().mockResolvedValue([]),
    listAutopilotLogs: vi.fn().mockResolvedValue([]),
    listHabitSuggestions: vi.fn().mockResolvedValue([]),
    listSenderProfiles: vi.fn().mockResolvedValue([]),
    listVoiceProfiles: vi.fn().mockResolvedValue([]),
    listThreads: vi.fn().mockResolvedValue([]),
    listCalendarEvents: vi.fn().mockResolvedValue([]),
    loadThreadAiMetaBatch: vi.fn().mockResolvedValue({})
  }
  ;(window as unknown as { glassmail: typeof refreshMocks }).glassmail = refreshMocks
  return refreshMocks
}

describe('Composer minimize and restore', () => {
  let container: HTMLDivElement
  let root: Root
  let glassmail: ReturnType<typeof installMockGlassmail>

  beforeEach(() => {
    localStorage.clear()
    glassmail = installMockGlassmail()
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    useAppStore.setState({
      accounts: [TEST_ACCOUNT],
      settings: makeSettings('everybox'),
      snippets: [],
      toast: null,
      composer: {
        open: false,
        minimized: false,
        sessionId: 0,
        mode: 'new',
        accountId: TEST_ACCOUNT.id,
        to: '',
        cc: '',
        bcc: '',
        subject: '',
        body: ''
      }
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
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('minimizes into a non-blocking bottom-right bar and restores subject, recipients, body, and attachments', async () => {
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: TEST_ACCOUNT.id,
        to: 'alice@example.com',
        subject: 'Quarterly plan',
        body: 'Initial draft',
        attachments: [TEST_ATTACHMENT]
      })
    })

    // Edit subject, add another recipient chip, and update rich-text body
    const subjectInput = container.querySelector('input[aria-label="Subject"]') as HTMLInputElement
    expect(subjectInput.value).toBe('Quarterly plan')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(subjectInput, 'Quarterly plan v2')
      subjectInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const toInput = container.querySelector('input[aria-label="To recipients"]') as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(toInput, 'bob@example.com,')
      toInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const editor = container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement
    await act(async () => {
      editor.innerHTML = '<p>Updated <strong>rich</strong> body</p>'
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })

    // Minimize the composer
    const minimizeBtn = container.querySelector('button[aria-label="Minimize composer"]') as HTMLButtonElement
    expect(minimizeBtn).not.toBeNull()
    await act(async () => {
      minimizeBtn.click()
    })

    // Backdrop is hidden (non-blocking) and minimized dock bar is rendered
    const backdrop = container.querySelector('[data-testid="composer-backdrop"]') as HTMLDivElement
    expect(backdrop.className).toContain('hidden')
    expect(backdrop.getAttribute('aria-hidden')).toBe('true')

    const dockBar = container.querySelector('[data-testid="composer-minimized-bar"]') as HTMLDivElement
    expect(dockBar).not.toBeNull()
    expect(dockBar.textContent).toContain('Quarterly plan v2')
    expect(dockBar.textContent).toContain('To: alice@example.com +1')
    expect(dockBar.textContent).toContain('1 attachment')
    expect(dockBar.className).toContain('bottom-4')

    // Pressing Escape while minimized must NOT close or save the minimized draft
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(useAppStore.getState().composer.open).toBe(true)
    expect(useAppStore.getState().composer.minimized).toBe(true)
    expect(glassmail.saveDraft).not.toHaveBeenCalled()

    // Restore by clicking the restore button on the minimized bar
    const restoreBtn = container.querySelector('button[aria-label="Restore draft"]') as HTMLButtonElement
    await act(async () => {
      restoreBtn.click()
    })

    expect(useAppStore.getState().composer.minimized).toBe(false)
    expect(container.querySelector('[data-testid="composer-minimized-bar"]')).toBeNull()
    expect(backdrop.className).not.toContain('hidden')

    // Verify every field survived minimize/restore losslessly
    const restoredSubject = container.querySelector('input[aria-label="Subject"]') as HTMLInputElement
    const restoredEditor = container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement
    expect(restoredSubject.value).toBe('Quarterly plan v2')
    expect(restoredEditor.innerHTML).toContain('Updated <strong>rich</strong> body')
    expect(container.textContent).toContain('alice@example.com')
    expect(container.textContent).toContain('bob@example.com')
    expect(container.textContent).toContain('report.pdf')
  })

  it('restores an already-minimized New message when New message is triggered again', async () => {
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({ mode: 'new', accountId: TEST_ACCOUNT.id })
    })

    const subjectInput = container.querySelector('input[aria-label="Subject"]') as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(subjectInput, 'Keep this draft')
      subjectInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    await act(async () => {
      useAppStore.getState().minimizeComposer()
    })
    expect(useAppStore.getState().composer.minimized).toBe(true)

    await act(async () => {
      useAppStore.getState().openComposer({ mode: 'new' })
    })

    expect(useAppStore.getState().composer.minimized).toBe(false)
    expect(glassmail.saveDraft).not.toHaveBeenCalled()
    expect((container.querySelector('input[aria-label="Subject"]') as HTMLInputElement).value).toBe('Keep this draft')
  })

  it('saves a dirty minimized draft before switching to a different reply/draft', async () => {
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: TEST_ACCOUNT.id,
        to: 'alice@example.com',
        subject: 'Unsent memo',
        body: 'Important notes'
      })
    })

    await act(async () => {
      useAppStore.getState().minimizeComposer()
    })

    await act(async () => {
      useAppStore.getState().openComposer({
        mode: 'reply',
        accountId: TEST_ACCOUNT.id,
        replyToThreadId: 'thread-99',
        to: 'carol@example.com',
        subject: 'Re: Status update'
      })
    })

    expect(glassmail.saveDraft).toHaveBeenCalledTimes(1)
    expect(glassmail.saveDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: TEST_ACCOUNT.id,
        to: ['alice@example.com'],
        subject: 'Unsent memo'
      })
    )
    expect(useAppStore.getState().toast?.message).toBe('Minimized draft saved to Drafts')
    expect(useAppStore.getState().composer.minimized).toBe(false)
    expect((container.querySelector('input[aria-label="Subject"]') as HTMLInputElement).value).toBe('Re: Status update')
    expect(container.textContent).toContain('carol@example.com')
  })

  it('closes and saves a dirty draft when clicking Close on the minimized bar', async () => {
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: TEST_ACCOUNT.id,
        subject: 'Quick note',
        body: 'Body text'
      })
      useAppStore.getState().minimizeComposer()
    })

    const closeBtn = container.querySelector('button[aria-label="Close minimized draft"]') as HTMLButtonElement
    await act(async () => {
      closeBtn.click()
    })

    expect(useAppStore.getState().composer.open).toBe(false)
    expect(useAppStore.getState().composer.minimized).toBe(false)
    expect(glassmail.saveDraft).toHaveBeenCalledTimes(1)
  })

  it('offsets the minimized bar above the bottom status bar in Outlook Classic theme', async () => {
    await act(async () => {
      useAppStore.setState({ settings: makeSettings('outlook-classic') })
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({ mode: 'new', accountId: TEST_ACCOUNT.id })
      useAppStore.getState().minimizeComposer()
    })

    const dockBar = container.querySelector('[data-testid="composer-minimized-bar"]') as HTMLDivElement
    expect(dockBar.className).toContain('bottom-9')
  })
})

describe('isSameComposerDraft', () => {
  const base = {
    open: true,
    minimized: true,
    mode: 'new' as const,
    accountId: 'acc-1',
    to: '',
    cc: '',
    bcc: '',
    subject: '',
    body: ''
  }

  it('matches plain new-message requests for the same account', () => {
    expect(isSameComposerDraft(base, { mode: 'new' })).toBe(true)
    expect(isSameComposerDraft(base, { mode: 'new', accountId: 'acc-1' })).toBe(true)
    expect(isSameComposerDraft(base, { mode: 'new', accountId: 'acc-2' })).toBe(false)
    expect(isSameComposerDraft(base, { mode: 'new', to: 'someone@example.com' })).toBe(false)
  })

  it('matches replies by replyToThreadId and mode', () => {
    const reply = { ...base, mode: 'reply' as const, replyToThreadId: 't-1' }
    expect(isSameComposerDraft(reply, { mode: 'reply', replyToThreadId: 't-1' })).toBe(true)
    expect(isSameComposerDraft(reply, { mode: 'replyAll', replyToThreadId: 't-1' })).toBe(false)
    expect(isSameComposerDraft(reply, { mode: 'reply', replyToThreadId: 't-2' })).toBe(false)
  })

  it('matches saved drafts by draftThreadId or draftRemoteId', () => {
    const draft = { ...base, draftThreadId: 'draft-1' }
    expect(isSameComposerDraft(draft, { mode: 'new', draftThreadId: 'draft-1' })).toBe(true)
    expect(isSameComposerDraft(draft, { mode: 'new', draftThreadId: 'draft-2' })).toBe(false)
  })
})
