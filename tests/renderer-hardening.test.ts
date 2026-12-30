// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import type { Message } from '../packages/shared/src/types'
import { buildQuotedMessageContext, formatQuotedReplyHtml } from '../src/renderer/src/utils/replyHelper'
import { sanitizeEmailHtml } from '../src/renderer/src/utils/sanitizeHtml'
import { getMeetingProviderLabel, meetingLinkHost } from '../src/renderer/src/components/calendar/eventUtils'
import { displayFileName } from '../src/renderer/src/utils/displayText'

function message(bodyHtml: string): Message {
  return {
    from: { name: 'Sender', email: 'sender@example.com' },
    to: [{ email: 'me@example.com' }],
    cc: [],
    date: 0,
    subject: 'Hello',
    bodyHtml,
    bodyText: 'Hello'
  } as unknown as Message
}

describe('quoted mail in replies and forwards', () => {
  const original =
    '<html><head><style>p:first-child{display:none}</style></head><body>' +
    '<style>.x{color:red}</style><p style="color:blue">Quoted text</p>' +
    '<img src="https://example.com/a.png"></body></html>'

  it('drops style elements so the quote cannot restyle the rest of the message', () => {
    const quoted = buildQuotedMessageContext(message(original), 'Hello')
    const outgoing = sanitizeEmailHtml(formatQuotedReplyHtml({ ...quoted, isForward: true })).html
    expect(outgoing).not.toContain('<style')
    expect(outgoing).not.toContain('display:none')
  })

  it('keeps inline styles and remote images in the quote', () => {
    const quoted = buildQuotedMessageContext(message(original), 'Hello')
    expect(quoted.bodyHtml).toMatch(/style="color:\s*blue;?"/)
    expect(quoted.bodyHtml).toContain('https://example.com/a.png')
    expect(quoted.bodyHtml).toContain('Quoted text')
  })
})

describe('meeting links', () => {
  it.each([
    ['https://evil.example/zoom.us/j/123', 'Join meeting'],
    ['https://zoom.us.evil.example/j/123', 'Join meeting'],
    ['https://notzoom.us/j/123', 'Join meeting'],
    ['https://evil.example/?u=teams.microsoft.com', 'Join meeting'],
    ['not a url zoom.us', 'Join meeting'],
    ['https://zoom.us/j/123', 'Join Zoom'],
    ['https://us02web.zoom.us/j/123', 'Join Zoom'],
    ['https://teams.microsoft.com/l/meetup-join/1', 'Join Teams'],
    ['https://meet.google.com/abc-defg-hij', 'Join Google Meet']
  ])('labels %s as %s only when the host belongs to the provider', (url, label) => {
    expect(getMeetingProviderLabel(url)).toBe(label)
  })

  it('names the host a meeting button opens', () => {
    expect(meetingLinkHost('https://evil.example/zoom.us/j/1')).toBe('evil.example')
    expect(meetingLinkHost('no url here')).toBe('')
  })
})

describe('attachment file names', () => {
  it('removes direction overrides and invisible characters', () => {
    const rlo = String.fromCharCode(0x202e)
    const isolate = String.fromCharCode(0x2066)
    const zeroWidth = String.fromCharCode(0x200b)
    expect(displayFileName(`invoice${rlo}fdp.exe`)).toBe('invoicefdp.exe')
    expect(displayFileName(`${isolate}re${zeroWidth}port.pdf\u0007`)).toBe('report.pdf')
    expect(displayFileName('Résumé 2026.docx')).toBe('Résumé 2026.docx')
  })
})

describe('meeting link detection', () => {
  it('finds a link on the provider domain or a subdomain, not on a lookalike', async () => {
    const { extractMeetingUrl } = await import('../packages/shared/src/classifier')
    expect(extractMeetingUrl('Join: https://us02web.zoom.us/j/123456')).toBe('https://us02web.zoom.us/j/123456')
    expect(extractMeetingUrl('Join: https://zoom.us/j/123456')).toBe('https://zoom.us/j/123456')
    expect(extractMeetingUrl('Join: https://notzoom.us/j/123456')).toBeUndefined()
    expect(extractMeetingUrl('Join: https://evilwebex.com/meet/x')).toBeUndefined()
  })
})
