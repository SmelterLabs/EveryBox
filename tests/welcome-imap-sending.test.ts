// @vitest-environment jsdom
import React, { act } from 'react'
import { mkdtempSync, rmSync } from 'fs'
import { createServer, type AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { sendImapSmtpMessage } from '../src/main/mail/imap-sync'
import type { SecretStore } from '../src/main/security/secrets'
import { EmptyAccountsWelcome } from '../src/renderer/src/components/EmptyAccountsWelcome'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import { MAIL_PROVIDER_PRESETS } from '../src/renderer/src/utils/mailPresets'
import type { Account } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Fills in the welcome screen's IMAP form and returns what it asks the main process to save. */
async function connectFromWelcome(fields: Record<string, string>): Promise<Record<string, unknown>> {
  const addImapAccount = vi.fn().mockResolvedValue({ ok: true })
  ;(window as unknown as { glassmail: unknown }).glassmail = { addImapAccount }
  useAppStore.setState({ refreshAll: vi.fn().mockResolvedValue(undefined), showToast: vi.fn() })
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  await act(async () => root.render(React.createElement(EmptyAccountsWelcome)))
  const open = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Connect IMAP'))!
  await act(async () => open.click())
  for (const [selector, value] of Object.entries(fields)) {
    const input = container.querySelector<HTMLInputElement>(selector)!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  await act(async () => container.querySelector('form')!.requestSubmit())
  await act(async () => root.unmount())
  container.remove()
  return addImapAccount.mock.calls[0][0]
}

describe('an account added from the welcome screen', () => {
  it.each(MAIL_PROVIDER_PRESETS.filter((p) => p.domains.length > 0).map((p) => [p.label, p] as const))(
    'is saved with the encryption that the ports of %s use',
    async (_label, preset) => {
      const saved = await connectFromWelcome({
        'input[type="email"]': `person@${preset.domains[0]}`,
        'input[type="password"]': 'not-a-secret'
      })
      expect(saved).toMatchObject({
        smtpHost: preset.smtpHost,
        smtpPort: preset.smtpPort,
        smtpSecure: preset.smtpPort === 465,
        imapSecure: preset.imapPort === 993
      })
      if (preset.id === 'icloud') expect(saved).toMatchObject({ smtpPort: 587, smtpSecure: false, imapSecure: true })
    }
  )

  it.each([
    ['993', '587', true, false],
    ['143', '465', false, true]
  ])('follows the typed ports %s and %s for a custom server', async (imapPort, smtpPort, imapSecure, smtpSecure) => {
    const saved = await connectFromWelcome({
      'input[type="email"]': 'person@example.com',
      'input[type="password"]': 'not-a-secret',
      '[aria-label="IMAP host"]': 'imap.example.com',
      '[aria-label="SMTP host"]': 'smtp.example.com',
      '[aria-label="IMAP port"]': imapPort,
      '[aria-label="SMTP port"]': smtpPort
    })
    expect(saved).toMatchObject({ imapSecure, smtpSecure })
  })
})

describe('an account an earlier version saved from the welcome screen', () => {
  const saved = (id: string, smtpPort: number): Account => ({
    id,
    provider: 'imap',
    name: 'Home',
    email: `${id}@example.com`,
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    imapHost: 'imap.example.com',
    imapPort: 993,
    smtpHost: '127.0.0.1',
    smtpPort
    // Neither flag, as the welcome screen left them out
  })

  it('sends over STARTTLS on port 587, and never signs in when that is not offered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'everybox-welcome-'))
    const db = new GlassmailDB(dir)
    db.upsertAccount(saved('a', 587))
    db.upsertAccount(saved('b', 465))
    const account = db.getAccount('a')!
    expect(account.smtpSecure).toBe(false)
    expect(db.getAccount('b')!.smtpSecure).toBe(true)
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })

    const received: string[] = []
    const server = createServer((socket) => {
      socket.write('220 test\r\n')
      socket.on('error', () => undefined)
      socket.on('data', (chunk) => {
        const line = chunk.toString('latin1').trim()
        received.push(line)
        // Takes a password in the clear, and has no STARTTLS
        socket.write(/^EHLO/i.test(line) ? '250-test\r\n250 AUTH PLAIN LOGIN\r\n' : '502 no\r\n')
      })
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const smtpPort = (server.address() as AddressInfo).port
    const secrets = { get: () => 'not-a-secret' } as unknown as SecretStore
    const payload = { accountId: 'a', to: ['pat@example.org'], subject: 'Hi', bodyText: 'Hi', bodyHtml: '' }
    await expect(sendImapSmtpMessage({ ...account, smtpPort }, secrets, payload)).rejects.toThrow(/STARTTLS/)
    await new Promise((done) => server.close(done))
    expect(received[0]).toMatch(/^EHLO/)
    expect(received).toContain('STARTTLS')
    expect(received.some((line) => /^AUTH/i.test(line))).toBe(false)
  })
})
