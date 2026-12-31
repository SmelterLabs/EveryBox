// @vitest-environment jsdom
import React, { act } from 'react'
import { createServer, type AddressInfo } from 'net'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { testImapConnection } from '../src/main/mail/imap-sync'
import { connectionFailureMessage } from '../src/main/security/guards'
import { AccountsTab } from '../src/renderer/src/components/settings/AccountsTab'
import { useAddAccountDraft } from '../src/renderer/src/store/addAccountDraft'
import type { AppSettings } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('a mail server that refuses the password', () => {
  it('is reported as a wrong password, not as a failed connection', async () => {
    const server = createServer((socket) => {
      socket.on('error', () => undefined)
      socket.write('* OK [CAPABILITY IMAP4rev1] ready\r\n')
      socket.on('data', (chunk) => {
        for (const line of chunk.toString('latin1').split('\r\n').filter(Boolean)) {
          const [tag, command] = line.split(' ')
          if (/^LOGIN$/i.test(command)) socket.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n`)
          else if (/^CAPABILITY$/i.test(command)) socket.write(`* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`)
          else socket.write(`${tag} OK done\r\n`)
        }
      })
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const { port } = server.address() as AddressInfo
    const res = await testImapConnection({ host: '127.0.0.1', port, secure: false, user: 'pat@example.com', pass: 'wrong' })
    await new Promise((done) => server.close(done))
    expect(res.ok).toBe(false)
    expect(connectionFailureMessage(res.error)).toBe('The email address or password was not accepted.')
  })
})

describe('connecting Gmail with a password in Settings', () => {
  it.each([
    ['is refused', async () => ({ ok: false, error: 'Google did not accept this password.' }), 'Google did not accept this password.'],
    ['breaks', async () => Promise.reject(new Error('Something broke')), 'Something broke']
  ])('shows the reason in the form when it %s', async (_label, addImapAccount, message) => {
    useAddAccountDraft.getState().reset()
    const openExternal = vi.fn().mockResolvedValue({ ok: true })
    ;(window as unknown as { glassmail: unknown }).glassmail = {
      addImapAccount,
      openExternal,
      getContactCount: async () => 0
    }
    Element.prototype.scrollIntoView = vi.fn()
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const button = (text: string): HTMLButtonElement =>
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text))!
    await act(async () =>
      root.render(
        React.createElement(AccountsTab, {
          draft: {} as AppSettings,
          setDraft: vi.fn(),
          accounts: [],
          settingsOpen: true,
          updateAndSave: vi.fn().mockResolvedValue(true),
          refreshAll: vi.fn().mockResolvedValue(undefined),
          showToast: vi.fn()
        })
      )
    )
    const emailInput = container.querySelector<HTMLInputElement>('input[type="email"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(emailInput, 'pat@gmail.com')
      emailInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => container.querySelector('form')!.requestSubmit())
    await act(async () => button('Use a Google App Password instead').click())

    const passInput = container.querySelector<HTMLInputElement>('input[type="password"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(passInput, 'my normal password')
      passInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => container.querySelector('form')!.requestSubmit())
    expect(container.querySelector('form [role="alert"]')?.textContent).toBe(message)
    expect(button('Connect').disabled).toBe(false)

    await act(async () => button('Create an App Password').click())
    expect(openExternal).toHaveBeenCalledWith('https://myaccount.google.com/apppasswords')
    await act(async () => root.unmount())
    container.remove()
    useAddAccountDraft.getState().reset()
  })
})
