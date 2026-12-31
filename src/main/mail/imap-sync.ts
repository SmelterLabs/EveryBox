import type { FetchMessageObject, FetchQueryObject, ImapFlow, ListResponse, MessageStructureObject } from 'imapflow'
import type { ParsedMail, simpleParser as SimpleParserFn } from 'mailparser'

let cachedImapFlowCtor: typeof ImapFlow | null = null
let cachedSimpleParser: typeof SimpleParserFn | null = null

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

import { readFile } from 'fs/promises'
import type { GlassmailDB } from '../db/database'
import type { SecretStore } from '../security/secrets'
import type { Account, Attachment, EmailAddress, Folder, Message, SendEmailPayload } from '../../shared/types'
import { extensionFromMimeType } from '../../shared/attachmentUtils'
import { cleanSnippet } from '../../shared/html-entities'
import { htmlToText } from '../../shared/html-text'
import { cleanEmailAddress } from '../../../packages/shared/src/classifier'
import { MAX_INLINED_HTML_CHARS } from './cid-html'
import { MaybeSentError, prepareOutgoingBodies } from './rfc822-builder'
import {
  classifyCategory,
  detectScamWarning,
  extractSignInCode,
  parseIcsInvite,
  parseListUnsubscribe,
  stripTrackingPixels
} from './classifier'
import { createSmtpTransport, getNodemailer, smtpPassword } from './smtp'
import { resolveImapThread } from './threading'
import { trackOperation } from '../diagnostics/stall-logger'
import { judgeSender, learnAuthServerOverTime } from '../../../packages/shared/src/sender-verification'

export interface ImapFolderSyncState {
  uidValidity: number
  highestUid: number
  updatedAt: number
}

export const DEFAULT_MAX_IMAP_ATTACHMENT_BYTES = 25 * 1024 * 1024
// imapflow defaults to 64 KiB chunks per FETCH round trip; 4 MiB avoids hundreds of serial round trips on large files.
export const IMAP_DOWNLOAD_CHUNK_BYTES = 4 * 1024 * 1024
// Caps the sum of encoded part sizes requested in one IMAP downloadMany FETCH so one response never buffers tens of MB.
export const IMAP_INLINE_BATCH_MAX_BYTES = 16 * 1024 * 1024

// A message larger than this is read up to here: its text comes first, and a file cut off at the end is fetched
// on its own when it is opened. 25 MB of files take about 35 MB in a message.
export const MAX_SYNC_SOURCE_BYTES = 40 * 1024 * 1024
// The text of a message kept on this computer; its HTML may add the pictures filled into it
export const MAX_STORED_TEXT_CHARS = 2_000_000
const TOO_LONG_NOTE = 'This message is too long to show in full.'

function imapSyncStateKey(accountId: string): string {
  return `imap_folder_state:${accountId}`
}

function imapServerEpochKey(accountId: string): string {
  return `imap_server_epoch:${accountId}`
}

export function getImapServerEpoch(db: GlassmailDB, accountId: string): number {
  const raw = typeof db.getRawKv === 'function' ? db.getRawKv(imapServerEpochKey(accountId)) : null
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : 0
}

/**
 * Prepares local IMAP state before switching an account to a different incoming server.
 * Preserves all stored messages, folders, drafts, signatures, rules, and outbox entries while
 * incrementing the server epoch and detaching prior numeric UIDs so UIDs/UIDVALIDITY on the new
 * server never overwrite, mix up, or delete existing local mail.
 */
export function prepareImapServerChange(db: GlassmailDB, accountId: string): number {
  const prevEpoch = getImapServerEpoch(db, accountId)
  const nextEpoch = prevEpoch + 1
  const prefix = `prior-e${prevEpoch}:`
  db.db.exec('BEGIN')
  try {
    db.db
      .prepare(
        "UPDATE messages SET remote_id = ? || remote_id WHERE account_id = ? AND remote_id NOT LIKE 'local-draft-%' AND remote_id NOT LIKE 'prior-%'"
      )
      .run(prefix, accountId)
    db.setRawKv(imapServerEpochKey(accountId), String(nextEpoch))
    db.setRawKv(imapSyncStateKey(accountId), '{}')
    db.db.exec('COMMIT')
  } catch (err) {
    try {
      db.db.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  }
  accountsCheckedForOldCopies.delete(accountId)
  return nextEpoch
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

// Accounts whose mail stored twice under an old and a new id was cleaned up since the app started
const accountsCheckedForOldCopies = new Set<string>()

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
  uidValidity?: number,
  serverEpoch?: number
): string {
  const folderKey = makeImapFolderKey(role, folderPath)
  if (serverEpoch && serverEpoch > 0) {
    return `${accountId}|imap-e${serverEpoch}-v${uidValidity && uidValidity > 0 ? uidValidity : 0}-${folderKey}-${uid}`
  }
  if (uidValidity && uidValidity > 0) {
    return `${accountId}|imap-v${uidValidity}-${folderKey}-${uid}`
  }
  return role === 'inbox' ? `${accountId}|imap-${uid}` : `${accountId}|imap-${folderKey}-${uid}`
}

export function deleteMessagesByIdsWithFts(db: GlassmailDB, messageIds: string[], affectedThreadIds: Set<string>): void {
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
    if (typeof db.recomputeThreadFromMessages === 'function') {
      db.recomputeThreadFromMessages(threadId)
    } else {
      const cntRow = db.db
        .prepare('SELECT COUNT(*) AS cnt FROM messages WHERE thread_id = ?')
        .get(threadId) as { cnt: number } | undefined
      if (!cntRow || Number(cntRow.cnt) === 0) {
        db.db.prepare('DELETE FROM threads WHERE id = ?').run(threadId)
      }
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
            "SELECT id, thread_id FROM messages WHERE account_id = ? AND folder_role = 'custom' AND folder_name = ? AND remote_id NOT LIKE 'local-draft-%' AND remote_id NOT LIKE 'prior-%'"
          )
          .all(accountId, folderName)
      : db.db
          .prepare(
            "SELECT id, thread_id FROM messages WHERE account_id = ? AND folder_role = ? AND remote_id NOT LIKE 'local-draft-%' AND remote_id NOT LIKE 'prior-%'"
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
  if (staleIds.length > 0) {
    db.markAccountMailChanged?.(accountId)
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
            "SELECT id, thread_id, remote_id FROM messages WHERE account_id = ? AND folder_role = 'custom' AND folder_name = ? AND date >= ? AND remote_id NOT LIKE 'local-draft-%' AND remote_id NOT LIKE 'prior-%'"
          )
          .all(accountId, folderName, minDateMs)
      : db.db
          .prepare(
            "SELECT id, thread_id, remote_id FROM messages WHERE account_id = ? AND folder_role = 'custom' AND folder_name = ? AND remote_id NOT LIKE 'local-draft-%' AND remote_id NOT LIKE 'prior-%'"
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
  db.markAccountMailChanged?.(accountId)
  return stale.length
}

function mapImapRole(specialUse?: string, name?: string): Folder['role'] {
  const su = (specialUse || '').toLowerCase()
  const n = (name || '').toLowerCase().trim()
  // Whole words and the usual run-together names only: "Presentations" is not the Sent folder. The library marks
  // names in other languages.
  const named = (words: RegExp): boolean => words.test(n)
  if (su === '\\inbox' || n === 'inbox') return 'inbox'
  if (su === '\\sent' || named(/(?:^|[^a-z])sent(?:items|mails?|messages)?(?![a-z])/)) return 'sent'
  if (su === '\\drafts' || named(/(?:^|[^a-z])drafts?(?![a-z])/)) return 'drafts'
  if (su === '\\trash' || n === 'bin' || named(/(?:^|[^a-z])(?:trash|deleted(?:items|messages)?)(?![a-z])/)) return 'trash'
  if (su === '\\junk' || n === 'bulk mail' || named(/(?:^|[^a-z])(?:spam|junk)/)) return 'junk'
  if (su === '\\archive' || named(/(?:^|[^a-z])archived?(?![a-z])/)) return 'archive'
  return 'custom'
}

// The role of each server folder, by path. A role belongs to one folder: the one the server marks or, without a
// mark, the topmost whose name says so. Any other of that name ("Archives/2023/Sent") is an ordinary folder.
function imapRoles(mailboxes: ListResponse[]): Map<string, Folder['role']> {
  const roles = new Map<string, Folder['role']>(mailboxes.map((mb) => [mb.path, 'custom']))
  const depth = (mb: ListResponse): number => mb.path.split(mb.delimiter || '/').length
  for (const role of ['inbox', 'sent', 'drafts', 'junk', 'trash', 'archive'] as const) {
    const named = mailboxes
      .filter((mb) => !mb.flags?.has('\\Noselect') && !mb.flags?.has('\\NonExistent') && mapImapRole(mb.specialUse, mb.name) === role)
      .sort((a, b) => depth(a) - depth(b))
    const chosen =
      role === 'inbox'
        ? mailboxes.find((mb) => mb.path.toUpperCase() === 'INBOX')
        : (named.find((mb) => mapImapRole(mb.specialUse) === role) ?? named[0])
    if (chosen) roles.set(chosen.path, role)
  }
  return roles
}

// The server folders a stored folder can stand for. A message knows its own folder only by its last name, and
// two of them can share one ("Client A/Invoices", "Client B/Invoices"), so every match is returned.
function mailboxPathsFor(mailboxes: ListResponse[], role: Folder['role'], folderName?: string): string[] {
  if (role === 'inbox') return ['INBOX']
  const roles = imapRoles(mailboxes)
  if (role === 'custom') {
    const low = (folderName || '').toLowerCase()
    if (!low) return []
    const isPath = (mb: ListResponse): boolean => mb.path.toLowerCase() === low
    const matches = mailboxes
      .filter((mb) => isPath(mb) || mb.name.toLowerCase() === low)
      .sort((a, b) => Number(isPath(b)) - Number(isPath(a)))
    const ordinary = matches.filter((mb) => roles.get(mb.path) === 'custom')
    return (ordinary.length > 0 ? ordinary : matches).map((mb) => mb.path)
  }
  const found = mailboxes.find((mb) => roles.get(mb.path) === role)
  return found ? [found.path] : []
}

// What is stored about a message, to tell it from another one that now has its number
interface KnownMessage {
  messageId?: string
  sender?: string
  // Saved in Drafts, where the stored Message-ID can be that of the message it answers
  draft?: boolean
}

// Where a message is now, when it no longer has the number stored for it. Anyone can write a Message-ID, so the
// sender must be the same as well, and only one message may match.
async function findKnownMessage(client: ImapFlow, known: KnownMessage): Promise<number | undefined> {
  const id = (known.messageId || '').trim()
  const sender = (known.sender || '').trim()
  if (!id || !sender) return undefined
  const found = await client.search({ header: { 'message-id': id }, from: sender }, { uid: true }).catch(() => false)
  if (!Array.isArray(found) || found.length !== 1) return undefined
  return (await isKnownMessage(client, found[0], { messageId: id, sender })) ? found[0] : undefined
}

async function fetchByUid(client: ImapFlow, uid: number, query: FetchQueryObject): Promise<FetchMessageObject | undefined> {
  let found: FetchMessageObject | undefined
  for await (const msg of client.fetch(String(uid), query, { uid: true })) found = msg
  return found
}

export const IMAP_MUTATION_UID_CHUNK_SIZE = 500

async function matchesKnownFetchedMessage(
  found: FetchMessageObject | undefined,
  known: KnownMessage,
  parse: Awaited<ReturnType<typeof getSimpleParser>>,
  opts?: { requireSenderWithMessageId?: boolean }
): Promise<boolean> {
  if (!found) return false
  if (known.draft && found.flags?.has('\\Draft')) return true
  if (!found.headers) return false
  const { messageId, from } = await parse(found.headers)
  const id = (known.messageId || '').trim()
  if ((messageId || '').trim() !== id) return false
  const address = (email?: string): string => cleanEmailAddress({ name: '', email: email || '' }).email.trim().toLowerCase()
  const sameSender = address(from?.value?.[0]?.address) === address(known.sender)
  if (opts?.requireSenderWithMessageId) {
    return sameSender || Boolean(id && !known.sender)
  }
  // When acting on a message still at its stored (folder, UIDVALIDITY, UID), a matching non-empty
  // Message-ID identifies it (matching prior UID SEARCH HEADER Message-ID semantics); without a
  // Message-ID, the sender must match.
  return Boolean(id) || sameSender
}

// Whether the message with this number is the one that is meant. Numbers are given out per folder and can be
// given out again, so this decides before a message is acted on or shown as another one. Its headers go through
// the parser that read them at sync, since a server keeps a malformed Message-ID as it was sent.
async function isKnownMessage(client: ImapFlow, uid: number, known: KnownMessage): Promise<boolean> {
  const found = await fetchByUid(client, uid, { uid: true, flags: true, headers: ['message-id', 'from'] })
  if (!found) return false
  if (known.draft && found.flags?.has('\\Draft')) return true
  if (!found.headers) return false
  const parse = await getSimpleParser()
  return matchesKnownFetchedMessage(found, known, parse, { requireSenderWithMessageId: true })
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
    socketTimeout: opts.socketTimeout ?? 45_000,
    // A server can send any amount; without a limit the library buffers up to 2 GB of it, and unpacks as much from
    // a few compressed bytes. A line holds at most a list of about a million message numbers.
    maxLineLength: 8 * 1024 * 1024,
    maxLiteralSize: 160 * 1024 * 1024,
    maxResponseSize: 176 * 1024 * 1024,
    disableCompression: true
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
    // For a refused sign-in the message is only "Command failed"; the server's reason is in the other two
    const { message, serverResponseCode, responseText } = err as Error & Record<string, string | undefined>
    return { ok: false, error: [message, serverResponseCode, responseText].filter(Boolean).join(' ') }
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

// What a server says about senders, and what shows where its own lines end
const SENDER_CHECK_HEADERS = ['authentication-results', 'received']
// The accounts whose Inbox was looked at in this run of the app
const sampledInboxes = new WeakMap<GlassmailDB, Set<string>>()

// Kept for each mail server, so an account that moves to another one learns anew
const authSampleKey = (account: Account): string => `imap_auth_servers:${account.id}:${(account.imapHost || '').toLowerCase()}`

// Learns the server that checks senders from messages of the open Inbox (sequence numbers, or UIDs of new mail),
// and returns its name
async function learnImapAuthServer(
  account: Account,
  client: ImapFlow,
  db: GlassmailDB,
  range: string,
  byUid: boolean
): Promise<string | undefined> {
  const uidValidity = client.mailbox ? Number(client.mailbox.uidValidity || 0) : 0
  const seen: Parameters<typeof learnAuthServerOverTime>[1] = []
  for await (const msg of client.fetch(range, { uid: true, internalDate: true, headers: SENDER_CHECK_HEADERS }, { uid: byUid })) {
    seen.push({
      key: `${uidValidity}|${msg.uid}`,
      headers: msg.headers?.toString('latin1'),
      receivedAt: msg.internalDate ? new Date(msg.internalDate).getTime() : NaN
    })
  }
  const { server, sample } = learnAuthServerOverTime(db.getRawKv(authSampleKey(account)), seen)
  db.setRawKv(authSampleKey(account), sample)
  return server
}

type JudgedFolderCursor = { date: number; id: string } | 'done'
const JUDGE_STORED_MAIL_PAGE_SIZE = 500

// Keyset cursor `(date, id)` of the oldest stored message already checked in this run of the app for each
// folder; `'done'` when no older unjudged message remains.
const judgedFolders = new WeakMap<GlassmailDB, Map<string, JudgedFolderCursor>>()

// Mail that was stored before the server was known, or by a version that believed any server, is judged once by
// its headers on the server, some of it at each sync of its folder. Only a message downloaded from the open folder
// that still has its number there.
async function judgeStoredMail(
  account: Account,
  client: ImapFlow,
  db: GlassmailDB,
  folder: { role: Folder['role']; name: string; path: string },
  uidValidity: number,
  authServer: string
): Promise<void> {
  const serverEpoch = getImapServerEpoch(db, account.id)
  const folders = judgedFolders.get(db) ?? new Map<string, JudgedFolderCursor>()
  judgedFolders.set(db, folders)
  const key = JSON.stringify([account.id, folder.path, uidValidity, authServer, serverEpoch])
  const cursor = folders.get(key)
  if (cursor === 'done') return
  const open = trackOperation('sync:imap-unjudged', () =>
    db.listMailWithoutSenderVerdict(account.id, JUDGE_STORED_MAIL_PAGE_SIZE, folder, cursor)
  )
  if (open.length === 0) {
    folders.set(key, 'done')
    return
  }
  const stored = new Map(
    open
      .filter(
        (m) =>
          m.id ===
          makeImapMessageId(
            account.id,
            folder.role,
            folder.path,
            Number(m.remoteId),
            uidValidity || undefined,
            serverEpoch
          )
      )
      .map((m) => [Number(m.remoteId), m])
  )
  const uids = [...stored.keys()]
  for (let i = 0; i < uids.length; i += 100) {
    for await (const msg of client.fetch(uids.slice(i, i + 100).join(','), { uid: true, headers: SENDER_CHECK_HEADERS }, { uid: true })) {
      const m = stored.get(msg.uid)
      if (!m || !msg.headers) continue
      const verdict = judgeSender(msg.headers.toString('latin1'), m.from, authServer)
      db.setSenderVerdict(m.id, verdict)
    }
  }
  if (open.length < JUDGE_STORED_MAIL_PAGE_SIZE) {
    folders.set(key, 'done')
  } else {
    const last = open[open.length - 1]
    folders.set(key, { date: last.date, id: last.id })
  }
}

// The server that checks senders for this account, if one is known. The Inbox is looked at once in every run of
// the app before any folder is read, so mail of other folders is not judged by a server still to be learned.
async function imapAuthServer(account: Account, client: ImapFlow, db: GlassmailDB): Promise<string | undefined> {
  const sampled = sampledInboxes.get(db) ?? new Set<string>()
  sampledInboxes.set(db, sampled)
  const known = learnAuthServerOverTime(db.getRawKv(authSampleKey(account)), []).server
  if (sampled.has(account.id)) return known
  try {
    const lock = await client.getMailboxLock('INBOX')
    try {
      const total = client.mailbox ? Number(client.mailbox.exists || 0) : 0
      if (total === 0) return known
      const server = await learnImapAuthServer(account, client, db, `${Math.max(1, total - 199)}:${total}`, false)
      sampled.add(account.id)
      return server
    } finally {
      lock.release()
    }
  } catch {
    // Mail comes in without this check, and is judged when it works
    return known
  }
}

// Stands in for a message the parser gave up on, so it is shown (and can be deleted) instead of being
// downloaded again at every sync
function unreadableMail(msg: FetchMessageObject): ParsedMail {
  const e = msg.envelope
  const list = (addresses?: { name?: string; address?: string }[]) => ({
    value: (addresses || []).map((a) => ({ name: a.name || '', address: a.address || '' })),
    html: '',
    text: ''
  })
  return {
    from: list(e?.from),
    to: list(e?.to),
    cc: list(e?.cc),
    subject: e?.subject,
    messageId: e?.messageId,
    inReplyTo: e?.inReplyTo,
    date: e?.date ? new Date(e.date) : undefined,
    text: 'EveryBox could not read this message. Open it in your mail provider\'s own app to see it.',
    html: false,
    headers: new Map(),
    headerLines: [],
    attachments: []
  } as ParsedMail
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
    const roles = imapRoles(mailboxes)
    const roleOf = (mb: ListResponse): Folder['role'] => roles.get(mb.path) ?? 'custom'
    const rolesBefore = new Map(db.listFolders([account.id]).map((f) => [f.path, f.role]))

    for (const mb of nonExistentFiltered) {
      const delimiter = mb.delimiter || '/'
      const parts = mb.path.split(delimiter)
      const parentPath = parts.length > 1 ? parts.slice(0, -1).join(delimiter) : null
      const isSelectable = !mb.flags?.has('\\Noselect')
      liveRemoteIds.push(mb.path)
      // An older version filed this folder's mail under a standard one; it is read again as what it is. Under
      // the standard folder's own name, or the one a move in the app gives, the two cannot be told apart
      const before = rolesBefore.get(mb.path)
      if (before && before !== 'custom' && roleOf(mb) === 'custom') {
        const taken = [before, mailboxes.find((other) => roleOf(other) === before)?.name.toLowerCase()]
        if (!taken.includes(mb.name.toLowerCase())) db.removeMessagesFiledAs(account.id, before, mb.name)
      }
      db.upsertFolder({
        id: `${account.id}|${mb.path}`,
        accountId: account.id,
        remoteId: mb.path,
        name: mb.name,
        path: mb.path,
        parentPath,
        delimiter,
        role: roleOf(mb),
        unreadCount: 0,
        totalCount: 0,
        isSelectable
      })
    }
    if (liveRemoteIds.length > 0) {
      db.pruneMissingFolders(account.id, liveRemoteIds)
    }

    // The mailbox of each standard role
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
      const match = selectableMailboxes.find((mb) => roleOf(mb) === role)
      if (match && !seenPaths.has(match.path.toLowerCase())) {
        seenPaths.add(match.path.toLowerCase())
        foldersToSync.push({ path: match.path, name: match.name, role, limit })
      } else if (role === 'inbox' && !seenPaths.has('inbox')) {
        seenPaths.add('inbox')
        foldersToSync.push({ path: 'INBOX', name: 'Inbox', role: 'inbox', limit })
      }
    }
  }

  if (!accountsCheckedForOldCopies.has(account.id)) {
    db.removeOldImapCopies(account.id)
    accountsCheckedForOldCopies.add(account.id)
  }

  // Cache existing local message IDs so polling only fetches raw MIME for new messages
  const cachedMessageIds = trackOperation('sync:imap-stored-ids', () => db.getCachedMessageIds(account.id))
  const serverEpoch = getImapServerEpoch(db, account.id)

  // Without an answer mail is stored as not checked, and judged once there is one
  let authServer = await imapAuthServer(account, client, db)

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
          const largeUids: number[] = []
          const makeMsgId = (uid: number) =>
            makeImapMessageId(account.id, target.role, target.path, uid, currentUidValidity || undefined, serverEpoch)
          const makeLegacyMsgId = (uid: number) =>
            makeImapMessageId(account.id, target.role, target.path, uid, undefined, serverEpoch)

          // Fast pass: fetch only UID + flags so already-cached messages never re-download MIME bodies or rebuild FTS5
          for await (const meta of client.fetch(`${startSeq}:${total}`, {
            uid: true,
            flags: true,
            size: true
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
              // Stored again under its new id: the old copy goes at the next sync
              if (cachedMessageIds.has(legacyId)) accountsCheckedForOldCopies.delete(account.id)
              ;((meta.size || 0) > MAX_SYNC_SOURCE_BYTES ? largeUids : missingUids).push(meta.uid)
            }
          }

          if (target.role === 'inbox' && missingUids.length + largeUids.length > 0) {
            // Only a check of the senders: mail comes in without it
            try {
              authServer = await learnImapAuthServer(account, client, db, [...missingUids, ...largeUids].join(','), true)
            } catch {
              // Tried again with the next new mail
            }
          }
          if (authServer !== undefined && prevState && !uidValidityChanged && target.role !== 'sent' && target.role !== 'drafts') {
            try {
              await judgeStoredMail(account, client, db, target, currentUidValidity, authServer)
            } catch {
              // Tried again at the next sync
            }
          }

          const fetchMissing = async function* (): AsyncGenerator<FetchMessageObject> {
            const query = { uid: true, flags: true, envelope: true, internalDate: true }
            if (missingUids.length > 0) yield* client.fetch(missingUids.join(','), { ...query, source: true }, { uid: true })
            if (largeUids.length > 0) {
              yield* client.fetch(largeUids.join(','), { ...query, source: { start: 0, maxLength: MAX_SYNC_SOURCE_BYTES } }, { uid: true })
            }
          }
          if (missingUids.length + largeUids.length > 0) {
            for await (const msg of fetchMissing()) {
              try {
                if (!msg.source) continue
                if (msg.uid > highestUid) highestUid = msg.uid
                const parse = await getSimpleParser()
                const parsed = await parse(msg.source, {
                  maxInlinedImagesSize: MAX_INLINED_HTML_CHARS,
                  maxHtmlLengthToParse: MAX_STORED_TEXT_CHARS
                }).catch(() => unreadableMail(msg))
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
                const fullHtml = typeof parsed.html === 'string' ? parsed.html : ''
                const rawHtml =
                  fullHtml.length > MAX_INLINED_HTML_CHARS + MAX_STORED_TEXT_CHARS
                    ? `<p>${TOO_LONG_NOTE}</p>${fullHtml.slice(0, MAX_INLINED_HTML_CHARS)}`
                    : fullHtml
                const fullText = parsed.text || htmlToText(rawHtml)
                const text =
                  fullText.length > MAX_STORED_TEXT_CHARS ? `${fullText.slice(0, MAX_STORED_TEXT_CHARS)}\n\n${TOO_LONG_NOTE}` : fullText
                const stripped = privacy.stripTrackingPixels
                  ? stripTrackingPixels(rawHtml)
                  : { html: rawHtml, trackersBlocked: 0 }

                // Read from the raw line: the parser gathers all List- headers under one 'list' entry
                const unsub = parseListUnsubscribe(
                  parsed.headerLines.find((l) => l.key === 'list-unsubscribe')?.line.replace(/\r?\n\s*/g, '')
                )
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
                const sender = judgeSender(parsed.headerLines.map((l) => l.line).join('\r\n'), from.email, authServer)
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
                    fromJunk: target.role === 'junk',
                    unverified: target.role !== 'sent' && sender.verified === false,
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

                const calendarInvite = icsRaw ? parseIcsInvite(icsRaw, account.email) : undefined
                if (calendarInvite && sender.refused) calendarInvite.senderRefused = true

                // A message is dated by when it was delivered, not written: a sender can hold mail back for hours.
                // The top Received line says so, also for mail moved in from another mailbox later. Without one (a
                // sent message, a draft) the Date header does. Neither can place a message later than the server
                // received it (or than now, when the server gives no receive time).
                const internalDateMs = msg.internalDate ? new Date(msg.internalDate).getTime() : NaN
                const receivedMs = Number.isFinite(internalDateMs) && internalDateMs > 0 ? internalDateMs : Date.now()
                const deliveredLine = parsed.headerLines.find((l) => l.key === 'received')?.line ?? ''
                const deliveredMs = Date.parse(deliveredLine.slice(deliveredLine.lastIndexOf(';') + 1).replace(/\s+/g, ' '))
                const statedMs = deliveredMs > 0 ? deliveredMs : (parsed.date?.getTime() ?? NaN)
                const msgDate = statedMs > 0 ? Math.min(statedMs, receivedMs) : receivedMs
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
                  calendarInvite,
                  senderVerified: sender.verified
                }

                db.upsertMessageAndThread(message, remoteThreadId)
                // If an earlier host-name edit detached copies of the same mailbox as `prior-e<N>:...`,
                // drop any matching prior copy in this folder now that the live server copy is stored.
                if (serverEpoch > 0 && message.messageIdHeader) {
                  const priorMatches = (
                    target.role === 'custom'
                      ? db.db
                          .prepare(
                            "SELECT id, thread_id FROM messages WHERE account_id = ? AND folder_role = 'custom' AND folder_name = ? AND message_id_header = ? AND id != ? AND remote_id LIKE 'prior-%'"
                          )
                          .all(account.id, target.name, message.messageIdHeader, msgId)
                      : db.db
                          .prepare(
                            "SELECT id, thread_id FROM messages WHERE account_id = ? AND folder_role = ? AND message_id_header = ? AND id != ? AND remote_id LIKE 'prior-%'"
                          )
                          .all(account.id, target.role, message.messageIdHeader, msgId)
                  ) as { id: string; thread_id: string }[]
                  if (priorMatches.length > 0) {
                    const dupIds = priorMatches.map((r) => r.id)
                    const affected = new Set(priorMatches.map((r) => r.thread_id))
                    deleteMessagesByIdsWithFts(db, dupIds, affected)
                    for (const id of dupIds) cachedMessageIds.delete(id)
                  }
                }
                cachedMessageIds.add(msgId)
                synced += 1
                // Yield to the event loop between messages so UI IPC calls stay responsive during folder downloads
                await new Promise<void>((r) => setImmediate(r))
              } catch (err) {
                // One message that cannot be stored does not keep the rest of the folder from loading
                console.error('[EveryBox IMAP] A message could not be stored:', err instanceof Error ? err.message : String(err))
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
                    "SELECT remote_id, date FROM messages WHERE account_id = ? AND folder_role = 'custom' AND folder_name = ? AND remote_id NOT LIKE 'local-draft-%' AND remote_id NOT LIKE 'prior-%' ORDER BY date DESC LIMIT ?"
                  )
                  .all(account.id, target.name, reconcileLimit + 1)
              : db.db
                  .prepare(
                    "SELECT remote_id, date FROM messages WHERE account_id = ? AND folder_role = ? AND remote_id NOT LIKE 'local-draft-%' AND remote_id NOT LIKE 'prior-%' ORDER BY date DESC LIMIT ?"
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
              } else if (db.reconcileFolderMessagesChunked) {
                await db.reconcileFolderMessagesChunked(account.id, target.role, liveStrings, minDateMs)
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
  opts: { secrets?: SecretStore; client?: ImapFlow; db?: GlassmailDB }
): Promise<Array<{ filename: string; content: Buffer; contentType?: string }>> {
  const list = attachments || []
  if (list.length === 0) return []

  const needsRemote = list.some((a) => !a.localPath && Boolean(a.remoteMessageId))
  const remoteBuffers = new Map<number, Buffer>()

  if (needsRemote) {
    const fetchAllWithClient = async (client: ImapFlow): Promise<void> => {
      // After the server renumbered the folder, the draft's number can be another draft with a file of the same name
      const { path, uidValidity } = client.mailbox || { path: '', uidValidity: 0 }
      const known = opts.db && path ? getImapFolderSyncState(opts.db, account.id, path)?.uidValidity : undefined
      if (known && uidValidity && known !== Number(uidValidity)) {
        throw new Error(`The Drafts folder on ${account.email} has changed. Open the draft again from Drafts, then send it.`)
      }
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
      const [draftsPath] = mailboxPathsFor(await opts.client.list(), 'drafts')
      if (!draftsPath) {
        throw new Error(`Drafts folder was not found on ${account.email}.`)
      }
      const lock = await opts.client.getMailboxLock(draftsPath)
      try {
        await fetchAllWithClient(opts.client)
      } finally {
        lock.release()
      }
    } else if (opts.secrets) {
      await inImapMessageFolder(account, opts.secrets, { folderRole: 'drafts' }, async (client) => {
        await fetchAllWithClient(client)
        return true
      })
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
  payload: SendEmailPayload,
  db?: GlassmailDB
): Promise<void> {
  const pass = smtpPassword(account, secrets)
  if (!pass || !account.smtpHost) {
    throw new Error('Missing SMTP credentials or host.')
  }

  // Whether the server was told that the message itself comes next
  let handedOver = false
  const quiet = (): void => undefined
  const logger = {
    level: quiet, trace: quiet, info: quiet, warn: quiet, error: quiet, fatal: quiet,
    debug: (entry: { tnx?: string } | undefined, text: unknown): void => {
      if (entry?.tnx === 'client' && /^DATA$/i.test(String(text).trim())) handedOver = true
    }
  }
  const transporter = await createSmtpTransport(account, pass, logger)

  const { text, html } = prepareOutgoingBodies(payload.bodyText, payload.bodyHtml)
  // Attachment bytes are read here (local approved files or existing remote IMAP draft parts),
  // so the mail library itself can run with file access switched off.
  const resolvedAttachments = await resolveImapOutgoingAttachments(account, payload.attachments, { secrets, db })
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

  await transporter.sendMail(mailOpts).catch((err: unknown) => {
    throw handedOver && !(err as { responseCode?: number }).responseCode ? new MaybeSentError(err) : err
  })

  // Best-effort append to IMAP Sent folder so sent items appear across devices
  const imapPass = secrets.get(`imap_pass:${account.id}`)
  if (imapPass && account.imapHost) {
    try {
      const nodemailer = await getNodemailer()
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
        const [sentPath] = mailboxPathsFor(await imapClient.list(), 'sent')
        if (sentPath) await imapClient.append(sentPath, rawMime, ['\\Seen'])
      } finally {
        await closeImapClient(imapClient)
      }
    } catch {
      // Non-fatal: some SMTP servers auto-save to Sent or reject APPEND
    }
  }
}

// Moves messages of the open mailbox, or throws with every original still in place. On a server
// without MOVE the library copies and then deletes the originals even when the copy was refused,
// so there the two steps are taken here.
async function moveImapMessages(client: ImapFlow, uidRange: string, destPath: string): Promise<unknown> {
  const canMove = client.capabilities?.has('MOVE') ?? true
  const moved = canMove
    ? await client.messageMove(uidRange, destPath, { uid: true })
    : await client.messageCopy(uidRange, destPath, { uid: true })
  if (!moved) throw new Error(`The mail server did not move the mail to "${destPath}", so it is still where it was and nothing was deleted.`)
  if (!canMove) await client.messageDelete(uidRange, { uid: true })
  return moved
}

export async function mutateImapMessagesWithClient(
  account: Account,
  client: ImapFlow,
  opts: {
    uids: number[]
    // Message-ID and From address of each entry of uids, in the same order. A message is acted on only when they
    // are those of the message on the server
    messageIdHeaders?: string[]
    senders?: string[]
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
  const emptying = opts.action === 'delete' && (opts.sourceRole === 'trash' || opts.sourceRole === 'junk')
  const sources = mailboxPathsFor(mailboxes, opts.sourceRole, opts.sourceFolderName)
  const messages = opts.uids.map((uid, i) => ({
    uid,
    messageId: (opts.messageIdHeaders?.[i] || '').trim(),
    sender: (opts.senders?.[i] || '').trim(),
    draft: opts.sourceRole === 'drafts'
  }))

  // Acts on those of `wanted` that are in this folder, under the number stored for them (`byUid`) or, when that
  // is not there any more, wherever they are in it now (`bySearch`), and returns the others
  const actIn = async (
    sourcePath: string,
    wanted: typeof messages,
    byUid: boolean,
    bySearch: boolean
  ): Promise<typeof messages> => {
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

      // Verify that UIDs exist in sourcePath AND that the message at that UID is the one meant, so we never
      // move or delete an unrelated message that happens to share the same UID in a different folder.
      // If UIDVALIDITY changed, never trust the UIDs.
      // Issue ONE batched FETCH (Message-ID, From, Flags) per chunk instead of per-UID SEARCH/FETCH round trips.
      const knownUids = uidValidityMismatch || !byUid
        ? []
        : [...new Set(wanted.filter((m) => m.uid > 0).map((m) => m.uid))]
      const fetchedByUid = new Map<number, FetchMessageObject>()
      if (knownUids.length > 0) {
        for (let i = 0; i < knownUids.length; i += IMAP_MUTATION_UID_CHUNK_SIZE) {
          const chunk = knownUids.slice(i, i + IMAP_MUTATION_UID_CHUNK_SIZE)
          try {
            for await (const msg of client.fetch(
              chunk.join(','),
              { uid: true, flags: true, headers: ['message-id', 'from'] },
              { uid: true }
            )) {
              if (msg && typeof msg.uid === 'number') fetchedByUid.set(msg.uid, msg)
            }
          } catch {
            for (const uid of chunk) {
              const one = await fetchByUid(client, uid, {
                uid: true,
                flags: true,
                headers: ['message-id', 'from']
              }).catch(() => undefined)
              if (one && typeof one.uid === 'number') fetchedByUid.set(one.uid, one)
            }
          }
        }
      }

      const parse = fetchedByUid.size > 0 ? await getSimpleParser() : undefined
      const verifiedUids: number[] = []
      const staleUidByFound = new Map<number, number>()
      const notHere: typeof messages = []
      for (const known of wanted) {
        const { uid } = known
        const fetched = uid > 0 ? fetchedByUid.get(uid) : undefined
        if (fetched && parse && (await matchesKnownFetchedMessage(fetched, known, parse).catch(() => false))) {
          verifiedUids.push(uid)
          continue
        }
        const found = bySearch ? await findKnownMessage(client, known) : undefined
        if (found && !verifiedUids.includes(found)) staleUidByFound.set(found, uid)
        else notHere.push(known)
      }
      const resolvedUids = [...new Set([...verifiedUids, ...staleUidByFound.keys()])]
      if (resolvedUids.length === 0) return notHere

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

      const runChunked = async (uids: number[], fn: (uidRange: string) => Promise<void>): Promise<void> => {
        for (let i = 0; i < uids.length; i += IMAP_MUTATION_UID_CHUNK_SIZE) {
          await fn(uids.slice(i, i + IMAP_MUTATION_UID_CHUNK_SIZE).join(','))
        }
      }

      if (opts.action === 'delete') {
        // In Trash or Junk a message can have a newer UID than the one known here, when its move was still running
        const uids = emptying ? resolvedUids : verifiedUids
        if (uids.length > 0) {
          await runChunked(uids, async (uidRange) => {
            await client.messageDelete(uidRange, { uid: true })
          })
        }
      } else if (opts.action === 'trash' || (opts.action === 'move' && opts.targetRole === 'trash')) {
        // Moving to Trash never deletes: a message that is already there stays, and without a Trash folder nothing moves
        const [trashPath] = mailboxPathsFor(mailboxes, 'trash')
        if (!trashPath) throw new Error('This account has no Trash folder, so the message was left where it is.')
        if (trashPath.toLowerCase() !== sourcePath.toLowerCase()) {
          await runChunked(resolvedUids, async (uidRange) => {
            const res = await moveImapMessages(client, uidRange, trashPath)
            recordMoveUidMap(res)
          })
        }
      } else if (opts.action === 'archive' || (opts.action === 'move' && opts.targetRole === 'archive')) {
        // Made when the account has none, so archived mail leaves the Inbox on the server too
        const archivePath = mailboxPathsFor(mailboxes, 'archive')[0] ?? (await client.mailboxCreate(['Archive'])).path
        if (archivePath.toLowerCase() !== sourcePath.toLowerCase()) {
          await runChunked(resolvedUids, async (uidRange) => {
            const res = await moveImapMessages(client, uidRange, archivePath)
            recordMoveUidMap(res)
          })
        }
      } else if (opts.action === 'move' && opts.targetRole) {
        const [targetPath] = mailboxPathsFor(mailboxes, opts.targetRole, opts.targetFolderName)
        if (!targetPath) {
          throw new Error(
            opts.targetRole === 'junk'
              ? 'This account has no Junk folder, so the message was left where it is.'
              : `The folder "${opts.targetFolderName || opts.targetRole}" was not found, so the message was left where it is.`
          )
        }
        if (targetPath.toLowerCase() !== sourcePath.toLowerCase()) {
          await runChunked(resolvedUids, async (uidRange) => {
            const res = await moveImapMessages(client, uidRange, targetPath)
            recordMoveUidMap(res)
          })
        }
      } else if (opts.action === 'read') {
        await runChunked(resolvedUids, async (uidRange) => {
          await client.messageFlagsAdd(uidRange, ['\\Seen'], { uid: true })
        })
      } else if (opts.action === 'unread') {
        await runChunked(resolvedUids, async (uidRange) => {
          await client.messageFlagsRemove(uidRange, ['\\Seen'], { uid: true })
        })
      } else if (opts.action === 'star') {
        await runChunked(resolvedUids, async (uidRange) => {
          await client.messageFlagsAdd(uidRange, ['\\Flagged'], { uid: true })
        })
      } else if (opts.action === 'unstar') {
        await runChunked(resolvedUids, async (uidRange) => {
          await client.messageFlagsRemove(uidRange, ['\\Flagged'], { uid: true })
        })
      }
      return notHere
    } finally {
      lock.release()
    }
  }

  if (sources.length === 1) {
    await actIn(sources[0], messages, true, true)
  } else if (sources.length > 1) {
    // Several folders have this name; only a message that can be recognised is looked for in each
    let left = messages.filter((m) => m.messageId)
    for (const path of sources) if (left.length > 0) left = await actIn(path, left, true, false)
    for (const path of sources) if (left.length > 0) left = await actIn(path, left, false, true)
    if (left.length > 0 || messages.some((m) => !m.messageId)) {
      throw new Error(`There are several folders named "${opts.sourceFolderName}", and EveryBox cannot tell which one holds this message. Nothing was done to it.`)
    }
  } else if (opts.action !== 'delete') {
    // Without the folder there is nothing to delete, and the Inbox may hold a copy of the message
    await actIn('INBOX', messages, false, true)
  }
  return uidMap
}

export async function mutateImapMessages(
  account: Account,
  secrets: SecretStore,
  opts: {
    uids: number[]
    messageIdHeaders?: string[]
    senders?: string[]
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

// Opens one connection to the message's own folder (UIDs are numbered per folder) and runs `use` there. When
// several folders have that name, only a message that can be recognised (`known`) is looked for in each.
async function inImapMessageFolder<T>(
  account: Account,
  secrets: SecretStore,
  at: { folderRole: Folder['role']; folderName?: string; known?: KnownMessage },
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
    const paths = mailboxPathsFor(await client.list(), at.folderRole, at.folderName)
    if (paths.length > 1 && !at.known?.messageId) return null
    for (const path of paths) {
      const lock = await client.getMailboxLock(path)
      try {
        const result = await use(client)
        if (result !== null) return result
      } finally {
        lock.release()
      }
    }
    return null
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
      maxBytes: maxBytes + 1,
      chunkSize: IMAP_DOWNLOAD_CHUNK_BYTES
    })
    if (!content) return null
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
    folderRole?: Folder['role']
    folderName?: string
    filename: string
    maxBytes?: number
    // Where the message is stored; the file is then taken only from that message
    db?: GlassmailDB
  }
): Promise<Buffer | null> {
  if (!Number.isFinite(opts.uid) || opts.uid <= 0) return null
  const stored = (opts.db?.db
    .prepare(
      `SELECT m.message_id_header, m.from_json, m.is_draft, m.folder_role, m.folder_name FROM messages m
       WHERE m.account_id = ? AND m.remote_id = ? AND EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id AND a.filename = ?)`
    )
    .all(account.id, String(opts.uid), opts.filename) ?? []) as {
    message_id_header: string | null
    from_json: string
    is_draft: number
    folder_role: Folder['role']
    folder_name: string | null
  }[]
  const rows = stored.filter(
    (r) =>
      (!opts.folderRole || r.folder_role === opts.folderRole) &&
      (!opts.folderName || (r.folder_name || '').toLowerCase() === opts.folderName.toLowerCase())
  )
  const knownBy = (row: (typeof rows)[number]): KnownMessage => ({
    messageId: row.message_id_header || undefined,
    sender: (JSON.parse(row.from_json || '{}') as { email?: string }).email,
    draft: Boolean(row.is_draft)
  })
  // Two folders of one name can hold a message with the same number and the same file name. A message moved in
  // the app is stored twice after the next sync, which is no reason to doubt which one is meant
  if (new Set(rows.map((r) => JSON.stringify(knownBy(r)))).size > 1) return null
  const [row] = rows
  const known = row && knownBy(row)
  const at = {
    folderRole: row?.folder_role ?? opts.folderRole ?? ('inbox' as const),
    folderName: row ? row.folder_name || undefined : opts.folderName,
    known
  }
  // Only an attachment with the listed name is returned; anything else is a different file.
  return inImapMessageFolder(account, secrets, at, async (client) => {
    if (known && !(await isKnownMessage(client, opts.uid, known))) return null
    return fetchImapAttachmentWithClient(client, {
      uid: opts.uid,
      filename: opts.filename,
      maxBytes: opts.maxBytes
    })
  })
}

interface InlineImageCandidate {
  cid: string
  part: string
  reportedSize: number
}

async function downloadSingleInlineImagePart(
  client: ImapFlow,
  uid: number,
  part: string,
  maxBytes: number
): Promise<Buffer | null> {
  const res = await client.download(String(uid), part, {
    uid: true,
    maxBytes: maxBytes + 1,
    chunkSize: IMAP_DOWNLOAD_CHUNK_BYTES
  })
  if (!res?.content) return null
  const chunks: Buffer[] = []
  let totalBytes = 0
  for await (const chunk of res.content) {
    const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    totalBytes += bufChunk.length
    if (totalBytes > maxBytes) return null
    chunks.push(bufChunk)
  }
  const buf = Buffer.concat(chunks)
  return buf.length > 0 && buf.length <= maxBytes ? buf : null
}

// Downloads only the image parts whose Content-ID is asked for (ids lowercased, without <>) over the already-open
// mailbox connection. Returns null when the message at `uid` does not match `known` so callers with duplicate folder
// names can try the next folder. Eligible parts are fetched in size-capped `downloadMany` batches, falling back to
// chunked `client.download` when `downloadMany` is unavailable, fails, or omits a part.
export async function fetchImapInlineImagesWithClient(
  client: ImapFlow,
  opts: {
    uid: number
    contentIds: Set<string>
    maxBytes: number
    known: KnownMessage
    maxBatchBytes?: number
  }
): Promise<Map<string, Buffer> | null> {
  const found = new Map<string, Buffer>()
  if (!Number.isFinite(opts.uid) || opts.uid <= 0 || opts.contentIds.size === 0) return found
  if (!Number.isFinite(opts.maxBytes) || opts.maxBytes <= 0) return found
  if (!(await isKnownMessage(client, opts.uid, opts.known))) return null

  const fetched = await client.fetchOne(String(opts.uid), { bodyStructure: true }, { uid: true })
  const nodes: MessageStructureObject[] = fetched && fetched.bodyStructure ? [fetched.bodyStructure] : []
  const encodedPerImageCap = opts.maxBytes * 1.4
  const maxBatchBytes = Math.max(1, opts.maxBatchBytes ?? IMAP_INLINE_BATCH_MAX_BYTES)
  const candidates: InlineImageCandidate[] = []
  const seenCids = new Set<string>()
  const seenParts = new Set<string>()

  while (nodes.length > 0) {
    const node = nodes.shift()!
    nodes.push(...(node.childNodes || []))
    const cid = (node.id || '').trim().replace(/^<|>$/g, '').toLowerCase()
    // The listed size is the encoded part; base64 makes it about a third larger than the image
    if (!node.part || !/^image\//i.test(node.type) || !opts.contentIds.has(cid) || seenCids.has(cid)) continue
    const reportedSize = Number(node.size || 0)
    if (reportedSize > encodedPerImageCap) continue
    if (seenParts.has(node.part)) continue
    seenCids.add(cid)
    seenParts.add(node.part)
    candidates.push({ cid, part: node.part, reportedSize })
  }

  if (candidates.length === 0) return found

  const fallbackParts: InlineImageCandidate[] = []
  const canDownloadMany = typeof client.downloadMany === 'function'

  if (!canDownloadMany) {
    fallbackParts.push(...candidates)
  } else {
    const batches: InlineImageCandidate[][] = []
    let currentBatch: InlineImageCandidate[] = []
    let currentBatchBytes = 0

    for (const candidate of candidates) {
      // Parts with a missing or zero BODYSTRUCTURE size (or larger than one batch cap) use the streaming
      // single-part download path so maxBytes is enforced on the wire rather than buffering whole parts first.
      if (!Number.isFinite(candidate.reportedSize) || candidate.reportedSize <= 0 || candidate.reportedSize > maxBatchBytes) {
        fallbackParts.push(candidate)
        continue
      }
      if (currentBatch.length > 0 && currentBatchBytes + candidate.reportedSize > maxBatchBytes) {
        batches.push(currentBatch)
        currentBatch = []
        currentBatchBytes = 0
      }
      currentBatch.push(candidate)
      currentBatchBytes += candidate.reportedSize
    }
    if (currentBatch.length > 0) batches.push(currentBatch)

    for (const batch of batches) {
      if ((client as { usable?: boolean }).usable === false) break
      try {
        const res = await client.downloadMany(
          String(opts.uid),
          batch.map((c) => c.part),
          { uid: true }
        )
        const getPartEntry = (key: string) =>
          res && Object.prototype.hasOwnProperty.call(res, key) ? res[key] : undefined
        for (const candidate of batch) {
          const entry = getPartEntry(candidate.part) ?? getPartEntry(candidate.part.toLowerCase())
          if (entry?.content) {
            const buf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content)
            if (buf.length > 0) {
              if (buf.length <= opts.maxBytes) found.set(candidate.cid, buf)
              continue
            }
          }
          fallbackParts.push(candidate)
        }
      } catch {
        fallbackParts.push(...batch)
      }
    }
  }

  for (const candidate of fallbackParts) {
    if ((client as { usable?: boolean }).usable === false) break
    try {
      const buf = await downloadSingleInlineImagePart(client, opts.uid, candidate.part, opts.maxBytes)
      if (buf) found.set(candidate.cid, buf)
    } catch {
      // Non-fatal: leave this image unresolved so other resolved inline images still display
    }
  }

  return found
}

// Downloads only the image parts whose Content-ID is asked for (ids lowercased, without <>) on one connection.
// A part larger than maxBytes is never downloaded, and the rest of the message is never fetched.
export async function fetchImapInlineImages(
  account: Account,
  secrets: SecretStore,
  opts: {
    uid: number
    folderRole: Folder['role']
    folderName?: string
    contentIds: Set<string>
    maxBytes: number
    known: KnownMessage
    maxBatchBytes?: number
  }
): Promise<Map<string, Buffer>> {
  if (!Number.isFinite(opts.uid) || opts.uid <= 0 || opts.contentIds.size === 0) return new Map()
  const result = await inImapMessageFolder(account, secrets, opts, async (client) => {
    return fetchImapInlineImagesWithClient(client, {
      uid: opts.uid,
      contentIds: opts.contentIds,
      maxBytes: opts.maxBytes,
      known: opts.known,
      maxBatchBytes: opts.maxBatchBytes
    })
  })
  return result ?? new Map()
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

    // Deleting a mailbox deletes the mail in it for good. So when the mail is to be kept, all of it
    // is moved out and every mailbox is seen to be empty before the first one is deleted; anything
    // that goes wrong before then stops here with the mail still on the server.
    const role = opts?.moveMessagesToRole
    const assertEmpty = async (mailbox: string): Promise<void> => {
      const left = await client.status(mailbox, { messages: true })
      if (!left || left.messages !== 0) throw new Error(`"${mailbox}" still has mail in it, so it was not deleted.`)
    }
    if (role) {
      const doomed = new Set(targets.map((t) => t.path.toLowerCase()))
      const destPath =
        mailboxPathsFor(mailboxes.filter((mb) => !doomed.has(mb.path.toLowerCase())), role)[0] ?? (role === 'archive' ? 'INBOX' : null)
      if (!destPath) throw new Error('This account has no Trash folder to move the mail to, so nothing was deleted.')

      for (const target of targets.filter((t) => t.selectable)) {
        const lock = await client.getMailboxLock(target.path)
        try {
          const uids = (await client.search({ all: true }, { uid: true })) || []
          // Servers limit the length of one command
          for (let i = 0; i < uids.length; i += 500) {
            await moveImapMessages(client, uids.slice(i, i + 500).join(','), destPath)
          }
        } finally {
          lock.release()
        }
        await assertEmpty(target.path)
      }
    }

    const deletedPaths: string[] = []
    for (const target of targets) {
      // Again, since mail can have arrived in it while the others were moved
      if (role && target.selectable) await assertEmpty(target.path)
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
    folderRole: Folder['role']
    folderName?: string
    known: KnownMessage
  }
): Promise<{ raw: Buffer; isRead: boolean; isStarred: boolean; internalDate?: Date } | null> {
  return inImapMessageFolder(account, secrets, opts, async (client) => {
    const isAt = Number.isFinite(opts.uid) && opts.uid > 0 && (await isKnownMessage(client, opts.uid, opts.known))
    const resolvedUid = isAt ? opts.uid : await findKnownMessage(client, opts.known)
    if (!resolvedUid) return null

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
    const [destPath] = mailboxPathsFor(await client.list(), opts.targetRole, opts.targetFolderName)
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
  const resolvedAttachments = await resolveImapOutgoingAttachments(account, payload.attachments, { client, db: opts?.db })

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

  const [draftsPath] = mailboxPathsFor(await client.list(), 'drafts')
  if (!draftsPath) {
    return { ok: false, error: `Drafts folder was not found on ${account.email}.` }
  }

  // Append the updated draft first so a transient failure never deletes the prior remote copy
  const appendRes = await client.append(draftsPath, rawMime, ['\\Draft', '\\Seen'])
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

  const previousUid = opts?.previousUid ?? 0

  if (previousUid > 0 && previousUid !== newUid) {
    try {
      const lock = await client.getMailboxLock(draftsPath)
      try {
        const currentUidValidity =
          client.mailbox && client.mailbox.uidValidity ? Number(client.mailbox.uidValidity) : 0
        if (!uidValidity && currentUidValidity > 0) uidValidity = currentUidValidity
        const expectedUidValidity =
          opts?.previousUidValidity ??
          (opts?.db ? getImapFolderSyncState(opts.db, account.id, draftsPath)?.uidValidity : undefined)
        const uidValidityMismatch = Boolean(
          expectedUidValidity &&
            expectedUidValidity > 0 &&
            currentUidValidity > 0 &&
            expectedUidValidity !== currentUidValidity
        )
        // Only a draft is replaced: received mail can have been moved into this folder
        if (!uidValidityMismatch && (await fetchByUid(client, previousUid, { uid: true, flags: true }))?.flags?.has('\\Draft')) {
          await client.messageDelete(String(previousUid), { uid: true })
        }
      } finally {
        lock.release()
      }
    } catch {
      // Non-fatal: new draft is already safely appended; old copy may have already been removed
    }
  }

  return { ok: true, uid: newUid, path: draftsPath, uidValidity }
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
