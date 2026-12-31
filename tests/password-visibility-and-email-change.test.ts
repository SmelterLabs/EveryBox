// @vitest-environment jsdom
import React, { act } from 'react'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import type { SecretStore } from '../src/main/security/secrets'
import { AddAccountForm } from '../src/renderer/src/components/AddAccountForm'
import { EditAccountForm } from '../src/renderer/src/components/EditAccountForm'
import { AccountsTab } from '../src/renderer/src/components/settings/AccountsTab'
import { useAddAccountDraft } from '../src/renderer/src/store/addAccountDraft'
import type { Account, AppSettings } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function setInputValue(el: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

function findButton(scope: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)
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
    smtpSeparateAuth: true,
    smtpUsername: 'send@example.com',
    hasSmtpPassword: true,
    caldavUrl: 'https://caldav.example.com',
    caldavUsername: 'cal@example.com',
    hasCaldavPassword: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    ...overrides
  }
}

describe('Password show/hide toggle, stored-password isolation, and server-step email Change link', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    useAddAccountDraft.getState().reset()
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    Element.prototype.scrollIntoView = vi.fn()
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useAddAccountDraft.getState().reset()
    vi.restoreAllMocks()
  })

  it('provides accessible, keyboard-reachable show/hide toggles for mail, sending, and calendar passwords in AddAccountForm, and hides again on Back or Connect', async () => {
    const addImapAccount = vi.fn().mockResolvedValue({
      ok: true,
      accountId: 'imap-new',
      checks: [{ part: 'incoming', status: 'ok', summary: 'Mail arrives' }]
    })
    ;(window as unknown as { glassmail: unknown }).glassmail = {
      discoverMailAccount: vi.fn().mockResolvedValue({ kind: 'manual', domain: 'example.com' }),
      addImapAccount
    }

    await act(async () =>
      root.render(
        React.createElement(AddAccountForm, {
          context: 'settings',
          accounts: [],
          settings: {} as AppSettings,
          refreshAll: vi.fn().mockResolvedValue(undefined),
          showToast: vi.fn()
        })
      )
    )

    // Go to server-names step via email Continue
    await act(async () =>
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Email address"]')!, 'alxe@example.com')
    )
    await act(async () => container.querySelector('form')!.requestSubmit())

    // Expand More settings + separate sending toggle so all 3 password inputs are rendered
    await act(async () => findButton(container, 'More settings')!.click())
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="separate-smtp-auth-toggle"]')!.click()
    )

    const mailPass = container.querySelector<HTMLInputElement>('input[aria-label="Password"]')!
    const smtpPass = container.querySelector<HTMLInputElement>('input[aria-label="Sending password"]')!
    const calPass = container.querySelector<HTMLInputElement>('input[aria-label="Calendar password"]')!

    await act(async () => {
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Incoming server (IMAP)"]')!, 'imap.example.com')
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Outgoing server (SMTP)"]')!, 'smtp.example.com')
      setInputValue(mailPass, 'mail-typed-123')
      setInputValue(smtpPass, 'smtp-typed-456')
      setInputValue(calPass, 'cal-typed-789')
    })

    // Hidden by default with clear screen-reader labels naming which password and state
    expect(mailPass.type).toBe('password')
    expect(smtpPass.type).toBe('password')
    expect(calPass.type).toBe('password')

    const mailToggle = container.querySelector<HTMLButtonElement>('button[aria-label="Show password (currently hidden)"]')!
    const smtpToggle = container.querySelector<HTMLButtonElement>('button[aria-label="Show sending password (currently hidden)"]')!
    const calToggle = container.querySelector<HTMLButtonElement>('button[aria-label="Show calendar password (currently hidden)"]')!
    expect(mailToggle).not.toBeNull()
    expect(smtpToggle).not.toBeNull()
    expect(calToggle).not.toBeNull()
    expect(mailToggle.tabIndex).toBeGreaterThanOrEqual(0)
    expect(mailToggle.getAttribute('aria-pressed')).toBe('false')

    // Reveal all three and verify aria-label & aria-pressed update
    await act(async () => {
      mailToggle.click()
      smtpToggle.click()
      calToggle.click()
    })
    expect(mailPass.type).toBe('text')
    expect(smtpPass.type).toBe('text')
    expect(calPass.type).toBe('text')
    expect(mailToggle.getAttribute('aria-label')).toBe('Hide password (currently shown)')
    expect(mailToggle.getAttribute('aria-pressed')).toBe('true')
    expect(smtpToggle.getAttribute('aria-label')).toBe('Hide sending password (currently shown)')
    expect(calToggle.getAttribute('aria-label')).toBe('Hide calendar password (currently shown)')

    // Server-names step displays the email clearly with a "Change" link that goes back keeping everything typed
    const emailSummary = container.querySelector('[data-testid="add-account-email-summary"]')!
    expect(emailSummary).not.toBeNull()
    expect(emailSummary.textContent).toContain('alxe@example.com')
    const changeBtn = findButton(emailSummary, 'Change')!
    expect(changeBtn).toBeDefined()

    await act(async () => changeBtn.click())
    const step1Email = container.querySelector<HTMLInputElement>('input[aria-label="Email address"]')!
    expect(step1Email.value).toBe('alxe@example.com')

    // Fix local-part typo and return -> everything typed is kept, AND all password boxes are hidden again
    await act(async () => setInputValue(step1Email, 'alex@example.com'))
    await act(async () => container.querySelector('form')!.requestSubmit())

    expect(container.querySelector('[data-testid="add-account-email-summary"]')?.textContent).toContain('alex@example.com')
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Incoming server (IMAP)"]')?.value).toBe('imap.example.com')
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Outgoing server (SMTP)"]')?.value).toBe('smtp.example.com')
    const mailPassAfter = container.querySelector<HTMLInputElement>('input[aria-label="Password"]')!
    const smtpPassAfter = container.querySelector<HTMLInputElement>('input[aria-label="Sending password"]')!
    const calPassAfter = container.querySelector<HTMLInputElement>('input[aria-label="Calendar password"]')!
    expect(mailPassAfter.value).toBe('mail-typed-123')
    expect(smtpPassAfter.value).toBe('smtp-typed-456')
    expect(calPassAfter.value).toBe('cal-typed-789')
    expect(mailPassAfter.type).toBe('password')
    expect(smtpPassAfter.type).toBe('password')
    expect(calPassAfter.type).toBe('password')

    // Reveal again, then Connect -> after clicking Add another account and returning, passwords start hidden
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Show password (currently hidden)"]')!.click()
    )
    expect(mailPassAfter.type).toBe('text')
    await act(async () => container.querySelector('form')!.requestSubmit())
    expect(addImapAccount).toHaveBeenCalledTimes(1)
    await act(async () => findButton(container, 'Add another account')!.click())
    await act(async () => findButton(container, 'Another provider')!.click())
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Password"]')?.type).toBe('password')
  })

  it('never sends or reveals stored passwords in EditAccountForm, only shows newly typed values, and hides again after saving or closing', async () => {
    // 1. Verify DB + SecretStore projection never puts stored secrets on the Account sent to the page
    const dir = mkdtempSync(join(tmpdir(), 'everybox-stored-pass-'))
    const db = new GlassmailDB(dir)
    try {
      const storedAcc = makeAccount({ hasSmtpPassword: undefined, hasCaldavPassword: undefined })
      db.upsertAccount(storedAcc)
      const secretValues = new Map<string, string>([
        [`imap_pass:${storedAcc.id}`, 'STORED-MAIL-SECRET-NEVER-LEAK'],
        [`smtp_pass:${storedAcc.id}`, 'STORED-SMTP-SECRET-NEVER-LEAK'],
        [`caldav_pass:${storedAcc.id}`, 'STORED-CALDAV-SECRET-NEVER-LEAK']
      ])
      const secrets = {
        get: (k: string) => secretValues.get(k) ?? null,
        has: (k: string) => secretValues.has(k)
      } as unknown as SecretStore

      const pageAccounts = db.listAccounts().map((a) =>
        a.provider === 'imap' && !a.isDemo
          ? {
              ...a,
              hasSmtpPassword: secrets.has(`smtp_pass:${a.id}`),
              hasCaldavPassword: secrets.has(`caldav_pass:${a.id}`)
            }
          : a
      )
      const serialized = JSON.stringify(pageAccounts)
      expect(serialized).not.toContain('STORED-MAIL-SECRET-NEVER-LEAK')
      expect(serialized).not.toContain('STORED-SMTP-SECRET-NEVER-LEAK')
      expect(serialized).not.toContain('STORED-CALDAV-SECRET-NEVER-LEAK')
      expect(pageAccounts[0].hasSmtpPassword).toBe(true)
      expect(pageAccounts[0].hasCaldavPassword).toBe(true)

      // 2. Render EditAccountForm with that page account and click Show on every password box
      const editAccount = vi.fn().mockResolvedValue({ ok: true })
      ;(window as unknown as { glassmail: unknown }).glassmail = {
        editAccount,
        getContactCount: vi.fn().mockResolvedValue(0)
      }

      await act(async () =>
        root.render(
          React.createElement(EditAccountForm, {
            account: pageAccounts[0],
            settings: {} as AppSettings,
            onClose: vi.fn(),
            refreshAll: vi.fn().mockResolvedValue(undefined),
            showToast: vi.fn()
          })
        )
      )

      const mailInput = container.querySelector<HTMLInputElement>('input[aria-label="Password"]')!
      const smtpInput = container.querySelector<HTMLInputElement>('input[aria-label="Sending password"]')!
      const calInput = container.querySelector<HTMLInputElement>('input[aria-label="Calendar password"]')!

      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="Show password (currently hidden)"]')!.click()
        container.querySelector<HTMLButtonElement>('button[aria-label="Show sending password (currently hidden)"]')!.click()
        container.querySelector<HTMLButtonElement>('button[aria-label="Show calendar password (currently hidden)"]')!.click()
      })

      // Even with Show active on all 3 boxes, stored passwords cannot be shown (values are empty)
      expect(mailInput.type).toBe('text')
      expect(smtpInput.type).toBe('text')
      expect(calInput.type).toBe('text')
      expect(mailInput.value).toBe('')
      expect(smtpInput.value).toBe('')
      expect(calInput.value).toBe('')
      expect(container.innerHTML).not.toContain('STORED-MAIL-SECRET-NEVER-LEAK')
      expect(container.innerHTML).not.toContain('STORED-SMTP-SECRET-NEVER-LEAK')
      expect(container.innerHTML).not.toContain('STORED-CALDAV-SECRET-NEVER-LEAK')

      // Typing a new password shows ONLY what was typed now, then hides again after Save
      await act(async () => setInputValue(mailInput, 'fresh-typed-pw'))
      expect(mailInput.value).toBe('fresh-typed-pw')
      await act(async () => container.querySelector('form')!.requestSubmit())
      expect(editAccount).toHaveBeenCalledTimes(1)
      expect(mailInput.type).toBe('password')
      expect(smtpInput.type).toBe('password')
      expect(calInput.type).toBe('password')

      // Closing and reopening Edit via AccountsTab starts with password hidden again
      await act(async () =>
        root.render(
          React.createElement(AccountsTab, {
            draft: {} as AppSettings,
            setDraft: vi.fn(),
            accounts: pageAccounts,
            initialEditAccountId: pageAccounts[0].id,
            settingsOpen: true,
            updateAndSave: vi.fn().mockResolvedValue(true),
            refreshAll: vi.fn().mockResolvedValue(undefined),
            showToast: vi.fn()
          })
        )
      )
      await act(async () =>
        container.querySelector<HTMLButtonElement>('button[aria-label="Show password (currently hidden)"]')!.click()
      )
      expect(container.querySelector<HTMLInputElement>('input[aria-label="Password"]')?.type).toBe('text')
      await act(async () => findButton(container, 'Cancel')!.click())
      await act(async () =>
        container.querySelector<HTMLButtonElement>('button[aria-label="Edit alex@example.com"]')!.click()
      )
      expect(container.querySelector<HTMLInputElement>('input[aria-label="Password"]')?.type).toBe('password')
    } finally {
      ;(db as unknown as { db: { close(): void } }).db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
