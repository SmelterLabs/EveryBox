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

// The result for each message, worked out once: a sender can send any number of messages with one Message-ID
function oncePerMessage(read: (m: Message) => string): (m: Message) => string {
  const known = new Map<Message, string>()
  return (m) => {
    const value = known.get(m) ?? read(m)
    known.set(m, value)
    return value
  }
}

const readPlainText = (m: Message): string => (m.bodyText || m.snippet || '').replace(/\s+/g, ' ').trim()

// Everything a message shows. Pictures are left out of the HTML, since they are filled in one copy at a time.
function readShownContent(m: Message): string {
  const html = (m.bodyHtml || '').replace(/data:image\/[a-z+.-]+;base64,[a-z0-9+/=\s]*|cid:[^"'\s)<>]+/gi, '').replace(/\s+/g, ' ').trim()
  const files = (m.attachments || []).map((a) => `${a.filename}|${a.size}`).sort()
  return JSON.stringify([readPlainText(m), html, files])
}

/**
 * Collapses duplicate folder copies of the same email inside one thread (e.g. a
 * self-sent message synced from both Sent and Inbox with identical Message-ID).
 * The sender writes the Message-ID, From and subject, so copies collapse only when they also
 * show the same content; otherwise a later message could take the place of one that is already
 * there. Prefers the Inbox / non-Sent copy while preserving starred state and order.
 * What comes back of the person's own mail with more text around it (a mailing list's footer) collapses
 * into their Sent copy, unless every differing message is asked for (`exactOnly`). Either way it is known as
 * their own, with the recipients of the Sent copy: a returned one can name others.
 */
export function dedupeThreadMessages(messages: Message[], exactOnly = false): Message[] {
  const result: Message[] = []
  const indexesByMessageId = new Map<string, number[]>()
  const subjectOf = (m: Message) => (m.subject || '').replace(/^(?:(?:re|fwd?)\s*:\s*)+/i, '').trim().toLowerCase()
  const plainText = oncePerMessage(readPlainText)
  const shownContent = oncePerMessage(readShownContent)
  const returnedWithMore = (sent: Message, other: Message): boolean =>
    !exactOnly &&
    sent.folderRole === 'sent' &&
    other.folderRole !== 'sent' &&
    plainText(sent) !== '' &&
    (other.attachments?.length ?? 0) === (sent.attachments?.length ?? 0) &&
    plainText(other).includes(plainText(sent))

  for (const msg of messages) {
    const key = (msg.messageIdHeader || '').trim().toLowerCase()
    if (!key) {
      result.push(msg)
      continue
    }
    const indexes = indexesByMessageId.get(key) ?? []
    const existingIdx = indexes.find((i) => {
      const other = result[i]
      return (
        // A draft can carry the Message-ID of the message it answers
        Boolean(other.isDraft) === Boolean(msg.isDraft) &&
        (other.from?.email || '').toLowerCase() === (msg.from?.email || '').toLowerCase() &&
        (other.folderRole === 'sent' || msg.folderRole === 'sent' || subjectOf(other) === subjectOf(msg)) &&
        (shownContent(other) === shownContent(msg) || returnedWithMore(other, msg) || returnedWithMore(msg, other))
      )
    })
    if (existingIdx === undefined) {
      indexesByMessageId.set(key, [...indexes, result.length])
      result.push(msg)
      continue
    }
    const existing = result[existingIdx]
    const sentCopy = shownContent(existing) === shownContent(msg) ? undefined : [existing, msg].find((m) => m.folderRole === 'sent')
    const winner = sentCopy ?? (prefersCandidate(msg, existing) ? msg : existing)
    const loser = winner === msg ? existing : msg
    const own = [winner, loser].find((m) => m.isSent)
    result[existingIdx] = {
      ...winner,
      ...(own ? { isSent: true, to: own.to, cc: own.cc, bcc: own.bcc } : {}),
      isStarred: winner.isStarred || loser.isStarred
    }
  }

  return result
}

/**
 * The messages of a conversation that a move or a delete for good acts on. A conversation can hold mail
 * filed in several folders, some of it only because a sender named a stored message in the headers.
 * - Deleting from Trash or Junk takes the messages that are in that folder.
 * - Marking as junk takes the Inbox messages (or, when there are none, those of the folder it is shown
 *   in), and a move out of Junk takes the junk ones, so filed mail is never carried in or out of Junk.
 * Everything else acts on the whole conversation, except that on IMAP a Sent copy stays in Sent
 * (`sentStays`) unless the conversation is shown there, or the rest of it is in Trash already and it is
 * deleted once more: that is how a reply is deleted from the Sent list.
 */
export function messagesActedOn<T extends { folderRole: Folder['role']; folderName?: string }>(
  messages: T[],
  thread: { folderRole: Folder['role']; folderName?: string },
  action: 'delete' | 'move',
  targetRole?: Folder['role'],
  sentStays = false
): T[] {
  const { folderRole: from } = thread
  if (sentStays && action === 'move' && from !== 'sent') {
    const others = messages.filter((m) => m.folderRole !== 'sent')
    const onlySentLeft = targetRole === 'trash' && others.every((m) => m.folderRole === 'trash')
    if (!onlySentLeft && others.length < messages.length) return messagesActedOn(others, thread, action, targetRole)
  }
  if (action === 'delete') return from === 'trash' || from === 'junk' ? messages.filter((m) => m.folderRole === from) : messages
  if (targetRole !== 'junk' && from !== 'junk') return messages
  const main = from === 'junk' ? 'junk' : 'inbox'
  const inMain = messages.filter((m) => m.folderRole === main)
  if (inMain.length > 0) return inMain
  const inShown = messages.filter(
    (m) => m.folderRole === from && (m.folderName || '').toLowerCase() === (thread.folderName || '').toLowerCase()
  )
  return inShown.length > 0 ? inShown : messages
}

/** Whether a conversation's Sent copies stay in Sent when the rest of it is filed (`sentStays` above). */
export const sentCopiesStay = (provider: string): boolean => provider === 'imap' || provider === 'microsoft'

// A message that only shares a subject with a thread joins it only if that thread was active this recently
export const SUBJECT_JOIN_WINDOW_MS = 30 * 24 * 60 * 60 * 1000

export interface ThreadLookup {
  // Already-stored messages of the account that carry one of the asked Message-ID headers, with their From address
  // and whether the message itself is in Junk
  stored: { messageId: string; threadId: string; from: string; inJunk?: boolean }[]
  // Threads of the account that started with the same subject, with the From address of each of their messages
  subjectThreads: { id: string; lastMessageAt: number; participants: string[] }[]
}

// Decides which thread a newly downloaded IMAP message belongs to. A message joins a thread when it is a stored
// message's copy (same Message-ID and same From) or names a stored message in In-Reply-To or References. A matching subject is only a fallback and
// needs a shared participant and recent activity, so a stranger cannot slip mail into a conversation by its subject;
// when the mail server checks senders, a message it did not vouch for does not join by subject at all.
// Mail the server filed as junk joins no conversation: its headers are the sender's word, and a conversation shows
// under the folder of its newest message, so it would carry the person's own filed mail into Junk with it.
// The exception is the copy of a stored message that is in Junk: what a message the person marked as junk becomes.
export function resolveImapThread(
  msg: {
    accountId: string
    accountEmail: string
    messageId?: string
    inReplyTo?: string
    references?: string | string[]
    subject: string
    // From address
    from: string
    // Unique local key used when the message has no Message-ID
    fallbackKey: string
    // The server filed the message in Junk
    fromJunk?: boolean
    // The mail server checks senders and did not vouch for this one
    unverified?: boolean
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
  const threadIdFor = (key: string): string =>
    `${msg.accountId}|${createHash('sha256').update(`${msg.accountId}|${key}`).digest('hex')}`
  const sender = msg.from.toLowerCase()
  if (msg.fromJunk) {
    const copy = ownId ? lookup([ownId], '').stored.find((s) => s.inJunk && s.from.toLowerCase() === sender) : undefined
    return copy
      ? { threadId: copy.threadId, remoteThreadId }
      : { threadId: threadIdFor(`junk|${msg.fallbackKey}`), remoteThreadId: msg.fallbackKey }
  }

  const found = lookup(messageIds, subjectKey)
  // Anyone can reuse a stored Message-ID, so a copy must also come from the same address
  const linked = messageIds
    .map((id) => found.stored.find((s) => s.messageId === id && (id !== ownId || s.from.toLowerCase() === sender))?.threadId)
    .find(Boolean)
  if (linked) return { threadId: linked, remoteThreadId }

  // The sender must already be the From of a message in the thread. Addresses in To or Cc do not
  // count: any stranger can copy a participant in.
  const bySubject =
    subjectKey && sender && !msg.unverified && sender !== msg.accountEmail.toLowerCase()
      ? found.subjectThreads.find(
          (t) =>
            t.lastMessageAt >= msg.now - SUBJECT_JOIN_WINDOW_MS && t.participants.some((p) => p.toLowerCase() === sender)
        )
      : undefined
  if (bySubject) return { threadId: bySubject.id, remoteThreadId }

  return { threadId: threadIdFor(ownId || msg.fallbackKey), remoteThreadId }
}

/**
 * What "delete permanently" may do with each conversation. Google does not let EveryBox delete mail for good, so
 * Gmail conversations are only moved to Trash, and left alone once they are there. A Gmail draft is discarded, which
 * puts it in Gmail's Trash.
 */
export function planPermanentDelete<T extends { accountId: string; folderRole: string; messages: { isDraft?: boolean }[] }>(
  threads: T[],
  isGmail: (accountId: string) => boolean
): { forGood: T[]; gmailDrafts: T[]; gmailToTrash: T[]; gmailInTrash: T[] } {
  const plan = { forGood: [] as T[], gmailDrafts: [] as T[], gmailToTrash: [] as T[], gmailInTrash: [] as T[] }
  for (const t of threads) {
    if (!isGmail(t.accountId)) plan.forGood.push(t)
    else if (t.folderRole === 'trash') plan.gmailInTrash.push(t)
    else if (t.messages.length > 0 && t.messages.every((m) => m.isDraft)) plan.gmailDrafts.push(t)
    else plan.gmailToTrash.push(t)
  }
  return plan
}
