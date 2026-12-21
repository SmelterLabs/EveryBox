import type { ImapFlow, MessageStructureObject } from 'imapflow'
import type { simpleParser as SimpleParserFn } from 'mailparser'
import type nodemailerNs from 'nodemailer'

let cachedImapFlowCtor: typeof ImapFlow | null = null
let cachedSimpleParser: typeof SimpleParserFn | null = null
let cachedNodemailer: typeof nodemailerNs | null = null

async function getImapFlowCtor(): Promise<typeof ImapFlow> {
  if (!cachedImapFlowCtor) {
    const mod = await import('imapflow')
    cachedImapFlowCtor = mod.ImapFlow
  }
  return cachedImapFlowCtor
}

async function getSimpleParser(): Promise<typeof SimpleParserFn> {
  if (!cachedSimpleParser) {
    const mod = await import('mailparser')
    cachedSimpleParser = mod.simpleParser
  }
  return cachedSimpleParser
}

async function getNodemailer(): Promise<typeof nodemailerNs> {
  if (!cachedNodemailer) {
    const mod = await import('nodemailer')
    cachedNodemailer = mod.default ?? (mod as unknown as typeof nodemailerNs)
  }
  return cachedNodemailer
}
import { readFile } from 'fs/promises'
import type { GlassmailDB } from '../db/database'
import type { SecretStore } from '../security/secrets'
import type { Account, Attachment, EmailAddress, Folder, Message, SendEmailPayload } from '../../shared/types'
import { extensionFromMimeType } from '../../shared/attachmentUtils'
import { cleanSnippet } from '../../shared/html-entities'
import { htmlToText } from '../../shared/html-text'
import { prepareOutgoingBodies } from './rfc822-builder'
import {
  classifyCategory,
  detectScamWarning,
  extractSignInCode,
  parseIcsInvite,
  parseListUnsubscribe,
  stripTrackingPixels
} from './classifier'
import { resolveImapThread } from './threading'
import { isFromDomainVerified } from './sender-verification'

export interface ImapFolderSyncState {
  uidValidity: number
  highestUid: number
  updatedAt: number
}

export const DEFAULT_MAX_IMAP_ATTACHMENT_BYTES = 25 * 1024 * 1024

function imapSyncStateKey(accountId: string): string {
  return `imap_folder_state:${accountId}`
}

function readImapSyncStateMap(db: GlassmailDB, accountId: string): Record<string, ImapFolderSyncState> {
  const raw = db.getRawKv(imapSyncStateKey(accountId))
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as Record<string, ImapFolderSyncState>
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function getImapFolderSyncState(
  db: GlassmailDB,
  accountId: string,
  folderPath: string
): ImapFolderSyncState | null {
  const map = readImapSyncStateMap(db, accountId)
  return map[folderPath] || null
}

export function setImapFolderSyncState(
  db: GlassmailDB,
  accountId: string,
  folderPath: string,
  state: ImapFolderSyncState
): void {
  const map = readImapSyncStateMap(db, accountId)
  map[folderPath] = state
  db.setRawKv(imapSyncStateKey(accountId), JSON.stringify(map))
}

export function makeImapFolderKey(role: Folder['role'], folderPath: string): string {
  return role === 'custom'
    ? `custom-${Buffer.from(folderPath.toLowerCase()).toString('base64url').slice(0, 24)}`
    : role
}

export function makeImapMessageId(
  accountId: string,
  role: Folder['role'],
  folderPath: string,
  uid: number,
  uidValidity?: number
): string {
  const folderKey = makeImapFolderKey(role, folderPath)
  if (uidValidity && uidValidity > 0) {
    return `${accountId}|imap-v${uidValidity}-${folderKey}-${uid}`
  }
  return role === 'inbox' ? `${accountId}|imap-${uid}` : `${accountId}|imap-${folderKey}-${uid}`
}

function deleteMessagesByIdsWithFts(db: GlassmailDB, messageIds: string[], affectedThreadIds: Set<string>): void {
  if (messageIds.length === 0) return
  const CHUNK = 400
  for (let i = 0; i < messageIds.length; i += CHUNK) {
    const slice = messageIds.slice(i, i + CHUNK)
    const ph = slice.map(() => '?').join(',')
    const ftsRows = db.db
      .prepare(`SELECT fts_rowid FROM messages_fts_rowids WHERE message_id IN (${ph})`)
      .all(...slice) as { fts_rowid: number | bigint }[]
    if (ftsRows.length > 0) {
      const rPh = ftsRows.map(() => '?').join(',')
      db.db.prepare(`DELETE FROM messages_fts WHERE rowid IN (${rPh})`).run(...ftsRows.map((r) => r.fts_rowid))
      db.db.prepare(`DELETE FROM messages_fts_rowids WHERE message_id IN (${ph})`).run(...slice)
    }
    db.db.prepare(`DELETE FROM messages WHERE id IN (${ph})`).run(...slice)
  }

  for (const threadId of affectedThreadIds) {
    const cntRow = db.db
      .prepare('SELECT COUNT(*) AS cnt FROM messages WHERE thread_id = ?')
      .get(threadId) as { cnt: number } | undefined
    if (!cntRow || Number(cntRow.cnt) === 0) {
      db.db.prepare('DELETE FROM threads WHERE id = ?').run(threadId)
    }
  }
}

function invalidateStaleImapFolderState(
  db: GlassmailDB,
  accountId: string,
  role: Folder['role'],
  folderName: string,
  cachedMessageIds: Set<string>
): number {
  const rows = (
    role === 'custom'
      ? db.db
          .prepare(
            "SELECT id, thread_id FROM messages WHERE account_id = ? AND folder_role = 'custom' AND folder_name = ? AND remote_id NOT LIKE 'local-draft-%'"
          )
          .all(accountId, folderName)
      : db.db
          .prepare(
            "SELECT id, thread_id FROM messages WHERE account_id = ? AND folder_role = ? AND remote_id NOT LIKE 'local-draft-%'"
          )
          .all(accountId, role)
  ) as { id: string; thread_id: string }[]

  const affectedThreads = new Set(rows.map((r) => r.thread_id))
  const staleIds = rows.map((r) => r.id)

  db.db.exec('BEGIN')
  try {
    deleteMessagesByIdsWithFts(db, staleIds, affectedThreads)

    // Drop any pending remote_mutation_outbox entries targeting this folder's invalidated UIDs
    // so queued actions never mutate unrelated messages after UIDVALIDITY changes.
    try {
      const outboxRows = db.db
        .prepare("SELECT id, snapshot_json FROM remote_mutation_outbox WHERE account_id = ? AND status = 'pending'")
        .all(accountId) as { id: string; snapshot_json: string | null }[]
      const delOutbox = db.db.prepare('DELETE FROM remote_mutation_outbox WHERE id = ?')
      for (const row of outboxRows) {
        if (!row.snapshot_json) continue
        try {
          const snap = JSON.parse(row.snapshot_json) as {
            folderRole?: string
            folderName?: string
            messageFolders?: { folderRole?: string; folderName?: string }[]
          }
          const matchesFolder = (r?: string, n?: string): boolean => {
            if (r !== role) return false
            if (role !== 'custom') return true
            return (n || '').toLowerCase() === folderName.toLowerCase()
          }
          const hit =
            matchesFolder(snap.folderRole, snap.folderName) ||
            Boolean(snap.messageFolders?.some((mf) => matchesFolder(mf.folderRole, mf.folderName)))
          if (hit) {
            delOutbox.run(row.id)
          }
        } catch {
          // Ignore malformed snapshot JSON
        }
      }
    } catch {
      // remote_mutation_outbox may not exist in minimal test DBs
    }

    db.db.exec('COMMIT')
  } catch (err) {
    try {
      db.db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  }

  for (const id of staleIds) {
    cachedMessageIds.delete(id)
  }
  return staleIds.length
}

function reconcileCustomImapFolderMessages(
  db: GlassmailDB,
  accountId: string,
  folderName: string,
  liveUidSet: Set<string>,
  minDateMs?: number
): number {
  const rows = (
    minDateMs !== undefined
      ? db.db
          .prepare(
            "SELECT id, thread_id, remote_id FROM messages WHERE account_id = ? AND folder_role = 'custom' AND folder_name = ? AND date >= ? AND remote_id NOT LIKE 'local-draft-%'"
          )
          .all(accountId, folderName, minDateMs)
      : db.db
          .prepare(
            "SELECT id, thread_id, remote_id FROM messages WHERE account_id = ? AND folder_role = 'custom' AND folder_name = ? AND remote_id NOT LIKE 'local-draft-%'"
          )
          .all(accountId, folderName)
  ) as { id: string; thread_id: string; remote_id: string }[]

  const guardedThreadIds = new Set<string>()
  try {
    const outboxRows = db.db
      .prepare(
        "SELECT thread_id FROM remote_mutation_outbox WHERE account_id = ? AND status = 'pending' AND target_role = 'custom' AND LOWER(COALESCE(target_folder_name, '')) = LOWER(?)"
      )
      .all(accountId, folderName) as { thread_id: string }[]
    for (const r of outboxRows) guardedThreadIds.add(r.thread_id)
  } catch {
    // Ignore if outbox table is unavailable
  }

  const stale = rows.filter((r) => !liveUidSet.has(r.remote_id) && !guardedThreadIds.has(r.thread_id))
  if (stale.length === 0) return 0

  const affectedThreads = new Set(stale.map((s) => s.thread_id))
  db.db.exec('BEGIN')
  try {
    deleteMessagesByIdsWithFts(
      db,
      stale.map((s) => s.id),
      affectedThreads
    )
    db.db.exec('COMMIT')
  } catch (err) {
    try {
      db.db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  }
  return stale.length
}

function mapImapRole(specialUse?: string, name?: string): Folder['role'] {
  const su = (specialUse || '').toLowerCase()
  const n = (name || '').toLowerCase().trim()
  if (su === '\\inbox' || n === 'inbox') return 'inbox'
  if (
    su === '\\sent' ||
    n === 'sent' ||
    n === 'sent items' ||
    n === 'sent mail' ||
    n === 'sent messages' ||
    n.includes('sent')
  ) {
    return 'sent'
  }
  if (su === '\\drafts' || n === 'drafts' || n === 'draft' || n.includes('draft')) return 'drafts'
  if (
    su === '\\trash' ||
    n === 'trash' ||
    n === 'bin' ||
    n === 'deleted' ||
    n === 'deleted items' ||
    n === 'deleted messages' ||
    n.includes('trash') ||
    n.includes('deleted')
  ) {
    return 'trash'
  }
  if (
    su === '\\junk' ||
    n === 'junk' ||
    n === 'spam' ||
    n === 'bulk mail' ||
    n.includes('spam') ||
    n.includes('junk')
  ) {
    return 'junk'
  }
  if (su === '\\archive' || n === 'archive' || n === 'archived' || n.includes('archive')) return 'archive'
  return 'custom'
}

export async function createImapClient(opts: {
  host: string
  port: number
  secure: boolean
  user: string
  pass: string
  socketTimeout?: number
}): Promise<ImapFlow> {
  const ImapFlowCtor = await getImapFlowCtor()
  const client = new ImapFlowCtor({
    host: opts.host,
    port: opts.port,
    secure: opts.secure,
    // Without implicit TLS the connection must upgrade with STARTTLS before the password is sent, or it fails.
    // Only a bridge on this machine (loopback) may stay unencrypted.
    doSTARTTLS:
      opts.secure || ['localhost', '127.0.0.1', '::1', '[::1]'].includes(opts.host.trim().toLowerCase())
        ? undefined
        : true,
    auth: { user: opts.user, pass: opts.pass },
    logger: false,
    connectionTimeout: 20_000,
    greetingTimeout: 15_000,
    socketTimeout: opts.socketTimeout ?? 45_000
  })
  // Always attach an error listener so server-side resets (ECONNRESET, ETIMEDOUT)
  // never become uncaught exceptions in Electron's main process.
  client.on('error', (err) => {
    console.error('[EveryBox IMAP error]', err instanceof Error ? err.message : String(err))
  })
  return client
}

async function closeImapClient(client: ImapFlow): Promise<void> {
  try {
    await client.logout()
  } catch {
    try {
      client.close()
    } catch {
      // ignore
    }
  }
}

export async function testImapConnection(opts: {
  host: string
  port: number
  secure: boolean
  user: string
  pass: string
}): Promise<{ ok: boolean; error?: string }> {
  const client = await createImapClient(opts)
  try {
    await client.connect()
    await closeImapClient(client)
    return { ok: true }
  } catch (err) {
    client.close()
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Keeps one connection open on the Inbox and calls onNewMail the moment the server announces a message
 * (IMAP IDLE; the library polls a server that has no IDLE). Reconnects by itself, and calls onNewMail after
 * a reconnect because mail may have arrived while the line was down. Returns the function that stops it.
 */
export function watchImapInbox(account: Account, secrets: SecretStore, onNewMail: () => void): () => void {
  let stopped = false
  let client: ImapFlow | null = null
  let retryTimer: NodeJS.Timeout | null = null
  let failures = 0

  const open = async (): Promise<void> => {
    retryTimer = null
    if (stopped) return
    const password = secrets.get(`imap_pass:${account.id}`)
    if (!password || !account.imapHost) {
      retryTimer = setTimeout(() => void open(), 60_000)
      return
    }
    const c = await createImapClient({
      host: account.imapHost,
      port: account.imapPort || 993,
      secure: account.imapSecure !== false,
      user: account.email,
      pass: password,
      // A quiet line is normal here; the library sends a keepalive when this runs out and notices a dead line.
      socketTimeout: 2 * 60_000
    })
    if (stopped) {
      c.close()
      return
    }
    client = c
    let ended = false
    const retry = (): void => {
      if (ended || stopped) return
      ended = true
      failures += 1
      retryTimer = setTimeout(() => void open(), Math.min(5 * 60_000, 5_000 * 2 ** failures))
    }
    c.on('close', retry)
    c.on('exists', (e: { count: number; prevCount: number }) => {
      if (e.count > e.prevCount) onNewMail()
    })
    c.connect()
      .then(() => c.mailboxOpen('INBOX', { readOnly: true }))
      .then(
        () => {
          if (failures > 0) onNewMail()
          failures = 0
        },
        () => {
          c.close()
          retry()
        }
      )
  }
  open()

  return () => {
    stopped = true
    if (retryTimer) clearTimeout(retryTimer)
    client?.close()
  }
}

export async function syncImapAccountWithClient(
  account: Account,
  client: ImapFlow,
  db: GlassmailDB,
  maxMessages = 50,
  onlyFolder?: Folder | Folder[]
): Promise<{ synced: number }> {
  let synced = 0
  const privacy = db.getSettings().privacy

  const foldersToSync: { path: string; name: string; role: Folder['role']; limit: number }[] = []

  if (onlyFolder) {
    const list = Array.isArray(onlyFolder) ? onlyFolder : [onlyFolder]
    for (const f of list) {
      foldersToSync.push({
        path: f.path || f.remoteId,
        name: f.name,
        role: f.role,
        limit: maxMessages
      })
    }
  } else {
    // Discover & store all server folders
    const mailboxes = await client.list()
    const nonExistentFiltered = mailboxes.filter((mb) => !mb.flags?.has('\\NonExistent'))
    const selectableMailboxes = nonExistentFiltered.filter((mb) => !mb.flags?.has('\\Noselect'))
    const liveRemoteIds: string[] = []

    for (const mb of nonExistentFiltered) {
      const delimiter = mb.delimiter || '/'
      const parts = mb.path.split(delimiter)
      const parentPath = parts.length > 1 ? parts.slice(0, -1).join(delimiter) : null
      const isSelectable = !mb.flags?.has('\\Noselect')
      liveRemoteIds.push(mb.path)
      db.upsertFolder({
        id: `${account.id}|${mb.path}`,
        accountId: account.id,
        remoteId: mb.path,
        name: mb.name,
        path: mb.path,
        parentPath,
        delimiter,
        role: mapImapRole(mb.specialUse, mb.name),
        unreadCount: 0,
        totalCount: 0,
        isSelectable
      })
    }
    if (liveRemoteIds.length > 0) {
      db.pruneMissingFolders(account.id, liveRemoteIds)
    }

    // Pick the best mailbox for each standard role (preferring RFC 6154 \SpecialUse flags)
    const standardRoles: { role: Folder['role']; limit: number }[] = [
      { role: 'inbox', limit: maxMessages },
      { role: 'sent', limit: 35 },
      { role: 'drafts', limit: 20 },
      { role: 'junk', limit: 25 },
      { role: 'trash', limit: 25 },
      { role: 'archive', limit: 25 }
    ]

    const seenPaths = new Set<string>()

    for (const { role, limit } of standardRoles) {
      let match = selectableMailboxes.find(
        (mb) => mapImapRole(mb.specialUse, mb.name) === role && Boolean(mb.specialUse)
      )
      if (!match) {
        if (role === 'inbox') {
          match = selectableMailboxes.find((mb) => mb.path.toUpperCase() === 'INBOX')
        } else {
          match = selectableMailboxes.find((mb) => mapImapRole(mb.specialUse, mb.name) === role)
        }
      }
      if (match && !seenPaths.has(match.path.toLowerCase())) {
        seenPaths.add(match.path.toLowerCase())
        foldersToSync.push({ path: match.path, name: match.name, role, limit })
      } else if (role === 'inbox' && !seenPaths.has('inbox')) {
        seenPaths.add('inbox')
        foldersToSync.push({ path: 'INBOX', name: 'Inbox', role: 'inbox', limit })
      }
    }
  }

  // Cache existing local message IDs so polling only fetches raw MIME for new messages
  const cachedMessageIds = db.getCachedMessageIds(account.id)

  // Sync each folder sequentially over the single IMAP connection
  for (const target of foldersToSync) {
    try {
      const lock = await client.getMailboxLock(target.path)
      try {
        const total = client.mailbox ? Number(client.mailbox.exists || 0) : 0
        const currentUidValidity =
          client.mailbox && client.mailbox.uidValidity ? Number(client.mailbox.uidValidity) : 0
        const prevState = getImapFolderSyncState(db, account.id, target.path)
        const uidValidityChanged = Boolean(
          prevState &&
            prevState.uidValidity > 0 &&
            currentUidValidity > 0 &&
            prevState.uidValidity !== currentUidValidity
        )

        if (uidValidityChanged) {
          invalidateStaleImapFolderState(db, account.id, target.role, target.name, cachedMessageIds)
        }

        // Update folder counts
        let unreadCount = 0
        try {
          const st = await client.status(target.path, { unseen: true, messages: true })
          unreadCount = Number(st.unseen || 0)
        } catch {
          // Some servers don't support STATUS on selected mailbox; ignore
        }
        db.upsertFolder({
          id: `${account.id}|${target.path}`,
          accountId: account.id,
          remoteId: target.path,
          name: target.name,
          path: target.path,
          role: target.role,
          unreadCount,
          totalCount: total
        })

        let highestUid = uidValidityChanged ? 0 : prevState?.highestUid || 0
        const fetchedLiveUids = new Set<number>()

        if (total > 0) {
          const startSeq = Math.max(1, total - target.limit + 1)
          const missingUids: number[] = []
          const makeMsgId = (uid: number) =>
            makeImapMessageId(account.id, target.role, target.path, uid, currentUidValidity || undefined)
          const makeLegacyMsgId = (uid: number) =>
            makeImapMessageId(account.id, target.role, target.path, uid)

          // Fast pass: fetch only UID + flags so already-cached messages never re-download MIME bodies or rebuild FTS5
          for await (const meta of client.fetch(`${startSeq}:${total}`, {
            uid: true,
            flags: true
          })) {
            fetchedLiveUids.add(meta.uid)
            if (meta.uid > highestUid) highestUid = meta.uid
            const versionedId = makeMsgId(meta.uid)
            const legacyId = makeLegacyMsgId(meta.uid)
            const existingId = cachedMessageIds.has(versionedId)
              ? versionedId
              : !uidValidityChanged && !prevState && cachedMessageIds.has(legacyId)
                ? legacyId
                : null
            if (existingId) {
              const f = meta.flags || new Set<string>()
              db.updateLocalMessageFlagsById(
                existingId,
                target.role === 'sent' ? true : f.has('\\Seen'),
                f.has('\\Flagged')
              )
            } else {
              missingUids.push(meta.uid)
            }
          }

          if (missingUids.length > 0) {
            for await (const msg of client.fetch(
              missingUids.join(','),
              {
                uid: true,
                flags: true,
                envelope: true,
                internalDate: true,
                source: true
              },
              { uid: true }
            )) {
              try {
                if (!msg.source) continue
                if (msg.uid > highestUid) highestUid = msg.uid
                const parse = await getSimpleParser()
                const parsed = await parse(msg.source)
                const fromObj = parsed.from?.value?.[0]
                const from: EmailAddress = {
                  name: fromObj?.name || fromObj?.address?.split('@')[0] || 'Unknown',
                  email: fromObj?.address || ''
                }
                const toAddr = (val?: typeof parsed.to): EmailAddress[] => {
                  if (!val) return []
                  const arr = Array.isArray(val) ? val : [val]
                  return arr.flatMap((a) =>
                    a.value.map((v) => ({ name: v.name || v.address || '', email: v.address || '' }))
                  )
                }

                const rawSubject = (parsed.subject || '').trim()
                const subject = rawSubject || '(No subject)'
                const rawHtml = typeof parsed.html === 'string' ? parsed.html : ''
                const text = parsed.text || htmlToText(rawHtml)
                const stripped = privacy.stripTrackingPixels
                  ? stripTrackingPixels(rawHtml)
                  : { html: rawHtml, trackersBlocked: 0 }

                const unsubHeader = parsed.headers.get('list-unsubscribe')
                const unsub = parseListUnsubscribe(typeof unsubHeader === 'string' ? unsubHeader : undefined)
                const autoSub = parsed.headers.get('auto-submitted')
                const flags = msg.flags || new Set<string>()
                const isDraft = target.role === 'drafts' || flags.has('\\Draft')
                // Sent only where the server filed it: anyone can write the account's own address into From
                const isSent = !isDraft && target.role === 'sent'

                const category = classifyCategory({
                  from,
                  subject,
                  hasListUnsubscribe: Boolean(unsub.url || unsub.mailto),
                  isAutoSubmitted: Boolean(autoSub && String(autoSub).toLowerCase() !== 'no'),
                  isSent
                })

                // Key message IDs by UIDVALIDITY + folder + UID so UID renumbering never collides
                const msgId = makeMsgId(msg.uid)
                const { threadId, remoteThreadId } = resolveImapThread(
                  {
                    accountId: account.id,
                    accountEmail: account.email,
                    messageId: parsed.messageId,
                    inReplyTo: parsed.inReplyTo,
                    references: parsed.references,
                    subject: rawSubject,
                    from: from.email,
                    fallbackKey: msgId,
                    now: Date.now()
                  },
                  (messageIds, subjectKey) => db.findImapThreadCandidates(account.id, messageIds, subjectKey)
                )

                let icsRaw: string | undefined
                const attachments: Attachment[] = (parsed.attachments || []).map((a, idx) => {
                  const ct = (a.contentType || '').toLowerCase()
                  if (ct === 'text/calendar' || ct === 'application/ics' || (a.filename || '').toLowerCase().endsWith('.ics')) {
                    icsRaw = a.content.toString('utf8')
                  }
                  const fallbackExt = extensionFromMimeType(ct)
                  return {
                    id: `${msgId}|att-${idx}`,
                    messageId: msgId,
                    filename: a.filename || `attachment-${idx}${fallbackExt}`,
                    mimeType: a.contentType || 'application/octet-stream',
                    size: a.size || a.content.length,
                    contentId: a.cid || undefined,
                    isInline: a.contentDisposition === 'inline'
                  }
                })

                // The sender writes the Date header, so it can never place a message later than the server received
                // it (or than now, when the server gives no receive time). An earlier header date is kept, so mail
                // moved in from another mailbox still shows when it was written.
                const internalDateMs = msg.internalDate ? new Date(msg.internalDate).getTime() : NaN
                const headerDateMs = parsed.date?.getTime() ?? NaN
                const receivedMs = Number.isFinite(internalDateMs) && internalDateMs > 0 ? internalDateMs : Date.now()
                const msgDate = Number.isFinite(headerDateMs) && headerDateMs > 0 ? Math.min(headerDateMs, receivedMs) : receivedMs
                const message: Message = {
                  id: msgId,
                  accountId: account.id,
                  threadId,
                  remoteId: String(msg.uid),
                  messageIdHeader: parsed.messageId || undefined,
                  from,
                  to: toAddr(parsed.to),
                  cc: toAddr(parsed.cc),
                  bcc: toAddr(parsed.bcc),
                  subject,
                  snippet: cleanSnippet(text).slice(0, 140),
                  bodyText: text,
                  bodyHtml:
                    stripped.html ||
                    `<pre style="white-space:pre-wrap;font-family:inherit;">${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</pre>`,
                  date: msgDate,
                  isRead: target.role === 'sent' ? true : flags.has('\\Seen'),
                  isStarred: flags.has('\\Flagged'),
                  isDraft,
                  isSent,
                  folderRole: target.role,
                  folderName: target.name,
                  labels: [target.name],
                  category,
                  hasAttachments: attachments.some((a) => !a.isInline),
                  attachments,
                  signInCode: extractSignInCode(subject, text),
                  trackersBlocked: stripped.trackersBlocked,
                  scamWarning: detectScamWarning(from, subject),
                  unsubscribeUrl: unsub.url,
                  unsubscribeMailto: unsub.mailto,
                  calendarInvite: icsRaw ? parseIcsInvite(icsRaw, account.email) : undefined,
                  senderVerified: isFromDomainVerified(parsed.headerLines.filter((l) => l.key === 'authentication-results').map((l) => l.line.slice(l.line.indexOf(':') + 1)), from.email)
                }

                db.upsertMessageAndThread(message, remoteThreadId)
                cachedMessageIds.add(msgId)
                synced += 1
                // Yield to the event loop between messages so UI IPC calls stay responsive during folder downloads
                await new Promise<void>((r) => setImmediate(r))
              } catch {
                // Skip malformed single email so rest of folder still loads
              }
            }
          }
        }

        if (currentUidValidity > 0 || highestUid > 0) {
          setImapFolderSyncState(db, account.id, target.path, {
            uidValidity: currentUidValidity,
            highestUid,
            updatedAt: Date.now()
          })
        }

        // Reconcile local folder (standard AND custom) using a bounded UID window instead of UID SEARCH ALL
        try {
          const reconcileLimit = Math.max(target.limit * 2, 200)
          const localRows = (
            target.role === 'custom'
              ? db.db
                  .prepare(
                    "SELECT remote_id, date FROM messages WHERE account_id = ? AND folder_role = 'custom' AND folder_name = ? AND remote_id NOT LIKE 'local-draft-%' ORDER BY date DESC LIMIT ?"
                  )
                  .all(account.id, target.name, reconcileLimit + 1)
              : db.db
                  .prepare(
                    "SELECT remote_id, date FROM messages WHERE account_id = ? AND folder_role = ? AND remote_id NOT LIKE 'local-draft-%' ORDER BY date DESC LIMIT ?"
                  )
                  .all(account.id, target.role, reconcileLimit + 1)
          ) as { remote_id: string; date: number }[]

          if (localRows.length > 0) {
            const hasOlderLocal = localRows.length > reconcileLimit
            const windowRows = hasOlderLocal ? localRows.slice(0, reconcileLimit) : localRows
            const numericUids = windowRows
              .map((r) => Number(r.remote_id))
              .filter((u) => Number.isFinite(u) && u > 0)
            const minWindowUid = numericUids.length > 0 ? Math.min(...numericUids) : 0
            const minDateMs = hasOlderLocal ? Math.min(...windowRows.map((r) => Number(r.date))) : undefined

            const liveUids =
              total === 0
                ? []
                : minWindowUid > 0
                  ? await client.search({ uid: `${minWindowUid}:*` }, { uid: true })
                  : []

            if (Array.isArray(liveUids)) {
              const liveUidSet = new Set(liveUids.map((u) => String(u)))
              for (const uid of fetchedLiveUids) liveUidSet.add(String(uid))
              const liveStrings = Array.from(liveUidSet)
              if (target.role === 'custom') {
                reconcileCustomImapFolderMessages(db, account.id, target.name, liveUidSet, minDateMs)
              } else {
                db.reconcileFolderMessages(account.id, target.role, liveStrings, minDateMs)
              }
            }
          }
        } catch {
          // Non-fatal if server rejects UID SEARCH
        }
      } finally {
        lock.release()
      }
    } catch {
      // Non-fatal: continue syncing other folders if one folder fails to open
    }
  }

  return { synced }
}

export async function syncImapAccount(
  account: Account,
  secrets: SecretStore,
  db: GlassmailDB,
  maxMessages = 50,
  onlyFolder?: Folder | Folder[]
): Promise<{ synced: number }> {
  const password = secrets.get(`imap_pass:${account.id}`)
  if (!password || !account.imapHost) {
    throw new Error('Missing IMAP credentials or host.')
  }

  const client = await createImapClient({
    host: account.imapHost,
    port: account.imapPort || 993,
    secure: account.imapSecure !== false,
    user: account.email,
    pass: password
  })

  await client.connect()
  try {
    return await syncImapAccountWithClient(account, client, db, maxMessages, onlyFolder)
  } finally {
    await closeImapClient(client)
  }
}

async function resolveImapOutgoingAttachments(
  account: Account,
  attachments: SendEmailPayload['attachments'],
  opts: { secrets?: SecretStore; client?: ImapFlow }
): Promise<Array<{ filename: string; content: Buffer; contentType?: string }>> {
  const list = attachments || []
  if (list.length === 0) return []

  const needsRemote = list.some((a) => !a.localPath && Boolean(a.remoteMessageId))
  const remoteBuffers = new Map<number, Buffer>()

  if (needsRemote) {
    const fetchAllWithClient = async (client: ImapFlow): Promise<void> => {
      for (let i = 0; i < list.length; i++) {
        const a = list[i]
        if (a.localPath || !a.remoteMessageId) continue
        const uid = Number(a.remoteMessageId)
        if (!Number.isFinite(uid) || uid <= 0) {
          throw new Error(`Attachment "${a.filename}" is missing a valid IMAP message ID.`)
        }
        const buf = await fetchImapAttachmentWithClient(client, { uid, filename: a.filename })
        if (!buf) {
          throw new Error(`Failed to fetch attachment "${a.filename}" from Drafts on ${account.email}.`)
        }
        remoteBuffers.set(i, buf)
      }
    }
    if (opts.client) {
      const mailboxes = await opts.client.list()
      const draftsMb =
        mailboxes.find((mb) => mapImapRole(mb.specialUse, mb.name) === 'drafts' && Boolean(mb.specialUse)) ||
        mailboxes.find((mb) => mapImapRole(mb.specialUse, mb.name) === 'drafts')
      if (!draftsMb) {
        throw new Error(`Drafts folder was not found on ${account.email}.`)
      }
      const lock = await opts.client.getMailboxLock(draftsMb.path)
      try {
        await fetchAllWithClient(opts.client)
      } finally {
        lock.release()
      }
    } else if (opts.secrets) {
      await inImapMessageFolder(account, opts.secrets, 'drafts', undefined, fetchAllWithClient)
    } else {
      throw new Error('Missing IMAP credentials to fetch draft attachments.')
    }
  }

  const resolved: Array<{ filename: string; content: Buffer; contentType?: string }> = []
  for (let i = 0; i < list.length; i++) {
    const a = list[i]
    if (a.localPath) {
      try {
        resolved.push({
          filename: a.filename,
          content: await readFile(a.localPath),
          contentType: a.mimeType
        })
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        throw new Error(`Failed to read attachment "${a.filename}": ${reason}`)
      }
    } else if (remoteBuffers.has(i)) {
      resolved.push({
        filename: a.filename,
        content: remoteBuffers.get(i)!,
        contentType: a.mimeType
      })
    } else {
      throw new Error(`Attachment "${a.filename}" is missing its file source and cannot be attached.`)
    }
  }
  return resolved
}

export async function sendImapSmtpMessage(
  account: Account,
  secrets: SecretStore,
  payload: SendEmailPayload
): Promise<void> {
  const pass = account.smtpSeparateAuth
    ? secrets.get(`smtp_pass:${account.id}`) || secrets.get(`imap_pass:${account.id}`)
    : secrets.get(`imap_pass:${account.id}`)
  if (!pass || !account.smtpHost) {
    throw new Error('Missing SMTP credentials or host.')
  }

  const isImplicitTls = account.smtpSecure !== false
  const nodemailer = await getNodemailer()
  const transporter = nodemailer.createTransport({
    host: account.smtpHost,
    port: account.smtpPort || 465,
    secure: isImplicitTls,
    requireTLS: !isImplicitTls,
    disableUrlAccess: true,
    disableFileAccess: true,
    auth: {
      user: account.smtpSeparateAuth && account.smtpUsername ? account.smtpUsername : account.email,
      pass
    }
  })

  const { text, html } = prepareOutgoingBodies(payload.bodyText, payload.bodyHtml)
  // Attachment bytes are read here (local approved files or existing remote IMAP draft parts),
  // so the mail library itself can run with file access switched off.
  const resolvedAttachments = await resolveImapOutgoingAttachments(account, payload.attachments, { secrets })
  const mailOpts = {
    from: { name: account.name, address: account.email },
    to: payload.to.join(', '),
    cc: payload.cc?.length ? payload.cc.join(', ') : undefined,
    bcc: payload.bcc?.length ? payload.bcc.join(', ') : undefined,
    subject: payload.subject,
    text: text || undefined,
    html: html || undefined,
    // Convert embedded data:image/... URIs (e.g. synced drafts with inline photos) into real
    // multipart/related cid: parts so Gmail, Outlook, and Apple Mail display them.
    attachDataUrls: true,
    // A calendar client reads an invite or counter-proposal from a calendar body part
    alternatives: payload.calendarPart
      ? [
          {
            contentType: `text/calendar; charset=UTF-8; method=${payload.calendarPart.method}`,
            content: payload.calendarPart.content
          }
        ]
      : undefined,
    inReplyTo: payload.replyToMessageId,
    references: payload.replyToMessageId,
    attachments: resolvedAttachments
  }

  await transporter.sendMail(mailOpts)

  // Best-effort append to IMAP Sent folder so sent items appear across devices
  const imapPass = secrets.get(`imap_pass:${account.id}`)
  if (imapPass && account.imapHost) {
    try {
      const rawMime = await new Promise<Buffer>((resolve, reject) => {
        const streamTransport = nodemailer.createTransport({
          streamTransport: true,
          buffer: true,
          disableUrlAccess: true,
          disableFileAccess: true
        })
        streamTransport.sendMail(mailOpts, (err, info) => {
          if (err) reject(err)
          else resolve(info.message as Buffer)
        })
      })
      const imapClient = await createImapClient({
        host: account.imapHost,
        port: account.imapPort || 993,
        secure: account.imapSecure !== false,
        user: account.email,
        pass: imapPass
      })
      await imapClient.connect()
      try {
        const mailboxes = await imapClient.list()
        const sentMb =
          mailboxes.find((mb) => mapImapRole(mb.specialUse, mb.name) === 'sent' && Boolean(mb.specialUse)) ||
          mailboxes.find((mb) => mapImapRole(mb.specialUse, mb.name) === 'sent')
        if (sentMb) {
          await imapClient.append(sentMb.path, rawMime, ['\\Seen'])
        }
      } finally {
        await closeImapClient(imapClient)
      }
    } catch {
      // Non-fatal: some SMTP servers auto-save to Sent or reject APPEND
    }
  }
}

export async function mutateImapMessagesWithClient(
  account: Account,
  client: ImapFlow,
  opts: {
    uids: number[]
    // Message-ID of each entry of uids, in the same order; only used to find a UID that is no longer there
    messageIdHeaders?: string[]
    sourceRole: Folder['role']
    sourceFolderName?: string
    action: 'archive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar' | 'move' | 'delete'
    targetRole?: Folder['role']
    targetFolderName?: string
    expectedUidValidity?: number
    db?: GlassmailDB
  }
): Promise<Map<number, number>> {
  const uidMap = new Map<number, number>()
  if (opts.uids.length === 0) return uidMap

  const mailboxes = await client.list()
  const findMailboxPath = (role: Folder['role'], folderName?: string): string | null => {
    if (role === 'custom' && folderName) {
      const exact = mailboxes.find(
        (mb) =>
          mb.path.toLowerCase() === folderName.toLowerCase() ||
          mb.name.toLowerCase() === folderName.toLowerCase()
      )
      return exact ? exact.path : null
    }
    if (role === 'inbox') return 'INBOX'
    const bySpecial = mailboxes.find((mb) => mapImapRole(mb.specialUse, mb.name) === role && Boolean(mb.specialUse))
    if (bySpecial) return bySpecial.path
    const byName = mailboxes.find((mb) => mapImapRole(mb.specialUse, mb.name) === role)
    return byName ? byName.path : null
  }

  const sourcePath = findMailboxPath(opts.sourceRole, opts.sourceFolderName) || 'INBOX'
  const lock = await client.getMailboxLock(sourcePath)
  try {
    const currentUidValidity =
      client.mailbox && client.mailbox.uidValidity ? Number(client.mailbox.uidValidity) : 0
    const expectedUidValidity =
      opts.expectedUidValidity ??
      (opts.db ? getImapFolderSyncState(opts.db, account.id, sourcePath)?.uidValidity : undefined)
    const uidValidityMismatch = Boolean(
      expectedUidValidity &&
        expectedUidValidity > 0 &&
        currentUidValidity > 0 &&
        expectedUidValidity !== currentUidValidity
    )

    // Verify UIDs exist in sourcePath AND (when a Message-ID header is known) that the message at
    // that UID actually has that Message-ID, so we never move or delete an unrelated message that
    // happens to share the same UID in a different folder. If UIDVALIDITY changed, never trust stale UIDs.
    const knownUids = uidValidityMismatch ? [] : opts.uids.filter((uid) => uid > 0)
    let candidateUids: number[] = []
    if (knownUids.length > 0) {
      try {
        const found = await client.search({ uid: knownUids.join(',') }, { uid: true })
        if (Array.isArray(found)) candidateUids = found
      } catch {
        candidateUids = knownUids
      }
    }
    const verifiedUids: number[] = []
    for (const [i, uid] of opts.uids.entries()) {
      if (!candidateUids.includes(uid)) continue
      const mid = (opts.messageIdHeaders?.[i] || '').trim()
      if (!mid) {
        verifiedUids.push(uid)
        continue
      }
      const matched = await client
        .search({ uid: String(uid), header: { 'message-id': mid } }, { uid: true })
        .catch(() => null)
      if (Array.isArray(matched)) {
        if (matched.includes(uid)) verifiedUids.push(uid)
      } else {
        // Fallback for servers that reject combined UID + HEADER search: check Message-ID search alone
        const byMid = await client.search({ header: { 'message-id': mid } }, { uid: true }).catch(() => false)
        if (Array.isArray(byMid) && byMid.includes(uid)) verifiedUids.push(uid)
      }
    }
    const staleUidByFound = new Map<number, number>()
    for (const [i, uid] of opts.uids.entries()) {
      const mid = (opts.messageIdHeaders?.[i] || '').trim()
      if (verifiedUids.includes(uid) || !mid) continue
      const found = await client.search({ header: { 'message-id': mid } }, { uid: true }).catch(() => false)
      if (Array.isArray(found) && found.length === 1 && !verifiedUids.includes(found[0])) {
        staleUidByFound.set(found[0], uid)
      }
    }
    const resolvedUids = [...new Set([...verifiedUids, ...staleUidByFound.keys()])]
    if (resolvedUids.length === 0) return uidMap

    const uidRange = resolvedUids.join(',')
    const recordMoveUidMap = (res: unknown): void => {
      const map =
        res && typeof res === 'object' && 'uidMap' in res
          ? (res as { uidMap?: Map<number, number> }).uidMap
          : undefined
      if (map instanceof Map) {
        for (const [oldUid, newUid] of map.entries()) {
          // A message found by Message-ID is reported under the UID the caller knew it by
          uidMap.set(staleUidByFound.get(oldUid) ?? oldUid, newUid)
        }
      }
    }

    if (opts.action === 'delete') {
      if (verifiedUids.length > 0) await client.messageDelete(verifiedUids.join(','), { uid: true })
    } else if (opts.action === 'trash' || (opts.action === 'move' && opts.targetRole === 'trash')) {
      const trashPath = findMailboxPath('trash')
      if (trashPath && trashPath.toLowerCase() !== sourcePath.toLowerCase()) {
        const res = await client.messageMove(uidRange, trashPath, { uid: true })
        recordMoveUidMap(res)
      } else if (verifiedUids.length > 0) {
        await client.messageDelete(verifiedUids.join(','), { uid: true })
      }
    } else if (opts.action === 'archive' || (opts.action === 'move' && opts.targetRole === 'archive')) {
      const archivePath = findMailboxPath('archive')
      if (archivePath && archivePath.toLowerCase() !== sourcePath.toLowerCase()) {
        const res = await client.messageMove(uidRange, archivePath, { uid: true })
        recordMoveUidMap(res)
      }
    } else if (opts.action === 'move' && opts.targetRole) {
      const targetPath = findMailboxPath(opts.targetRole, opts.targetFolderName)
      if (targetPath && targetPath.toLowerCase() !== sourcePath.toLowerCase()) {
        const res = await client.messageMove(uidRange, targetPath, { uid: true })
        recordMoveUidMap(res)
      }
    } else if (opts.action === 'read') {
      await client.messageFlagsAdd(uidRange, ['\\Seen'], { uid: true })
    } else if (opts.action === 'unread') {
      await client.messageFlagsRemove(uidRange, ['\\Seen'], { uid: true })
    } else if (opts.action === 'star') {
      await client.messageFlagsAdd(uidRange, ['\\Flagged'], { uid: true })
    } else if (opts.action === 'unstar') {
      await client.messageFlagsRemove(uidRange, ['\\Flagged'], { uid: true })
    }
  } finally {
    lock.release()
  }
  return uidMap
}

export async function mutateImapMessages(
  account: Account,
  secrets: SecretStore,
  opts: {
    uids: number[]
    // Message-ID of each entry of uids, in the same order; only used to find a UID that is no longer there
    messageIdHeaders?: string[]
    sourceRole: Folder['role']
    sourceFolderName?: string
    action: 'archive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar' | 'move' | 'delete'
    targetRole?: Folder['role']
    targetFolderName?: string
    expectedUidValidity?: number
    db?: GlassmailDB
  }
): Promise<Map<number, number>> {
  const uidMap = new Map<number, number>()
  if (opts.uids.length === 0) return uidMap
  const password = secrets.get(`imap_pass:${account.id}`)
  if (!password || !account.imapHost) return uidMap

  const client = await createImapClient({
    host: account.imapHost,
    port: account.imapPort || 993,
    secure: account.imapSecure !== false,
    user: account.email,
    pass: password
  })

  await client.connect()
  try {
    return await mutateImapMessagesWithClient(account, client, opts)
  } finally {
    await closeImapClient(client)
  }
}

// Opens one connection to the message's own folder (UIDs are numbered per folder) and runs `use` there.
async function inImapMessageFolder<T>(
  account: Account,
  secrets: SecretStore,
  folderRole: Folder['role'],
  folderName: string | undefined,
  use: (client: ImapFlow) => Promise<T | null>
): Promise<T | null> {
  const password = secrets.get(`imap_pass:${account.id}`)
  if (!password || !account.imapHost) return null

  const client = await createImapClient({
    host: account.imapHost,
    port: account.imapPort || 993,
    secure: account.imapSecure !== false,
    user: account.email,
    pass: password
  })

  await client.connect()
  try {
    const mailboxes = await client.list()
    const findPath = (role: Folder['role'], name?: string): string | null => {
      if (role === 'custom' && name) {
        const exact = mailboxes.find(
          (mb) => mb.path.toLowerCase() === name.toLowerCase() || mb.name.toLowerCase() === name.toLowerCase()
        )
        return exact ? exact.path : null
      }
      if (role === 'inbox') return 'INBOX'
      const bySpecial = mailboxes.find((mb) => mapImapRole(mb.specialUse, mb.name) === role && Boolean(mb.specialUse))
      if (bySpecial) return bySpecial.path
      const byName = mailboxes.find((mb) => mapImapRole(mb.specialUse, mb.name) === role)
      return byName ? byName.path : null
    }

    const mbPath = findPath(folderRole, folderName)
    if (!mbPath) return null
    const lock = await client.getMailboxLock(mbPath)
    try {
      return await use(client)
    } finally {
      lock.release()
    }
  } finally {
    await closeImapClient(client)
  }
}

function findAttachmentBodyStructureNode(
  root: MessageStructureObject | undefined,
  targetLower: string
): MessageStructureObject | null {
  if (!root) return null
  const queue: MessageStructureObject[] = [root]
  let unnamedIdx = 0
  while (queue.length > 0) {
    const node = queue.shift()!
    if (node.childNodes && node.childNodes.length > 0) {
      queue.push(...node.childNodes)
      continue
    }
    const disp = (node.disposition || '').toLowerCase()
    const rawName = (node.dispositionParameters?.filename || node.parameters?.name || '').trim()
    const isAttachmentCandidate =
      Boolean(rawName) ||
      disp === 'attachment' ||
      (disp === 'inline' && !/^text\/(plain|html)$/i.test(node.type || ''))

    if (!isAttachmentCandidate) continue
    if (rawName) {
      if (rawName.toLowerCase() === targetLower) return node
    } else {
      const fallbackExt = extensionFromMimeType(node.type || '')
      if (
        `attachment-${unnamedIdx}` === targetLower ||
        (fallbackExt !== '' && `attachment-${unnamedIdx}${fallbackExt}` === targetLower)
      ) {
        return node
      }
      unnamedIdx += 1
    }
  }
  return null
}

export async function fetchImapAttachmentWithClient(
  client: ImapFlow,
  opts: {
    uid: number
    filename: string
    maxBytes?: number
  }
): Promise<Buffer | null> {
  if (!Number.isFinite(opts.uid) || opts.uid <= 0) return null
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_IMAP_ATTACHMENT_BYTES
  const encodedCap = Math.ceil(maxBytes * 1.4)
  const targetLower = (opts.filename || '').toLowerCase()
  const maxMbLabel = Math.max(1, Math.round(maxBytes / (1024 * 1024)))

  // Inspect BODYSTRUCTURE and RFC822.SIZE before downloading any body bytes so oversized
  // messages or attachments are rejected before buffering into memory.
  const meta = await client.fetchOne(String(opts.uid), { size: true, bodyStructure: true }, { uid: true })
  if (!meta) return null

  const matchedNode = findAttachmentBodyStructureNode(meta.bodyStructure, targetLower)
  if (matchedNode?.part) {
    const partSize = Number(matchedNode.size || 0)
    const partEncoding = (matchedNode.encoding || '').toLowerCase()
    const partCap = partEncoding === 'base64' || !partEncoding ? encodedCap : Math.ceil(maxBytes * 1.05)
    if (partSize > partCap) {
      throw new Error(`Attachment "${opts.filename}" exceeds the maximum download size (${maxMbLabel} MB).`)
    }
    const { content } = await client.download(String(opts.uid), matchedNode.part, {
      uid: true,
      maxBytes: maxBytes + 1
    })
    const chunks: Buffer[] = []
    let totalBytes = 0
    for await (const chunk of content) {
      const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
      totalBytes += bufChunk.length
      if (totalBytes > maxBytes) {
        throw new Error(`Attachment "${opts.filename}" exceeds the maximum download size (${maxMbLabel} MB).`)
      }
      chunks.push(bufChunk)
    }
    const buf = Buffer.concat(chunks)
    return buf.length > 0 ? buf : null
  }

  // Fallback to full message source only when RFC822.SIZE is within safe bounds
  const rfc822Size = Number(meta.size || 0)
  if (rfc822Size > encodedCap) {
    throw new Error(`Attachment "${opts.filename}" exceeds the maximum download size (${maxMbLabel} MB).`)
  }

  const fetched = await client.fetchOne(String(opts.uid), { source: true }, { uid: true })
  if (!fetched || !fetched.source) return null
  const parse = await getSimpleParser()
  const parsedAttachments = (await parse(fetched.source)).attachments
  const hit = parsedAttachments.find((a, idx) => {
    if (a.filename) {
      return a.filename.toLowerCase() === targetLower
    }
    // Match unnamed MIME parts using the exact synthetic name assigned at sync time
    // (both legacy `attachment-<idx>` and extension-inferred `attachment-<idx>.<ext>`)
    const fallbackExt = extensionFromMimeType(a.contentType)
    return (
      `attachment-${idx}` === targetLower ||
      (fallbackExt !== '' && `attachment-${idx}${fallbackExt}` === targetLower)
    )
  })
  if (!hit || hit.content.length === 0) return null
  if (hit.content.length > maxBytes) {
    throw new Error(`Attachment "${opts.filename}" exceeds the maximum download size (${maxMbLabel} MB).`)
  }
  return hit.content
}

export async function fetchImapAttachment(
  account: Account,
  secrets: SecretStore,
  opts: {
    uid: number
    folderRole: Folder['role']
    folderName?: string
    filename: string
    maxBytes?: number
  }
): Promise<Buffer | null> {
  if (!Number.isFinite(opts.uid) || opts.uid <= 0) return null
  // Only an attachment with the listed name is returned; anything else is a different file.
  return inImapMessageFolder(account, secrets, opts.folderRole, opts.folderName, async (client) => {
    return fetchImapAttachmentWithClient(client, {
      uid: opts.uid,
      filename: opts.filename,
      maxBytes: opts.maxBytes
    })
  })
}

// Downloads only the image parts whose Content-ID is asked for (ids lowercased, without <>), one at a time on one
// connection. A part larger than maxBytes is never downloaded, and the rest of the message is never fetched.
export async function fetchImapInlineImages(
  account: Account,
  secrets: SecretStore,
  opts: {
    uid: number
    folderRole: Folder['role']
    folderName?: string
    contentIds: Set<string>
    maxBytes: number
  }
): Promise<Map<string, Buffer>> {
  const found = new Map<string, Buffer>()
  if (!Number.isFinite(opts.uid) || opts.uid <= 0 || opts.contentIds.size === 0) return found
  await inImapMessageFolder(account, secrets, opts.folderRole, opts.folderName, async (client) => {
    const fetched = await client.fetchOne(String(opts.uid), { bodyStructure: true }, { uid: true })
    const nodes: MessageStructureObject[] = fetched && fetched.bodyStructure ? [fetched.bodyStructure] : []
    while (nodes.length > 0) {
      const node = nodes.shift()!
      nodes.push(...(node.childNodes || []))
      const cid = (node.id || '').trim().replace(/^<|>$/g, '').toLowerCase()
      // The listed size is the encoded part; base64 makes it about a third larger than the image
      if (!node.part || !/^image\//i.test(node.type) || !opts.contentIds.has(cid) || found.has(cid)) continue
      if ((node.size || 0) > opts.maxBytes * 1.4) continue
      const { content } = await client.download(String(opts.uid), node.part, { uid: true, maxBytes: opts.maxBytes + 1 })
      const chunks: Buffer[] = []
      for await (const chunk of content) chunks.push(chunk as Buffer)
      const buf = Buffer.concat(chunks)
      if (buf.length > 0 && buf.length <= opts.maxBytes) found.set(cid, buf)
    }
    return null
  })
  return found
}

// ---- IMAP Folder CRUD ----

export async function createImapFolder(
  account: Account,
  secrets: SecretStore,
  segments: string[]
): Promise<{ path: string; name: string; parentPath: string | null; delimiter: string }> {
  const password = secrets.get(`imap_pass:${account.id}`)
  if (!password || !account.imapHost) {
    throw new Error('Missing IMAP credentials or host.')
  }
  const cleanSegments = segments.map((s) => s.trim()).filter(Boolean)
  if (cleanSegments.length === 0) {
    throw new Error('Folder name cannot be empty.')
  }

  const client = await createImapClient({
    host: account.imapHost,
    port: account.imapPort || 993,
    secure: account.imapSecure !== false,
    user: account.email,
    pass: password
  })

  await client.connect()
  try {
    const mailboxes = await client.list()
    const detectedDelimiter = mailboxes.find((mb) => Boolean(mb.delimiter))?.delimiter || '/'
    const created = await client.mailboxCreate(cleanSegments)
    const fullPath = created.path || cleanSegments.join(detectedDelimiter)
    const parts = fullPath.split(detectedDelimiter)
    const name = parts[parts.length - 1] || cleanSegments[cleanSegments.length - 1]
    const parentPath = parts.length > 1 ? parts.slice(0, -1).join(detectedDelimiter) : null
    return { path: fullPath, name, parentPath, delimiter: detectedDelimiter }
  } finally {
    await closeImapClient(client)
  }
}

export async function renameImapFolder(
  account: Account,
  secrets: SecretStore,
  oldPath: string,
  newPath: string
): Promise<{
  oldPath: string
  newPath: string
  delimiter: string
  childRenames: { oldPath: string; newPath: string }[]
}> {
  const password = secrets.get(`imap_pass:${account.id}`)
  if (!password || !account.imapHost) {
    throw new Error('Missing IMAP credentials or host.')
  }

  const client = await createImapClient({
    host: account.imapHost,
    port: account.imapPort || 993,
    secure: account.imapSecure !== false,
    user: account.email,
    pass: password
  })

  await client.connect()
  try {
    const mailboxes = await client.list()
    const existingMb = mailboxes.find((mb) => mb.path.toLowerCase() === oldPath.toLowerCase())
    const delimiter = existingMb?.delimiter || mailboxes.find((mb) => Boolean(mb.delimiter))?.delimiter || '/'
    const prefixLow = `${oldPath.toLowerCase()}${delimiter.toLowerCase()}`
    const childRenames = mailboxes
      .filter((mb) => mb.path.toLowerCase().startsWith(prefixLow))
      .map((mb) => ({
        oldPath: mb.path,
        newPath: `${newPath}${mb.path.slice(oldPath.length)}`
      }))

    const res = await client.mailboxRename(oldPath, newPath)
    return {
      oldPath: res.path || oldPath,
      newPath: res.newPath || newPath,
      delimiter,
      childRenames
    }
  } finally {
    await closeImapClient(client)
  }
}

export async function deleteImapFolder(
  account: Account,
  secrets: SecretStore,
  path: string,
  opts?: {
    moveMessagesToRole?: 'archive' | 'inbox' | 'trash'
    deleteChildren?: boolean
  }
): Promise<{ deletedPaths: string[] }> {
  const password = secrets.get(`imap_pass:${account.id}`)
  if (!password || !account.imapHost) {
    throw new Error('Missing IMAP credentials or host.')
  }

  const client = await createImapClient({
    host: account.imapHost,
    port: account.imapPort || 993,
    secure: account.imapSecure !== false,
    user: account.email,
    pass: password
  })

  await client.connect()
  try {
    const mailboxes = await client.list()
    const existingMb = mailboxes.find((mb) => mb.path.toLowerCase() === path.toLowerCase())
    const delimiter = existingMb?.delimiter || mailboxes.find((mb) => Boolean(mb.delimiter))?.delimiter || '/'

    const findRolePath = (role: Folder['role']): string | null => {
      if (role === 'inbox') return 'INBOX'
      const bySpecial = mailboxes.find((mb) => mapImapRole(mb.specialUse, mb.name) === role && Boolean(mb.specialUse))
      if (bySpecial) return bySpecial.path
      const byName = mailboxes.find((mb) => mapImapRole(mb.specialUse, mb.name) === role)
      return byName ? byName.path : null
    }

    const prefixLow = `${path.toLowerCase()}${delimiter.toLowerCase()}`
    const descendants =
      opts?.deleteChildren !== false
        ? mailboxes
            .filter((mb) => mb.path.toLowerCase().startsWith(prefixLow))
            .sort((a, b) => b.path.split(delimiter).length - a.path.split(delimiter).length || b.path.length - a.path.length)
        : []

    // Bottom-up order: deepest children first, then target folder
    const targets = [
      ...descendants.map((mb) => ({ path: mb.path, selectable: !mb.flags?.has('\\Noselect') })),
      { path, selectable: !existingMb?.flags?.has('\\Noselect') }
    ]

    let destPath: string | null = null
    if (opts?.moveMessagesToRole) {
      destPath = findRolePath(opts.moveMessagesToRole) || (opts.moveMessagesToRole === 'archive' ? 'INBOX' : null)
    }

    const deletedPaths: string[] = []
    for (const target of targets) {
      if (destPath && target.selectable && target.path.toLowerCase() !== destPath.toLowerCase()) {
        let lock: Awaited<ReturnType<typeof client.getMailboxLock>> | null = null
        try {
          lock = await client.getMailboxLock(target.path)
          const exists = client.mailbox ? Number(client.mailbox.exists || 0) : 0
          if (exists > 0) {
            await client.messageMove('1:*', destPath)
          }
        } catch {
          // If mailbox is empty or cannot be locked, proceed to delete
        } finally {
          lock?.release()
        }
      }

      await client.mailboxDelete(target.path)
      deletedPaths.push(target.path)
    }

    return { deletedPaths }
  } finally {
    await closeImapClient(client)
  }
}

export async function fetchImapRawMessage(
  account: Account,
  secrets: SecretStore,
  opts: {
    uid: number
    messageIdHeader?: string
    folderRole: Folder['role']
    folderName?: string
  }
): Promise<{ raw: Buffer; isRead: boolean; isStarred: boolean; internalDate?: Date } | null> {
  return inImapMessageFolder(account, secrets, opts.folderRole, opts.folderName, async (client) => {
    let resolvedUid = Number.isFinite(opts.uid) && opts.uid > 0 ? opts.uid : 0
    if (resolvedUid > 0) {
      try {
        const found = await client.search({ uid: String(resolvedUid) }, { uid: true })
        if (!Array.isArray(found) || !found.includes(resolvedUid)) resolvedUid = 0
      } catch {
        // Keep resolvedUid if search isn't supported
      }
    }
    if (resolvedUid <= 0 && opts.messageIdHeader?.trim()) {
      const found = await client
        .search({ header: { 'message-id': opts.messageIdHeader.trim() } }, { uid: true })
        .catch(() => false)
      if (Array.isArray(found) && found.length === 1) {
        resolvedUid = found[0]
      }
    }
    if (resolvedUid <= 0) return null

    const fetched = await client.fetchOne(
      String(resolvedUid),
      { source: true, flags: true, internalDate: true },
      { uid: true }
    )
    if (!fetched || !fetched.source) return null
    return {
      raw: Buffer.isBuffer(fetched.source) ? fetched.source : Buffer.from(fetched.source),
      isRead: Boolean(fetched.flags?.has('\\Seen')),
      isStarred: Boolean(fetched.flags?.has('\\Flagged')),
      internalDate: fetched.internalDate instanceof Date ? fetched.internalDate : undefined
    }
  })
}

export async function appendImapRawMessage(
  account: Account,
  secrets: SecretStore,
  opts: {
    raw: Buffer
    targetRole: Folder['role']
    targetFolderName?: string
    isRead?: boolean
    isStarred?: boolean
    internalDate?: Date
  }
): Promise<{ ok: boolean; uid?: number; path?: string; error?: string }> {
  const password = secrets.get(`imap_pass:${account.id}`)
  if (!password || !account.imapHost) {
    return { ok: false, error: 'IMAP credentials are missing for the destination account.' }
  }

  const client = await createImapClient({
    host: account.imapHost,
    port: account.imapPort || 993,
    secure: account.imapSecure !== false,
    user: account.email,
    pass: password
  })

  await client.connect()
  try {
    const mailboxes = await client.list()
    const findMailboxPath = (role: Folder['role'], folderName?: string): string | null => {
      if (role === 'custom' && folderName) {
        const exact = mailboxes.find(
          (mb) =>
            mb.path.toLowerCase() === folderName.toLowerCase() ||
            mb.name.toLowerCase() === folderName.toLowerCase()
        )
        return exact ? exact.path : null
      }
      if (role === 'inbox') return 'INBOX'
      const bySpecial = mailboxes.find((mb) => mapImapRole(mb.specialUse, mb.name) === role && Boolean(mb.specialUse))
      if (bySpecial) return bySpecial.path
      const byName = mailboxes.find((mb) => mapImapRole(mb.specialUse, mb.name) === role)
      return byName ? byName.path : null
    }

    const destPath = findMailboxPath(opts.targetRole, opts.targetFolderName)
    if (!destPath) {
      return {
        ok: false,
        error: `Destination folder "${opts.targetFolderName || opts.targetRole}" was not found on ${account.email}.`
      }
    }

    const flags: string[] = []
    if (opts.isRead) flags.push('\\Seen')
    if (opts.isStarred) flags.push('\\Flagged')

    const res = await client.append(destPath, opts.raw, flags, opts.internalDate)
    const uid =
      res && typeof res === 'object' && 'uid' in res && typeof res.uid === 'number' && res.uid > 0
        ? res.uid
        : undefined
    return { ok: true, uid, path: destPath }
  } finally {
    await closeImapClient(client)
  }
}

export interface UpsertImapDraftResult {
  ok: boolean
  uid?: number
  path?: string
  uidValidity?: number
  error?: string
}

export async function upsertImapDraftWithClient(
  account: Account,
  client: ImapFlow,
  payload: SendEmailPayload,
  opts?: {
    previousUid?: number
    previousUidValidity?: number
    db?: GlassmailDB
  }
): Promise<UpsertImapDraftResult> {
  const nodemailer = await getNodemailer()
  const resolvedAttachments = await resolveImapOutgoingAttachments(account, payload.attachments, { client })

  const rawMime = await new Promise<Buffer>((resolve, reject) => {
    const streamTransport = nodemailer.createTransport({
      streamTransport: true,
      buffer: true,
      disableUrlAccess: true,
      disableFileAccess: true
    })
    streamTransport.sendMail(
      {
        from: { name: account.name, address: account.email },
        to: payload.to.length ? payload.to.join(', ') : undefined,
        cc: payload.cc?.length ? payload.cc.join(', ') : undefined,
        bcc: payload.bcc?.length ? payload.bcc.join(', ') : undefined,
        subject: payload.subject,
        text: payload.bodyText,
        html: payload.bodyHtml,
        attachDataUrls: true,
        inReplyTo: payload.replyToMessageId,
        references: payload.replyToMessageId,
        attachments: resolvedAttachments
      },
      (err, info) => {
        if (err) reject(err)
        else resolve(info.message as Buffer)
      }
    )
  })

  const mailboxes = await client.list()
  const draftsMb =
    mailboxes.find((mb) => mapImapRole(mb.specialUse, mb.name) === 'drafts' && Boolean(mb.specialUse)) ||
    mailboxes.find((mb) => mapImapRole(mb.specialUse, mb.name) === 'drafts')
  if (!draftsMb) {
    return { ok: false, error: `Drafts folder was not found on ${account.email}.` }
  }

  // Append the updated draft first so a transient failure never deletes the prior remote copy
  const appendRes = await client.append(draftsMb.path, rawMime, ['\\Draft', '\\Seen'])
  const newUid =
    appendRes && typeof appendRes === 'object' && 'uid' in appendRes && typeof appendRes.uid === 'number' && appendRes.uid > 0
      ? appendRes.uid
      : undefined
  let uidValidity =
    appendRes &&
    typeof appendRes === 'object' &&
    'uidValidity' in appendRes &&
    appendRes.uidValidity
      ? Number(appendRes.uidValidity)
      : undefined

  const fallbackPrevUid =
    payload.draftRemoteId && !payload.draftRemoteId.startsWith('local-draft-')
      ? Number(payload.draftRemoteId)
      : NaN
  const previousUid =
    opts?.previousUid && opts.previousUid > 0
      ? opts.previousUid
      : Number.isFinite(fallbackPrevUid) && fallbackPrevUid > 0
        ? fallbackPrevUid
        : 0

  if (previousUid > 0 && previousUid !== newUid) {
    try {
      const lock = await client.getMailboxLock(draftsMb.path)
      try {
        const currentUidValidity =
          client.mailbox && client.mailbox.uidValidity ? Number(client.mailbox.uidValidity) : 0
        if (!uidValidity && currentUidValidity > 0) uidValidity = currentUidValidity
        const expectedUidValidity =
          opts?.previousUidValidity ??
          (opts?.db ? getImapFolderSyncState(opts.db, account.id, draftsMb.path)?.uidValidity : undefined)
        const uidValidityMismatch = Boolean(
          expectedUidValidity &&
            expectedUidValidity > 0 &&
            currentUidValidity > 0 &&
            expectedUidValidity !== currentUidValidity
        )
        if (!uidValidityMismatch) {
          await client.messageDelete(String(previousUid), { uid: true })
        }
      } finally {
        lock.release()
      }
    } catch {
      // Non-fatal: new draft is already safely appended; old copy may have already been removed
    }
  }

  return { ok: true, uid: newUid, path: draftsMb.path, uidValidity }
}

export async function upsertImapDraft(
  account: Account,
  secrets: SecretStore,
  payload: SendEmailPayload,
  opts?: {
    previousUid?: number
    previousUidValidity?: number
    db?: GlassmailDB
  }
): Promise<UpsertImapDraftResult> {
  const password = secrets.get(`imap_pass:${account.id}`)
  if (!password || !account.imapHost) {
    return { ok: false, error: 'Missing IMAP credentials or host.' }
  }

  const client = await createImapClient({
    host: account.imapHost,
    port: account.imapPort || 993,
    secure: account.imapSecure !== false,
    user: account.email,
    pass: password
  })

  await client.connect()
  try {
    return await upsertImapDraftWithClient(account, client, payload, opts)
  } finally {
    await closeImapClient(client)
  }
}
