import { describe, expect, it } from 'vitest'
import type { Account, AISettings } from '../src/shared/types'
import { newCredentialDestinations, newRemoteAiHosts, parseSendEmailPayload } from '../src/main/security/ipc-input'

const message = {
  accountId: 'acc-1',
  to: ['a@example.com'],
  subject: 'Hello',
  bodyHtml: '<p>Hi</p>',
  bodyText: 'Hi'
}

describe('parseSendEmailPayload', () => {
  it('accepts an ordinary message and keeps only known fields', () => {
    const parsed = parseSendEmailPayload({ ...message, cc: ['b@example.com'], extra: 'ignored' })
    expect(parsed).toMatchObject({ ...message, cc: ['b@example.com'] })
    expect('extra' in parsed).toBe(false)
  })

  // The mail library reads a file when a body is an object like { path: '...' }
  it.each([
    ['bodyText', { path: 'C:/secret.txt' }],
    ['bodyHtml', { path: 'C:/secret.txt' }],
    ['bodyHtml', { href: 'https://example.com' }],
    ['subject', { toString: 'x' }],
    ['to', 'a@example.com'],
    ['to', [{ address: 'a@example.com' }]],
    ['cc', [42]],
    ['accountId', 7],
    ['scheduleAt', '2030-01-01'],
    ['attachments', [{ id: 'a', filename: 'a.txt', mimeType: 'text/plain', size: 1, localPath: { path: 'x' } }]]
  ])('rejects a non-text %s', (field, value) => {
    expect(() => parseSendEmailPayload({ ...message, [field]: value })).toThrow(TypeError)
  })

  it('rejects something that is not a message at all', () => {
    expect(() => parseSendEmailPayload(null)).toThrow(TypeError)
    expect(() => parseSendEmailPayload('send')).toThrow(TypeError)
  })
})

const account = {
  id: 'acc-1',
  provider: 'imap',
  email: 'me@example.com',
  name: 'Me',
  imapHost: 'imap.example.com',
  imapPort: 993,
  imapSecure: true,
  smtpHost: 'smtp.example.com',
  caldavUrl: 'https://dav.example.com/cal/'
} as Account

describe('newCredentialDestinations', () => {
  it('is empty when only cosmetic fields change', () => {
    expect(newCredentialDestinations(account, { ...account, name: 'Work', imapHost: 'IMAP.example.com' })).toEqual([])
  })

  it('names a new incoming, outgoing or calendar server', () => {
    expect(newCredentialDestinations(account, { ...account, imapHost: 'imap.other.test' })).toHaveLength(1)
    expect(newCredentialDestinations(account, { ...account, smtpHost: 'smtp.other.test' })).toHaveLength(1)
    expect(newCredentialDestinations(account, { ...account, caldavUrl: 'https://dav.other.test/cal/' })).toHaveLength(1)
    expect(newCredentialDestinations(account, { ...account, caldavUrl: 'https://dav.example.com/other/' })).toEqual([])
  })

  it('flags encryption being switched off together with a port change', () => {
    expect(newCredentialDestinations(account, { ...account, imapSecure: false, imapPort: 143 })).toHaveLength(1)
  })
})

const ai = { provider: 'ollama', ollamaUrl: 'http://localhost:11434', lmStudioUrl: 'http://localhost:1234' } as AISettings

describe('newRemoteAiHosts', () => {
  it('is empty for unchanged or local addresses', () => {
    expect(newRemoteAiHosts(ai, ai)).toEqual([])
    expect(newRemoteAiHosts(ai, { ...ai, ollamaUrl: 'http://127.0.0.1:9999', localOpenAiUrl: 'http://[::1]:8080/v1' })).toEqual([])
  })

  it('names an address that is not on this computer', () => {
    expect(newRemoteAiHosts(ai, { ...ai, localOpenAiUrl: 'https://ai.other.test/v1' })).toEqual(['ai.other.test'])
    expect(newRemoteAiHosts(ai, { ...ai, ollamaUrl: 'http://192.168.1.20:11434' })).toEqual(['192.168.1.20:11434'])
  })

  it('does not ask again for a remote address already in use', () => {
    const remote = { ...ai, localOpenAiUrl: 'https://ai.other.test/v1' }
    expect(newRemoteAiHosts(remote, { ...remote, ollamaModel: 'x' })).toEqual([])
  })

  it('rejects an address that is not http or https', () => {
    expect(() => newRemoteAiHosts(ai, { ...ai, ollamaUrl: 'file:///C:/x' })).toThrow(TypeError)
    expect(() => newRemoteAiHosts(ai, { ...ai, ollamaUrl: 'not a url' })).toThrow(TypeError)
  })
})
