import { describe, expect, it } from 'vitest'
import {
  folderDisplayName,
  getMessageFolderIndicator,
  type ReaderFolderView
} from '../src/renderer/src/utils/messageFolder'
import type { Folder, Message } from '../src/shared/types'

type IndicatorMessage = Pick<Message, 'folderRole' | 'folderName' | 'labels' | 'isDraft'>

function msg(role: Folder['role'], folderName?: string, extra: Partial<IndicatorMessage> = {}): IndicatorMessage {
  return { folderRole: role, folderName, labels: [], isDraft: false, ...extra }
}

const inboxView: ReaderFolderView = { activeMailbox: 'inbox', activeFolderName: null, searchActive: false }

describe('folderDisplayName', () => {
  it('names system folders by role, never by the provider name', () => {
    expect(folderDisplayName('archive', '[Gmail]/All Mail')).toBe('Archive')
    expect(folderDisplayName('sent', 'INBOX.Sent Items')).toBe('Sent')
    expect(folderDisplayName('trash', 'Deleted Items')).toBe('Trash')
    expect(folderDisplayName('inbox', 'INBOX')).toBe('Inbox')
    expect(folderDisplayName('drafts', 'Drafts')).toBe('Drafts')
  })

  it('calls the junk folder Spam on Gmail and Junk elsewhere', () => {
    expect(folderDisplayName('junk', 'Spam', 'gmail')).toBe('Spam')
    expect(folderDisplayName('junk', 'Junk Email', 'imap')).toBe('Junk')
    expect(folderDisplayName('junk', 'Junk Email')).toBe('Junk')
  })

  it('shows a custom folder by its own name', () => {
    expect(folderDisplayName('custom', 'Receipts')).toBe('Receipts')
    expect(folderDisplayName('custom', '  ')).toBe('Folder')
    expect(folderDisplayName('custom')).toBe('Folder')
  })
})

describe('getMessageFolderIndicator', () => {
  it('shows nothing for a message in the folder being viewed', () => {
    expect(getMessageFolderIndicator(msg('inbox', 'Inbox'), 3, inboxView)).toBeNull()
    expect(
      getMessageFolderIndicator(msg('trash', 'Trash'), 2, { activeMailbox: 'trash', activeFolderName: null })
    ).toBeNull()
  })

  it('names the folder of a message filed elsewhere', () => {
    expect(getMessageFolderIndicator(msg('custom', 'Receipts'), 3, inboxView)).toEqual({
      role: 'custom',
      label: 'Receipts',
      tooltip: 'This message is in Receipts'
    })
    expect(getMessageFolderIndicator(msg('trash', 'Deleted Items'), 2, inboxView, 'imap')?.label).toBe('Trash')
    expect(getMessageFolderIndicator(msg('junk', 'Spam'), 2, inboxView, 'gmail')?.label).toBe('Spam')
  })

  it('reads an archived Gmail message as Archive', () => {
    // Gmail sync stores a message with no Inbox label and no other system label as role "archive"
    const archived = msg('archive', 'Archive', { labels: ['CATEGORY_UPDATES'] })
    expect(getMessageFolderIndicator(archived, 3, inboxView, 'gmail')).toEqual({
      role: 'archive',
      label: 'Archive',
      tooltip: 'This message is in Archive'
    })
  })

  it('marks a sent reply when the conversation is opened from the Inbox, not from Sent', () => {
    const sent = msg('sent', 'Sent Items')
    expect(getMessageFolderIndicator(sent, 2, inboxView)?.label).toBe('Sent')
    expect(getMessageFolderIndicator(sent, 2, { activeMailbox: 'sent', activeFolderName: null })).toBeNull()
    expect(
      getMessageFolderIndicator(msg('inbox', 'Inbox'), 2, { activeMailbox: 'sent', activeFolderName: null })?.label
    ).toBe('Inbox')
  })

  it('never marks a draft', () => {
    expect(getMessageFolderIndicator(msg('drafts', 'Drafts', { isDraft: true }), 3, inboxView)).toBeNull()
    expect(getMessageFolderIndicator(msg('drafts', 'Drafts'), 3, inboxView)).toBeNull()
    expect(getMessageFolderIndicator(msg('inbox', 'Inbox', { isDraft: true }), 3, {
      activeMailbox: 'archive',
      activeFolderName: null
    })).toBeNull()
  })

  it('shows nothing on a conversation of one message', () => {
    expect(getMessageFolderIndicator(msg('archive', 'Archive'), 1, inboxView)).toBeNull()
    expect(getMessageFolderIndicator(msg('trash', 'Trash'), 0, inboxView)).toBeNull()
  })

  it('uses the Inbox as the reference in views that span folders', () => {
    for (const activeMailbox of ['starred', 'snoozed', 'waiting'] as const) {
      const view: ReaderFolderView = { activeMailbox, activeFolderName: null }
      expect(getMessageFolderIndicator(msg('inbox', 'Inbox'), 2, view)).toBeNull()
      expect(getMessageFolderIndicator(msg('archive', 'Archive'), 2, view)?.label).toBe('Archive')
    }
  })

  it('uses the Inbox as the reference while search results are listed', () => {
    const search: ReaderFolderView = { activeMailbox: 'archive', activeFolderName: 'Receipts', searchActive: true }
    expect(getMessageFolderIndicator(msg('inbox', 'Inbox'), 2, search)).toBeNull()
    expect(getMessageFolderIndicator(msg('archive', 'Archive'), 2, search)?.label).toBe('Archive')
    expect(getMessageFolderIndicator(msg('custom', 'Receipts'), 2, search)?.label).toBe('Receipts')
  })

  it('treats an open custom folder as the viewed folder, by name or by label', () => {
    const view: ReaderFolderView = { activeMailbox: 'inbox', activeFolderName: 'Receipts' }
    expect(getMessageFolderIndicator(msg('custom', 'receipts'), 2, view)).toBeNull()
    // A Gmail label leaves the message's role alone and is carried in its labels
    expect(getMessageFolderIndicator(msg('archive', 'Archive', { labels: ['Receipts'] }), 2, view)).toBeNull()
    expect(getMessageFolderIndicator(msg('inbox', 'Inbox'), 2, view)?.label).toBe('Inbox')
    expect(getMessageFolderIndicator(msg('custom', 'Travel'), 2, view)?.label).toBe('Travel')
  })

  it('still marks a trashed or spammed message that keeps the open label', () => {
    const view: ReaderFolderView = { activeMailbox: 'inbox', activeFolderName: 'Receipts' }
    expect(
      getMessageFolderIndicator(msg('trash', 'Trash', { labels: ['Receipts'] }), 2, view, 'gmail')?.label
    ).toBe('Trash')
    expect(
      getMessageFolderIndicator(msg('junk', 'Spam', { labels: ['Receipts'] }), 2, view, 'gmail')?.label
    ).toBe('Spam')
    // A trash folder opened by the server's own name is still the viewed folder
    expect(
      getMessageFolderIndicator(msg('trash', 'Deleted Items'), 2, {
        activeMailbox: 'inbox',
        activeFolderName: 'Deleted Items'
      })
    ).toBeNull()
  })

  it('matches a system folder opened by its name', () => {
    const view: ReaderFolderView = { activeMailbox: 'inbox', activeFolderName: 'Spam' }
    expect(getMessageFolderIndicator(msg('junk', 'Junk Email'), 2, view)).toBeNull()
    expect(getMessageFolderIndicator(msg('inbox', 'Inbox'), 2, view)?.label).toBe('Inbox')
  })
})
