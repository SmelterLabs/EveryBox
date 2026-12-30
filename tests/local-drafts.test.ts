import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, Message } from '../src/shared/types'

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  safeStorage: { isEncryptionAvailable: () => false }
}))

const { GlassmailDB } = await import('../src/main/db/database')
const { getMessageFolderIndicator } = await import('../packages/shared/src/message-folder')

let dir: string
let db: InstanceType<typeof GlassmailDB>

const add = (id: string, patch: Partial<Message> = {}): void => {
  const message = {
    id,
    accountId: 'a',
    threadId: `a|t-${id}`,
    remoteId: id,
    messageIdHeader: `<${id}@example.com>`,
    from: { name: 'Me', email: 'me@example.com' },
    to: [{ name: '', email: 'dana@example.com' }],
    cc: [],
    bcc: [],
    subject: 'Re: Access',
    snippet: 'text',
    bodyText: 'text',
    bodyHtml: '<p>text</p>',
    date: 1000,
    isRead: true,
    isStarred: false,
    isDraft: false,
    isSent: false,
    folderRole: 'inbox',
    folderName: 'Inbox',
    labels: [],
    category: 'people',
    hasAttachments: false,
    attachments: [],
    trackersBlocked: 0,
    ...patch
  } as Message
  db.upsertMessageAndThread(message, message.threadId)
}
const ids = (): string[] => (db.db.prepare('SELECT id FROM messages ORDER BY id').all() as { id: string }[]).map((r) => r.id)

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-local-drafts-'))
  db = new GlassmailDB(dir)
  db.upsertAccount({ id: 'a', provider: 'imap', name: 'Me', email: 'me@example.com', color: '#000000', isEnabled: true } as Account)
})

afterEach(() => {
  db.db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('a draft the mail server never got', () => {
  const id = 'local-draft-1'
  const draft = { threadId: id, isDraft: true, folderRole: 'drafts', folderName: 'Drafts', date: 2000 } as Partial<Message>
  const sent = { isSent: true, folderRole: 'sent', folderName: 'Sent', date: 3000 } as Partial<Message>
  const bodyText = 'Dana, here is the plan. On Monday Dana wrote: Can you help?'

  it('goes away once the same email was sent from another app, and leaves the Drafts count', () => {
    add(id, { ...draft, bodyText })
    expect(db.getMailboxCounts().drafts).toBe(1)
    add('sent', { ...sent, bodyText: 'Dana,\r\n\r\nhere is the plan.\r\n\r\nOn Monday Dana wrote:\r\n> Can you help?\r\n> --' })
    expect(db.removeSentLocalDrafts('a')).toBe(1)
    expect(ids()).toEqual(['sent'])
    expect(db.getMailboxCounts().drafts).toBe(0)
  })

  it.each([
    ['holds words that were not sent', { bodyText: `${bodyText} And one more thing.` }, {}],
    ['was written after the sent message', { date: 4000 }, {}],
    ['is for someone else', {}, { to: [{ name: '', email: 'lee@example.com' }] }],
    ['has files', { hasAttachments: true }, {}],
    ['has no text', { bodyText: '' }, {}]
  ])('stays when it %s', (_, draftPatch, sentPatch) => {
    add(id, { ...draft, bodyText, ...draftPatch } as Partial<Message>)
    add('sent', { ...sent, bodyText, ...sentPatch })
    expect(db.removeSentLocalDrafts('a')).toBe(0)
    expect(ids()).toContain(id)
  })

  it('a draft that is on the server is never removed this way', () => {
    add('77', { ...draft, threadId: 'a|t', bodyText })
    add('sent', { ...sent, bodyText })
    expect(db.removeSentLocalDrafts('a')).toBe(0)
  })

  it('is marked in its conversation, and a draft on the server is not', () => {
    const message = { folderRole: 'drafts', folderName: 'Drafts', labels: [], isDraft: true } as unknown as Message
    const view = { activeMailbox: 'drafts' as const }
    expect(getMessageFolderIndicator({ ...message, remoteId: id }, 1, view)?.label).toBe('Only on this computer')
    expect(getMessageFolderIndicator({ ...message, remoteId: '77' }, 1, view)).toBeNull()
  })
})

it('IMAP mail stored under an old and a new id is kept once, and only true copies go', () => {
  const at = (folderName: string, remoteId: string, header: string): Partial<Message> => ({
    remoteId,
    folderRole: 'custom',
    folderName,
    messageIdHeader: header
  })
  add('a|imap-custom-x-5', at('Bills', '5', '<bill@example.com>'))
  add('a|imap-v9-custom-x-5', at('Bills', '5', '<bill@example.com>'))
  // The same old number in another folder, and a different message under the same number
  add('a|imap-custom-y-5', at('Trips', '5', '<bill@example.com>'))
  add('a|imap-custom-x-6', at('Bills', '6', '<one@example.com>'))
  add('a|imap-v9-custom-x-6', at('Bills', '6', '<two@example.com>'))
  expect(db.removeOldImapCopies('a')).toBe(1)
  expect(ids()).toEqual(['a|imap-custom-x-6', 'a|imap-custom-y-5', 'a|imap-v9-custom-x-5', 'a|imap-v9-custom-x-6'])
  expect(db.removeOldImapCopies('a')).toBe(0)
})
