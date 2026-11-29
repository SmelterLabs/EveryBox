// IMAP has no server thread ids, so the app groups messages itself. The rule matches the desktop app: a message
// joins a thread when it is a stored message's copy or names a stored message in In-Reply-To or References. A
// matching subject is only a fallback and needs a shared participant and recent activity, so a stranger cannot
// slip mail into a conversation (and become its reply target) by copying its subject.

// A message that only shares a subject with a thread joins it only if that thread was active this recently
export const SUBJECT_JOIN_WINDOW_MS = 30 * 24 * 60 * 60 * 1000

// Returns a function that assigns each newly downloaded message to a thread. Feed it messages oldest first: each
// assigned message is remembered, so replies later in the same batch link to it.
export function createImapThreader(opts: {
  accountId: string
  accountEmail: string
  now: number
  // Messages already stored for the account
  stored: { threadId: string; subject: string; lastMessageAt: number; messageIdHeader: string; fromEmail: string }[]
}): (msg: {
  messageId?: string | null
  inReplyTo?: string | null
  references?: string | null
  subject: string
  // From, To and Cc addresses
  participants: string[]
  // Unique local key used when the message has no Message-ID
  fallbackKey: string
  sentAt: number
}) => string {
  const self = opts.accountEmail.toLowerCase()
  const threadIdByMessageId = new Map<string, string>()
  const threads = new Map<string, { subjectKey: string; lastMessageAt: number; participants: Set<string> }>()
  const subjectKeyOf = (subject: string) => {
    const stripped = subject.replace(/^(?:(?:re|fwd?)\s*:\s*)+/i, '').trim().toLowerCase()
    return stripped === '(no subject)' || stripped === 'no subject' ? '' : stripped
  }
  const remember = (threadId: string, subject: string, at: number, messageId: string, addresses: string[]) => {
    if (messageId) threadIdByMessageId.set(messageId, threadId)
    const thread = threads.get(threadId) ?? { subjectKey: subjectKeyOf(subject), lastMessageAt: at, participants: new Set() }
    thread.lastMessageAt = Math.max(thread.lastMessageAt, at)
    for (const a of addresses) if (a && a.toLowerCase() !== self) thread.participants.add(a.toLowerCase())
    threads.set(threadId, thread)
  }
  for (const s of opts.stored) remember(s.threadId, s.subject, s.lastMessageAt, s.messageIdHeader.trim(), [s.fromEmail])

  return (msg) => {
    const ownId = (msg.messageId || '').trim()
    const replyTo = (msg.inReplyTo || '').match(/<[^<>\s]+>/g) || []
    const references = (msg.references || '').match(/<[^<>\s]+>/g) || []
    // Own copy first, then the direct parent, then the nearest ancestors (References lists the oldest first)
    const messageIds = [ownId, ...replyTo, ...references.slice(-50).reverse()].filter(Boolean)
    const subjectKey = subjectKeyOf(msg.subject)
    const mine = new Set(msg.participants.map((a) => a.toLowerCase()).filter((a) => a && a !== self))

    const linked = messageIds.map((id) => threadIdByMessageId.get(id)).find(Boolean)
    const bySubject = subjectKey
      ? [...threads.entries()].find(
          ([, t]) =>
            t.subjectKey === subjectKey &&
            t.lastMessageAt >= opts.now - SUBJECT_JOIN_WINDOW_MS &&
            [...t.participants].some((p) => mine.has(p))
        )?.[0]
      : undefined
    const threadId = linked ?? bySubject ?? `${opts.accountId}::${ownId || msg.fallbackKey}`
    remember(threadId, msg.subject, msg.sentAt, ownId, msg.participants)
    return threadId
  }
}
