import type { Account, Folder, MailboxId } from '../../../shared/types'

/** Said when "delete permanently" is asked for Gmail mail that is already in Trash. */
export const GMAIL_TRASH_NOTE = 'Gmail deletes mail in Trash by itself after 30 days.'

/**
 * What deleting these conversations does: `trash` when all are Gmail mail (the button says "Move to Trash"),
 * `none` when all are Gmail mail already in Trash (no button), and `delete` for anything else.
 */
export function deleteActionFor(
  targets: Array<{ accountId: string; folderRole: Folder['role'] }>,
  accounts: Array<Pick<Account, 'id' | 'provider'>>,
  activeMailbox?: MailboxId
): 'delete' | 'trash' | 'none' {
  const isGmail = (id: string): boolean => accounts.some((a) => a.id === id && a.provider === 'gmail')
  if (targets.length === 0 || !targets.every((t) => isGmail(t.accountId))) return 'delete'
  return targets.every((t) => activeMailbox === 'trash' || t.folderRole === 'trash') ? 'none' : 'trash'
}

/** Whether "Empty Trash" has anything it may delete: Gmail empties its own. */
export function canEmptyFolder(
  role: 'trash' | 'junk',
  accountIds: string[] | undefined,
  accounts: Array<Pick<Account, 'id' | 'provider'>>
): boolean {
  if (role === 'junk') return true
  const scope = accountIds?.length ? accounts.filter((a) => accountIds.includes(a.id)) : accounts
  return scope.some((a) => a.provider !== 'gmail')
}
