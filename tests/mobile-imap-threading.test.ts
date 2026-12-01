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
  from: 'stranger@example.invalid',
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
    expect(threader()(incoming({ messageId: '<root@example.com>', from: 'partner@example.com' }))).toBe(
      'acc-1::wire'
    )
  })

  it('joins by subject only when the sender is already a sender in the thread and it was active recently', () => {
    const known = incoming({ from: 'Partner@Example.com' })
    expect(threader()(known)).toBe('acc-1::wire')
    expect(threader(stored(NOW - SUBJECT_JOIN_WINDOW_MS - DAY))(known)).toBe('acc-1::<new@example.invalid>')
  })

  it('never joins by an empty or placeholder subject', () => {
    const rows = [{ ...stored()[0], subject: '(No subject)' }]
    expect(threader(rows)(incoming({ subject: '(No subject)', from: 'partner@example.com' }))).toBe(
      'acc-1::<new@example.invalid>'
    )
  })

  it('links replies within the same download and uses the local key when there is no Message-ID', () => {
    const assign = threader([])
    const root = assign(incoming({ messageId: '<a@example.com>', subject: 'Plans' }))
    expect(assign(incoming({ messageId: '<b@example.com>', subject: 'Re: Plans', inReplyTo: '<a@example.com>' }))).toBe(root)
    expect(assign(incoming({ messageId: '', subject: 'Hello', from: '' }))).toBe('acc-1::acc-1|INBOX|7')
  })

  it('keeps out a stranger who copies a participant into Cc and does not let that Cc address in later', () => {
    const assign = threader()
    // The stranger writes the real participant into Cc; only the From address is passed to threading
    expect(assign(incoming({ from: 'stranger@example.invalid' }))).toBe('acc-1::<new@example.invalid>')
    expect(
      assign(incoming({ messageId: '<next@example.invalid>', from: 'stranger@example.invalid' }))
    ).toBe('acc-1::<new@example.invalid>')
    expect(assign(incoming({ messageId: '<real@example.com>', from: 'partner@example.com' }))).toBe('acc-1::wire')
  })

  it('links a reused Message-ID as a copy only when the sender matches', () => {
    expect(threader()(incoming({ messageId: '<root@example.com>', from: 'stranger@example.invalid' }))).toBe(
      'acc-1::<root@example.com>'
    )
  })

  it('treats a Message-ID that is not in <...> form as missing, so a local key cannot be matched', () => {
    const rows = [{ ...stored()[0], messageIdHeader: 'uid-INBOX-1234' }]
    expect(threader(rows)(incoming({ messageId: 'uid-INBOX-1234', subject: 'Other', from: 'stranger@example.invalid' }))).toBe(
      'acc-1::acc-1|INBOX|7'
    )
  })
})
