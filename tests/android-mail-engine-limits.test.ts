import { describe, expect, it } from 'vitest'
import { createImapThreader } from '../apps/mobile/src/sync/imapThreading'

const NOW = Date.UTC(2026, 5, 1)

describe('Android mail engine: messages without a Message-ID', () => {
  it('threads a message the engine returns with no Message-ID by its local key', () => {
    const assign = createImapThreader({ accountId: 'acc-1', accountEmail: 'me@example.com', now: NOW, stored: [] })
    const threadId = assign({
      messageId: null,
      subject: 'Door sensor alert',
      participants: ['notifier@example.com', 'me@example.com'],
      fallbackKey: 'acc-1|INBOX|7|1234',
      sentAt: NOW
    })
    expect(threadId).toBe('acc-1::acc-1|INBOX|7|1234')
  })

  it('gives a stranger who guesses a folder and UID as their Message-ID no way into the thread', () => {
    // The phone stores an id-less message with an empty Message-ID, so no header value can match it
    const assign = createImapThreader({
      accountId: 'acc-1',
      accountEmail: 'me@example.com',
      now: NOW,
      stored: [
        {
          threadId: 'acc-1::acc-1|INBOX|7|1234',
          subject: 'Door sensor alert',
          lastMessageAt: NOW - 60_000,
          messageIdHeader: '',
          fromEmail: 'notifier@example.com'
        }
      ]
    })
    const threadId = assign({
      messageId: 'uid-INBOX-1234',
      subject: 'Something else',
      participants: ['stranger@example.invalid', 'me@example.com'],
      fallbackKey: 'acc-1|INBOX|7|1300',
      sentAt: NOW
    })
    expect(threadId).not.toBe('acc-1::acc-1|INBOX|7|1234')
  })
})
