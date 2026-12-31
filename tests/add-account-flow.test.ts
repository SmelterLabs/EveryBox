// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  discoverMailAccount,
  extractAndValidateDomain,
  matchMxProvider,
  pickBestSrv,
  type MailDnsResolver
} from '../src/main/mail/mail-discovery'
import { EmptyAccountsWelcome } from '../src/renderer/src/components/EmptyAccountsWelcome'
import { AccountsTab } from '../src/renderer/src/components/settings/AccountsTab'
import { useAddAccountDraft } from '../src/renderer/src/store/addAccountDraft'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings, MailDiscoveryResult } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function setInputValue(el: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((b) => b.textContent?.trim().includes(text))
}

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 'acc-1',
    provider: 'imap',
    name: 'Personal',
    email: 'existing@example.org',
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    ...overrides
  }
}

function installGlassmail(overrides: Record<string, unknown> = {}) {
  const api: Record<string, unknown> = {
    discoverMailAccount: vi.fn().mockResolvedValue({ kind: 'manual', domain: 'example.com' } satisfies MailDiscoveryResult),
    connectGmail: vi.fn().mockResolvedValue({ ok: true, accountId: 'g-1', email: 'pat@gmail.com' }),
    connectMicrosoft: vi.fn().mockResolvedValue({ ok: true, accountId: 'm-1', email: 'pat@outlook.com' }),
    cancelSignIn: vi.fn().mockResolvedValue(undefined),
    addImapAccount: vi.fn().mockResolvedValue({ ok: true, accountId: 'imap-1' }),
    importGoogleOAuthJson: vi.fn().mockResolvedValue({ ok: true, clientId: 'cid-imported' }),
    listOutlookStores: vi.fn().mockResolvedValue({ available: true, stores: [] }),
    connectOutlookLocalAccount: vi.fn().mockResolvedValue({ ok: true, accountId: 'o-1' }),
    getContactCount: vi.fn().mockResolvedValue(0),
    openExternal: vi.fn().mockResolvedValue({ ok: true }),
    restoreDemoAccounts: vi.fn().mockResolvedValue({ ok: true }),
    clearDemoAccounts: vi.fn().mockResolvedValue({ ok: true }),
    ...overrides
  }
  ;(window as unknown as { glassmail: typeof api }).glassmail = api
  return api
}

describe('main-process DNS mail discovery', () => {
  it('validates and extracts domains safely', () => {
    expect(extractAndValidateDomain('Pat@Example.COM')).toBe('example.com')
    expect(extractAndValidateDomain('mail.example.co.uk')).toBe('mail.example.co.uk')
    expect(extractAndValidateDomain('no-at-singlelabel')).toBeNull()
    expect(extractAndValidateDomain('@example.com')).toBeNull()
    expect(extractAndValidateDomain('user@127.0.0.1')).toBeNull()
    expect(extractAndValidateDomain('user@example.com/path')).toBeNull()
    expect(extractAndValidateDomain(123)).toBeNull()
  })

  it('detects Google Workspace and Microsoft 365 from lowest-priority MX records', () => {
    expect(
      matchMxProvider([
        { priority: 10, exchange: 'alt1.aspmx.l.google.com.' },
        { priority: 1, exchange: 'aspmx.l.google.com.' }
      ])
    ).toBe('google')
    expect(matchMxProvider([{ priority: 1, exchange: 'smtp.google.com' }])).toBe('google')
    expect(
      matchMxProvider([{ priority: 0, exchange: 'contoso-com.mail.protection.outlook.com.' }])
    ).toBe('microsoft')
    expect(matchMxProvider([{ priority: 0, exchange: 'contoso.mx.microsoft.' }])).toBe('microsoft')
    expect(matchMxProvider([{ priority: 10, exchange: 'mx.fastmail.com' }])).toBeNull()
  })

  it('prefers implicit TLS SRV records (_imaps / _submissions) and falls back to STARTTLS (_imap / _submission)', async () => {
    const tlsResolver: MailDnsResolver = {
      resolveMx: async () => [{ priority: 10, exchange: 'mx.example.net' }],
      resolveSrv: async (name) => {
        if (name === '_imaps._tcp.example.net') return [{ name: 'imap.example.net.', port: 993, priority: 0, weight: 1 }]
        if (name === '_submissions._tcp.example.net') return [{ name: 'smtp.example.net.', port: 465, priority: 0, weight: 1 }]
        throw new Error('ENODATA')
      }
    }
    expect(await discoverMailAccount('alex@example.net', { resolver: tlsResolver })).toEqual({
      kind: 'imap',
      domain: 'example.net',
      servers: {
        imapHost: 'imap.example.net',
        imapPort: 993,
        imapSecure: true,
        smtpHost: 'smtp.example.net',
        smtpPort: 465,
        smtpSecure: true
      }
    })

    const starttlsResolver: MailDnsResolver = {
      resolveMx: async () => [{ priority: 10, exchange: 'mx.example.org' }],
      resolveSrv: async (name) => {
        if (name === '_imap._tcp.example.org') return [{ name: 'mail.example.org', port: 143, priority: 5, weight: 1 }]
        if (name === '_submission._tcp.example.org') return [{ name: 'send.example.org', port: 587, priority: 5, weight: 1 }]
        throw new Error('ENODATA')
      }
    }
    expect(await discoverMailAccount('alex@example.org', { resolver: starttlsResolver })).toEqual({
      kind: 'imap',
      domain: 'example.org',
      servers: {
        imapHost: 'mail.example.org',
        imapPort: 143,
        imapSecure: false,
        smtpHost: 'send.example.org',
        smtpPort: 587,
        smtpSecure: false
      }
    })
  })

  it('honors RFC 6186 "." unavailable targets and rejects localhost/IP/invalid SRV targets', () => {
    expect(pickBestSrv([{ name: '.', port: 0, priority: 0, weight: 0 }])).toBeNull()
    expect(pickBestSrv([{ name: 'localhost', port: 993, priority: 0, weight: 1 }])).toBeNull()
    expect(pickBestSrv([{ name: '127.0.0.1', port: 993, priority: 0, weight: 1 }])).toBeNull()
    expect(pickBestSrv([{ name: 'imap.example.com', port: 99999, priority: 0, weight: 1 }])).toBeNull()
    expect(
      pickBestSrv([
        { name: 'backup.example.com', port: 993, priority: 20, weight: 10 },
        { name: 'primary.example.com', port: 993, priority: 10, weight: 5 }
      ])
    ).toEqual({ host: 'primary.example.com', port: 993 })
  })

  it('times out cleanly and returns manual when DNS hangs', async () => {
    const cancel = vi.fn()
    const hangingResolver: MailDnsResolver = {
      resolveMx: () => new Promise(() => undefined),
      resolveSrv: () => new Promise(() => undefined),
      cancel
    }
    const res = await discoverMailAccount('alex@slow.example', { resolver: hangingResolver, timeoutMs: 120 })
    expect(res).toEqual({ kind: 'manual', domain: 'slow.example' })
    expect(cancel).toHaveBeenCalledTimes(1)
  })
})

describe('unified add-account flow in Welcome and Settings', () => {
  let container: HTMLDivElement
  let root: Root
  const initialAppState = useAppStore.getState()

  beforeEach(() => {
    useAddAccountDraft.getState().reset()
    localStorage.clear()
    sessionStorage.clear()
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    Element.prototype.scrollIntoView = vi.fn()
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useAddAccountDraft.getState().reset()
    useAppStore.setState(initialAppState, true)
    vi.restoreAllMocks()
  })

  it('shows the same address-first form in both Welcome and Settings, and puts Add account before Email Signatures in Settings', async () => {
    installGlassmail()
    useAppStore.setState({
      accounts: [],
      settings: { hasBuiltInGoogleClient: true } as AppSettings,
      refreshAll: vi.fn().mockResolvedValue(undefined),
      showToast: vi.fn()
    })

    await act(async () => root.render(React.createElement(EmptyAccountsWelcome)))
    expect(container.textContent).toContain('What is your email address?')
    expect(findButton(container, 'Continue')).toBeDefined()
    expect(findButton(container, 'Google')).toBeDefined()
    expect(findButton(container, 'Microsoft')).toBeDefined()
    expect(findButton(container, 'Another provider')).toBeDefined()
    // Developer wording does not appear on Welcome
    expect(container.textContent).not.toContain('Import OAuth JSON')
    expect(container.textContent).not.toContain('Google Cloud Console')

    await act(async () =>
      root.render(
        React.createElement(AccountsTab, {
          draft: { hasBuiltInGoogleClient: true } as AppSettings,
          setDraft: vi.fn(),
          accounts: [makeAccount()],
          settingsOpen: true,
          updateAndSave: vi.fn().mockResolvedValue(true),
          refreshAll: vi.fn().mockResolvedValue(undefined),
          showToast: vi.fn()
        })
      )
    )

    expect(container.textContent).toContain('What is your email address?')
    expect(findButton(container, 'Continue')).toBeDefined()

    // Adding an account comes BEFORE Email Signatures
    const addSection = container.querySelector('[data-testid="settings-add-account-section"]')!
    const sigSection = container.querySelector('[data-testid="settings-signatures-section"]')!
    expect(addSection.compareDocumentPosition(sigSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // Developer wording is hidden behind one closed "Set this up myself" section
    expect(container.textContent).not.toContain('Import OAuth JSON')
    expect(container.textContent).not.toContain('Google Cloud Console')
    expect(container.textContent).not.toContain('Microsoft Entra')

    const selfSetupBtn = findButton(container, 'Set this up myself')!
    expect(selfSetupBtn.getAttribute('aria-expanded')).toBe('false')
    await act(async () => selfSetupBtn.click())
    expect(selfSetupBtn.getAttribute('aria-expanded')).toBe('true')
    expect(container.textContent).toContain('Import OAuth JSON')
    expect(container.textContent).toContain('Google Cloud Console')
    expect(container.textContent).toContain('Microsoft Entra')
  })

  it('never inserts fields while typing an unknown address, and shows plain-English server guidance when DNS finds nothing', async () => {
    const api = installGlassmail({
      discoverMailAccount: vi.fn().mockResolvedValue({ kind: 'manual', domain: 'example.com' })
    })
    useAppStore.setState({
      accounts: [],
      settings: {} as AppSettings,
      refreshAll: vi.fn().mockResolvedValue(undefined),
      showToast: vi.fn()
    })

    await act(async () => root.render(React.createElement(EmptyAccountsWelcome)))
    const inputsBefore = container.querySelectorAll('input').length
    expect(inputsBefore).toBe(1)

    const emailInput = container.querySelector<HTMLInputElement>('input[type="email"]')!
    await act(async () => setInputValue(emailInput, 'sam@example.com'))
    // Typing "@" and a custom domain must NOT inject extra boxes or shift the form
    expect(container.querySelectorAll('input').length).toBe(1)

    await act(async () => container.querySelector('form')!.requestSubmit())
    expect(api.discoverMailAccount).toHaveBeenCalledWith('sam@example.com')

    expect(container.textContent).toContain(
      'We could not find the settings for example.com. Your mail provider can give you two names'
    )
    expect(container.textContent).toContain('Incoming server (IMAP)')
    expect(container.textContent).toContain('Outgoing server (SMTP)')
    expect(container.textContent).toContain('Where EveryBox checks for new mail')
    expect(container.textContent).toContain('Where EveryBox sends mail you write')

    // Password box is always masked; ports/security/calendar sit under closed More settings
    const passInput = container.querySelector<HTMLInputElement>('input[aria-label="Password"]')!
    expect(passInput.type).toBe('password')
    expect(container.querySelector('input[aria-label="Incoming port"]')).toBeNull()
    expect(container.querySelector('input[aria-label="Calendar address (CalDAV)"]')).toBeNull()

    await act(async () => findButton(container, 'More settings')!.click())
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Incoming port"]')?.value).toBe('993')
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Outgoing port"]')?.value).toBe('465')
    expect(container.querySelector('input[aria-label="Calendar address (CalDAV)"]')).not.toBeNull()
    expect(container.querySelector('input[aria-label="Calendar feed (ICS)"]')).not.toBeNull()

    // Toggle separate sending credentials and submit
    const separateToggle = container.querySelector<HTMLButtonElement>('[data-testid="separate-smtp-auth-toggle"]')!
    await act(async () => separateToggle.click())
    await act(async () => {
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Incoming server (IMAP)"]')!, 'imap.example.com')
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Outgoing server (SMTP)"]')!, 'smtp.example.com')
      setInputValue(passInput, 'mail-secret')
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Sending username"]')!, 'send-user')
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Sending password"]')!, 'send-secret')
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Calendar address (CalDAV)"]')!, 'https://cal.example.com')
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Calendar feed (ICS)"]')!, 'https://example.com/team.ics')
    })
    await act(async () => container.querySelector('form')!.requestSubmit())

    expect(api.addImapAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'sam@example.com',
        password: 'mail-secret',
        imapHost: 'imap.example.com',
        imapPort: 993,
        imapSecure: true,
        smtpHost: 'smtp.example.com',
        smtpPort: 465,
        smtpSecure: true,
        smtpSeparateAuth: true,
        smtpUsername: 'send-user',
        smtpPassword: 'send-secret',
        caldavUrl: 'https://cal.example.com',
        icsFeedUrl: 'https://example.com/team.ics'
      })
    )
  })

  it('shows DNS-discovered SRV servers before connecting and only sends password after continuing with them in view', async () => {
    const api = installGlassmail({
      discoverMailAccount: vi.fn().mockResolvedValue({
        kind: 'imap',
        domain: 'studio.example',
        servers: {
          imapHost: 'imap.studio.example',
          imapPort: 993,
          imapSecure: true,
          smtpHost: 'smtp.studio.example',
          smtpPort: 587,
          smtpSecure: false
        }
      } satisfies MailDiscoveryResult)
    })
    useAppStore.setState({
      accounts: [],
      settings: {} as AppSettings,
      refreshAll: vi.fn().mockResolvedValue(undefined),
      showToast: vi.fn()
    })

    await act(async () => root.render(React.createElement(EmptyAccountsWelcome)))
    await act(async () => setInputValue(container.querySelector<HTMLInputElement>('input[type="email"]')!, 'alex@studio.example'))
    await act(async () => container.querySelector('form')!.requestSubmit())

    // Must not connect automatically; discovered server names must be visible in view
    expect(api.addImapAccount).not.toHaveBeenCalled()
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Incoming server (IMAP)"]')?.value).toBe(
      'imap.studio.example'
    )
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Outgoing server (SMTP)"]')?.value).toBe(
      'smtp.studio.example'
    )

    await act(async () => setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Password"]')!, 'my-pass'))
    await act(async () => container.querySelector('form')!.requestSubmit())

    expect(api.addImapAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'alex@studio.example',
        password: 'my-pass',
        imapHost: 'imap.studio.example',
        imapPort: 993,
        imapSecure: true,
        smtpHost: 'smtp.studio.example',
        smtpPort: 587,
        smtpSecure: false
      })
    )
  })

  it('routes Gmail, Microsoft consumer, Google MX, and Microsoft MX addresses to browser sign-in with quiet password fallback and Cancel', async () => {
    let resolveGoogle!: (v: unknown) => void
    let resolveMicrosoft!: (v: unknown) => void
    const api = installGlassmail({
      connectGmail: vi.fn().mockImplementation(() => new Promise((r) => { resolveGoogle = r })),
      connectMicrosoft: vi.fn().mockImplementation(() => new Promise((r) => { resolveMicrosoft = r })),
      discoverMailAccount: vi.fn().mockImplementation(async (email: string) => {
        if (email.endsWith('@gsuite.example')) return { kind: 'google', domain: 'gsuite.example' }
        if (email.endsWith('@m365.example')) return { kind: 'microsoft', domain: 'm365.example' }
        return { kind: 'manual', domain: 'unknown.example' }
      })
    })
    useAppStore.setState({
      accounts: [],
      settings: { hasBuiltInGoogleClient: true } as AppSettings,
      refreshAll: vi.fn().mockResolvedValue(undefined),
      showToast: vi.fn()
    })

    await act(async () => root.render(React.createElement(EmptyAccountsWelcome)))

    // 1. Gmail -> Sign in with Google, Google review note, Cancel, quiet App Password option
    await act(async () => setInputValue(container.querySelector<HTMLInputElement>('input[type="email"]')!, 'pat@gmail.com'))
    await act(async () => container.querySelector('form')!.requestSubmit())
    expect(container.textContent).toContain('Sign in with Google')
    expect(container.textContent).toContain('Go to EveryBox (unsafe)')
    expect(findButton(container, 'Use a Google App Password instead')).toBeDefined()

    await act(async () => findButton(container, 'Sign in with Google')!.click())
    expect(api.connectGmail).toHaveBeenCalledWith('pat@gmail.com')
    const cancelBtn = findButton(container, 'Cancel')!
    expect(cancelBtn).toBeDefined()
    await act(async () => cancelBtn.click())
    expect(api.cancelSignIn).toHaveBeenCalledTimes(1)
    await act(async () => resolveGoogle({ ok: false, error: 'Google sign-in was cancelled.' }))

    // 2. Outlook.com -> Sign in with Microsoft, passes loginHint, Cancel
    await act(async () => findButton(container, 'Back')!.click())
    await act(async () => setInputValue(container.querySelector<HTMLInputElement>('input[type="email"]')!, 'pat@hotmail.com'))
    await act(async () => container.querySelector('form')!.requestSubmit())
    expect(container.textContent).toContain('Sign in with Microsoft')
    await act(async () => findButton(container, 'Sign in with Microsoft')!.click())
    expect(api.connectMicrosoft).toHaveBeenCalledWith('pat@hotmail.com')
    expect(findButton(container, 'Cancel')).toBeDefined()
    await act(async () => resolveMicrosoft({ ok: false, error: 'Microsoft sign-in was cancelled.' }))

    // 3. Google Workspace MX -> Sign in with Google + "Use a password instead"
    await act(async () => findButton(container, 'Back')!.click())
    await act(async () => setInputValue(container.querySelector<HTMLInputElement>('input[type="email"]')!, 'alex@gsuite.example'))
    await act(async () => container.querySelector('form')!.requestSubmit())
    expect(container.textContent).toContain('gsuite.example uses Google for mail')
    expect(findButton(container, 'Use a password instead')).toBeDefined()

    // 4. Microsoft 365 MX -> Sign in with Microsoft + "Use a password instead"
    await act(async () => findButton(container, 'Back')!.click())
    await act(async () => setInputValue(container.querySelector<HTMLInputElement>('input[type="email"]')!, 'alex@m365.example'))
    await act(async () => container.querySelector('form')!.requestSubmit())
    expect(container.textContent).toContain('m365.example uses Microsoft for mail')
    await act(async () => findButton(container, 'Use a password instead')!.click())
    expect(container.querySelector('input[aria-label="Incoming server (IMAP)"]')).not.toBeNull()
  })

  it('connects any known preset provider with only address and password and shows the preset hint', async () => {
    const showToast = vi.fn()
    const api = installGlassmail({
      addImapAccount: vi.fn().mockResolvedValue({
        ok: true,
        accountId: 'imap-fastmail',
        sendError: 'The server refused the connection.'
      })
    })
    useAppStore.setState({
      accounts: [],
      settings: {} as AppSettings,
      refreshAll: vi.fn().mockResolvedValue(undefined),
      showToast
    })

    await act(async () => root.render(React.createElement(EmptyAccountsWelcome)))
    await act(async () => setInputValue(container.querySelector<HTMLInputElement>('input[type="email"]')!, 'jordan@fastmail.com'))
    await act(async () => container.querySelector('form')!.requestSubmit())

    // Asks only for the password, with the existing Fastmail hint (no DNS call needed)
    expect(api.discoverMailAccount).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Fastmail')
    expect(container.textContent).toContain('App Password in Fastmail Settings')
    expect(container.querySelector('input[aria-label="Incoming server (IMAP)"]')).toBeNull()

    await act(async () => setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Password"]')!, 'app-pw-123'))
    await act(async () => container.querySelector('form')!.requestSubmit())

    expect(api.addImapAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'jordan@fastmail.com',
        password: 'app-pw-123',
        imapHost: 'imap.fastmail.com',
        smtpHost: 'smtp.fastmail.com',
        caldavUrl: 'https://caldav.fastmail.com/dav/'
      })
    )
    // Preserves sending check warning toast
    expect(showToast).toHaveBeenCalledWith(
      expect.stringContaining('jordan@fastmail.com receives mail, but sending does not work yet.'),
      undefined,
      20_000
    )
  })

  it('keeps typed fields and password in memory across Back and closing Settings, never writes them to web storage, and clears on connect', async () => {
    const api = installGlassmail({
      discoverMailAccount: vi.fn().mockResolvedValue({ kind: 'manual', domain: 'keep.example' })
    })
    const props = {
      draft: {} as AppSettings,
      setDraft: vi.fn(),
      accounts: [] as Account[],
      settingsOpen: true,
      updateAndSave: vi.fn().mockResolvedValue(true),
      refreshAll: vi.fn().mockResolvedValue(undefined),
      showToast: vi.fn()
    }

    await act(async () => root.render(React.createElement(AccountsTab, props)))
    await act(async () => setInputValue(container.querySelector<HTMLInputElement>('input[type="email"]')!, 'pat@keep.example'))
    await act(async () => container.querySelector('form')!.requestSubmit())

    await act(async () => {
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Incoming server (IMAP)"]')!, 'imap.keep.example')
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Outgoing server (SMTP)"]')!, 'smtp.keep.example')
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Password"]')!, 'in-memory-secret')
    })

    // Password must NEVER be persisted to localStorage or sessionStorage
    expect(JSON.stringify(localStorage)).not.toContain('in-memory-secret')
    expect(JSON.stringify(sessionStorage)).not.toContain('in-memory-secret')

    // Go Back and then Continue again: typed values stay
    await act(async () => findButton(container, 'Back')!.click())
    expect(container.querySelector<HTMLInputElement>('input[type="email"]')?.value).toBe('pat@keep.example')
    await act(async () => container.querySelector('form')!.requestSubmit())
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Incoming server (IMAP)"]')?.value).toBe('imap.keep.example')
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Password"]')?.value).toBe('in-memory-secret')

    // Unmount (simulate closing Settings) and remount (simulate reopening Settings): typed values stay
    await act(async () => root.render(null))
    await act(async () => root.render(React.createElement(AccountsTab, props)))
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Incoming server (IMAP)"]')?.value).toBe('imap.keep.example')
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Outgoing server (SMTP)"]')?.value).toBe('smtp.keep.example')
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Password"]')?.value).toBe('in-memory-secret')

    // Connect succeeds -> draft and password are cleared from memory
    await act(async () => container.querySelector('form')!.requestSubmit())
    expect(api.addImapAccount).toHaveBeenCalledTimes(1)
    expect(useAddAccountDraft.getState().password).toBe('')
    expect(useAddAccountDraft.getState().email).toBe('')
    expect(useAddAccountDraft.getState().step).toBe('email')
  })

  it('clears a typed password when switching to a different domain so credentials do not carry across providers', async () => {
    installGlassmail({
      discoverMailAccount: vi.fn().mockResolvedValue({ kind: 'manual', domain: 'other.example' })
    })
    useAppStore.setState({
      accounts: [],
      settings: {} as AppSettings,
      refreshAll: vi.fn().mockResolvedValue(undefined),
      showToast: vi.fn()
    })

    await act(async () => root.render(React.createElement(EmptyAccountsWelcome)))
    await act(async () => setInputValue(container.querySelector<HTMLInputElement>('input[type="email"]')!, 'pat@fastmail.com'))
    await act(async () => container.querySelector('form')!.requestSubmit())
    await act(async () => setInputValue(container.querySelector<HTMLInputElement>('input[type="password"]')!, 'fastmail-secret'))

    await act(async () => findButton(container, 'Back')!.click())
    await act(async () => setInputValue(container.querySelector<HTMLInputElement>('input[type="email"]')!, 'pat@other.example'))
    await act(async () => container.querySelector('form')!.requestSubmit())

    expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe('')
  })
})
