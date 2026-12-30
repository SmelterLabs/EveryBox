import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, Message, ThreadDetail } from '../src/shared/types'

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  safeStorage: { isEncryptionAvailable: () => false }
}))

vi.mock('../src/renderer/src/utils/sanitizeHtml', () => ({ sanitizeQuotedHtml: (html: string) => html }))

const { GlassmailDB } = await import('../src/main/db/database')
const { getMessageFolderIndicator, isOpenDraft, latestMessageIndex } = await import(
  '../packages/shared/src/message-folder'
)
const { buildReplyComposerState } = await import('../src/renderer/src/utils/replyHelper')

const ME = 'me@example.com'
let dir: string
let db: InstanceType<typeof GlassmailDB>

const message = (id: string, thread: string, date: number, patch: Partial<Message> = {}): Message =>
  ({
    id: `a|${id}`,
    accountId: 'a',
    threadId: `a|${thread}`,
    remoteId: id,
    messageIdHeader: `<${id}@example.com>`,
    from: { name: 'Dana', email: 'dana@example.com' },
    to: [{ name: 'Me', email: ME }],
    cc: [],
    bcc: [],
    subject: 'Invoices',
    snippet: id,
    bodyText: id,
    bodyHtml: `<p>${id}</p>`,
    date,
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
  }) as Message

const mine = { from: { name: 'Me', email: ME }, to: [{ name: 'Dana', email: 'dana@example.com' }] }
const sent = { ...mine, isSent: true, folderRole: 'sent', folderName: 'Sent' } as Partial<Message>
const draft = { ...mine, isDraft: true, folderRole: 'drafts', folderName: 'Drafts' } as Partial<Message>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-discarded-'))
  db = new GlassmailDB(dir)
  db.upsertAccount({ id: 'a', provider: 'gmail', name: 'Me', email: ME, color: '#000000', isEnabled: true } as Account)
})

afterEach(() => {
  db.db.close()
  rmSync(dir, { recursive: true, force: true })
})

const add = (m: Message): void => db.upsertMessageAndThread(m, m.threadId.split('|')[1])
/** What Gmail reports when a draft is deleted elsewhere: TRASH is added and DRAFT stays. */
const trashDraft = (remoteId: string): boolean =>
  db.updateLocalMessageLabelsByRemoteId('a', remoteId, {
    isRead: true,
    isStarred: false,
    isDraft: true,
    folderRole: 'trash',
    folderName: 'Trash',
    labels: ['Drafts', 'Trash']
  })

describe('a draft that was thrown away after the reply went out', () => {
  beforeEach(() => {
    add(message('received', 't', 1000))
    add(message('answer', 't', 2000, sent))
    add(message('leftover', 't', 3000, draft))
  })

  it('leaves the Draft badge, the Drafts list and its count, and cannot be named as a draft to send', () => {
    expect(db.listThreads({ mailbox: 'inbox' })[0].hasDraft).toBe(true)
    expect(db.listThreads({ mailbox: 'drafts' })).toHaveLength(1)
    expect(db.getMailboxCounts().drafts).toBe(1)

    trashDraft('leftover')

    expect(db.listThreads({ mailbox: 'inbox' })[0].hasDraft).toBe(false)
    expect(db.listThreads({ mailbox: 'sent' })).toHaveLength(1)
    expect(db.listThreads({ mailbox: 'drafts' })).toHaveLength(0)
    expect(db.getMailboxCounts().drafts).toBe(0)
    expect(db.hasDraftMessage('a', 'leftover')).toBe(false)
  })

  it('is labelled as discarded, does not open as the latest message and is not what Reply answers', () => {
    trashDraft('leftover')
    const thread = db.getThreadDetail('a|t') as ThreadDetail
    const leftover = thread.messages[2]

    expect(thread.messages.filter(isOpenDraft)).toEqual([])
    expect(latestMessageIndex(thread.messages)).toBe(1)
    for (const activeMailbox of ['inbox', 'trash'] as const) {
      expect(getMessageFolderIndicator(leftover, 3, { activeMailbox })?.label).toBe('Discarded draft')
    }
    expect(buildReplyComposerState(thread, 'reply').replyToMessageId).toBe('<answer@example.com>')
    expect(thread.snippet).toBe('answer')
  })
})

it('a discarded draft does not take an archived conversation to Trash', () => {
  add(message('filed', 't', 1000, { folderRole: 'archive', folderName: 'Archive' }))
  add(message('leftover', 't', 2000, draft))
  trashDraft('leftover')
  expect(db.listThreads({ mailbox: 'archive' })).toHaveLength(1)
  expect(db.listThreads({ mailbox: 'trash' })).toHaveLength(0)
})

it('a conversation of nothing but a discarded draft is in Trash', () => {
  add(message('only', 't', 1000, draft))
  trashDraft('only')
  expect(db.listThreads({ mailbox: 'trash' })).toHaveLength(1)
  expect(db.listThreads({ mailbox: 'drafts' })).toHaveLength(0)
})
