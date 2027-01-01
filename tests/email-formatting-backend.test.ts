import { simpleParser } from 'mailparser'
import { describe, expect, it } from 'vitest'
import { htmlToSingleLineText, htmlToText } from '../packages/shared/src/html-text'
import { buildReplyPrompt } from '../src/main/ai/writer'
import { stripQuotedReply } from '../packages/shared/src/quoted-text'
import { buildGmailRawMime, extractBodyParts } from '../src/main/mail/gmail-sync'
import { isSafeInlineImageMime } from '../src/main/mail/inline-cid'
import {
  buildRfc822FromMessage,
  OUTGOING_HTML_ROOT_STYLE,
  prepareOutgoingBodies,
  wrapOutgoingHtml
} from '../src/main/mail/rfc822-builder'
import type { Message, SendEmailPayload } from '../src/shared/types'

describe('htmlToText paragraph and list preservation', () => {
  it('preserves paragraphs, headings, lists, blockquotes, tables, and rules', () => {
    const html = [
      '<h2>Weekly Update</h2>',
      '<p>Hi team,</p>',
      '<p>Here are the key items for this week:</p>',
      '<ul><li>Finalize Q3 budget</li><li><p>Ship mobile release</p></li></ul>',
      '<blockquote>Please confirm by Friday.</blockquote>',
      '<hr>',
      '<table><tr><td>Region</td><td>Status</td></tr><tr><td>West</td><td>Green</td></tr></table>',
      '<p>Thanks,<br>Alex</p>'
    ].join('')

    const text = htmlToText(html)
    expect(text).toBe(
      [
        'Weekly Update',
        '',
        'Hi team,',
        '',
        'Here are the key items for this week:',
        '',
        '- Finalize Q3 budget',
        '- Ship mobile release',
        '',
        'Please confirm by Friday.',
        '',
        '---',
        '',
        'Region Status',
        'West Green',
        '',
        'Thanks,',
        'Alex'
      ].join('\n')
    )
  })

  it('handles contentEditable div lines and blank spacer divs without excessive blank lines', () => {
    const html =
      '<div>First line</div><div>Second line</div><div><br></div><div><br></div><div>Next paragraph</div>'
    expect(htmlToText(html)).toBe('First line\nSecond line\n\nNext paragraph')
  })

  it('collapses inline horizontal spaces and caps consecutive blank lines at two newlines', () => {
    const html = '<p>Hello   \t  world&nbsp;&nbsp;!</p><p>&nbsp;</p><p><br><br><br></p><p>End</p>'
    expect(htmlToText(html)).toBe('Hello world !\n\nEnd')
  })

  it('preserves whitespace inside pre blocks while keeping htmlToSingleLineText single-line', () => {
    const html = '<p>Intro</p><pre>line 1\nline 2</pre><p>Outro</p>'
    expect(htmlToText(html)).toBe('Intro\n\nline 1\nline 2\n\nOutro')
    expect(htmlToSingleLineText(html)).toBe('Intro line 1 line 2 Outro')
  })
})

describe('outgoing HTML root styling and multipart/alternative MIME generation', () => {
  it('wraps unstyled outgoing HTML in a neutral root font container and leaves styled roots untouched', () => {
    const wrapped = wrapOutgoingHtml('<p>Hello</p><p>World</p>')
    expect(wrapped).toBe(`<div style="${OUTGOING_HTML_ROOT_STYLE}"><p>Hello</p><p>World</p></div>`)

    const alreadyStyled = '<div style="font-family: Georgia, serif; font-size: 15px;"><p>Custom</p></div>'
    expect(wrapOutgoingHtml(alreadyStyled)).toBe(alreadyStyled)
  })

  it('derives formatted text/plain from HTML and HTML from plain text in prepareOutgoingBodies', () => {
    const fromHtml = prepareOutgoingBodies('', '<p>First paragraph</p><ul><li>One</li><li>Two</li></ul>')
    expect(fromHtml.text).toBe('First paragraph\n\n- One\n- Two')
    expect(fromHtml.html).toContain(OUTGOING_HTML_ROOT_STYLE)

    const fromText = prepareOutgoingBodies('Hello team,\n\nSee you at 2pm.\nLine two.', '')
    expect(fromText.text).toBe('Hello team,\n\nSee you at 2pm.\nLine two.')
    expect(fromText.html).toContain(OUTGOING_HTML_ROOT_STYLE)
    expect(fromText.html).toContain('<p style="margin: 0 0 12px 0;">Hello team,</p>')
    expect(fromText.html).toContain('See you at 2pm.<br>Line two.')
  })

  it('builds a valid multipart/alternative Gmail MIME message without attachments', async () => {
    const payload: SendEmailPayload = {
      accountId: 'acc-1',
      to: ['recipient@example.com'],
      subject: 'Roadmap check-in',
      bodyText: 'Hi team,\n\nLet us review the Q3 plan:\n- Design\n- Engineering\n\nBest,\nAlex',
      bodyHtml: '<p>Hi team,</p><p>Let us review the Q3 plan:</p><ul><li>Design</li><li>Engineering</li></ul><p>Best,<br>Alex</p>'
    }

    const rawMime = buildGmailRawMime({ name: 'Alex Rivera', email: 'alex@example.com' }, payload)
    expect(rawMime).toContain('Content-Type: multipart/alternative;')

    const parsed = await simpleParser(Buffer.from(rawMime, 'utf8'))
    expect(parsed.subject).toBe('Roadmap check-in')
    expect(parsed.text).toContain('Hi team,\n\nLet us review the Q3 plan:\n- Design\n- Engineering')
    expect(parsed.html).toContain(OUTGOING_HTML_ROOT_STYLE)
    expect(parsed.html).toContain('<li>Design</li>')
  })

  it('builds multipart/mixed wrapping multipart/alternative when Gmail message has attachments', async () => {
    const payload: SendEmailPayload = {
      accountId: 'acc-1',
      to: ['recipient@example.com'],
      subject: 'Quarterly report',
      bodyText: '',
      bodyHtml: '<p>Hi team,</p><p>Report attached.</p>'
    }

    const rawMime = buildGmailRawMime({ name: 'Alex Rivera', email: 'alex@example.com' }, payload, [
      { filename: 'report.txt', mimeType: 'text/plain', data: Buffer.from('Q3 numbers', 'utf8') }
    ])
    expect(rawMime).toContain('Content-Type: multipart/mixed;')
    expect(rawMime).toContain('Content-Type: multipart/alternative;')

    const parsed = await simpleParser(Buffer.from(rawMime, 'utf8'))
    expect(parsed.text?.trim()).toBe('Hi team,\n\nReport attached.')
    expect(parsed.html).toContain(OUTGOING_HTML_ROOT_STYLE)
    expect(parsed.attachments).toHaveLength(1)
    expect(parsed.attachments[0]?.filename).toBe('report.txt')
  })

  it('builds multipart/alternative RFC 822 when only bodyHtml is provided', async () => {
    const raw = await buildRfc822FromMessage({
      from: { name: 'Sender', email: 'sender@example.com' },
      to: [{ name: 'Recipient', email: 'recipient@example.com' }],
      cc: [],
      subject: 'HTML-only source',
      date: Date.parse('2026-10-15T12:00:00Z'),
      bodyText: '',
      bodyHtml: '<p>Paragraph one.</p><p>Paragraph two.</p>'
    })

    const rawStr = raw.toString('utf8')
    expect(rawStr).toContain('multipart/alternative')
    const parsed = await simpleParser(raw)
    expect(parsed.text?.trim()).toBe('Paragraph one.\n\nParagraph two.')
    expect(parsed.html).toContain(OUTGOING_HTML_ROOT_STYLE)
  })
})

describe('AI writer stripQuotedReply and style samples', () => {
  it('strips single-line and two-line wrapped Gmail quotes while preserving paragraphs', () => {
    const multiLine = [
      'Hi Sam,',
      '',
      'Thanks for the draft. The intro looks great.',
      '',
      'Can we trim the last bullet?',
      '',
      'Best,',
      'Alex',
      '',
      'On Tue, Oct 14, 2026 at 3:45 PM Sam Taylor',
      '<sam@example.com> wrote:',
      '> Here is the draft for review.',
      '> Let me know what you think.'
    ].join('\n')

    expect(stripQuotedReply(multiLine)).toBe(
      'Hi Sam,\n\nThanks for the draft. The intro looks great.\n\nCan we trim the last bullet?\n\nBest,\nAlex'
    )
  })

  it('strips quoted threads even after very short replies under 20 characters', () => {
    const shortReply = 'Sounds good!\n\nOn Mon, Oct 12, 2026 at 9:00 AM Pat wrote:\n> Meet at 3?'
    expect(stripQuotedReply(shortReply)).toBe('Sounds good!')
  })

  it('strips Outlook horizontal divider and From/Sent or From/Date blocks', () => {
    const outlookReply = [
      'Approved on my side.',
      '',
      'Thanks,',
      'Alex',
      '',
      '________________________________',
      'From: Jordan Lee <jordan@example.com>',
      'Sent: Monday, October 12, 2026 2:15 PM',
      'To: Alex Rivera <alex@example.com>',
      'Subject: Budget sign-off',
      '',
      'Please review.'
    ].join('\r\n')

    expect(stripQuotedReply(outlookReply)).toBe('Approved on my side.\n\nThanks,\nAlex')
  })

  it('passes paragraph-preserved, quote-stripped sent samples to buildReplyPrompt', () => {
    const { prompt } = buildReplyPrompt({
      instruction: 'Confirm Thursday at 2pm',
      messages: [
        {
          from: { name: 'Sam', email: 'sam@example.com' },
          isSent: false,
          senderVerified: true,
          bodyText: 'Does Thursday at 2pm work?'
        } as Message
      ],
      sentSamples: [
        'Hi Sam,\n\nWorks for me.\n\nThanks,\nAlex\n\nOn Mon, Oct 12, 2026 Sam wrote:\n> Old quoted text'
      ],
      calendarEvents: [],
      knownCorrespondents: new Set(['sam@example.com'])
    })

    expect(prompt).toContain('Hi Sam,\n\nWorks for me.\n\nThanks,\nAlex')
    expect(prompt).not.toContain('Old quoted text')
  })
})

describe('Gmail unnamed inline cid: image extraction and safe MIME types', () => {
  it('preserves unnamed inline cid: image parts with remoteAttachmentId', () => {
    const htmlB64 = Buffer.from('<p>See chart:</p><img src="cid:ii_chart_1">', 'utf8').toString('base64url')
    const res = extractBodyParts(
      {
        mimeType: 'multipart/related',
        parts: [
          {
            partId: '0',
            mimeType: 'text/html',
            body: { data: htmlB64, size: 40 }
          },
          {
            partId: '1',
            filename: '',
            mimeType: 'image/png',
            headers: [
              { name: 'Content-ID', value: '<ii_chart_1>' },
              { name: 'Content-Disposition', value: 'inline' }
            ],
            body: { attachmentId: 'att-remote-1', size: 12345 }
          }
        ]
      },
      'acc-1|msg-1'
    )

    expect(res.attachments).toHaveLength(1)
    expect(res.attachments[0]).toMatchObject({
      filename: 'inline-1.png',
      mimeType: 'image/png',
      contentId: 'ii_chart_1',
      isInline: true,
      remoteAttachmentId: 'att-remote-1'
    })
  })

  it('inlines safe unnamed cid: image parts that carry direct body.data', () => {
    const htmlB64 = Buffer.from('<p>Logo:</p><img src="cid:logo@example.com">', 'utf8').toString('base64url')
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    const res = extractBodyParts(
      {
        mimeType: 'multipart/related',
        parts: [
          {
            partId: '0',
            mimeType: 'text/html',
            body: { data: htmlB64, size: 40 }
          },
          {
            partId: '1',
            filename: '',
            mimeType: 'image/webp',
            headers: [{ name: 'Content-ID', value: '<logo@example.com>' }],
            body: { data: pngBytes.toString('base64url'), size: pngBytes.length }
          }
        ]
      },
      'acc-1|msg-2'
    )

    expect(res.attachments).toHaveLength(1)
    expect(res.attachments[0]?.filename).toBe('inline-1.webp')
    expect(res.html).toContain(`data:image/webp;base64,${pngBytes.toString('base64')}`)
  })

  it('accepts all safe inline raster image MIME types including bmp and avif', () => {
    for (const mime of ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif']) {
      expect(isSafeInlineImageMime(mime)).toBe(true)
    }
    expect(isSafeInlineImageMime('image/svg+xml')).toBe(false)
    expect(isSafeInlineImageMime('text/html')).toBe(false)
  })
})
