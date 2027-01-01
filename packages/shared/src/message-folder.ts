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

type DraftFields = { folderRole?: string; isDraft?: boolean }

/** A draft that was thrown away. Gmail and IMAP servers keep the draft mark on it in Trash. */
export function isDiscardedDraft(message: DraftFields): boolean {
  return Boolean(message.isDraft) && (message.folderRole === 'trash' || message.folderRole === 'junk')
}

/** A draft still waiting to be sent: the only kind that may be offered for sending or editing. */
export function isOpenDraft(message: DraftFields): boolean {
  return message.folderRole === 'drafts' || (Boolean(message.isDraft) && !isDiscardedDraft(message))
}

/** A draft the mail server does not have, by its message or conversation id: it could not be uploaded when it was saved. */
export function isLocalOnlyDraft(id: string | undefined): boolean {
  return Boolean(id?.startsWith('local-draft-'))
}

export const LOCAL_ONLY_DRAFT_LABEL = 'Only on this computer'
export const LOCAL_ONLY_DRAFT_TOOLTIP =
  'This draft could not be uploaded, so your other mail apps do not show it. Open it and save it again to upload it.'

/**
 * Position of the message a conversation (oldest first) opens at: its newest, passing over discarded
 * drafts and, unless Trash is being viewed, messages in Trash while there are others.
 */
export function latestMessageIndex(messages: DraftFields[], viewingTrash = false): number {
  const newest = (wanted: (m: DraftFields) => boolean): number => messages.map(wanted).lastIndexOf(true)
  const kept = viewingTrash ? -1 : newest((m) => !isDiscardedDraft(m) && m.folderRole !== 'trash')
  if (kept >= 0) return kept
  const sentOrReceived = newest((m) => !isDiscardedDraft(m))
  return sentOrReceived >= 0 ? sentOrReceived : messages.length - 1
}

/** The messages that were not thrown away, which are the ones to answer, or all of them when nothing else was sent. */
export function keptMessages<T extends DraftFields>(messages: T[]): T[] {
  const kept = messages.filter((m) => m.folderRole !== 'trash')
  return kept.some((m) => !isOpenDraft(m)) ? kept : messages
}

export interface ConversationLayout<T> {
  /** Drafts still waiting to be sent, newest first. */
  drafts: T[]
  /** The message the conversation opens at. */
  lead: T | undefined
  /** Every other message, newest first. */
  earlier: T[]
  /** Messages in Trash, newest first, kept apart unless Trash is being viewed or there is nothing else. */
  trashed: T[]
}

/** The order the reader shows a conversation (oldest first) in: the newest message on top. */
export function arrangeConversation<T extends DraftFields>(messages: T[], viewingTrash = false): ConversationLayout<T> {
  const received = messages.filter((m) => !isOpenDraft(m))
  const lead = received[latestMessageIndex(received, viewingTrash)] as T | undefined
  const rest = received.filter((m) => m !== lead).reverse()
  const setAside = (m: T): boolean =>
    !viewingTrash && lead?.folderRole !== 'trash' && (m.folderRole === 'trash' || isDiscardedDraft(m))
  return {
    drafts: messages.filter(isOpenDraft).reverse(),
    lead,
    earlier: rest.filter((m) => !setAside(m)),
    trashed: rest.filter(setAside)
  }
}

/**
 * Whether a message's quoted/forwarded section should start expanded on load.
 * True when there are no earlier messages shown elsewhere in the conversation
 * (either the sole non-draft message, or the sole open draft when no other message exists).
 */
export function shouldExpandQuotedByDefault<T>(
  layout: Pick<ConversationLayout<T>, 'lead' | 'earlier' | 'drafts'>,
  message: T
): boolean {
  if (layout.lead) return message === layout.lead && layout.earlier.length === 0
  return layout.earlier.length === 0 && layout.drafts.length === 1 && message === layout.drafts[0]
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
 * a conversation of one message, an open draft (it has its own marker), or a message that is in
 * the folder being viewed. A discarded draft always says so, since it otherwise looks like sent mail, and so
 * does a draft the mail server does not have.
 */
export function getMessageFolderIndicator(
  message: Pick<Message, 'folderRole' | 'folderName' | 'labels' | 'isDraft'> & { remoteId?: string },
  messageCount: number,
  view: ReaderFolderView,
  provider?: Account['provider']
): MessageFolderIndicator | null {
  if (isDiscardedDraft(message)) {
    const place = folderDisplayName(message.folderRole, message.folderName, provider)
    return { role: message.folderRole, label: 'Discarded draft', tooltip: `This draft was not sent. It is in ${place}` }
  }
  if (isOpenDraft(message) && isLocalOnlyDraft(message.remoteId)) {
    return { role: 'drafts', label: LOCAL_ONLY_DRAFT_LABEL, tooltip: LOCAL_ONLY_DRAFT_TOOLTIP }
  }
  if (messageCount <= 1) return null
  if (isOpenDraft(message)) return null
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
