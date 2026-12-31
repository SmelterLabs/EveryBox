// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { describeOutlookComError } from '../src/main/mail/outlook-com-sync'
import { AddAccountForm } from '../src/renderer/src/components/AddAccountForm'
import { EditAccountForm } from '../src/renderer/src/components/EditAccountForm'
import { EVERYBOX_PRIVACY_POLICY_URL } from '../src/renderer/src/components/GoogleReviewNote'
import { useAddAccountDraft } from '../src/renderer/src/store/addAccountDraft'
import type { Account, AppSettings } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function findButton(scope: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim().includes(text))
}

describe('Classic Outlook plain-English errors and Microsoft sign-in fallback', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    useAddAccountDraft.getState().reset()
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useAddAccountDraft.getState().reset()
    vi.restoreAllMocks()
  })

  it('translates REGDB_E_CLASSNOTREG and other foreseeable COM failures into plain English without leaking raw exceptions', () => {
    const classNotReg = describeOutlookComError(
      'Retrieving the COM class factory for component with CLSID {0006F03A-0000-0000-C000-000000000046} failed due to the following error: 80040154 Class not registered (Exception from HRESULT: 0x80040154 (REGDB_E_CLASSNOTREG)).'
    )
    expect(classNotReg.kind).toBe('not-installed')
    expect(classNotReg.message).toBe(
      'Classic Outlook is not installed on this computer. The new Outlook app from Microsoft cannot be read this way; sign in with Microsoft instead.'
    )

    const notStarted = describeOutlookComError('Operation unavailable (Exception from HRESULT: 0x800401E3 (MK_E_UNAVAILABLE))')
    expect(notStarted.kind).toBe('not-started')
    expect(notStarted.message).toContain('Classic Outlook is not open')
    expect(notStarted.message).not.toMatch(/HRESULT|8004|MK_E_/i)

    const serverExec = describeOutlookComError('Server execution failed (Exception from HRESULT: 0x80080005 (CO_E_SERVER_EXEC_FAILURE))')
    expect(serverExec.kind).toBe('not-started')
    expect(serverExec.message).not.toMatch(/HRESULT|8008|CO_E_/i)

    const noProfile = describeOutlookComError('MAPI_E_UNCONFIGURED (0x8004011C): No profile configured')
    expect(noProfile.kind).toBe('no-profile')
    expect(noProfile.message).toContain('mail profile')
    expect(noProfile.message).not.toMatch(/MAPI_E_|8004/i)

    const accessDenied = describeOutlookComError('Access is denied. (Exception from HRESULT: 0x80070005 (E_ACCESSDENIED))')
    expect(accessDenied.kind).toBe('access-refused')
    expect(accessDenied.message).toContain('blocked')
    expect(accessDenied.message).not.toMatch(/HRESULT|8007|E_ACCESSDENIED/i)

    const timeout = describeOutlookComError(new Error('Classic Outlook did not finish within 30 seconds.'))
    expect(timeout.kind).toBe('timeout')
    expect(timeout.message).toContain('did not answer in time')

    const unknown = describeOutlookComError(new Error('System.Management.Automation.RuntimeException: internal COM fault at line 42'))
    expect(unknown.kind).toBe('other')
    expect(unknown.message).not.toContain('RuntimeException')
    expect(unknown.message).not.toContain('line 42')
    expect(unknown.message).toContain('sign in with Microsoft instead')
  })

  it('shows the plain-English not-installed message with a Sign in with Microsoft instead button that switches steps, and never shows raw thrown errors', async () => {
    const listOutlookStores = vi
      .fn()
      .mockResolvedValueOnce({
        available: false,
        stores: [],
        error:
          'Classic Outlook is not installed on this computer. The new Outlook app from Microsoft cannot be read this way; sign in with Microsoft instead.'
      })
      .mockRejectedValueOnce(new Error('COM CLSID 80040154 REGDB_E_CLASSNOTREG'))

    ;(window as unknown as { glassmail: unknown }).glassmail = {
      listOutlookStores,
      connectMicrosoft: vi.fn().mockResolvedValue({ ok: true })
    }

    useAddAccountDraft.getState().setStep('outlook')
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

    expect(container.textContent).toContain(
      'Classic Outlook is not installed on this computer. The new Outlook app from Microsoft cannot be read this way; sign in with Microsoft instead.'
    )
    const msBtn = findButton(container, 'Sign in with Microsoft instead')!
    expect(msBtn).toBeDefined()

    // Clicking "Sign in with Microsoft instead" routes cleanly to the Microsoft sign-in step
    await act(async () => msBtn.click())
    expect(useAddAccountDraft.getState().step).toBe('microsoft')
    expect(container.textContent).toContain('Sign in with Microsoft')

    // Even if listOutlookStores throws an unexpected raw exception, no raw COM text reaches the UI
    await act(async () => useAddAccountDraft.getState().setStep('outlook'))
    expect(container.textContent).not.toContain('REGDB_E_CLASSNOTREG')
    expect(container.textContent).not.toContain('80040154')
    expect(findButton(container, 'Sign in with Microsoft instead')).toBeDefined()
  })
})

describe('Google sign-in note: order, privacy facts, privacy policy link, and parity across Add and Edit', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    useAddAccountDraft.getState().reset()
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useAddAccountDraft.getState().reset()
    vi.restoreAllMocks()
  })

  it('shows the exact same note in Add and Edit, explains why first, states access/limits & password safety, links to privacy policy, then gives click steps', async () => {
    const openExternal = vi.fn().mockResolvedValue({ ok: true })
    ;(window as unknown as { glassmail: unknown }).glassmail = {
      openExternal,
      connectGmail: vi.fn().mockResolvedValue({ ok: true })
    }

    const settings = { hasBuiltInGoogleClient: true } as AppSettings

    // 1. Add account (Google step)
    useAddAccountDraft.getState().setStep('google')
    await act(async () =>
      root.render(
        React.createElement(AddAccountForm, {
          context: 'welcome',
          accounts: [],
          settings,
          refreshAll: vi.fn().mockResolvedValue(undefined),
          showToast: vi.fn()
        })
      )
    )
    const addNoteEl = container.querySelector<HTMLElement>('[data-testid="google-review-note"]')!
    expect(addNoteEl).not.toBeNull()
    const addText = addNoteEl.textContent || ''

    // Why Google shows it comes FIRST, before what to click
    const whyIndex = addText.indexOf('EveryBox is a new app')
    const passwordIndex = addText.indexOf('password only on Google')
    const accessIndex = addText.indexOf('cannot see your Google password')
    const clickIndex = addText.indexOf('Go to EveryBox (unsafe)')
    expect(whyIndex).toBeGreaterThan(-1)
    expect(passwordIndex).toBeGreaterThan(whyIndex)
    expect(accessIndex).toBeGreaterThan(whyIndex)
    expect(clickIndex).toBeGreaterThan(accessIndex)
    expect(addText).toContain('Google has not finished checking it yet')
    expect(addText).toContain('Gmail and Google Calendar')
    expect(addText).toContain('Drive files')

    // Privacy policy link opens the public privacy policy URL
    const privacyBtn = findButton(addNoteEl, 'Privacy policy')!
    expect(privacyBtn).toBeDefined()
    await act(async () => privacyBtn.click())
    expect(openExternal).toHaveBeenCalledWith(EVERYBOX_PRIVACY_POLICY_URL)

    // 2. Edit account (Gmail account) shows the EXACT same text
    const gmailAcc: Account = {
      id: 'gmail-1',
      provider: 'gmail',
      name: 'Personal',
      email: 'alex@gmail.com',
      color: '#3b82f6',
      signatureHtml: '',
      isEnabled: true,
      isDemo: false,
      calendarEnabled: true,
      syncStatus: 'idle'
    }
    await act(async () =>
      root.render(
        React.createElement(EditAccountForm, {
          account: gmailAcc,
          settings,
          onClose: vi.fn(),
          refreshAll: vi.fn().mockResolvedValue(undefined),
          showToast: vi.fn()
        })
      )
    )
    const editNoteEl = container.querySelector<HTMLElement>('[data-testid="google-review-note"]')!
    expect(editNoteEl).not.toBeNull()
    expect(editNoteEl.textContent).toBe(addText)
  })
})
