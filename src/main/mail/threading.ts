import { createHash } from 'crypto'
import type { Folder, Message } from '../../shared/types'

const FOLDER_DISPLAY_PRIORITY: Record<Folder['role'], number> = {
  inbox: 5,
  custom: 4,
  archive: 3,
  sent: 2,
  drafts: 1,
  junk: 0,
  trash: 0
}

function messageCopyScore(m: Message): [number, number, number] {
  const folderScore = FOLDER_DISPLAY_PRIORITY[m.folderRole] ?? 0
  const attCount = m.attachments?.length ?? 0
  const bodyLen = (m.bodyHtml?.length ?? 0) + (m.bodyText?.length ?? 0)
  return [folderScore, attCount, bodyLen]
}

function prefersCandidate(candidate: Message, current: Message): boolean {
  const a = messageCopyScore(candidate)
  const b = messageCopyScore(current)
  if (a[0] !== b[0]) return a[0] > b[0]
  if (a[1] !== b[1]) return a[1] > b[1]
  return a[2] > b[2]
}

/**
 * Collapses duplicate folder copies of the same email inside one thread (e.g. a
 * self-sent message synced from both Sent and Inbox with identical Message-ID).
 * Prefers the Inbox / non-Sent copy while preserving starred state and order.
 */
export function dedupeThreadMessages(messages: Message[]): Message[] {
  const result: Message[] = []
  const indexByMessageId = new Map<string, number>()

  for (const msg of messages) {
    const key = (msg.messageIdHeader || '').trim().toLowerCase()
    if (!key) {
      result.push(msg)
      continue
    }
    const existingIdx = indexByMessageId.get(key)
    if (existingIdx === undefined) {
      indexByMessageId.set(key, result.length)
      result.push(msg)
      continue
    }
    const existing = result[existingIdx]
    const winner = prefersCandidate(msg, existing) ? msg : existing
    const loser = winner === msg ? existing : msg
    result[existingIdx] = {
      ...winner,
      isStarred: winner.isStarred || loser.isStarred
    }
  }

  return result
}

// A message that only shares a subject with a thread joins it only if that thread was active this recently
export const SUBJECT_JOIN_WINDOW_MS = 30 * 24 * 60 * 60 * 1000

export interface ThreadLookup {
  // Thread id of each already-stored message of the account, keyed by its Message-ID header
  threadIdByMessageId: Map<string, string>
  // Threads of the account that started with the same subject, with every address that took part in them
  subjectThreads: { id: string; lastMessageAt: number; participants: string[] }[]
}

// Decides which thread a newly downloaded IMAP message belongs to. A message joins a thread when it is a stored
// message's copy or names a stored message in In-Reply-To or References. A matching subject is only a fallback and
// needs a shared participant and recent activity, so a stranger cannot slip mail into a conversation by its subject.
export function resolveImapThread(
  msg: {
    accountId: string
    accountEmail: string
    messageId?: string
    inReplyTo?: string
    references?: string | string[]
    subject: string
    // From, To and Cc addresses
    from: string
    // Unique local key used when the message has no Message-ID
    fallbackKey: string
    now: number
  },
  lookup: (messageIds: string[], subjectKey: string) => ThreadLookup
): { threadId: string; remoteThreadId: string } {
  const ownId = (msg.messageId || '').trim()
  const replyTo = (msg.inReplyTo || '').match(/<[^<>\s]+>/g) || []
  const references = [msg.references || []].flat().join(' ').match(/<[^<>\s]+>/g) || []
  // Own copy first, then the direct parent, then the nearest ancestors (References lists the oldest first)
  const messageIds = [...new Set([ownId, ...replyTo, ...references.slice(-50).reverse()].filter(Boolean))]
  const stripped = msg.subject.replace(/^(?:(?:re|fwd?)\s*:\s*)+/i, '').trim().toLowerCase()
  const subjectKey = stripped === '(no subject)' || stripped === 'no subject' ? '' : stripped
  const remoteThreadId = subjectKey || ownId || msg.fallbackKey

  const found = lookup(messageIds, subjectKey)
  const linked = messageIds.map((id) => found.threadIdByMessageId.get(id)).find(Boolean)
  if (linked) return { threadId: linked, remoteThreadId }

  // The sender must already be part of the thread. Addresses in To or Cc do not count: any
  // stranger can copy a participant in.
  const sender = msg.from.toLowerCase()
  const bySubject =
    subjectKey && sender && sender !== msg.accountEmail.toLowerCase()
      ? found.subjectThreads.find(
          (t) =>
            t.lastMessageAt >= msg.now - SUBJECT_JOIN_WINDOW_MS && t.participants.some((p) => p.toLowerCase() === sender)
        )
      : undefined
  if (bySubject) return { threadId: bySubject.id, remoteThreadId }

  const digest = createHash('sha256').update(`${msg.accountId}|${ownId || msg.fallbackKey}`).digest('hex')
  return { threadId: `${msg.accountId}|${digest}`, remoteThreadId }
}
