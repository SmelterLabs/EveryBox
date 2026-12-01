import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import type { Account, Message } from '../src/shared/types'

let dir: string
let db: GlassmailDB

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-excerpt-'))
  db = new GlassmailDB(dir)
  db.upsertAccount({ id: 'acc-1', provider: 'imap', name: 'Test', email: 'me@example.com', color: '#888888', isEnabled: true } as Account)
})

afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  rmSync(dir, { recursive: true, force: true })
})

// Stores one message from the sender and a suggestion built on it, then returns the excerpt shown for it
function excerptFor(bodyText: string, bodyHtml: string): string {
  const threadId = 'acc-1|t'
  db.upsertMessageAndThread(
    {
      id: 'acc-1|m',
      accountId: 'acc-1',
      threadId,
      remoteId: '1',
      from: { name: 'Weekly Deals', email: 'deals@example.com' },
      to: [{ name: 'Me', email: 'me@example.com' }],
      cc: [],
      bcc: [],
      subject: 'Deals',
      snippet: 'fallback snippet',
      bodyText,
      bodyHtml,
      date: Date.now(),
      isRead: true,
      isStarred: false,
      isDraft: false,
      isSent: false,
      folderRole: 'inbox',
      folderName: 'Inbox',
      labels: [],
      category: 'promotions',
      hasAttachments: false,
      attachments: [],
      trackersBlocked: 0
    } as Message,
    't'
  )
  db.insertHabitEvent({
    id: 'ev-1',
    senderEmail: 'deals@example.com',
    senderDomain: 'example.com',
    action: 'archive',
    hadOpened: false,
    threadId,
    createdAt: Date.now()
  })
  db.upsertHabitSuggestion({
    id: 'sug-1',
    kind: 'sender_archive',
    patternKey: 'sender_archive:deals@example.com',
    senderEmail: 'deals@example.com',
    title: 'Auto-archive Weekly Deals',
    reason: 'test',
    rulePrompt: 'Archive emails from deals@example.com',
    sampleCount: 3,
    confidence: 1,
    status: 'pending',
    createdAt: Date.now()
  })
  const started = performance.now()
  const samples = db.getHabitSuggestionSamples('sug-1')
  expect(performance.now() - started).toBeLessThan(1500)
  expect(samples).toHaveLength(1)
  return samples[0].bodyExcerpt
}

describe('the excerpt shown with a habit suggestion', () => {
  it('reads an HTML-only message as plain text', () => {
    expect(excerptFor('', '<style>p{color:red}</style><p>First line</p><div>Second <b>line</b></div>')).toBe('First line Second line')
  })

  it('stays quick on a stored body of unclosed tags', () => {
    excerptFor('', '<x'.repeat(1_000_000))
  })

  it('stays quick on a stored body of unclosed style openings', () => {
    excerptFor('', '<style>'.repeat(300_000))
  })

  it('stays quick on stored text full of unclosed bracketed links', () => {
    excerptFor('<https://example.invalid/'.repeat(80_000), '')
  })
})
