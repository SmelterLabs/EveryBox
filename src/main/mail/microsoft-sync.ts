import { readFileSync } from 'fs'
import type { GlassmailDB, StoredMail } from '../db/database'
import type { Account, Attachment, EmailAddress, Folder, Message, RemoteMutationAction, SendEmailPayload } from '../../shared/types'
import { cleanSnippet } from '../../shared/html-entities'
import { htmlToText } from '../../shared/html-text'
import { headerLines, judgeSender } from '../../../packages/shared/src/sender-verification'
import {
  classifyCategory,
  detectScamWarning,
  extractSignInCode,
  parseIcsInvite,
  parseListUnsubscribe,
  stripTrackingPixels
} from './classifier'
import { parseAddressList } from './gmail-sync'
import { graphPages, isGraphNotFound, GraphError, type GraphClient } from './microsoft-graph'
import { MaybeSentError, prepareOutgoingBodies } from './rfc822-builder'

// Microsoft writes its check of a sender without naming the server
const MICROSOFT_AUTH_SERVER = ''
const FOLDERS_REFRESH_MS = 15 * 60_000
// The change feed is read from its start this often, which finds anything it did not mention
const START_OVER_MS = 60 * 60_000
const MAX_FOLDERS = 1000
const MAX_TEXT_CHARS = 2_000_000
const MAX_SMALL_ATTACHMENT_BYTES = 3 * 1024 * 1024 - 1
// Microsoft takes the pieces of a large file in multiples of 320 KiB
const UPLOAD_PIECE_BYTES = 10 * 320 * 1024

type Role = Folder['role']

const WELL_KNOWN: Partial<Record<Role, string>> = {
  inbox: 'inbox',
  sent: 'sentitems',
  drafts: 'drafts',
  junk: 'junkemail',
  trash: 'deleteditems',
  archive: 'archive'
}
const NOT_SHOWN = ['outbox', 'conversationhistory', 'syncissues']
const ROLE_NAMES: Partial<Record<Role, string>> = {
  inbox: 'Inbox',
  sent: 'Sent',
  drafts: 'Drafts',
  junk: 'Junk',
  trash: 'Trash',
  archive: 'Archive'
}

const LIGHT = 'id,isRead,isDraft,flag,parentFolderId,receivedDateTime'
const FULL = `${LIGHT},conversationId,internetMessageId,subject,bodyPreview,body,from,toRecipients,ccRecipients,bccRecipients,hasAttachments,internetMessageHeaders`

interface GraphRecipient {
  emailAddress?: { name?: string; address?: string }
}

interface GraphMessage {
  id: string
  '@odata.type'?: string
  '@removed'?: unknown
  isRead?: boolean
  isDraft?: boolean
  flag?: { flagStatus?: string }
  parentFolderId?: string
  receivedDateTime?: string
  conversationId?: string
  internetMessageId?: string
  subject?: string
  bodyPreview?: string
  body?: { contentType?: string; content?: string }
  from?: GraphRecipient
  toRecipients?: GraphRecipient[]
  ccRecipients?: GraphRecipient[]
  bccRecipients?: GraphRecipient[]
  hasAttachments?: boolean
  internetMessageHeaders?: { name?: string; value?: string }[]
}

interface GraphAttachment {
  id: string
  '@odata.type'?: string
  name?: string
  contentType?: string
  size?: number
  isInline?: boolean
  contentId?: string
}

interface GraphFolder {
  id: string
  '@odata.type'?: string
  displayName: string
  childFolderCount?: number
  unreadItemCount?: number
  totalItemCount?: number
}

const messagePath = (id: string): string => `/me/messages/${encodeURIComponent(id)}`
const folderPath = (id: string): string => `/me/mailFolders/${encodeURIComponent(id)}`
const isLocalOnly = (remoteId: string): boolean => !remoteId || remoteId.startsWith('local-draft-')

// ---- Folders ----

const foldersReadAt = new Map<string, number>()

export function resetMicrosoftSyncRuntimeCache(): void {
  foldersReadAt.clear()
}

async function refreshFolders(account: Account, graph: GraphClient, db: GlassmailDB): Promise<void> {
  const idOf = async (name: string): Promise<string | undefined> => {
    try {
      return (await graph.json<GraphFolder>(`/me/mailFolders/${name}?$select=id`)).id
    } catch (err) {
      // Not every mailbox has every one of them (an Archive is made on first use)
      if (isGraphNotFound(err)) return undefined
      throw err
    }
  }
  const roles = new Map<string, Role>()
  await Promise.all(
    Object.entries(WELL_KNOWN).map(async ([role, name]) => {
      const id = await idOf(name)
      if (id) roles.set(id, role as Role)
    })
  )
  const hidden = new Set(await Promise.all(NOT_SHOWN.map(idOf)))

  const live: string[] = []
  const read = async (path: string, parent: string | null): Promise<void> => {
    const { items } = await graphPages<GraphFolder>(
      graph,
      `${path}?$top=100&$select=id,displayName,childFolderCount,unreadItemCount,totalItemCount`,
      MAX_FOLDERS
    )
    for (const f of items) {
      if (hidden.has(f.id) || live.length >= MAX_FOLDERS || f['@odata.type'] === '#microsoft.graph.mailSearchFolder') continue
      // A mailbox with no Archive of its own can hold the one EveryBox made
      const isOwnArchive = !parent && f.displayName === 'Archive' && ![...roles.values()].includes('archive')
      const role = roles.get(f.id) ?? (isOwnArchive ? 'archive' : 'custom')
      // "/" separates folders here, and a person can write it in a folder's name
      const leaf = ROLE_NAMES[role] ?? f.displayName.replace(/\//g, '∕')
      const name = parent ? `${parent}/${leaf}` : leaf
      live.push(f.id)
      db.upsertFolder({
        id: `${account.id}|${f.id}`,
        accountId: account.id,
        remoteId: f.id,
        name,
        path: name,
        parentPath: parent,
        delimiter: '/',
        role,
        unreadCount: f.unreadItemCount || 0,
        totalCount: f.totalItemCount || 0,
        isSelectable: true
      })
      if (f.childFolderCount) await read(`${folderPath(f.id)}/childFolders`, name)
    }
  }
  await read('/me/mailFolders', null)
  db.pruneMissingFolders(account.id, live)
  foldersReadAt.set(account.id, Date.now())
}

/** Creates a folder and answers with its id at Microsoft. */
export async function createMicrosoftFolder(graph: GraphClient, name: string, parentId?: string): Promise<string> {
  const path = parentId ? `${folderPath(parentId)}/childFolders` : '/me/mailFolders'
  return (await graph.json<GraphFolder>(path, { method: 'POST', body: { displayName: name } })).id
}

export async function renameMicrosoftFolder(graph: GraphClient, folderId: string, name: string): Promise<void> {
  await graph.json(folderPath(folderId), { method: 'PATCH', body: { displayName: name } })
}

export async function moveMicrosoftFolder(graph: GraphClient, folderId: string, parentId?: string): Promise<void> {
  await graph.json(`${folderPath(folderId)}/move`, { method: 'POST', body: { destinationId: parentId ?? 'msgfolderroot' } })
}

/**
 * Deletes a folder and the ones inside it. Their mail is moved out first, and each folder is seen to be empty
 * before anything is deleted; whatever goes wrong before that stops here with the mail still on the server.
 */
export async function deleteMicrosoftFolder(
  account: Account,
  graph: GraphClient,
  db: GlassmailDB,
  folderId: string,
  moveMailTo: 'archive' | 'inbox' | 'trash'
): Promise<void> {
  const doomed: string[] = []
  const collect = async (id: string): Promise<void> => {
    const { items, complete } = await graphPages<GraphFolder>(graph, `${folderPath(id)}/childFolders?$top=100&$select=id`, MAX_FOLDERS)
    if (!complete) throw new Error('This folder holds too many folders to delete at once.')
    for (const child of items) await collect(child.id)
    doomed.push(id)
  }
  await collect(folderId)
  const destination = await folderIdFor(account, graph, db, moveMailTo)
  if (doomed.includes(destination)) throw new Error('The mail cannot be moved into a folder that is being deleted.')

  for (const id of doomed) {
    // Moved mail leaves the list, so the first page is always the next one
    for (;;) {
      const { value = [] } = await graph.json<{ value?: GraphMessage[] }>(`${folderPath(id)}/messages?$top=100&$select=id`)
      if (value.length === 0) break
      const moved = await Promise.all(
        value.map((m) =>
          graph.json(`${messagePath(m.id)}/move`, { method: 'POST', body: { destinationId: destination } }).then(
            () => true,
            (err) => {
              if (!isGraphNotFound(err)) throw err
              return false
            }
          )
        )
      )
      // One message can be gone; when none could be moved, the folder they should go to is
      if (!moved.includes(true)) throw new Error('The mail in this folder could not be moved, so the folder was not deleted.')
    }
  }
  for (const id of doomed) {
    const { totalItemCount } = await graph.json<GraphFolder>(`${folderPath(id)}?$select=totalItemCount`)
    if (totalItemCount !== 0) throw new Error('The folder still has mail in it, so it was not deleted.')
  }
  await graph.json(folderPath(folderId), { method: 'DELETE' })
}

async function folderIdFor(
  account: Account,
  graph: GraphClient,
  db: GlassmailDB,
  role: Role,
  name?: string
): Promise<string> {
  const stored =
    role === 'custom'
      ? db.getFolderByName(account.id, name || '')
      : db.listFolders([account.id]).find((f) => f.role === role)
  if (stored) return stored.remoteId
  if (role !== 'archive') throw new Error(`Folder "${name || ROLE_NAMES[role]}" not found.`)
  const id = await createMicrosoftFolder(graph, 'Archive')
  await refreshFolders(account, graph, db)
  return id
}

// ---- Reading mail ----

const mapAddresses = (list?: GraphRecipient[]): EmailAddress[] =>
  (list || []).flatMap(({ emailAddress }) => {
    const email = (emailAddress?.address || '').trim()
    return email ? [{ name: (emailAddress?.name || '').trim() || email.split('@')[0], email }] : []
  })

async function readCalendarFile(graph: GraphClient, msg: GraphMessage, attachments: GraphAttachment[]): Promise<string | undefined> {
  // Exchange takes the calendar file out of a meeting request; the message as it was sent still has it
  if (msg['@odata.type']?.includes('eventMessage')) {
    const { simpleParser } = await import('mailparser')
    const parsed = await simpleParser(await graph.bytes(`${messagePath(msg.id)}/$value`))
    return parsed.attachments.find((a) => a.contentType === 'text/calendar')?.content.toString('utf8')
  }
  const file = attachments.find(
    (a) => (a.contentType?.startsWith('text/calendar') || /\.ics$/i.test(a.name || '')) && (a.size || 0) < 1024 * 1024
  )
  return file && (await graph.bytes(`${messagePath(msg.id)}/attachments/${encodeURIComponent(file.id)}/$value`)).toString('utf8')
}

/** Downloads one message; null when it is gone, or in a folder EveryBox does not show. */
async function readMessage(
  account: Account,
  graph: GraphClient,
  db: GlassmailDB,
  remoteId: string,
  folderOf: (id?: string) => Folder | undefined
): Promise<Message | null> {
  let m: GraphMessage
  try {
    m = await graph.json<GraphMessage>(`${messagePath(remoteId)}?$select=${FULL}`)
  } catch (err) {
    if (isGraphNotFound(err)) return null
    throw err
  }
  const folder = folderOf(m.parentFolderId)
  if (!folder) return null

  const isHtml = m.body?.contentType?.toLowerCase() === 'html'
  const html = isHtml ? m.body?.content || '' : ''
  const isMeeting = Boolean(m['@odata.type']?.includes('eventMessage'))
  const files =
    m.hasAttachments || /\bcid:/i.test(html)
      ? (
          await graphPages<GraphAttachment>(
            graph,
            `${messagePath(remoteId)}/attachments?$select=id,name,contentType,size,isInline,microsoft.graph.fileAttachment/contentId`,
            500
          )
        ).items.filter((a) => a['@odata.type'] !== '#microsoft.graph.referenceAttachment')
      : []
  const icsRaw = isMeeting || files.length > 0 ? await readCalendarFile(graph, m, files) : undefined

  const id = `${account.id}|${remoteId}`
  const attachments = files.map((a, i): Attachment => {
    const contentId = a.contentId?.trim().replace(/^<|>$/g, '') || undefined
    const isItem = a['@odata.type'] === '#microsoft.graph.itemAttachment'
    return {
      id: `${id}|${i}`,
      messageId: id,
      filename: `${a.name || `attachment-${i + 1}`}${isItem ? '.eml' : ''}`,
      mimeType: isItem ? 'message/rfc822' : a.contentType || 'application/octet-stream',
      size: a.size || 0,
      contentId,
      // Outlook marks some real files as inline; only one the text shows is part of it
      isInline: Boolean(a.isInline && contentId && html.includes(contentId)),
      remoteAttachmentId: a.id
    }
  })

  const header = (name: string): string =>
    m.internetMessageHeaders?.find((h) => h.name?.toLowerCase() === name)?.value || ''
  const from = mapAddresses(m.from ? [m.from] : [])[0] ?? {
    name: m.isDraft ? account.name : '',
    email: m.isDraft ? account.email : ''
  }
  const subject = m.subject || '(No subject)'
  const text = (isHtml ? htmlToText(html) : m.body?.content || '').slice(0, MAX_TEXT_CHARS)
  const stripped = db.getSettings().privacy.stripTrackingPixels ? stripTrackingPixels(html) : { html, trackersBlocked: 0 }
  const unsub = parseListUnsubscribe(header('list-unsubscribe'))
  const autoSubmitted = header('auto-submitted').toLowerCase()
  // Only the Sent folder makes a message the person's own: anyone can write the account's address into From
  const isSent = folder.role === 'sent' && !m.isDraft
  const sender = judgeSender(headerLines(m.internetMessageHeaders), from.email, MICROSOFT_AUTH_SERVER)
  const calendarInvite = icsRaw ? parseIcsInvite(icsRaw, account.email) : undefined
  if (calendarInvite && sender.refused) calendarInvite.senderRefused = true
  // Mail the server filed as junk joins no conversation, or it would carry filed mail into Junk with it
  const conversation = folder.role === 'junk' ? `junk-${remoteId}` : m.conversationId || remoteId

  return {
    id,
    accountId: account.id,
    threadId: `${account.id}|${conversation}`,
    remoteId,
    messageIdHeader: m.internetMessageId || undefined,
    from,
    to: mapAddresses(m.toRecipients),
    cc: mapAddresses(m.ccRecipients),
    bcc: mapAddresses(m.bccRecipients),
    subject,
    snippet: cleanSnippet(m.bodyPreview || text.slice(0, 140)).slice(0, 200),
    bodyText: text,
    bodyHtml:
      stripped.html ||
      `<pre style="white-space:pre-wrap;font-family:inherit;">${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</pre>`,
    date: Date.parse(m.receivedDateTime || '') || Date.now(),
    isRead: Boolean(m.isRead),
    isStarred: m.flag?.flagStatus === 'flagged',
    isDraft: Boolean(m.isDraft),
    isSent,
    folderRole: folder.role,
    folderName: folder.name,
    labels: [folder.name],
    category: classifyCategory({
      from,
      subject,
      hasListUnsubscribe: Boolean(unsub.url || unsub.mailto),
      isAutoSubmitted: Boolean(autoSubmitted && autoSubmitted !== 'no'),
      isSent
    }),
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
}

interface FolderChanges {
  changed: GraphMessage[]
  /** Not in the folder any more: moved or deleted, which only the message itself can tell */
  gone: string[]
  /** Every message of the folder was listed, not only what changed */
  startedOver: boolean
  /** Remembers how far the feed was read; called once everything in it is stored */
  save: () => void
}

/** What changed in a folder since it was last read, from Microsoft's change feed. */
async function readChanges(
  account: Account,
  graph: GraphClient,
  db: GlassmailDB,
  folder: Folder,
  newest: number,
  stored: () => StoredMail[]
): Promise<FolderChanges> {
  const key = `microsoft_delta:${account.id}:${folder.remoteId}`
  const saved = JSON.parse(db.getRawKv(key) || 'null') as { link: string; startedAt: number } | null

  const follow = async (start: string): Promise<{ items: GraphMessage[]; link: string }> => {
    const items: GraphMessage[] = []
    let url = start
    for (;;) {
      const page = await graph.json<{ value?: GraphMessage[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string }>(url, {
        prefer: ['odata.maxpagesize=500']
      })
      items.push(...(page.value || []))
      if (page['@odata.deltaLink']) return { items, link: page['@odata.deltaLink'] }
      if (!page['@odata.nextLink']) throw new Error('Microsoft broke off the list of changes.')
      url = page['@odata.nextLink']
    }
  }
  const save = (link: string, startedAt: number) => () => db.setRawKv(key, JSON.stringify({ link, startedAt }))

  if (saved && Date.now() - saved.startedAt < START_OVER_MS) {
    try {
      const { items, link } = await follow(saved.link)
      return {
        changed: items.filter((m) => !m['@removed']),
        gone: items.filter((m) => m['@removed']).map((m) => m.id),
        startedOver: false,
        save: save(link, saved.startedAt)
      }
    } catch (err) {
      // 410: the saved place has run out; servers also answer 400 or 404 to one they no longer know
      if (!(err instanceof GraphError) || ![400, 404, 410].includes(err.status)) throw err
    }
  }

  // From the start: the newest messages only, when there are more
  const startedAt = Date.now()
  const { value = [] } = await graph.json<{ value?: GraphMessage[] }>(
    `${folderPath(folder.remoteId)}/messages?$orderby=receivedDateTime desc&$top=1&$skip=${newest}&$select=receivedDateTime`
  )
  const since = value[0]?.receivedDateTime
  const { items, link } = await follow(
    `${folderPath(folder.remoteId)}/messages/delta?$select=${LIGHT}${since ? `&$filter=receivedDateTime ge ${since}` : ''}`
  )
  const listed = new Set(items.map((m) => m.id))
  const floor = since ? Date.parse(since) : 0
  return {
    changed: items.filter((m) => !m['@removed']),
    gone: stored()
      .filter(
        (m) =>
          m.folderRole === folder.role &&
          (folder.role !== 'custom' || m.folderName === folder.name) &&
          m.date >= floor &&
          !isLocalOnly(m.remoteId) &&
          !listed.has(m.remoteId)
      )
      .map((m) => m.remoteId),
    startedOver: true,
    save: save(link, startedAt)
  }
}

/**
 * Brings the stored mail of an account up to date: all its standard folders, or only `folder`. What changed in
 * all of them is read first, so a message that moved from one to another is moved here too, not downloaded again.
 */
export async function syncMicrosoftAccount(
  account: Account,
  graph: GraphClient,
  db: GlassmailDB,
  folder?: Folder
): Promise<{ synced: number }> {
  if (Date.now() - (foldersReadAt.get(account.id) || 0) >= FOLDERS_REFRESH_MS) await refreshFolders(account, graph, db)
  let folders = new Map(db.listFolders([account.id]).map((f) => [f.remoteId, f]))
  const wanted = folder ? [folder] : [...folders.values()].filter((f) => f.role !== 'custom')

  let storedRows: StoredMail[] | undefined
  const stored = (): StoredMail[] => (storedRows ??= db.listStoredMail(account.id))
  const feeds = await Promise.all(
    wanted.map((f) => readChanges(account, graph, db, f, f.role === 'inbox' ? 500 : 100, stored))
  )

  const changed = new Map<string, GraphMessage & { rewritten: boolean }>()
  for (const feed of feeds) {
    for (const m of feed.changed) changed.set(m.id, { ...m, rewritten: !feed.startedOver })
  }
  // An entry without its flags or folder is asked for, like one that left a folder
  const unclear = new Set(feeds.flatMap((feed) => feed.gone).filter((id) => !changed.has(id)))
  for (const [id, m] of changed) {
    if (m.isRead !== undefined && m.parentFolderId) continue
    changed.delete(id)
    unclear.add(id)
  }

  let synced = 0
  let heldBack = false
  if (changed.size > 0 || unclear.size > 0) {
    const local = new Map(stored().map((m) => [m.remoteId, m]))
    const removed: string[] = []
    await Promise.all(
      [...unclear].map(async (id) => {
        if (!local.has(id) && !feeds.some((feed) => feed.changed.some((m) => m.id === id))) return
        try {
          changed.set(id, { ...(await graph.json<GraphMessage>(`${messagePath(id)}?$select=${LIGHT}`)), rewritten: false })
        } catch (err) {
          if (!isGraphNotFound(err)) throw err
          removed.push(id)
        }
      })
    )
    if ([...changed.values()].some((m) => !folders.has(m.parentFolderId || ''))) {
      await refreshFolders(account, graph, db)
      folders = new Map(db.listFolders([account.id]).map((f) => [f.remoteId, f]))
    }

    const differs = (at: StoredMail, next: object): boolean => Object.entries(next).some(([k, v]) => at[k as keyof StoredMail] !== v)
    const updated = new Map<string, object>()
    const download: GraphMessage[] = []
    for (const m of changed.values()) {
      const at = folders.get(m.parentFolderId || '')
      const here = local.get(m.id)
      if (!at) {
        if (here) removed.push(m.id)
      } else if (!here || (here.isDraft && (m.rewritten || !m.isDraft))) {
        // New here, or a draft that was edited or sent elsewhere: its text is another one now
        download.push(m)
      } else {
        const next = {
          isRead: Boolean(m.isRead),
          isStarred: m.flag?.flagStatus === 'flagged',
          isDraft: Boolean(m.isDraft),
          folderRole: at.role,
          folderName: at.name
        }
        if (differs(here, next)) {
          db.updateLocalMessageLabelsByRemoteId(account.id, m.id, { ...next, labels: [at.name] })
          updated.set(m.id, next)
          synced += 1
        }
      }
    }
    // What was just changed here wins for a moment, and the feed tells of a change only once: then it is read again
    heldBack = updated.size > 0 && db.listStoredMail(account.id).some((m) => updated.has(m.remoteId) && differs(m, updated.get(m.remoteId)!))
    for (let i = 0; i < removed.length; i += 400) db.removeLocalMessagesByRemoteIds(account.id, removed.slice(i, i + 400))
    synced += removed.length

    // Newest first, so today's mail shows while an old mailbox is still being read
    download.sort((a, b) => (b.receivedDateTime || '').localeCompare(a.receivedDateTime || ''))
    for (let i = 0; i < download.length; i += 4) {
      await Promise.all(
        download.slice(i, i + 4).map(async ({ id }) => {
          const msg = await readMessage(account, graph, db, id, (at) => folders.get(at || ''))
          if (local.has(id)) db.removeLocalMessagesByRemoteIds(account.id, [id], local.get(id)!.folderRole)
          if (!msg) return
          db.upsertMessageAndThread(msg, msg.threadId.slice(account.id.length + 1))
          synced += 1
        })
      )
      // The window's own requests get their turn between batches
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }
  if (!heldBack) for (const feed of feeds) feed.save()
  return { synced }
}

// ---- Changing mail ----

export async function mutateMicrosoftMessages(
  account: Account,
  graph: GraphClient,
  db: GlassmailDB,
  opts: { remoteIds: string[]; action: RemoteMutationAction; targetRole?: Role; targetFolderName?: string }
): Promise<void> {
  const { action } = opts
  const flags: Partial<Record<RemoteMutationAction, object>> = {
    read: { isRead: true },
    unread: { isRead: false },
    star: { flag: { flagStatus: 'flagged' } },
    unstar: { flag: { flagStatus: 'notFlagged' } }
  }
  const role = action === 'archive' || action === 'trash' ? action : opts.targetRole
  const destinationId =
    action === 'delete' || flags[action] ? undefined : await folderIdFor(account, graph, db, role || 'inbox', opts.targetFolderName)

  await Promise.all(
    opts.remoteIds
      .filter((id) => !isLocalOnly(id))
      .map(async (id) => {
        try {
          if (flags[action]) await graph.json(messagePath(id), { method: 'PATCH', body: flags[action] })
          else if (action === 'delete') await deleteForGood(graph, id)
          else await graph.json(`${messagePath(id)}/move`, { method: 'POST', body: { destinationId } })
        } catch (err) {
          if (!isGraphNotFound(err)) throw err
          // The message is gone, which the next sync shows. When it is still there, the folder is what is missing.
          const exists = await graph.json(`${messagePath(id)}?$select=id`).then(
            () => true,
            () => false
          )
          if (exists) throw err
        }
      })
  )
}

// A deleted message goes to a folder nobody sees, where Microsoft refuses to delete it again
async function deleteForGood(graph: GraphClient, id: string): Promise<void> {
  await graph.json(messagePath(id), { method: 'DELETE' }).catch((err) => {
    if (!isGraphNotFound(err) && !(err instanceof GraphError && err.code === 'ErrorCannotDeleteObject')) throw err
  })
}

// ---- Drafts and sending ----

/**
 * Writes a message into Drafts, over `draftId` when that is given and still there. An answer is made by Outlook
 * from the message it answers, which keeps both in one conversation for everybody.
 */
export async function saveMicrosoftDraft(
  graph: GraphClient,
  payload: SendEmailPayload,
  draftId?: string
): Promise<{ id: string; conversationId: string }> {
  // Read first: a draft is never written with a file missing, and its own files are replaced below
  const files = await Promise.all(
    (payload.attachments || []).map(async (att) => {
      if (att.localPath) return { att, data: readFileSync(att.localPath) }
      if (!att.remoteMessageId || !att.remoteAttachmentId) {
        throw new Error(`Attachment "${att.filename}" is missing its file source and cannot be attached.`)
      }
      return { att, data: await fetchMicrosoftAttachment(graph, att.remoteMessageId, att.remoteAttachmentId) }
    })
  )
  const recipients = (list?: string[]): GraphRecipient[] =>
    parseAddressList((list || []).join(', ')).map(({ name, email }) => ({ emailAddress: { name, address: email } }))
  const message = {
    subject: payload.subject,
    body: { contentType: 'html', content: prepareOutgoingBodies(payload.bodyText, payload.bodyHtml).html },
    toRecipients: recipients(payload.to),
    ccRecipients: recipients(payload.cc),
    bccRecipients: recipients(payload.bcc)
  }

  const overwrite = (id: string): Promise<GraphMessage> => graph.json<GraphMessage>(messagePath(id), { method: 'PATCH', body: message })
  let draft: GraphMessage | undefined
  let hasFiles = true
  if (draftId) {
    draft = await overwrite(draftId).catch((err) => {
      if (isGraphNotFound(err)) return undefined
      throw err
    })
  }
  if (!draft && payload.replyToMessageId) {
    const { value = [] } = await graph.json<{ value?: GraphMessage[] }>(
      `/me/messages?$filter=${encodeURIComponent(`internetMessageId eq '${payload.replyToMessageId.replace(/'/g, "''")}'`)}&$select=id,isDraft&$top=5`
    )
    const answered = value.find((m) => !m.isDraft)
    if (answered) {
      const reply = await graph.json<GraphMessage>(`${messagePath(answered.id)}/createReply`, { method: 'POST', body: {} })
      draft = await overwrite(reply.id)
    }
  }
  if (!draft) {
    draft = await graph.json<GraphMessage>('/me/messages', { method: 'POST', body: message })
    hasFiles = false
  }

  const attachmentsPath = `${messagePath(draft.id)}/attachments`
  if (hasFiles) {
    const { items } = await graphPages<GraphAttachment>(graph, `${attachmentsPath}?$select=id`, 500)
    for (const old of items) await graph.json(`${attachmentsPath}/${encodeURIComponent(old.id)}`, { method: 'DELETE' })
  }
  for (const { att, data } of files) {
    const name = att.filename
    const contentType = att.mimeType || 'application/octet-stream'
    if (data.length <= MAX_SMALL_ATTACHMENT_BYTES) {
      await graph.json(attachmentsPath, {
        method: 'POST',
        body: { '@odata.type': '#microsoft.graph.fileAttachment', name, contentType, contentBytes: data.toString('base64') }
      })
      continue
    }
    const { uploadUrl } = await graph.json<{ uploadUrl: string }>(`${attachmentsPath}/createUploadSession`, {
      method: 'POST',
      body: { AttachmentItem: { attachmentType: 'file', name, contentType, size: data.length } }
    })
    for (let at = 0; at < data.length; at += UPLOAD_PIECE_BYTES) {
      const piece = data.subarray(at, at + UPLOAD_PIECE_BYTES)
      // The address itself is the permission, and is on another host: the sign-in is not sent along
      const res = await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Range': `bytes ${at}-${at + piece.length - 1}/${data.length}` },
        body: new Uint8Array(piece),
        signal: AbortSignal.timeout(5 * 60_000)
      })
      if (!res.ok) throw new Error(`Microsoft did not take the attachment "${name}" (${res.status}).`)
    }
  }
  return { id: draft.id, conversationId: draft.conversationId || draft.id }
}

/** Removes a draft without leaving it in Deleted Items. */
export async function deleteMicrosoftDraft(graph: GraphClient, draftId: string): Promise<void> {
  await deleteForGood(graph, draftId)
}

/**
 * Sends a message. A saved draft is not what is sent, but a new one: the sent message keeps the id it had as a
 * draft, and EveryBox has just deleted the saved draft's.
 */
export async function sendMicrosoftMessage(graph: GraphClient, payload: SendEmailPayload): Promise<void> {
  const draft = await saveMicrosoftDraft(graph, payload)
  try {
    await graph.json(`${messagePath(draft.id)}/send`, { method: 'POST' })
  } catch (err) {
    const code = String((err as { cause?: { code?: unknown } }).cause?.code)
    // No answer, and not because Microsoft could not be reached at all
    if (!(err instanceof GraphError) && !/^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)$/.test(code)) {
      throw new MaybeSentError(err)
    }
    await deleteMicrosoftDraft(graph, draft.id).catch(() => undefined)
    throw err
  }
}

export function fetchMicrosoftAttachment(graph: GraphClient, remoteMessageId: string, remoteAttachmentId: string): Promise<Buffer> {
  return graph.bytes(`${messagePath(remoteMessageId)}/attachments/${encodeURIComponent(remoteAttachmentId)}/$value`)
}

/** The whole message as it travelled, for copying it to another account. */
export function fetchMicrosoftRawMessage(graph: GraphClient, remoteId: string): Promise<Buffer> {
  return graph.bytes(`${messagePath(remoteId)}/$value`)
}

/** Fills the address suggestions from the address book and the people the account has written to. */
export async function harvestMicrosoftContacts(account: Account, graph: GraphClient, db: GlassmailDB, maxSent: number): Promise<number> {
  const own = account.email.toLowerCase()
  const seen = new Set<string>()
  const add = (address: EmailAddress, date: number, from: string): void => {
    if (address.email.toLowerCase() === own) return
    db.upsertContact(address.email, address.name, 'sent', date, from, account.id)
    seen.add(address.email.toLowerCase())
  }
  const book = await graphPages<{ displayName?: string; emailAddresses?: { address?: string }[] }>(
    graph,
    '/me/contacts?$select=displayName,emailAddresses&$top=100',
    2000
  )
  for (const c of book.items) {
    for (const a of mapAddresses((c.emailAddresses || []).map(({ address }) => ({ emailAddress: { name: c.displayName, address } })))) {
      add(a, Date.now(), 'microsoft')
    }
  }
  const sent = await graphPages<GraphMessage>(
    graph,
    '/me/mailFolders/sentitems/messages?$select=toRecipients,ccRecipients,bccRecipients,receivedDateTime&$top=100',
    maxSent
  )
  for (const m of sent.items) {
    for (const a of mapAddresses([...(m.toRecipients || []), ...(m.ccRecipients || []), ...(m.bccRecipients || [])])) {
      add(a, Date.parse(m.receivedDateTime || '') || Date.now(), 'microsoft-sent')
    }
  }
  return seen.size
}
