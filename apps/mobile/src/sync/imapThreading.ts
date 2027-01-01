// IMAP has no server thread ids, so the app groups messages itself. The rule matches the desktop app: a message
// joins a thread when it is a stored message's copy (same Message-ID and same From) or names a stored message in
// In-Reply-To or References. A matching subject is only a fallback and needs the sender to be the From of a message
// in the thread and recent activity, so a stranger cannot slip mail into a conversation (and become its reply
// target) by copying its subject or copying a participant into To or Cc.

// A message that only shares a subject with a thread joins it only if that thread was active this recently
export const SUBJECT_JOIN_WINDOW_MS = 30 * 24 * 60 * 60 * 1000

// Stay safely below SQLite's default 999 bind parameter limit when querying IN (...) chunks
export const IMAP_QUERY_CHUNK_SIZE = 400

const WELL_FORMED_MESSAGE_ID_RE = /^<[^<>\s]+>$/
const HEADER_MESSAGE_ID_RE = /<[^<>\s]+>/g
const SUBJECT_PREFIX_RE = /^(?:(?:re|fwd?)\s*:\s*)+/i

export interface StoredImapThreadingRow {
  threadId: string
  subject: string
  lastMessageAt: number
  messageIdHeader: string
  fromEmail: string
  /** 1 when the message itself is in Junk */
  inJunk?: number
}

export interface ImapThreadingDb {
  getAllSync<T>(sql: string, params: (string | number)[]): T[]
}

export function normalizeImapMessageId(raw?: string | null): string {
  const trimmed = (raw || '').trim()
  return WELL_FORMED_MESSAGE_ID_RE.test(trimmed) ? trimmed : ''
}

export function extractHeaderMessageIds(raw?: string | null): string[] {
  return (raw || '').match(HEADER_MESSAGE_ID_RE) || []
}

export function normalizeImapSubject(subject: string): string {
  const stripped = subject.replace(SUBJECT_PREFIX_RE, '').trim().toLowerCase()
  return stripped === '(no subject)' || stripped === 'no subject' ? '' : stripped
}

// Loads only stored rows that could possibly match the incoming batch by header ID or recent subject/sender,
// avoiding an unbounded full-account scan on every sync.
export function loadImapThreadingCandidates(
  db: ImapThreadingDb,
  opts: {
    accountId: string
    accountEmail: string
    now: number
    messages: ReadonlyArray<{
      messageId?: string | null
      inReplyTo?: string | null
      references?: string | null
      fromEmail?: string | null
    }>
  }
): StoredImapThreadingRow[] {
  const self = opts.accountEmail.toLowerCase()
  const headerIdSet = new Set<string>()
  const senderSet = new Set<string>()

  for (const m of opts.messages) {
    const ownId = normalizeImapMessageId(m.messageId)
    if (ownId) headerIdSet.add(ownId)
    for (const id of extractHeaderMessageIds(m.inReplyTo)) headerIdSet.add(id)
    for (const id of extractHeaderMessageIds(m.references).slice(-50)) headerIdSet.add(id)

    const sender = (m.fromEmail || '').toLowerCase()
    if (sender && sender !== self) senderSet.add(sender)
  }

  const rows: StoredImapThreadingRow[] = []

  if (headerIdSet.size > 0) {
    const headerIds = Array.from(headerIdSet)
    for (let i = 0; i < headerIds.length; i += IMAP_QUERY_CHUNK_SIZE) {
      const chunk = headerIds.slice(i, i + IMAP_QUERY_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')
      const matched = db.getAllSync<StoredImapThreadingRow>(
        `SELECT m.thread_id AS threadId, t.subject AS subject, t.last_message_at AS lastMessageAt,
                m.message_id_header AS messageIdHeader, m.from_email AS fromEmail,
                m.folder_role = 'junk' AS inJunk
           FROM messages m JOIN threads t ON t.id = m.thread_id
          WHERE m.account_id = ? AND m.message_id_header IN (${placeholders})`,
        [opts.accountId, ...chunk]
      )
      for (const row of matched) rows.push(row)
    }
  }

  if (senderSet.size > 0) {
    const senders = Array.from(senderSet)
    const cutoff = opts.now - SUBJECT_JOIN_WINDOW_MS
    for (let i = 0; i < senders.length; i += IMAP_QUERY_CHUNK_SIZE) {
      const chunk = senders.slice(i, i + IMAP_QUERY_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')
      const matched = db.getAllSync<StoredImapThreadingRow>(
        `SELECT m.thread_id AS threadId, t.subject AS subject, t.last_message_at AS lastMessageAt,
                m.message_id_header AS messageIdHeader, m.from_email AS fromEmail,
                m.folder_role = 'junk' AS inJunk
           FROM threads t JOIN messages m ON m.thread_id = t.id
          WHERE t.account_id = ? AND t.last_message_at >= ? AND LOWER(m.from_email) IN (${placeholders})`,
        [opts.accountId, cutoff, ...chunk]
      )
      for (const row of matched) rows.push(row)
    }
  }

  return rows
}

// Returns a function that assigns each newly downloaded message to a thread. Feed it messages oldest first: each
// assigned message is remembered, so replies later in the same batch link to it.
export function createImapThreader(opts: {
  accountId: string
  accountEmail: string
  now: number
  // Messages already stored for the account
  stored: StoredImapThreadingRow[]
}): (msg: {
  messageId?: string | null
  inReplyTo?: string | null
  references?: string | null
  subject: string
  // From address
  from: string
  // Unique local key used when the message has no Message-ID
  fallbackKey: string
  sentAt: number
  // The server filed the message in Junk
  fromJunk?: boolean
}) => string {
  const self = opts.accountEmail.toLowerCase()
  const cutoff = opts.now - SUBJECT_JOIN_WINDOW_MS
  const byMessageId = new Map<string, { threadId: string; from: string; inJunk: boolean }>()
  type ThreadRecord = { threadId: string; subjectKey: string; lastMessageAt: number; participants: Set<string> }
  const threads = new Map<string, ThreadRecord>()
  const threadsBySubject = new Map<string, ThreadRecord[]>()

  const remember = (threadId: string, subject: string, at: number, messageId: string, from: string, inJunk: boolean) => {
    if (messageId) byMessageId.set(messageId, { threadId, from: from.toLowerCase(), inJunk })
    let thread = threads.get(threadId)
    if (!thread) {
      const subjectKey = normalizeImapSubject(subject)
      thread = { threadId, subjectKey, lastMessageAt: at, participants: new Set() }
      threads.set(threadId, thread)
      if (subjectKey) {
        let bucket = threadsBySubject.get(subjectKey)
        if (!bucket) {
          bucket = []
          threadsBySubject.set(subjectKey, bucket)
        }
        bucket.push(thread)
      }
    } else {
      thread.lastMessageAt = Math.max(thread.lastMessageAt, at)
    }
    if (from && from.toLowerCase() !== self) thread.participants.add(from.toLowerCase())
  }
  for (const s of opts.stored) remember(s.threadId, s.subject, s.lastMessageAt, s.messageIdHeader.trim(), s.fromEmail, Boolean(s.inJunk))

  return (msg) => {
    // Only a well-formed <...> id can name the message itself; anything else (such as a local key standing in for
    // a missing header) uses the fallback key, so a sender cannot copy it into their own Message-ID
    const ownId = normalizeImapMessageId(msg.messageId)
    const replyTo = extractHeaderMessageIds(msg.inReplyTo)
    const references = extractHeaderMessageIds(msg.references)
    // Own copy first, then the direct parent, then the nearest ancestors (References lists the oldest first)
    const messageIds = [ownId, ...replyTo, ...references.slice(-50).reverse()].filter(Boolean)
    const sender = msg.from.toLowerCase()

    // Mail the server filed as junk joins no conversation: its headers are the sender's word, and it would carry the
    // person's own filed mail into Junk with it. The exception is the copy of a stored message that is in Junk.
    if (msg.fromJunk) {
      const copy = byMessageId.get(ownId)
      const own = copy?.inJunk && copy.from === sender ? copy.threadId : `${opts.accountId}::junk|${msg.fallbackKey}`
      if (!copy) remember(own, msg.subject, msg.sentAt, ownId, msg.from, true)
      return own
    }

    // Anyone can reuse a stored Message-ID, so a copy must also come from the same address
    let linked: string | undefined
    for (const id of messageIds) {
      const hit = byMessageId.get(id)
      if (hit && (id !== ownId || hit.from === sender)) {
        linked = hit.threadId
        break
      }
    }

    let bySubject: string | undefined
    if (!linked && sender && sender !== self) {
      const subjectKey = normalizeImapSubject(msg.subject)
      if (subjectKey) {
        const bucket = threadsBySubject.get(subjectKey)
        if (bucket) {
          for (const candidate of bucket) {
            if (candidate.lastMessageAt >= cutoff && candidate.participants.has(sender)) {
              bySubject = candidate.threadId
              break
            }
          }
        }
      }
    }

    const threadId = linked ?? bySubject ?? `${opts.accountId}::${ownId || msg.fallbackKey}`
    remember(threadId, msg.subject, msg.sentAt, ownId, msg.from, false)
    return threadId
  }
}
