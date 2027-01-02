import type { Folder, MailboxId } from '../../../shared/types'

/** What the Spam button does for these conversations; undefined where there is nothing to say about a sender. */
export function spamActionFor(
  targets: Array<{ folderRole: Folder['role'] }>,
  activeMailbox?: MailboxId
): { spam: boolean; label: string; title: string } | undefined {
  if (targets.length === 0) return undefined
  if (activeMailbox === 'junk' || targets.every((t) => t.folderRole === 'junk')) {
    return { spam: false, label: 'Not spam', title: 'Not spam: move to Inbox and keep mail from this sender out of Junk' }
  }
  if (targets.every((t) => t.folderRole === 'drafts' || t.folderRole === 'sent')) return undefined
  return { spam: true, label: 'Spam', title: 'Spam: move to Junk, with new mail from this sender' }
}
