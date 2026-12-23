/** What decides whether local AI agents may see a stored message. */
export interface FiledMessage {
  folderRole?: string
  folderName?: string
  labels?: string[]
  isDraft?: boolean
}

// Gmail's own labels are not folders the person hides, apart from the three that are one
const GMAIL_SYSTEM_LABEL = /^(INBOX|SENT|DRAFT|TRASH|SPAM|UNREAD|STARRED|IMPORTANT|CHAT|CATEGORY_[A-Z]+)$/
const LABEL_ROLES = new Map([
  ['DRAFT', 'drafts'],
  ['TRASH', 'trash'],
  ['SPAM', 'junk']
])

/**
 * Whether a message is in one of the folders (lower case) kept from agents. A Gmail folder is a label,
 * and a draft stays a draft wherever its conversation is moved.
 */
export function isHiddenFromAgents(hidden: ReadonlySet<string>, m: FiledMessage): boolean {
  if (hidden.size === 0) return false
  if (m.isDraft && hidden.has('drafts')) return true
  const labels = (m.labels || []).map((l) => (GMAIL_SYSTEM_LABEL.test(l) ? LABEL_ROLES.get(l) : l))
  return [m.folderRole, m.folderName, ...labels].some((name) => Boolean(name) && hidden.has(name!.trim().toLowerCase()))
}

/** The same for a whole conversation, whose labels are those of all its messages together. */
export function isThreadHiddenFromAgents(hidden: ReadonlySet<string>, t: FiledMessage): boolean {
  return isHiddenFromAgents(hidden, { ...t, isDraft: false, labels: (t.labels || []).filter((l) => !GMAIL_SYSTEM_LABEL.test(l)) })
}

export function parseLabels(json: unknown): string[] {
  if (typeof json !== 'string' || json === '' || json === '[]') return []
  try {
    const labels: unknown = JSON.parse(json)
    return Array.isArray(labels) ? labels.map(String) : []
  } catch {
    return []
  }
}
