// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/renderer/src/App'
import { SettingsModal } from '../src/renderer/src/components/SettingsModal'
import { useAddAccountDraft } from '../src/renderer/src/store/addAccountDraft'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function setInputValue(el: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

function findButton(scope: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim().includes(text))
}

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 'imap-1',
    provider: 'imap',
    name: 'Work Mail',
    email: 'alex@example.com',
    color: '#3b82f6',
    icon: 'none',
    signatureHtml: '',
    isEnabled: true,
    isDemo: false,
    imapHost: 'imap.example.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.example.com',
    smtpPort: 465,
    smtpSecure: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    ...overrides
  }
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
    updateChannel: 'stable',
    showDateGroups: true,
    smartIntentBar: true,
    hasBuiltInGoogleClient: true,
    ai: {
      provider: 'unconfigured',
      localOpenAiUrl: '',
      localOpenAiModel: '',
      ollamaUrl: 'http://localhost:11434',
      ollamaModel: '',
      lmStudioUrl: 'http://localhost:1234',
      lmStudioModel: '',
      claudeCliModel: 'sonnet',
      codexCliModel: 'default',
      antigravityCliModel: 'default',
      anthropicModel: 'claude-sonnet-4-5',
      geminiModel: 'gemini-2.5-flash',
      openaiModel: 'gpt-4.1-mini',
      grokModel: 'grok-3-mini',
      responseLanguage: 'auto',
      decision: {
        enabled: true,
        provider: 'gemini-decisions',
        autoDraftMinConfidence: 0.8
      }
    },
    privacy: {
      blockRemoteImages: false,
      stripTrackingPixels: true,
      trustedImageSenders: []
    },
    mcp: {
      enabled: false,
      allowMutations: false,
      hiddenAccountIds: [],
      hiddenFolders: ['junk', 'trash', 'drafts'],
      hiddenSenders: []
    },
    autopilot: {
      autoPreDraftPeople: true,
      autoClean2FAHours: 24
    },
    ...overrides
  }
}

function flushRafs(): Promise<void> {
  return act(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      })
  )
}

describe('Settings > Accounts truth after connecting, editing, removing, and switching themes', () => {
  const initialState = useAppStore.getState()
  let container: HTMLDivElement
  let root: Root
  let scrollIntoViewMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    useAddAccountDraft.getState().reset()
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    scrollIntoViewMock = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoViewMock
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockReturnValue({
        matches: false,
        media: '',
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn()
      })
    })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useAddAccountDraft.getState().reset()
    useAppStore.setState(initialState, true)
    vi.restoreAllMocks()
  })

  function installGlassmail(overrides: Record<string, unknown> = {}) {
    const api: Record<string, unknown> = {
      discoverMailAccount: vi.fn().mockResolvedValue({ kind: 'manual', domain: 'example.com' }),
      addImapAccount: vi.fn().mockResolvedValue({
        ok: true,
        accountId: 'imap-1',
        checks: [
          { part: 'incoming', status: 'ok', summary: 'Mail arrives' },
          { part: 'outgoing', status: 'ok', summary: 'Sending works' },
          { part: 'calendar', status: 'local', summary: 'Calendar is kept on this computer' }
        ]
      }),
      editAccount: vi.fn().mockResolvedValue({
        ok: true,
        checks: [{ part: 'calendar', status: 'local', summary: 'Calendar is kept on this computer' }]
      }),
      deleteAccount: vi.fn().mockResolvedValue({ ok: true }),
      saveSettings: vi.fn().mockResolvedValue({ ok: true }),
      detectLocalAI: vi.fn().mockResolvedValue(null),
      getMcpConfig: vi.fn().mockResolvedValue('{"mcpServers":{}}'),
      getCompanionStatus: vi.fn().mockResolvedValue({
        enabled: false,
        running: false,
        port: 47832,
        hostName: 'workstation',
        urls: [],
        addresses: [],
        hasPairedToken: false,
        pairingLink: null,
        pairingExpiresAt: null
      }),
      getContactCount: vi.fn().mockResolvedValue(0),
      getSettings: vi.fn().mockResolvedValue(makeSettings()),
      listAccounts: vi.fn().mockResolvedValue([]),
      listSenderRules: vi.fn().mockResolvedValue([]),
      listFolders: vi.fn().mockResolvedValue([]),
      listWorkspaces: vi.fn().mockResolvedValue([]),
      listSnippets: vi.fn().mockResolvedValue([]),
      listThreads: vi.fn().mockResolvedValue([]),
      getMailboxCounts: vi.fn().mockResolvedValue({}),
      listReminders: vi.fn().mockResolvedValue([]),
      listScheduledEmails: vi.fn().mockResolvedValue([]),
      listFailedRemoteMutations: vi.fn().mockResolvedValue([]),
      listCalendarEvents: vi.fn().mockResolvedValue([]),
      listHabitSuggestions: vi.fn().mockResolvedValue([]),
      listAutopilotRules: vi.fn().mockResolvedValue([]),
      listVoiceProfiles: vi.fn().mockResolvedValue([]),
      getWaitingOnYou: vi.fn().mockResolvedValue([]),
      getVersion: vi.fn().mockResolvedValue('0.7.1'),
      getVersionInfo: vi.fn().mockResolvedValue({ runningVersionDisplay: 'EveryBox v0.7.1' }),
      checkForUpdates: vi.fn().mockResolvedValue(null),
      onDataUpdated: vi.fn().mockReturnValue(() => {}),
      onSyncProgress: vi.fn().mockReturnValue(() => {}),
      onFocusThread: vi.fn().mockReturnValue(() => {}),
      onPopoutThreadDeleted: vi.fn().mockReturnValue(() => {}),
      onHabitSuggestion: vi.fn().mockReturnValue(() => {}),
      onReminderDue: vi.fn().mockReturnValue(() => {}),
      onUpdateProgress: vi.fn().mockReturnValue(() => {}),
      onUpdateStatus: vi.fn().mockReturnValue(() => {}),
      onAIStream: vi.fn().mockReturnValue(() => {}),
      onOpenSettings: vi.fn().mockReturnValue(() => {}),
      onQuickAction: vi.fn().mockReturnValue(() => {}),
      ...overrides
    }
    ;(window as unknown as { glassmail: typeof api }).glassmail = api
    return api
  }

  it('scrolls the post-connect result into view and announces it, then clears every trace when removed and allows adding again cleanly', async () => {
    let liveAccounts: Account[] = []
    const api = installGlassmail({
      addImapAccount: vi.fn().mockImplementation(async (payload: { email: string; imapHost: string; smtpHost: string }) => {
        const id = `imap-${liveAccounts.length + 1}`
        liveAccounts = [
          ...liveAccounts,
          makeAccount({
            id,
            email: payload.email,
            imapHost: payload.imapHost,
            smtpHost: payload.smtpHost
          })
        ]
        return {
          ok: true,
          accountId: id,
          checks: [
            { part: 'incoming', status: 'ok', summary: 'Mail arrives' },
            { part: 'outgoing', status: 'ok', summary: 'Sending works' },
            { part: 'calendar', status: 'local', summary: 'Calendar is kept on this computer' }
          ]
        }
      }),
      deleteAccount: vi.fn().mockImplementation(async (id: string) => {
        liveAccounts = liveAccounts.filter((a) => a.id !== id)
        return { ok: true }
      })
    })

    const refreshAll = vi.fn().mockImplementation(async () => {
      useAppStore.setState({ accounts: [...liveAccounts] })
    })

    await act(async () => {
      useAppStore.setState({
        settingsOpen: true,
        settingsInitialTab: 'accounts',
        settingsInitialSection: null,
        settingsEditAccountId: null,
        settings: makeSettings(),
        accounts: [],
        snippets: [],
        refreshAll,
        showToast: vi.fn()
      })
      root.render(React.createElement(SettingsModal))
    })

    // 1. Connect an account from a scrolled-down Settings pane
    const addSection = container.querySelector('[data-testid="settings-add-account-section"]')!
    await act(async () => findButton(addSection, 'Another provider')!.click())
    await act(async () => {
      setInputValue(addSection.querySelector<HTMLInputElement>('input[aria-label="Email address"]')!, 'alex@example.com')
      setInputValue(addSection.querySelector<HTMLInputElement>('input[aria-label="Incoming server (IMAP)"]')!, 'imap.example.com')
      setInputValue(addSection.querySelector<HTMLInputElement>('input[aria-label="Outgoing server (SMTP)"]')!, 'smtp.example.com')
      setInputValue(addSection.querySelector<HTMLInputElement>('input[aria-label="Password"]')!, 'secret-pass')
    })

    // Simulate the user scrolled down to reach Connect
    const scrollPane = container.querySelector<HTMLElement>('.flex-1.overflow-y-auto')!
    scrollPane.scrollTop = 380
    scrollIntoViewMock.mockClear()

    await act(async () => addSection.querySelector('form')!.requestSubmit())
    await flushRafs()

    const resultCard = container.querySelector<HTMLElement>('[data-testid="account-connection-result"]')!
    expect(resultCard).not.toBeNull()
    expect(resultCard.getAttribute('role')).toBe('status')
    expect(resultCard.getAttribute('aria-live')).toBe('polite')
    expect(resultCard.getAttribute('aria-atomic')).toBe('true')
    expect(resultCard.textContent).toContain('Connected alex@example.com')
    expect(resultCard.textContent).toContain('Mail arrives')
    expect(resultCard.textContent).toContain('Sending works')
    expect(resultCard.textContent).toContain('Calendar is kept on this computer')
    // Scrolled into view and focused for announcement
    expect(scrollPane.scrollTop).toBe(0)
    expect(scrollIntoViewMock).toHaveBeenCalledWith({ block: 'start' })
    expect(document.activeElement).toBe(resultCard)
    // Contact import offer is also visible while connected
    expect(container.textContent).toContain('Add people you have emailed before from alex@example.com?')

    // 2. Remove the account in the same Settings session -> everything about it disappears immediately
    const removeBtn = container.querySelector<HTMLButtonElement>('button[title="Remove account"]')!
    expect(removeBtn).not.toBeNull()
    await act(async () => removeBtn.click())

    expect(api.deleteAccount).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="account-connection-result"]')).toBeNull()
    expect(container.textContent).not.toContain('Connected alex@example.com')
    expect(container.textContent).not.toContain('fetching your mail')
    expect(container.textContent).not.toContain('Edit account settings')
    expect(container.textContent).not.toContain('Add people you have emailed before from alex@example.com?')
    expect(container.textContent).toContain('What is your email address?')

    // Close and reopen Settings -> still clean (never shows stale Connected card)
    await act(async () => useAppStore.getState().closeSettings())
    await act(async () => useAppStore.getState().openSettings('accounts'))
    expect(container.querySelector('[data-testid="account-connection-result"]')).toBeNull()
    expect(container.textContent).toContain('What is your email address?')

    // 3. Add the same address again in the same Settings session -> succeeds cleanly with no stale state
    const addSectionAgain = container.querySelector('[data-testid="settings-add-account-section"]')!
    await act(async () => {
      setInputValue(addSectionAgain.querySelector<HTMLInputElement>('input[aria-label="Email address"]')!, 'alex@example.com')
    })
    await act(async () => addSectionAgain.querySelector('form')!.requestSubmit())
    expect(container.textContent).not.toContain('already connected')
    await act(async () => {
      setInputValue(addSectionAgain.querySelector<HTMLInputElement>('input[aria-label="Incoming server (IMAP)"]')!, 'imap.example.com')
      setInputValue(addSectionAgain.querySelector<HTMLInputElement>('input[aria-label="Outgoing server (SMTP)"]')!, 'smtp.example.com')
      setInputValue(addSectionAgain.querySelector<HTMLInputElement>('input[aria-label="Password"]')!, 'secret-pass')
    })
    await act(async () => addSectionAgain.querySelector('form')!.requestSubmit())
    await flushRafs()
    expect(container.querySelector('[data-testid="account-connection-result"]')?.textContent).toContain(
      'Connected alex@example.com'
    )

    // 4. Edit -> save (shows saved checks) -> remove -> saved checks also disappear immediately
    await act(async () => findButton(container, 'Edit account settings')!.click())
    const editForm = container.querySelector<HTMLFormElement>('[data-testid="edit-account-form"]')!
    await act(async () => editForm.requestSubmit())
    expect(container.querySelector('[data-testid="edit-account-saved-checks"]')?.textContent).toContain(
      'Updated settings for alex@example.com'
    )
    await act(async () => container.querySelector<HTMLButtonElement>('button[title="Remove account"]')!.click())
    expect(container.querySelector('[data-testid="edit-account-saved-checks"]')).toBeNull()
  })

  it('shows the Connected card only once so opening add-an-account or reopening Settings starts at the email question', async () => {
    const acc = makeAccount()
    installGlassmail()

    useAddAccountDraft.getState().patch({
      connectionResult: {
        accountId: acc.id,
        email: acc.email,
        checks: [{ part: 'incoming', status: 'ok', summary: 'Mail arrives' }]
      }
    })

    await act(async () => {
      useAppStore.setState({
        settingsOpen: true,
        settingsInitialTab: 'accounts',
        settingsInitialSection: null,
        settingsEditAccountId: null,
        settings: makeSettings(),
        accounts: [acc],
        snippets: [],
        refreshAll: vi.fn().mockResolvedValue(undefined),
        showToast: vi.fn()
      })
      root.render(React.createElement(SettingsModal))
    })

    // Shown once right after connecting
    expect(container.querySelector('[data-testid="account-connection-result"]')).not.toBeNull()

    // Close Settings -> open "add an account" later -> starts at email question
    await act(async () => useAppStore.getState().closeSettings())
    await act(async () => useAppStore.getState().openSettings('accounts', 'add'))
    expect(container.querySelector('[data-testid="account-connection-result"]')).toBeNull()
    expect(container.textContent).toContain('What is your email address?')

    // Switching away from Accounts tab and back also clears a one-time Connected card
    await act(async () => {
      useAddAccountDraft.getState().patch({
        connectionResult: {
          accountId: acc.id,
          email: acc.email,
          checks: [{ part: 'incoming', status: 'ok', summary: 'Mail arrives' }]
        }
      })
    })
    expect(container.querySelector('[data-testid="account-connection-result"]')).not.toBeNull()
    await act(async () => findButton(container, 'Privacy')!.click())
    await act(async () => findButton(container, 'Accounts')!.click())
    expect(container.querySelector('[data-testid="account-connection-result"]')).toBeNull()
    expect(container.textContent).toContain('What is your email address?')
  })

  it('opens the account edit form at its top with focus inside it and clears the message & add form when clicking "Open account settings" on "already connected"', async () => {
    const acc = makeAccount()
    installGlassmail()

    await act(async () => {
      useAppStore.setState({
        settingsOpen: true,
        settingsInitialTab: 'accounts',
        settingsInitialSection: null,
        settingsEditAccountId: null,
        settings: makeSettings(),
        accounts: [acc],
        snippets: [],
        refreshAll: vi.fn().mockResolvedValue(undefined),
        showToast: vi.fn()
      })
      root.render(React.createElement(SettingsModal))
    })

    const scrollPane = container.querySelector<HTMLElement>('.flex-1.overflow-y-auto')!

    // Case A: Step 1 ("already connected" on email continue)
    const addSection = container.querySelector('[data-testid="settings-add-account-section"]')!
    await act(async () => {
      setInputValue(addSection.querySelector<HTMLInputElement>('input[aria-label="Email address"]')!, 'alex@example.com')
    })
    await act(async () => addSection.querySelector('form')!.requestSubmit())
    expect(addSection.textContent).toContain('alex@example.com is already connected.')

    scrollPane.scrollTop = 260
    scrollIntoViewMock.mockClear()
    await act(async () => findButton(addSection, 'Open account settings')!.click())
    await flushRafs()

    const editFormA = container.querySelector<HTMLFormElement>('[data-testid="edit-account-form"]')!
    expect(editFormA).not.toBeNull()
    expect(scrollPane.scrollTop).toBe(0)
    expect(scrollIntoViewMock).toHaveBeenCalledWith({ block: 'start' })
    const nameInputA = editFormA.querySelector<HTMLInputElement>('input[aria-label="Display name"]')!
    expect(document.activeElement).toBe(nameInputA)
    expect(addSection.textContent).not.toContain('already connected')
    expect(addSection.querySelector<HTMLInputElement>('input[aria-label="Email address"]')?.value).toBe('')

    // Close edit form cleanly
    await act(async () => findButton(editFormA, 'Cancel')!.click())

    // Case B: Manual IMAP step ("already connected" on submit — previously raced with draft.reset() focusing empty email!)
    await act(async () => findButton(addSection, 'Another provider')!.click())
    await act(async () => {
      setInputValue(addSection.querySelector<HTMLInputElement>('input[aria-label="Email address"]')!, 'alex@example.com')
      setInputValue(addSection.querySelector<HTMLInputElement>('input[aria-label="Incoming server (IMAP)"]')!, 'imap.example.com')
      setInputValue(addSection.querySelector<HTMLInputElement>('input[aria-label="Outgoing server (SMTP)"]')!, 'smtp.example.com')
      setInputValue(addSection.querySelector<HTMLInputElement>('input[aria-label="Password"]')!, 'secret-pass')
    })
    await act(async () => addSection.querySelector('form')!.requestSubmit())
    expect(addSection.textContent).toContain('alex@example.com is already connected.')

    scrollPane.scrollTop = 340
    scrollIntoViewMock.mockClear()
    await act(async () => findButton(addSection, 'Open account settings')!.click())
    await flushRafs()

    const editFormB = container.querySelector<HTMLFormElement>('[data-testid="edit-account-form"]')!
    expect(editFormB).not.toBeNull()
    expect(scrollPane.scrollTop).toBe(0)
    expect(scrollIntoViewMock).toHaveBeenCalledWith({ block: 'start' })
    const nameInputB = editFormB.querySelector<HTMLInputElement>('input[aria-label="Display name"]')!
    expect(document.activeElement).toBe(nameInputB)
    expect(addSection.textContent).not.toContain('already connected')
    expect(addSection.textContent).toContain('What is your email address?')
    expect(addSection.querySelector<HTMLInputElement>('input[aria-label="Email address"]')?.value).toBe('')
  })

  it('stays on Settings > Appearance > Themes when switching between EveryBox, Outlook Classic, and Gmail', async () => {
    installGlassmail()

    const saveSettings = vi.fn().mockImplementation(async (next: AppSettings) => {
      useAppStore.setState({ settings: next })
      return true
    })

    await act(async () => {
      useAppStore.setState({
        bootstrap: vi.fn().mockResolvedValue(undefined),
        settingsOpen: true,
        settingsInitialTab: 'accounts',
        settingsInitialSection: null,
        settingsEditAccountId: null,
        settings: makeSettings({ uiTheme: 'everybox', theme: 'dark' }),
        accounts: [makeAccount()],
        folders: [],
        threads: [],
        workspaces: [],
        snippets: [],
        counts: {},
        reminders: [],
        scheduledEmails: [],
        failedRemoteMutations: [],
        saveSettings,
        refreshAll: vi.fn().mockResolvedValue(undefined),
        showToast: vi.fn()
      })
      root.render(React.createElement(App))
    })

    const dialog = () => container.querySelector<HTMLElement>('[role="dialog"][aria-label="Settings"]')!
    expect(dialog()).not.toBeNull()
    expect(dialog().querySelector('h2')?.textContent).toBe('Accounts')

    // Go to Appearance > Themes
    await act(async () => findButton(dialog(), 'Themes')!.click())
    expect(dialog().querySelector('h2')?.textContent).toBe('Appearance › Themes')

    // Switch EveryBox -> Outlook Classic: must stay on Appearance > Themes
    await act(async () => findButton(dialog(), 'Outlook Classic')!.click())
    expect(useAppStore.getState().settings?.uiTheme).toBe('outlook-classic')
    expect(dialog().querySelector('h2')?.textContent).toBe('Appearance › Themes')

    // Switch Outlook Classic -> Gmail: must stay on Appearance > Themes
    await act(async () => findButton(dialog(), 'Gmail')!.click())
    expect(useAppStore.getState().settings?.uiTheme).toBe('gmail')
    expect(dialog().querySelector('h2')?.textContent).toBe('Appearance › Themes')

    // Switch Gmail -> EveryBox: must stay on Appearance > Themes
    await act(async () => findButton(dialog(), 'EveryBox')!.click())
    expect(useAppStore.getState().settings?.uiTheme).toBe('everybox')
    expect(dialog().querySelector('h2')?.textContent).toBe('Appearance › Themes')
  })

  it('keeps the add form and typed password intact when Open account settings is cancelled via Keep editing', async () => {
    const accountA = makeAccount({ id: 'imap-a', name: 'Work', email: 'alex@example.com' })
    const accountB = makeAccount({ id: 'imap-b', name: 'Personal', email: 'sam@example.com' })
    installGlassmail()

    await act(async () => {
      useAppStore.setState({
        settingsOpen: true,
        settingsInitialTab: 'accounts',
        settingsInitialSection: null,
        settingsEditAccountId: null,
        settings: makeSettings(),
        accounts: [accountA, accountB],
        snippets: [],
        refreshAll: vi.fn().mockResolvedValue(undefined),
        showToast: vi.fn()
      })
      root.render(React.createElement(SettingsModal))
    })

    // 1. Open Edit on account B and make an unsaved change
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Edit sam@example.com"]')!.click()
    })
    const editName = container.querySelector<HTMLInputElement>(
      '[data-testid="edit-account-form"] input[aria-label="Display name"]'
    )!
    await act(async () => setInputValue(editName, 'Personal Edited'))

    // 2. In the Add form, enter account A's email + password on the IMAP step so "already connected" appears
    await act(async () => {
      useAddAccountDraft.getState().patch({
        step: 'imap',
        email: 'alex@example.com',
        password: 'typed-password-123',
        imapHost: 'imap.example.com',
        smtpHost: 'smtp.example.com'
      })
    })
    const addForm =
      container.querySelector<HTMLFormElement>('form[data-testid="add-account-form"]') ||
      container.querySelector<HTMLFormElement>('[data-testid="add-account-form"] form')!
    await act(async () => {
      addForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(container.textContent).toContain('alex@example.com is already connected.')

    // 3. Click "Open account settings" -> unsaved-changes prompt for account B appears, add form NOT cleared yet
    await act(async () => findButton(container, 'Open account settings')!.click())
    expect(container.textContent).toContain('Save your changes to sam@example.com?')
    expect(useAddAccountDraft.getState().password).toBe('typed-password-123')
    expect(useAddAccountDraft.getState().email).toBe('alex@example.com')

    // 4. Choose "Keep editing" -> account B stays open AND add form + password + notice stay untouched
    await act(async () => findButton(container, 'Keep editing')!.click())
    expect(container.querySelector<HTMLInputElement>('[data-testid="edit-account-form"] input[aria-label="Display name"]')?.value).toBe('Personal Edited')
    expect(useAddAccountDraft.getState().step).toBe('imap')
    expect(useAddAccountDraft.getState().password).toBe('typed-password-123')
    expect(container.textContent).toContain('alex@example.com is already connected.')

    // 5. Click "Open account settings" again and choose "Don't save" -> NOW add form clears and account A opens
    await act(async () => findButton(container, 'Open account settings')!.click())
    await act(async () => findButton(container, "Don't save")!.click())
    expect(useAddAccountDraft.getState().step).toBe('email')
    expect(useAddAccountDraft.getState().password).toBe('')
    expect(useAddAccountDraft.getState().email).toBe('')
    expect(container.querySelector<HTMLInputElement>('[data-testid="edit-account-form"] input[aria-label="Email address"]')?.value).toBe('alex@example.com')
  })
})
