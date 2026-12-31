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
import { useAddAccountDraft } from '../src/renderer/src/store/addAccountDraft'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import { MAIL_PROVIDER_PRESETS } from '../src/renderer/src/utils/mailPresets'
import type { Account } from '../src/shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function setInput(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

/** Walks the welcome screen's address-first flow and returns what it asks the main process to save. */
async function connectFromWelcome(opts: {
  email: string
  password: string
  gmailAppPassword?: boolean
  manualHosts?: { imapHost: string; smtpHost: string; imapPort: string; smtpPort: string }
}): Promise<Record<string, unknown>> {
  useAddAccountDraft.getState().reset()
  const addImapAccount = vi.fn().mockResolvedValue({ ok: true })
  const discoverMailAccount = vi.fn().mockResolvedValue({ kind: 'manual', domain: opts.email.split('@')[1] || '' })
  ;(window as unknown as { glassmail: unknown }).glassmail = { addImapAccount, discoverMailAccount }
  useAppStore.setState({ refreshAll: vi.fn().mockResolvedValue(undefined), showToast: vi.fn() })
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const findBtn = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(label))!

  await act(async () => root.render(React.createElement(EmptyAccountsWelcome)))
  await act(async () => setInput(container.querySelector<HTMLInputElement>('input[type="email"]')!, opts.email))
  await act(async () => container.querySelector('form')!.requestSubmit())

  if (opts.gmailAppPassword) {
    await act(async () => findBtn('Use a Google App Password instead').click())
  }
  if (opts.manualHosts) {
    await act(async () => {
      setInput(container.querySelector<HTMLInputElement>('[aria-label="Incoming server (IMAP)"]')!, opts.manualHosts!.imapHost)
      setInput(container.querySelector<HTMLInputElement>('[aria-label="Outgoing server (SMTP)"]')!, opts.manualHosts!.smtpHost)
    })
    await act(async () => findBtn('More settings').click())
    await act(async () => {
      setInput(container.querySelector<HTMLInputElement>('[aria-label="Incoming port"]')!, opts.manualHosts!.imapPort)
      setInput(container.querySelector<HTMLInputElement>('[aria-label="Outgoing port"]')!, opts.manualHosts!.smtpPort)
    })
  }

  await act(async () => setInput(container.querySelector<HTMLInputElement>('input[type="password"]')!, opts.password))
  await act(async () => container.querySelector('form')!.requestSubmit())
  await act(async () => root.unmount())
  container.remove()
  useAddAccountDraft.getState().reset()
  return addImapAccount.mock.calls[0][0]
}

describe('an account added from the welcome screen', () => {
  it.each(MAIL_PROVIDER_PRESETS.filter((p) => p.domains.length > 0).map((p) => [p.label, p] as const))(
    'is saved with the encryption that the ports of %s use',
    async (_label, preset) => {
      const saved = await connectFromWelcome({
        email: `person@${preset.domains[0]}`,
        password: 'not-a-secret',
        gmailAppPassword: preset.id === 'gmail-imap'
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
      email: 'person@example.com',
      password: 'not-a-secret',
      manualHosts: {
        imapHost: 'imap.example.com',
        smtpHost: 'smtp.example.com',
        imapPort,
        smtpPort
      }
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
