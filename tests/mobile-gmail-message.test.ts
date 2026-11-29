import { describe, expect, it } from 'vitest'
import { buildPlainTextMessage } from '../apps/mobile/src/sync/mimeMessage'

const base = { fromEmail: 'me@example.com', to: ['partner@example.com'], subject: 'Hello', bodyText: 'Hi there' }

const headersOf = (raw: string) => raw.slice(0, raw.indexOf('\r\n\r\n')).split('\r\n')

describe('Gmail outgoing message headers', () => {
  it('keeps a line break in a received subject from starting a new header', () => {
    const raw = buildPlainTextMessage({ ...base, subject: 'Re: Invoice\r\nBcc: copy@example.invalid\n\0' })
    const headers = headersOf(raw)
    expect(headers.some((h) => h.startsWith('Bcc'))).toBe(false)
    expect(headers).toContain('Subject: Re: InvoiceBcc: copy@example.invalid')
  })

  it('refuses a recipient that is a list, has a display name or carries a line break', () => {
    for (const to of ['partner@example.com, copy@example.invalid', 'Partner <partner@example.com>', 'partner@example.com\r\nBcc: copy@example.invalid', 'not-an-address']) {
      expect(() => buildPlainTextMessage({ ...base, to: [to] })).toThrow(/valid email address/)
    }
  })

  it('accepts plain recipients and joins them with commas', () => {
    const raw = buildPlainTextMessage({ ...base, to: ['a@example.com', ' b@mail.example.org '], cc: ['c@example.com'] })
    expect(headersOf(raw)).toEqual(expect.arrayContaining(['To: a@example.com, b@mail.example.org', 'Cc: c@example.com']))
  })

  it('RFC 2047 encodes a subject that is not plain ASCII in short encoded words', () => {
    const subject = 'Café plans for the weekend — ' + 'ü'.repeat(40)
    const raw = buildPlainTextMessage({ ...base, subject })
    const lines = headersOf(raw)
    const start = lines.findIndex((h) => h.startsWith('Subject: '))
    const folded = [lines[start].slice('Subject: '.length), ...lines.slice(start + 1).filter((l) => l.startsWith(' '))]
    expect(folded.length).toBeGreaterThan(1)
    const decoded = folded
      .map((w) => w.trim().match(/^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/)![1])
      .map((b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)))
      .map((bytes) => new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      .join('')
    expect(decoded).toBe(subject)
    for (const w of folded) expect(w.trim().length).toBeLessThanOrEqual(75)
  })

  it('writes In-Reply-To only for a well-formed message id', () => {
    expect(headersOf(buildPlainTextMessage({ ...base, inReplyTo: '<root@example.com>' }))).toContain('In-Reply-To: <root@example.com>')
    expect(buildPlainTextMessage({ ...base, inReplyTo: 'junk value' })).not.toContain('In-Reply-To')
  })
})
