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

  let synced = 0
  const privacy = db.getSettings().privacy

  await client.connect()
  try {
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

    // Sync each standard folder sequentially over the single IMAP connection
    for (const target of foldersToSync) {
      try {
        const lock = await client.getMailboxLock(target.path)
        try {
          const total = client.mailbox ? Number(client.mailbox.exists || 0) : 0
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

          if (total > 0) {
            const startSeq = Math.max(1, total - target.limit + 1)
            const missingUids: number[] = []
            const folderKey =
              target.role === 'custom'
                ? `custom-${Buffer.from(target.path.toLowerCase()).toString('base64url').slice(0, 24)}`
                : target.role
            const makeMsgId = (uid: number) =>
              target.role === 'inbox' ? `${account.id}|imap-${uid}` : `${account.id}|imap-${folderKey}-${uid}`

            // Fast pass: fetch only UID + flags so already-cached messages never re-download MIME bodies or rebuild FTS5
            for await (const meta of client.fetch(`${startSeq}:${total}`, {
              uid: true,
              flags: true
            })) {
              const msgId = makeMsgId(meta.uid)
              if (cachedMessageIds.has(msgId)) {
                const f = meta.flags || new Set<string>()
                db.updateLocalMessageFlagsById(
                  msgId,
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

                // Keep inbox msgId backwards-compatible; namespace non-inbox UIDs (including per-custom-folder) so UIDs never collide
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

          // Reconcile local folder against live server UIDs so emails deleted or moved in Outlook/webmail disappear here too
          try {
            const liveUids = total > 0 ? await client.search({ all: true }, { uid: true }) : []
            if (Array.isArray(liveUids) && target.role !== 'custom') {
              db.reconcileFolderMessages(
                account.id,
                target.role,
                liveUids.map((u) => String(u))
              )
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
  } finally {
    await closeImapClient(client)
  }

  return { synced }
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
  const mailOpts = {
    from: { name: account.name, address: account.email },
    to: payload.to.join(', '),
    cc: payload.cc?.length ? payload.cc.join(', ') : undefined,
    bcc: payload.bcc?.length ? payload.bcc.join(', ') : undefined,
    subject: payload.subject,
    text: text || undefined,
    html: html || undefined,
    inReplyTo: payload.replyToMessageId,
    references: payload.replyToMessageId,
    // Attachment bytes are read here, from paths the main process already approved, so
    // the mail library itself can run with file access switched off.
    attachments: await Promise.all(
      (payload.attachments || [])
        .filter((a) => Boolean(a.localPath))
        .map(async (a) => ({
          filename: a.filename,
          content: await readFile(a.localPath!),
          contentType: a.mimeType
        }))
    )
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
      // Verify UIDs exist in sourcePath; a UID renumbered by an earlier move is looked up again by its
      // Message-ID. The sender writes that header, so the lookup only stands in for a missing UID, takes a
      // match only when it is the single message in this folder with that id, and never expunges.
      const knownUids = opts.uids.filter((uid) => uid > 0)
      let verifiedUids: number[] = []
      if (knownUids.length > 0) {
        try {
          const found = await client.search({ uid: knownUids.join(',') }, { uid: true })
          if (Array.isArray(found)) verifiedUids = found
        } catch {
          verifiedUids = knownUids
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
  } finally {
    await closeImapClient(client)
  }
  return uidMap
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

export async function fetchImapAttachment(
  account: Account,
  secrets: SecretStore,
  opts: {
    uid: number
    folderRole: Folder['role']
    folderName?: string
    filename: string
  }
): Promise<Buffer | null> {
  if (!Number.isFinite(opts.uid) || opts.uid <= 0) return null
  // Only an attachment with the listed name is returned; anything else is a different file.
  return inImapMessageFolder(account, secrets, opts.folderRole, opts.folderName, async (client) => {
    const fetched = await client.fetchOne(String(opts.uid), { source: true }, { uid: true })
    if (!fetched || !fetched.source) return null
    const targetLower = (opts.filename || '').toLowerCase()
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
    return hit && hit.content.length > 0 ? hit.content : null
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
