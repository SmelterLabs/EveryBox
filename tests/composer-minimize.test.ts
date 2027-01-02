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

const SECOND_ACCOUNT: Account = {
  id: 'acc-2',
  name: 'Personal Mail',
  email: 'alex.personal@example.com',
  provider: 'gmail',
  color: '#10b981',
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
    listAccounts: vi.fn().mockResolvedValue([TEST_ACCOUNT, SECOND_ACCOUNT]),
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
    loadThreadAiMetaBatch: vi.fn().mockResolvedValue({}),
    getComposerAutosave: vi.fn().mockResolvedValue(null),
    saveComposerAutosave: vi.fn().mockResolvedValue({ ok: true }),
    deleteComposerAutosave: vi.fn().mockResolvedValue({ ok: true })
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
      accounts: [TEST_ACCOUNT, SECOND_ACCOUNT],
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

  describe('closing a letter', () => {
    type Saved = { draftKey: string; subject: string; updatedAt: number }
    let saved: Map<string, Saved>
    const subject = () => container.querySelector('input[aria-label="Subject"]') as HTMLInputElement
    const open = () => act(async () => useAppStore.getState().openComposer({ mode: 'new', accountId: TEST_ACCOUNT.id }))
    const type = (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(subject(), value)
        subject().dispatchEvent(new Event('input', { bubbles: true }))
      })
    const escape = () =>
      act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })

    beforeEach(async () => {
      saved = new Map()
      let clock = 1
      glassmail.saveComposerAutosave.mockImplementation(async (input: Saved) => {
        saved.set(input.draftKey, { ...input, updatedAt: clock++ })
        return { ok: true, updatedAt: clock - 1 }
      })
      glassmail.deleteComposerAutosave.mockImplementation(async (key: string) => {
        saved.delete(key)
        return { ok: true }
      })
      glassmail.getComposerAutosave.mockImplementation(async (key: string) => saved.get(key) ?? null)
      await act(async () => root.render(React.createElement(Composer)))
      await open()
      await type('Tile samples')
    })

    it('leaves it in Drafts only, so the next new message starts empty', async () => {
      await escape()
      expect(useAppStore.getState().composer.open).toBe(false)
      expect(saved.size).toBe(0)
      await open()
      expect(subject().value).toBe('')
      await escape()
      expect(glassmail.saveDraft).toHaveBeenCalledTimes(1)
    })

    it('keeps it out of a new message begun while it is still being saved, and that message’s text in', async () => {
      let finish = (_: { ok: boolean }): void => undefined
      glassmail.saveDraft.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
      await escape()
      await open()
      expect(subject().value).toBe('')
      await type('Second letter')
      await vi.waitFor(() => expect(saved.get('new')?.subject).toBe('Second letter'))
      await act(async () => finish({ ok: true }))
      expect(saved.get('new')?.subject).toBe('Second letter')
      expect(subject().value).toBe('Second letter')
    })

    it.each([
      ['is refused', () => Promise.resolve({ ok: false, error: 'Disk full' })],
      ['breaks', () => Promise.reject(new Error('Disk full'))]
    ])('opens it again with the reason when saving %s', async (_label, save) => {
      glassmail.saveDraft.mockImplementationOnce(save)
      await escape()
      await vi.waitFor(() => expect(useAppStore.getState().composer).toMatchObject({ open: true, subject: 'Tile samples' }))
      expect(useAppStore.getState().toast?.message).toContain('Disk full')
    })

    it('undoes into the same draft, not a second one', async () => {
      glassmail.saveDraft.mockResolvedValueOnce({ ok: true, draftThreadId: 'acc-1|d1', draftRemoteId: 'd1' })
      await escape()
      await act(async () => useAppStore.getState().toast!.undo!())
      expect(useAppStore.getState().composer).toMatchObject({ open: true, draftThreadId: 'acc-1|d1', draftRemoteId: 'd1' })
    })

    it('discards a reply reopened with Undo without touching the conversation', async () => {
      await act(async () => useAppStore.getState().closeComposer())
      await act(async () =>
        useAppStore.getState().openComposer({ mode: 'reply', accountId: TEST_ACCOUNT.id, to: 'dana@example.com', subject: 'Re: Tiles', replyToThreadId: 'acc-1|conversation' })
      )
      await act(async () => {
        const editor = container.querySelector('[contenteditable="true"]') as HTMLElement
        editor.innerHTML = '<p>Friday works</p>'
        editor.dispatchEvent(new Event('input', { bubbles: true }))
      })
      glassmail.saveDraft.mockResolvedValueOnce({ ok: true, draftThreadId: 'acc-1|conversation', draftRemoteId: 'd1' })
      const discardDraft = vi.fn(async () => ({ ok: true }))
      const deleteThreadsPermanently = vi.fn(async () => ({ ok: true }))
      Object.assign(glassmail, { discardDraft, deleteThreadsPermanently })
      await escape()
      await act(async () => useAppStore.getState().toast!.undo!())
      expect(useAppStore.getState().composer).toMatchObject({ open: true, draftRemoteId: 'd1', draftThreadId: undefined })
      const discard = Array.from(container.querySelectorAll('button')).find((b) => /discard/i.test(b.title || b.getAttribute('aria-label') || ''))!
      await act(async () => discard.click())
      expect(discardDraft).toHaveBeenCalledWith(TEST_ACCOUNT.id, 'd1')
      expect(deleteThreadsPermanently).not.toHaveBeenCalled()
    })

    it('names a file the draft was saved without', async () => {
      glassmail.saveDraft.mockResolvedValueOnce({ ok: true, missingFiles: ['report.pdf'] })
      await escape()
      await vi.waitFor(() => expect(useAppStore.getState().toast?.message).toContain('without report.pdf'))
    })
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

  it('switches cleanly from a minimized new message to a new message for another account without re-opening the old autosave', async () => {
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: TEST_ACCOUNT.id,
        to: 'alice@example.com',
        subject: 'Old work draft',
        body: 'Work body content'
      })
    })

    // Simulate an existing 'new' autosave written before minimizing
    localStorage.setItem(
      'everybox:composerDraft:new',
      JSON.stringify({
        accountId: TEST_ACCOUNT.id,
        toChips: ['alice@example.com'],
        ccChips: [],
        bccChips: [],
        subject: 'Old work draft',
        bodyHtml: '<p>Work body content</p>',
        bodyText: 'Work body content',
        savedAt: Date.now()
      })
    )

    await act(async () => {
      useAppStore.getState().minimizeComposer()
    })

    // Choose "New email from Personal Mail" (different account, same 'new' autosave key)
    await act(async () => {
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: SECOND_ACCOUNT.id
      })
    })

    expect(glassmail.saveDraft).toHaveBeenCalledTimes(1)
    expect(glassmail.saveDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: TEST_ACCOUNT.id,
        subject: 'Old work draft'
      })
    )
    expect(localStorage.getItem('everybox:composerDraft:new')).toBeNull()
    expect(useAppStore.getState().composer.minimized).toBe(false)
    expect((container.querySelector('input[aria-label="Subject"]') as HTMLInputElement).value).toBe('')
    expect((container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement).textContent).toBe('')
    expect(container.textContent).toContain('Personal Mail')
    expect(container.textContent).not.toContain('alice@example.com')
  })

  it('switches cleanly from a minimized new message to a mailto-prefilled new message without restoring the old draft', async () => {
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: TEST_ACCOUNT.id,
        to: 'alice@example.com',
        subject: 'Old subject',
        body: 'Old body'
      })
    })

    await act(async () => {
      useAppStore.getState().minimizeComposer()
    })

    await act(async () => {
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: TEST_ACCOUNT.id,
        to: 'dana@example.com'
      })
    })

    expect(glassmail.saveDraft).toHaveBeenCalledTimes(1)
    expect((container.querySelector('input[aria-label="Subject"]') as HTMLInputElement).value).toBe('')
    expect((container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement).textContent).toBe('')
    expect(container.textContent).toContain('dana@example.com')
    expect(container.textContent).not.toContain('alice@example.com')
  })

  it('restores a cancelled/failed reply on the same thread instead of dropping it behind a minimized reply', async () => {
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'reply',
        accountId: TEST_ACCOUNT.id,
        replyToThreadId: 'thread-1',
        to: 'alice@example.com',
        subject: 'Re: Thread 1',
        body: 'Second minimized reply'
      })
      useAppStore.getState().minimizeComposer()
    })

    // Simulate Undo Send restoring the first cancelled reply on the same thread
    await act(async () => {
      useAppStore.getState().openComposer({
        mode: 'reply',
        accountId: TEST_ACCOUNT.id,
        replyToThreadId: 'thread-1',
        to: 'alice@example.com',
        subject: 'Re: Thread 1',
        body: 'Cancelled reply to restore',
        bodyHtml: '<p>Cancelled reply to restore</p>'
      })
    })

    expect(glassmail.saveDraft).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().composer.minimized).toBe(false)
    const editor = container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement
    expect(editor.textContent).toContain('Cancelled reply to restore')
  })

  it('still restores an unrelated thread autosave when switching away from a minimized draft', async () => {
    glassmail.getComposerAutosave.mockImplementation(async (key: string) =>
      key === 'reply:thread-x'
        ? {
            draftKey: 'reply:thread-x',
            accountId: TEST_ACCOUNT.id,
            to: ['eve@example.com'],
            cc: [],
            bcc: [],
            subject: 'Re: Thread X',
            bodyHtml: '<p>Saved reply for thread X</p>',
            bodyText: 'Saved reply for thread X',
            attachments: [],
            updatedAt: Date.now()
          }
        : null
    )

    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: TEST_ACCOUNT.id,
        subject: 'Other minimized draft',
        body: 'Other body'
      })
      useAppStore.getState().minimizeComposer()
    })

    await act(async () => {
      useAppStore.getState().openComposer({
        mode: 'reply',
        accountId: TEST_ACCOUNT.id,
        replyToThreadId: 'thread-x',
        to: 'eve@example.com',
        subject: 'Re: Thread X'
      })
    })

    const editor = container.querySelector('[role="textbox"][aria-label="Message body"]') as HTMLDivElement
    expect(editor.textContent).toContain('Saved reply for thread X')
  })

  it('does not re-save or duplicate an existing draft when opened and closed without edits', async () => {
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: TEST_ACCOUNT.id,
        to: 'support@example.com',
        subject: 'Re: [#1234] Privacy question',
        body: 'Existing draft body',
        bodyHtml: '<p>Existing draft body</p>',
        draftThreadId: 'acc-1|draft-thread-1',
        draftRemoteId: '2221'
      })
    })

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })

    expect(useAppStore.getState().composer.open).toBe(false)
    expect(glassmail.saveDraft).not.toHaveBeenCalled()
    expect(useAppStore.getState().toast).toBeNull()
  })

  it('does not re-save an unmodified minimized existing draft when switching to another composer', async () => {
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: TEST_ACCOUNT.id,
        to: 'support@example.com',
        subject: 'Existing draft',
        body: 'Unchanged body',
        bodyHtml: '<p>Unchanged body</p>',
        draftThreadId: 'acc-1|draft-thread-1',
        draftRemoteId: '2221'
      })
      useAppStore.getState().minimizeComposer()
    })

    await act(async () => {
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: TEST_ACCOUNT.id,
        to: 'other@example.com',
        subject: 'Another draft',
        body: 'Other body',
        bodyHtml: '<p>Other body</p>',
        draftThreadId: 'acc-1|draft-thread-2',
        draftRemoteId: '2222'
      })
    })

    expect(glassmail.saveDraft).not.toHaveBeenCalled()
  })

  it('updates an existing draft in place on close when the user edits it', async () => {
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: TEST_ACCOUNT.id,
        to: 'support@example.com',
        subject: 'Existing draft',
        body: 'Original body',
        bodyHtml: '<p>Original body</p>',
        draftThreadId: 'acc-1|draft-thread-1',
        draftRemoteId: '2221'
      })
    })

    const subjectInput = container.querySelector('input[aria-label="Subject"]') as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(subjectInput, 'Existing draft (edited)')
      subjectInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })

    expect(glassmail.saveDraft).toHaveBeenCalledTimes(1)
    expect(glassmail.saveDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        draftThreadId: 'acc-1|draft-thread-1',
        draftRemoteId: '2221',
        subject: 'Existing draft (edited)'
      })
    )
  })

  it('restores holds on Undo after discarding a saved draft and includes them when sent', async () => {
    const draftHolds = new Map<string, Array<{ id: string; slots: Array<{ eventId: string; startAt: number; endAt: number; status: 'held' }> }>>()
    const batch = {
      id: 'hold-saved-1',
      slots: [{ eventId: 'ev-1', startAt: Date.now() + 3600_000, endAt: Date.now() + 5400_000, status: 'held' as const }]
    }
    draftHolds.set('draft:acc-1|saved-draft-1', [batch])

    const listDraftSchedulingHolds = vi.fn(async (key: string) => draftHolds.get(key) ?? [])
    const rebindDraftSchedulingHolds = vi.fn(async (ids: string[], _acc: string, nextKey: string) => {
      for (const [k, list] of draftHolds.entries()) {
        const moved = list.filter((b) => ids.includes(b.id))
        if (moved.length > 0) {
          draftHolds.set(k, list.filter((b) => !ids.includes(b.id)))
          draftHolds.set(nextKey, [...(draftHolds.get(nextKey) ?? []), ...moved])
        }
      }
      return ids.length
    })
    const releaseSchedulingHolds = vi.fn(async () => ({ ok: true, releasedCount: 1, failedCount: 0 }))
    const deleteThreadsPermanently = vi.fn(async () => ({ ok: true }))
    const sendEmail = vi.fn(async () => ({ ok: true }))
    Object.assign(glassmail, {
      listDraftSchedulingHolds,
      rebindDraftSchedulingHolds,
      releaseSchedulingHolds,
      deleteThreadsPermanently,
      sendEmail
    })

    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: TEST_ACCOUNT.id,
        to: 'partner@example.com',
        subject: 'Times to meet',
        body: 'How about Tuesday?',
        bodyHtml: '<p>How about Tuesday?</p>',
        draftThreadId: 'acc-1|saved-draft-1',
        draftRemoteId: 'saved-1'
      })
    })
    await act(async () => {
      await Promise.resolve()
    })

    // Click Discard, then Undo
    const discardBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      /discard/i.test(b.title || b.getAttribute('aria-label') || '')
    )!
    await act(async () => {
      discardBtn.click()
    })
    expect(deleteThreadsPermanently).toHaveBeenCalledWith(['acc-1|saved-draft-1'], {
      preserveSchedulingHolds: true
    })
    expect(releaseSchedulingHolds).not.toHaveBeenCalled()

    await act(async () => {
      await useAppStore.getState().toast!.undo!()
    })
    await act(async () => {
      await Promise.resolve()
    })

    // openComposer preserved restoredHoldBatches and rebound them back to the restored 'new' autosave key
    expect(useAppStore.getState().composer.restoredHoldBatches).toEqual([{ id: 'hold-saved-1', count: 1 }])
    expect(rebindDraftSchedulingHolds).toHaveBeenCalledWith(
      ['hold-saved-1'],
      TEST_ACCOUNT.id,
      'new',
      'Times to meet',
      ['partner@example.com']
    )

    // Sending includes the restored schedulingHoldBatchIds
    const sendBtn = Array.from(container.querySelectorAll('button')).find((b) => /^Send$/i.test((b.textContent || '').trim()))!
    await act(async () => {
      sendBtn.click()
    })
    await act(async () => {
      await useAppStore.getState().flushPendingUndoSends()
    })
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        schedulingHoldBatchIds: ['hold-saved-1']
      })
    )
    expect(releaseSchedulingHolds).not.toHaveBeenCalled()
  })

  it('keeps holds isolated between two new messages opened inside the undo-send window', async () => {
    const draftHolds = new Map<string, Array<{ id: string; slots: Array<{ eventId: string; startAt: number; endAt: number; status: 'held' }> }>>()
    const batch1 = {
      id: 'hold-msg-1',
      slots: [{ eventId: 'ev-msg-1', startAt: Date.now() + 3600_000, endAt: Date.now() + 5400_000, status: 'held' as const }]
    }
    const listDraftSchedulingHolds = vi.fn(async (key: string) => draftHolds.get(key) ?? [])
    const rebindDraftSchedulingHolds = vi.fn(async (ids: string[], _acc: string, nextKey: string) => {
      for (const [k, list] of draftHolds.entries()) {
        const moved = list.filter((b) => ids.includes(b.id))
        if (moved.length > 0) {
          draftHolds.set(k, list.filter((b) => !ids.includes(b.id)))
          draftHolds.set(nextKey, [...(draftHolds.get(nextKey) ?? []), ...moved])
        }
      }
      return ids.length
    })
    const releaseSchedulingHolds = vi.fn(async () => ({ ok: true, releasedCount: 1, failedCount: 0 }))
    const sendEmail = vi.fn(async () => ({ ok: true }))
    Object.assign(glassmail, {
      listDraftSchedulingHolds,
      rebindDraftSchedulingHolds,
      releaseSchedulingHolds,
      sendEmail
    })

    // Open message #1 with a hold batch and send it (undoSendSeconds = 5 by default)
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: TEST_ACCOUNT.id,
        to: 'first@example.com',
        subject: 'First meeting',
        body: 'Offered Tuesday',
        bodyHtml: '<p>Offered Tuesday</p>',
        restoredHoldBatches: [{ id: 'hold-msg-1', count: 1 }]
      })
    })
    draftHolds.set('new', [batch1])
    await act(async () => {
      await Promise.resolve()
    })

    const sendBtn1 = Array.from(container.querySelectorAll('button')).find((b) => /^Send$/i.test((b.textContent || '').trim()))!
    await act(async () => {
      sendBtn1.click()
    })

    // Holds were moved out of 'new' to a unique pending-send key before the second composer opens
    expect(rebindDraftSchedulingHolds).toHaveBeenCalledWith(
      ['hold-msg-1'],
      TEST_ACCOUNT.id,
      expect.stringMatching(/^pending-send:/),
      'First meeting',
      ['first@example.com']
    )

    // Before the undo-send window expires, open a brand-new message #2 on the same account
    await act(async () => {
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: TEST_ACCOUNT.id
      })
    })
    await act(async () => {
      await Promise.resolve()
    })

    // Closing the empty second composer must NOT release message #1's holds
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(releaseSchedulingHolds).not.toHaveBeenCalled()

    // Flushing message #1 sends with its hold batch intact
    await act(async () => {
      await useAppStore.getState().flushPendingUndoSends()
    })
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: ['first@example.com'],
        schedulingHoldBatchIds: ['hold-msg-1']
      })
    )
  })

  it('recovers unsaved new-message holds across app restart regardless of session id and prevents later messages from adopting them', async () => {
    const draftHolds = new Map<string, Array<{ id: string; slots: Array<{ eventId: string; startAt: number; endAt: number; status: 'held' }> }>>()
    const batch = {
      id: 'hold-crash-recover',
      slots: [{ eventId: 'ev-crash-1', startAt: Date.now() + 3600_000, endAt: Date.now() + 5400_000, status: 'held' as const }]
    }
    draftHolds.set('new', [batch])

    let storedAutosave: {
      draftKey: string
      accountId: string
      to: string[]
      cc: string[]
      bcc: string[]
      subject: string
      bodyHtml: string
      bodyText: string
      attachments: never[]
      updatedAt: number
    } | null = {
      draftKey: 'new',
      accountId: TEST_ACCOUNT.id,
      to: ['maya@partner.example'],
      cc: [],
      bcc: [],
      subject: 'Crash recovery test',
      bodyHtml: '<p>Here are times that work</p>',
      bodyText: 'Here are times that work',
      attachments: [],
      updatedAt: Date.now()
    }

    const listDraftSchedulingHolds = vi.fn(async (key: string) => draftHolds.get(key) ?? [])
    const rebindDraftSchedulingHolds = vi.fn(async (ids: string[], _acc: string, nextKey: string) => {
      for (const [k, list] of draftHolds.entries()) {
        const moved = list.filter((b) => ids.includes(b.id))
        if (moved.length > 0) {
          draftHolds.set(k, list.filter((b) => !ids.includes(b.id)))
          draftHolds.set(nextKey, [...(draftHolds.get(nextKey) ?? []), ...moved])
        }
      }
      return ids.length
    })
    const releaseSchedulingHolds = vi.fn(async () => ({ ok: true, releasedCount: 1, failedCount: 0 }))
    const sendEmail = vi.fn(async () => ({ ok: true }))
    const getComposerAutosave = vi.fn(async (key: string) => (key === 'new' ? storedAutosave : null))
    const deleteComposerAutosave = vi.fn(async (key: string) => {
      if (key === 'new') storedAutosave = null
      return { ok: true }
    })

    Object.assign(glassmail, {
      listDraftSchedulingHolds,
      rebindDraftSchedulingHolds,
      releaseSchedulingHolds,
      sendEmail,
      getComposerAutosave,
      deleteComposerAutosave
    })

    // Simulate app relaunch where sessionId starts back at 1 (different from the session that crashed)
    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.setState((s) => ({
        composer: {
          ...s.composer,
          open: true,
          minimized: false,
          sessionId: 1,
          mode: 'new',
          accountId: TEST_ACCOUNT.id,
          to: '',
          cc: '',
          bcc: '',
          subject: '',
          body: '',
          bodyHtml: undefined,
          draftThreadId: undefined,
          draftRemoteId: undefined,
          replyToThreadId: undefined,
          replyToMessageId: undefined,
          restoredHoldBatches: undefined,
          attachments: []
        }
      }))
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // Both the autosaved text and the calendar holds pill returned on the recovered message
    expect(container.textContent).toContain('1 held')
    expect(listDraftSchedulingHolds).toHaveBeenCalledWith('new', TEST_ACCOUNT.id)

    // Sending the recovered message includes the hold batch and clears the autosave
    const sendBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      /^Send$/i.test((b.textContent || '').trim())
    )!
    await act(async () => {
      sendBtn.click()
    })
    await act(async () => {
      await useAppStore.getState().flushPendingUndoSends()
    })
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: ['maya@partner.example'],
        schedulingHoldBatchIds: ['hold-crash-recover']
      })
    )

    // A later new message (e.g. sessionId 2 on the same account) must NOT adopt or release the old batch
    listDraftSchedulingHolds.mockClear()
    await act(async () => {
      useAppStore.setState((s) => ({
        composer: {
          ...s.composer,
          open: true,
          minimized: false,
          sessionId: 2,
          mode: 'new',
          accountId: TEST_ACCOUNT.id,
          to: '',
          cc: '',
          bcc: '',
          subject: '',
          body: '',
          bodyHtml: undefined,
          draftThreadId: undefined,
          draftRemoteId: undefined,
          replyToThreadId: undefined,
          replyToMessageId: undefined,
          restoredHoldBatches: undefined,
          attachments: []
        }
      }))
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.textContent).not.toContain('1 held')
    expect(listDraftSchedulingHolds).not.toHaveBeenCalled()
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(releaseSchedulingHolds).not.toHaveBeenCalled()
  })

  describe('while holds are still being created', () => {
    type Saved = { draftKey: string; subject: string; bodyText: string; updatedAt: number }
    let saved: Map<string, Saved>
    let finishHolds: () => Promise<void>
    const createSchedulingHolds = vi.fn()
    const rebindDraftSchedulingHolds = vi.fn()
    const releaseSchedulingHolds = vi.fn()
    const sendEmail = vi.fn()
    const subject = () => container.querySelector('input[aria-label="Subject"]') as HTMLInputElement
    const editorText = () => container.querySelector('[contenteditable="true"]')!.textContent
    const button = (name: RegExp) =>
      Array.from(container.querySelectorAll('button')).find((b) =>
        name.test((b.getAttribute('aria-label') || b.textContent || b.title).trim())
      )!
    const click = (name: RegExp) => act(async () => button(name).click())
    const newMessage = (partial = {}) =>
      act(async () => useAppStore.getState().openComposer({ mode: 'new', accountId: TEST_ACCOUNT.id, ...partial }))
    const typeSubject = (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(subject(), value)
        subject().dispatchEvent(new Event('input', { bubbles: true }))
      })

    beforeEach(async () => {
      saved = new Map()
      glassmail.saveComposerAutosave.mockImplementation(async (input: Saved) => {
        const updatedAt = Date.now()
        saved.set(input.draftKey, { ...input, updatedAt })
        return { ok: true, updatedAt }
      })
      glassmail.deleteComposerAutosave.mockImplementation(async (key: string) => {
        saved.delete(key)
        return { ok: true }
      })
      glassmail.getComposerAutosave.mockImplementation(async (key: string) => saved.get(key) ?? null)
      rebindDraftSchedulingHolds.mockReset().mockResolvedValue(1)
      releaseSchedulingHolds.mockReset().mockResolvedValue({ ok: true, releasedCount: 2, failedCount: 0 })
      sendEmail.mockReset().mockResolvedValue({ ok: true })
      createSchedulingHolds.mockReset().mockImplementation(
        () =>
          new Promise((resolve) => {
            finishHolds = () =>
              act(async () => resolve({ ok: true, batch: { id: 'hold-late' }, created: 2, failed: 0 }))
          })
      )
      Object.assign(glassmail, {
        createSchedulingHolds,
        rebindDraftSchedulingHolds,
        releaseSchedulingHolds,
        sendEmail,
        listDraftSchedulingHolds: vi.fn().mockResolvedValue([])
      })

      await act(async () => root.render(React.createElement(Composer)))
      await newMessage({ to: 'partner@example.com', subject: 'Times to meet' })
      await click(/^Share availability$/)
      await click(/^Suggest/)
      await act(async () => (container.querySelector('input[type="checkbox"].h-3\\.5') as HTMLInputElement).click())
      await click(/^Insert & hold/)
      expect(createSchedulingHolds).toHaveBeenCalledTimes(1)
      // The text is stored before the wait, so a crash during it loses nothing
      expect(saved.get('new')?.subject).toBe('Times to meet')
      expect(saved.get('new')?.bodyText.trim()).not.toBe('')
      glassmail.saveComposerAutosave.mockClear()
    })

    const expectNextMessageEmpty = async () => {
      expect(glassmail.saveComposerAutosave).not.toHaveBeenCalled()
      expect(saved.size).toBe(0)
      await newMessage()
      expect(subject().value).toBe('')
      expect(editorText()).toBe('')
      expect(container.textContent).not.toContain('held')
    }

    it('keeps Send back until the holds are there, then sends them with the message once', async () => {
      await click(/^Send$/)
      expect(useAppStore.getState().composer.open).toBe(true)
      expect(useAppStore.getState().toast?.message).toContain('Still holding your times')
      await act(async () => useAppStore.getState().flushPendingUndoSends())
      expect(sendEmail).not.toHaveBeenCalled()

      await finishHolds()
      expect(container.textContent).toContain('2 held')
      await click(/^Send$/)
      await act(async () => useAppStore.getState().flushPendingUndoSends())
      expect(sendEmail).toHaveBeenCalledTimes(1)
      expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ schedulingHoldBatchIds: ['hold-late'] }))
      await expectNextMessageEmpty()
    })

    it('leaves a discarded message gone and releases the holds that arrive late', async () => {
      await click(/discard/i)
      await finishHolds()
      expect(releaseSchedulingHolds).toHaveBeenCalledWith('hold-late')
      expect(useAppStore.getState().toast?.message).toBe('Draft discarded')
      await expectNextMessageEmpty()
    })

    it('says the times are not held when the discard is undone', async () => {
      await click(/discard/i)
      await act(async () => void (await useAppStore.getState().performUndo()))
      await finishHolds()
      expect(subject().value).toBe('Times to meet')
      expect(useAppStore.getState().toast?.message).toContain('not held on your calendar')
      expect(releaseSchedulingHolds).toHaveBeenCalledWith('hold-late')
    })

    it.each([
      ['closed', () => act(async () => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))],
      ['replaced by another message', () => newMessage({ to: 'other@example.com', subject: 'Other', body: 'Other text' })]
    ])('links late holds to the saved draft when the message is %s', async (_label, leave) => {
      glassmail.saveDraft.mockResolvedValue({ ok: true, draftThreadId: 'acc-1|d9', draftRemoteId: 'd9' })
      await leave()
      glassmail.saveComposerAutosave.mockClear()
      await finishHolds()
      expect(rebindDraftSchedulingHolds).toHaveBeenCalledWith(['hold-late'], TEST_ACCOUNT.id, 'draft:acc-1|d9')
      expect(releaseSchedulingHolds).not.toHaveBeenCalled()
      expect(glassmail.saveComposerAutosave).not.toHaveBeenCalled()
      expect(container.textContent).not.toContain('2 held')
    })

    it('never stores an older subject over one typed during the wait', async () => {
      await typeSubject('New subject')
      await finishHolds()
      await vi.waitFor(() => expect(saved.get('new')?.subject).toBe('New subject'), 2000)
      for (const [input] of glassmail.saveComposerAutosave.mock.calls) {
        expect(input).toMatchObject({ subject: 'New subject' })
      }
    })
  })

  it('flushes deferred discard hold releases when the window closes before the 6.5s timer fires', async () => {
    const releaseSchedulingHolds = vi.fn(async () => ({ ok: true, releasedCount: 1, failedCount: 0 }))
    Object.assign(glassmail, { releaseSchedulingHolds })

    await act(async () => {
      root.render(React.createElement(Composer))
      useAppStore.getState().openComposer({
        mode: 'new',
        accountId: TEST_ACCOUNT.id,
        to: 'partner@example.com',
        subject: 'Closing soon',
        body: 'Draft text',
        bodyHtml: '<p>Draft text</p>',
        restoredHoldBatches: [{ id: 'hold-close-flush', count: 1 }]
      })
    })
    await act(async () => {
      await Promise.resolve()
    })

    const discardBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      /discard/i.test(b.title || b.getAttribute('aria-label') || '')
    )!
    await act(async () => {
      discardBtn.click()
    })
    expect(releaseSchedulingHolds).not.toHaveBeenCalled()

    // Simulate closing the app immediately within the 6.5s undo window
    await act(async () => {
      window.dispatchEvent(new Event('beforeunload'))
      await Promise.resolve()
    })
    expect(releaseSchedulingHolds).toHaveBeenCalledWith('hold-close-flush')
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

  it('matches replies by replyToThreadId and mode only when no reply payload is supplied', () => {
    const reply = { ...base, mode: 'reply' as const, replyToThreadId: 't-1' }
    expect(isSameComposerDraft(reply, { mode: 'reply', replyToThreadId: 't-1' })).toBe(true)
    expect(isSameComposerDraft(reply, { mode: 'replyAll', replyToThreadId: 't-1' })).toBe(false)
    expect(isSameComposerDraft(reply, { mode: 'reply', replyToThreadId: 't-2' })).toBe(false)
    expect(isSameComposerDraft(reply, { mode: 'reply', replyToThreadId: 't-1', body: 'Restored text' })).toBe(false)
    expect(isSameComposerDraft(reply, { mode: 'reply', replyToThreadId: 't-1', bodyHtml: '<p>Restored</p>' })).toBe(false)
    expect(
      isSameComposerDraft(reply, { mode: 'reply', replyToThreadId: 't-1', attachments: [TEST_ATTACHMENT] })
    ).toBe(false)
  })

  it('matches saved drafts by draftThreadId or draftRemoteId', () => {
    const draft = { ...base, draftThreadId: 'draft-1' }
    expect(isSameComposerDraft(draft, { mode: 'new', draftThreadId: 'draft-1' })).toBe(true)
    expect(isSameComposerDraft(draft, { mode: 'new', draftThreadId: 'draft-2' })).toBe(false)
  })
})
