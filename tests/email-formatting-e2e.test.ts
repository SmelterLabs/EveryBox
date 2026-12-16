// @vitest-environment jsdom
import { simpleParser } from 'mailparser'
import { describe, expect, it } from 'vitest'
import { buildGmailRawMime } from '../src/main/mail/gmail-sync'
import { isSafeInlineImageMime } from '../src/main/mail/inline-cid'
import { OUTGOING_HTML_ROOT_STYLE } from '../src/main/mail/rfc822-builder'
import { buildAIDraftSendPayload } from '../src/renderer/src/components/AIDraftCard'
import { composeOutgoingEmail } from '../src/renderer/src/utils/composerHtml'
import { collapseQuotedReplies } from '../src/renderer/src/utils/quoteCollapse'
import { sanitizeEmailHtml } from '../src/renderer/src/utils/sanitizeHtml'
import type { Message, SendEmailPayload, ThreadDetail } from '../src/shared/types'

describe('end-to-end email formatting integration', () => {
  it('round-trips Composer HTML+text through multipart/alternative MIME and incoming reader quote collapse', async () => {
    const composed = composeOutgoingEmail({
      bodyHtml:
        '<p>Hi team,</p><p>Here are the release notes:</p><ul><li>Faster search</li><li>Cleaner formatting</li></ul>',
      signatureHtml: '<p>Best,<br>Alex Rivera</p>',
      signatureEnabled: true,
      quotedHtml:
        '<div class="gmail_quote"><div class="gmail_attr">On Mon, Oct 12, 2026 at 10:00 AM Sam wrote:</div><blockquote>Can you share the notes?</blockquote></div>',
      quotedText: '\n\nOn Mon, Oct 12, 2026 at 10:00 AM Sam wrote:\n> Can you share the notes?',
      includeQuoted: true
    })

    const payload: SendEmailPayload = {
      accountId: 'acc-1',
      to: ['sam@example.com'],
      subject: 'Re: Release notes',
      bodyHtml: composed.bodyHtml,
      bodyText: composed.bodyText
    }

    const rawMime = buildGmailRawMime({ name: 'Alex Rivera', email: 'alex@example.com' }, payload)
    expect(rawMime).toContain('Content-Type: multipart/alternative;')

    const parsed = await simpleParser(Buffer.from(rawMime, 'utf8'))
    expect(parsed.text).toContain('Hi team,\n\nHere are the release notes:')
    expect(parsed.text).toContain('- Faster search')
    expect(parsed.text).toContain('- Cleaner formatting')
    expect(parsed.text).toContain('Best,\nAlex Rivera')
    expect(parsed.text).toContain('> Can you share the notes?')

    const parsedHtml = typeof parsed.html === 'string' ? parsed.html : ''
    expect(parsedHtml).toContain(OUTGOING_HTML_ROOT_STYLE)

    const sanitized = sanitizeEmailHtml(parsedHtml)
    const root = document.createElement('div')
    root.innerHTML = sanitized.html
    const collapsed = collapseQuotedReplies(root)
    expect(collapsed).toBe(1)
    const toggle = root.querySelector('.eb-quote-toggle')
    const hiddenContent = root.querySelector('.eb-quote-content')
    expect(toggle).not.toBeNull()
    expect(hiddenContent?.hasAttribute('hidden')).toBe(true)
    expect(root.textContent).toContain('Faster search')
    expect(root.textContent).toContain('Alex Rivera')
  })

  it('sends AIDraftCard replies through the unified composer pipeline into multipart/alternative MIME', async () => {
    const latestMsg: Message = {
      id: 'acc-1|msg-1',
      accountId: 'acc-1',
      threadId: 'acc-1|t-1',
      remoteId: 'msg-1',
      messageIdHeader: '<orig-1@example.com>',
      from: { name: 'Sam Taylor', email: 'sam@example.com' },
      to: [{ name: 'Alex Rivera', email: 'alex@example.com' }],
      cc: [],
      bcc: [],
      subject: 'Budget review',
      snippet: 'Can we meet Thursday?',
      bodyText: 'Can we meet Thursday?',
      bodyHtml: '<p>Can we meet Thursday?</p>',
      date: Date.parse('2026-10-14T15:00:00Z'),
      isRead: false,
      isStarred: false,
      isDraft: false,
      isSent: false,
      folderRole: 'inbox',
      folderName: 'Inbox',
      labels: ['Inbox'],
      category: 'people',
      hasAttachments: false,
      attachments: [],
      trackersBlocked: 0
    }
    const thread: ThreadDetail = {
      id: 'acc-1|t-1',
      accountId: 'acc-1',
      accountColor: '#2563eb',
      accountEmail: 'alex@example.com',
      subject: 'Budget review',
      snippet: 'Can we meet Thursday?',
      participants: [latestMsg.from, latestMsg.to[0]],
      lastMessageAt: latestMsg.date,
      messageCount: 1,
      isRead: false,
      isStarred: false,
      hasAttachments: false,
      category: 'people',
      folderRole: 'inbox',
      labels: ['Inbox'],
      messages: [latestMsg]
    }

    const { payload } = buildAIDraftSendPayload({
      thread,
      latestMsg,
      bodyText: 'Hi Sam,\n\nThursday at 2pm works great.\n\nThanks,\nAlex',
      account: { id: 'acc-1', signatureHtml: '<p>Alex Rivera<br>Product Team</p>' },
      settings: null
    })

    expect(payload).not.toBeNull()
    const rawMime = buildGmailRawMime({ name: 'Alex Rivera', email: 'alex@example.com' }, payload!)
    const parsed = await simpleParser(Buffer.from(rawMime, 'utf8'))
    expect(parsed.text).toContain('Hi Sam,\n\nThursday at 2pm works great.')
    expect(parsed.text).toContain('Alex Rivera\nProduct Team')
    expect(parsed.html).toContain(OUTGOING_HTML_ROOT_STYLE)
    expect(parsed.html).toContain('data-everybox-signature')
    expect(parsed.html).toContain('data-everybox-quote')
  })

  it('keeps sanitizeEmailHtml and inline-cid safe image MIME allowlists aligned', () => {
    const allowed = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif']
    for (const mime of allowed) {
      expect(isSafeInlineImageMime(mime)).toBe(true)
      const html = `<img src="data:${mime};base64,AAAA" alt="ok">`
      expect(sanitizeEmailHtml(html).html).toContain(`data:${mime};base64,AAAA`)
    }

    expect(isSafeInlineImageMime('image/svg+xml')).toBe(false)
    expect(sanitizeEmailHtml('<img src="data:image/svg+xml;base64,AAAA" alt="no">').html).not.toContain('data:image/svg+xml')
  })
})
