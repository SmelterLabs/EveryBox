import type { Account, Folder, MailboxId, Message } from './types'

type FolderRole = Folder['role']

/**
 * The name a person reads for a folder: system folders by what they are ("Archive", "Sent"),
 * never by the provider's own name for them ("[Gmail]/All Mail", "INBOX.Sent Items").
 * Only a custom folder shows its stored name.
 */
export function folderDisplayName(
  role: FolderRole | undefined,
  folderName?: string | null,
  provider?: Account['provider']
): string {
  switch (role) {
    case 'inbox':
      return 'Inbox'
    case 'sent':
      return 'Sent'
    case 'drafts':
      return 'Drafts'
    case 'archive':
      return 'Archive'
    case 'trash':
      return 'Trash'
    case 'junk':
      return provider === 'gmail' ? 'Spam' : 'Junk'
    case 'custom':
      return folderName?.trim() || 'Folder'
    default:
      return folderName?.trim() || 'Folder'
  }
}

/** Where the open conversation was opened from. */
export interface ReaderFolderView {
  activeMailbox: MailboxId
  /** Set while a custom folder or label is open. */
  activeFolderName?: string | null
  /** True while search results are listed: they span every folder. */
  searchActive?: boolean
}

export interface MessageFolderIndicator {
  role: FolderRole
  label: string
  tooltip: string
}

const SINGLE_FOLDER_MAILBOXES: Partial<Record<MailboxId, FolderRole>> = {
  inbox: 'inbox',
  sent: 'sent',
  drafts: 'drafts',
  archive: 'archive',
  junk: 'junk',
  trash: 'trash'
}

const SYSTEM_FOLDER_NAMES: Record<string, FolderRole> = {
  inbox: 'inbox',
  sent: 'sent',
  drafts: 'drafts',
  archive: 'archive',
  trash: 'trash',
  junk: 'junk',
  spam: 'junk'
}

function isInViewedFolder(
  message: Pick<Message, 'folderRole' | 'folderName' | 'labels'>,
  view: ReaderFolderView
): boolean {
  const openFolder = view.searchActive ? '' : (view.activeFolderName || '').trim().toLowerCase()
  if (openFolder) {
    if ((message.folderName || '').trim().toLowerCase() === openFolder) return true
    if (SYSTEM_FOLDER_NAMES[openFolder] === message.folderRole) return true
    // A trashed or spammed message keeps its labels, but a label's list never shows it
    if (message.folderRole === 'trash' || message.folderRole === 'junk') return false
    // A Gmail label is not a folder: the message keeps its own role and carries the label
    return (message.labels || []).some((l) => l.trim().toLowerCase() === openFolder)
  }
  // Search, Starred, Snoozed, Waiting and the like span folders, so the Inbox is the reference
  const viewedRole = (!view.searchActive && SINGLE_FOLDER_MAILBOXES[view.activeMailbox]) || 'inbox'
  return message.folderRole === viewedRole
}

/**
 * The folder note for one message of an open conversation, or null when none belongs there:
 * a conversation of one message, a draft (it has its own marker), or a message that is in
 * the folder being viewed.
 */
export function getMessageFolderIndicator(
  message: Pick<Message, 'folderRole' | 'folderName' | 'labels' | 'isDraft'>,
  messageCount: number,
  view: ReaderFolderView,
  provider?: Account['provider']
): MessageFolderIndicator | null {
  if (messageCount <= 1) return null
  if (message.isDraft || message.folderRole === 'drafts') return null
  if (!message.folderRole) return null
  if (isInViewedFolder(message, view)) return null
  const label = folderDisplayName(message.folderRole, message.folderName, provider)
  return { role: message.folderRole, label, tooltip: `This message is in ${label}` }
}

/**
 * The lower-case names of the custom folders that lie inside a folder whose role or name is in `outer`, at any
 * depth: both the full name and the last part of it, since a message can carry either.
 */
export function folderNamesInside(folders: Folder[], outer: ReadonlySet<string>): Set<string> {
  const at = (accountId: string, path: string): string => `${accountId}|${path.toLowerCase()}`
  const byPath = new Map(folders.map((f) => [at(f.accountId, f.path), f]))
  const names = new Set<string>()
  for (const folder of folders) {
    if (folder.role !== 'custom') continue
    let parent = folder.parentPath ? byPath.get(at(folder.accountId, folder.parentPath)) : undefined
    for (let depth = 0; parent && depth < 50; depth++) {
      if (outer.has(parent.role) || outer.has(parent.name.toLowerCase())) {
        names.add(folder.name.toLowerCase())
        names.add((folder.path.split(folder.delimiter || '/').pop() || folder.name).toLowerCase())
        break
      }
      parent = parent.parentPath ? byPath.get(at(parent.accountId, parent.parentPath)) : undefined
    }
  }
  return names
}
