import {
  folderDisplayName,
  getMessageFolderIndicator,
  type Account,
  type MailboxId,
  type MessageFolderIndicator
} from '@everybox/shared'
import type { MobileFolder, MobileFolderRole, MobileFolderView, MobileThreadItem } from './demoData'

/** The custom folder being viewed, if any. A built-in view (Inbox, Sent, …) is open when this is null. */
export interface OpenFolderRef {
  id: string
  accountId: string
  name: string
}

/** Where a conversation can be moved: a system folder or a custom folder of one account. */
export interface MoveDestination {
  accountId: string
  role: Exclude<MobileFolderRole, 'sent' | 'drafts'>
  /** Full folder name; required when `role` is `custom`. */
  folderName?: string
}

/** Layout widths: one APK serves phones and tablets, so the screen decides from its current width. */
export const WIDE_LAYOUT_MIN_WIDTH = 1024
export const MEDIUM_LAYOUT_MIN_WIDTH = 700

/**
 * `wide`: folder pane, thread list and reader side by side (tablet landscape).
 * `medium`: thread list and reader, folders in a drawer (tablet portrait).
 * `compact`: one pane at a time, folders in a drawer (phone).
 */
export type LayoutMode = 'compact' | 'medium' | 'wide'

export function layoutModeForWidth(width: number): LayoutMode {
  if (width >= WIDE_LAYOUT_MIN_WIDTH) return 'wide'
  if (width >= MEDIUM_LAYOUT_MIN_WIDTH) return 'medium'
  return 'compact'
}

function sameName(a: string | null | undefined, b: string): boolean {
  return (a || '').trim().toLowerCase() === b.trim().toLowerCase()
}

/**
 * True when a conversation belongs in a custom folder's list: it is filed there, one of its
 * messages is, or it carries the folder's name as a label (a label's list leaves out Trash and Junk).
 */
export function threadIsInFolder(
  thread: Pick<MobileThreadItem, 'accountId' | 'folderRole' | 'folderName' | 'labels' | 'customFolders'>,
  folder: Pick<OpenFolderRef, 'accountId' | 'name'>
): boolean {
  if (thread.accountId !== folder.accountId) return false
  if (thread.folderRole === 'custom' && sameName(thread.folderName, folder.name)) return true
  if (thread.folderRole === 'trash' || thread.folderRole === 'junk') return false
  // A conversation just archived on this device still names its old folder until the next sync
  if (thread.folderRole !== 'archive' && (thread.customFolders || []).some((n) => sameName(n, folder.name))) {
    return true
  }
  return (thread.labels || []).some((l) => sameName(l, folder.name))
}

/** True when a conversation belongs in one of the built-in views. */
export function threadMatchesView(
  thread: Pick<MobileThreadItem, 'folderRole' | 'isStarred'>,
  view: MobileFolderView
): boolean {
  if (view === 'starred') {
    return thread.isStarred && thread.folderRole !== 'trash' && thread.folderRole !== 'junk'
  }
  if (view === 'all') return thread.folderRole !== 'trash' && thread.folderRole !== 'junk'
  return thread.folderRole === view
}

const VIEW_MAILBOX: Record<MobileFolderView, MailboxId> = {
  inbox: 'inbox',
  sent: 'sent',
  drafts: 'drafts',
  archive: 'archive',
  trash: 'trash',
  junk: 'junk',
  starred: 'starred',
  // All Mail spans folders, like Starred: the Inbox is the reference there
  all: 'starred'
}

/**
 * The folder note for one message of an open conversation, by the same rule as the desktop reader:
 * nothing for a conversation of one message, a draft, or a message in the folder being viewed.
 */
export function messageFolderPill(
  message: Pick<MobileThreadItem['messages'][number], 'folderRole' | 'folderName' | 'labels'>,
  messageCount: number,
  view: { activeFolder: MobileFolderView; openFolderName?: string | null; searchActive?: boolean },
  provider?: Account['provider']
): MessageFolderIndicator | null {
  if (!message.folderRole) return null
  return getMessageFolderIndicator(
    {
      folderRole: message.folderRole,
      folderName: message.folderName,
      labels: message.labels || [],
      isDraft: message.folderRole === 'drafts'
    },
    messageCount,
    {
      activeMailbox: VIEW_MAILBOX[view.activeFolder],
      activeFolderName: view.openFolderName,
      searchActive: view.searchActive
    },
    provider
  )
}

/** The last part of a folder's name: "Atlas" for "Projects/Atlas". */
export function folderLeafName(folder: Pick<MobileFolder, 'name' | 'parentPath' | 'delimiter'>): string {
  const delimiter = folder.delimiter || '/'
  if (folder.parentPath && folder.name.startsWith(`${folder.parentPath}${delimiter}`)) {
    return folder.name.slice(folder.parentPath.length + delimiter.length) || folder.name
  }
  const idx = folder.name.lastIndexOf(delimiter)
  return idx >= 0 && idx < folder.name.length - 1 ? folder.name.slice(idx + delimiter.length) : folder.name
}

/** How many folders deep a folder sits, for indenting it under its parents. */
export function folderDepth(folder: Pick<MobileFolder, 'name' | 'parentPath' | 'delimiter'>): number {
  if (!folder.parentPath) return 0
  return folder.parentPath.split(folder.delimiter || '/').filter(Boolean).length
}

/** An account's custom folders with every folder directly after its parent. */
export function customFoldersInTreeOrder(folders: MobileFolder[], accountId: string): MobileFolder[] {
  return folders
    .filter((f) => f.accountId === accountId && f.role === 'custom')
    .sort((a, b) => {
      const pa = a.name.toLowerCase().split(a.delimiter || '/')
      const pb = b.name.toLowerCase().split(b.delimiter || '/')
      for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
        if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1
      }
      return pa.length - pb.length
    })
}

/** Folders whose name contains every word typed in the picker's search box. */
export function filterFoldersByQuery(folders: MobileFolder[], query: string): MobileFolder[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return folders
  return folders.filter((f) => {
    const name = f.name.toLowerCase()
    return words.every((w) => name.includes(w))
  })
}

/** The name a person reads for a move destination ("Archive", "Spam", "Atlas"). */
export function destinationLabel(dest: MoveDestination, provider?: Account['provider']): string {
  if (dest.role !== 'custom') return folderDisplayName(dest.role, undefined, provider)
  const name = (dest.folderName || '').trim()
  const idx = name.lastIndexOf('/')
  return (idx >= 0 && idx < name.length - 1 ? name.slice(idx + 1) : name) || 'Folder'
}

/**
 * Custom folders, and moves between accounts, are carried out by EveryBox Desktop, so they are
 * offered for accounts paired with it. An account signed in on this device directly moves mail
 * between Inbox, Archive and Trash.
 */
export function accountHasCustomFolders(account: Pick<Account, 'provider' | 'isDemo'>): boolean {
  return account.provider === 'companion' || Boolean(account.isDemo)
}

/** Whether the mail is in Gmail, read from this device or through the paired desktop. Gmail lets no app delete mail for good here. */
export function isGmailAccount(account: { provider: string; desktopProvider?: string } | undefined): boolean {
  return (account?.desktopProvider ?? account?.provider) === 'gmail'
}

/** What Spam does for these conversations; undefined where there is nothing to say about a sender. */
export function spamActionFor(
  targets: ReadonlyArray<Pick<MobileThreadItem, 'folderRole'>>
): { spam: boolean; label: string; detail: string } | undefined {
  if (targets.length === 0 || targets.every((t) => t.folderRole === 'sent' || t.folderRole === 'drafts')) return undefined
  return targets.every((t) => t.folderRole === 'junk')
    ? { spam: false, label: 'Not spam', detail: 'To the Inbox, and keep mail from this sender out of Junk' }
    : { spam: true, label: 'Spam', detail: 'To Junk, with new mail from this sender' }
}

/** The system folders a conversation of this account can be moved to from this device. */
export function systemMoveRoles(
  account: Pick<Account, 'provider' | 'isDemo'>
): Array<Exclude<MoveDestination['role'], 'custom'>> {
  return accountHasCustomFolders(account) ? ['inbox', 'archive', 'junk', 'trash'] : ['inbox', 'archive', 'trash']
}
