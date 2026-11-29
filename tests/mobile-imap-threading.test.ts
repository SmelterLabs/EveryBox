import { describe, expect, it } from 'vitest'
import { createImapThreader, SUBJECT_JOIN_WINDOW_MS } from '../apps/mobile/src/sync/imapThreading'

const NOW = Date.UTC(2026, 5, 1)
const DAY = 24 * 60 * 60 * 1000

const stored = (lastMessageAt = NOW - DAY) => [
  {
    threadId: 'acc-1::wire',
    subject: 'Wire instructions',
    lastMessageAt,
    messageIdHeader: '<root@example.com>',
    fromEmail: 'partner@example.com'
  }
]

const threader = (rows = stored()) =>
  createImapThreader({ accountId: 'acc-1', accountEmail: 'me@example.com', now: NOW, stored: rows })

const incoming = (over: Partial<Parameters<ReturnType<typeof threader>>[0]>) => ({
  messageId: '<new@example.invalid>',
  subject: 'Re: Wire instructions',
  participants: ['stranger@example.invalid', 'me@example.com'],
  fallbackKey: 'acc-1|INBOX|7',
  sentAt: NOW,
  ...over
})

describe('mobile IMAP threading', () => {
  it('keeps a stranger who copies the subject out of the conversation', () => {
    expect(threader()(incoming({}))).toBe('acc-1::<new@example.invalid>')
  })

  it('puts a reply into the thread of the stored message its In-Reply-To names, whatever the subject', () => {
    expect(threader()(incoming({ subject: 'something else', inReplyTo: '<root@example.com>' }))).toBe('acc-1::wire')
  })

  it('follows References when In-Reply-To names an unknown message', () => {
    const assign = threader()
    expect(
      assign(incoming({ inReplyTo: '<missing@example.com>', references: '<root@example.com> <missing@example.com>' }))
    ).toBe('acc-1::wire')
  })

  it('keeps a stored message in its thread on a later sync', () => {
    expect(threader()(incoming({ messageId: '<root@example.com>', participants: ['partner@example.com'] }))).toBe(
      'acc-1::wire'
    )
  })

  it('joins by subject only with a shared participant and recent activity', () => {
    const known = incoming({ participants: ['Partner@Example.com', 'me@example.com'] })
    expect(threader()(known)).toBe('acc-1::wire')
    expect(threader(stored(NOW - SUBJECT_JOIN_WINDOW_MS - DAY))(known)).toBe('acc-1::<new@example.invalid>')
  })

  it('never joins by an empty or placeholder subject', () => {
    const rows = [{ ...stored()[0], subject: '(No subject)' }]
    expect(threader(rows)(incoming({ subject: '(No subject)', participants: ['partner@example.com'] }))).toBe(
      'acc-1::<new@example.invalid>'
    )
  })

  it('links replies within the same download and uses the local key when there is no Message-ID', () => {
    const assign = threader([])
    const root = assign(incoming({ messageId: '<a@example.com>', subject: 'Plans' }))
    expect(assign(incoming({ messageId: '<b@example.com>', subject: 'Re: Plans', inReplyTo: '<a@example.com>' }))).toBe(root)
    expect(assign(incoming({ messageId: '', subject: 'Hello', participants: [] }))).toBe('acc-1::acc-1|INBOX|7')
  })
})
