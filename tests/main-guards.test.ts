import { describe, expect, it } from 'vitest'
import { connectionFailureMessage, localAiDetectUrl, parseAutopilotRule } from '../src/main/security/guards'

describe('local AI detection address', () => {
  const saved = ['http://gpu-box.example.com:11434']

  it('accepts this computer and the addresses already saved in Settings', () => {
    expect(localAiDetectUrl('localhost:11434', saved)).toBe('http://localhost:11434')
    expect(localAiDetectUrl('http://127.0.0.1:1234/v1/', saved)).toBe('http://127.0.0.1:1234/v1')
    expect(localAiDetectUrl('http://[::1]:8080', saved)).toBe('http://[::1]:8080')
    expect(localAiDetectUrl('http://gpu-box.example.com:11434/', saved)).toBe('http://gpu-box.example.com:11434')
  })

  it('refuses any other host, including disguised internal addresses', () => {
    for (const raw of [
      'http://169.254.169.254',
      'http://2852039166',
      'http://[::ffff:a9fe:a9fe]',
      'http://10.0.0.5:8080',
      'http://intranet.example.invalid',
      'http://gpu-box.example.com:9999',
      'file:///etc/hosts',
      42
    ]) {
      expect(localAiDetectUrl(raw, saved)).toBeUndefined()
    }
  })
})

describe('mail server connection errors shown to the page', () => {
  it('replaces the raw socket error or server banner with a short fixed message', () => {
    expect(connectionFailureMessage('connect ECONNREFUSED 10.0.0.5:25')).toBe('The server refused the connection.')
    expect(connectionFailureMessage('getaddrinfo ENOTFOUND fileserver')).toBe('The server name could not be found.')
    expect(connectionFailureMessage('Timed out while connecting')).toBe('The server did not answer in time.')
    expect(connectionFailureMessage('self-signed certificate in chain')).toBe('The server certificate is not trusted.')
    expect(connectionFailureMessage('NO [AUTHENTICATIONFAILED] Invalid credentials')).toBe('The email address or password was not accepted.')
    expect(connectionFailureMessage('220 fileserver ESMTP internal-build-7 ready')).toBe('Could not connect to the mail server.')
  })
})

describe('autopilot rules from the page', () => {
  const rule = {
    name: 'Newsletters',
    prompt: 'move newsletters',
    enabled: true,
    conditions: { fromContains: '@news.example.com' },
    actions: [{ type: 'moveToFolder', folderName: 'Reading' }]
  }

  it('keeps a rule with a condition and a plain folder name', () => {
    const parsed = parseAutopilotRule(rule)
    expect(parsed.conditions).toEqual({ fromContains: '@news.example.com' })
    expect(parsed.actions).toEqual([{ type: 'moveToFolder', folderName: 'Reading' }])
    expect(parsed.allowUnknownSenders).toBe(false)
    expect(parsed.unknownSenderBlockedCount).toBe(0)
  })

  it('defaults allowUnknownSenders to false and only accepts strict boolean true', () => {
    expect(parseAutopilotRule({ ...rule, allowUnknownSenders: true }).allowUnknownSenders).toBe(true)
    expect(parseAutopilotRule({ ...rule, allowUnknownSenders: 'true' }).allowUnknownSenders).toBe(false)
    expect(parseAutopilotRule({ ...rule, allowUnknownSenders: 1 }).allowUnknownSenders).toBe(false)
    expect(parseAutopilotRule({ ...rule, allowUnknownSenders: false }).allowUnknownSenders).toBe(false)
  })

  it('refuses a rule that would match every message', () => {
    expect(() => parseAutopilotRule({ ...rule, conditions: {} })).toThrow()
    expect(() => parseAutopilotRule({ ...rule, conditions: { fromContains: '   ' } })).toThrow()
    expect(() => parseAutopilotRule({ ...rule, conditions: undefined })).toThrow()
  })

  it('refuses folder names with path separators or control characters', () => {
    for (const folderName of ['..\\Inbox', 'a/b', 'Bad\u0000Name', 'Bad\nName', '']) {
      expect(() => parseAutopilotRule({ ...rule, actions: [{ type: 'moveToFolder', folderName }] })).toThrow()
    }
    expect(() => parseAutopilotRule({ ...rule, actions: [{ type: 'explode' }] })).toThrow()
    expect(() => parseAutopilotRule(null)).toThrow()
  })
})
