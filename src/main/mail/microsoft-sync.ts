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
import {
  GRAPH_BATCH_MAX_REQUESTS,
  graphBatch,
  graphBatchError,
  graphPages,
  isGraphNotFound,
  GraphError,
  type GraphBatchRequest,
  type GraphClient
} from './microsoft-graph'
import { MaybeSentError, prepareOutgoingBodies } from './rfc822-builder'

// Microsoft writes its check of a sender without naming the server
const MICROSOFT_AUTH_SERVER = ''
const FOLDERS_REFRESH_MS = 15 * 60_000
// The change feed is read from its start this often, which finds anything it did not mention
const START_OVER_MS = 60 * 60_000
const MAX_FOLDERS = 1000
const MAX_TEXT_CHARS = 2_000_000
const MAX_SMALL_ATTACHMENT_BYTES = 3 * 1024 * 1024 - 1
// Keep each /$batch attachment upload envelope safely below Graph's 4 MB HTTP body limit
const MAX_BATCH_ATTACHMENT_PAYLOAD_BYTES = 3 * 1024 * 1024
// Microsoft takes the pieces of a large file in multiples of 320 KiB
const UPLOAD_PIECE_BYTES = 10 * 320 * 1024
// Keep at most 1 /$batch POST in flight per mailbox so 20-item batches do not multiply past Exchange's
// 4-concurrent-request mailbox limit and leave slots free for interactive user opens/sends.
const GRAPH_SYNC_BATCH_CONCURRENCY = 1
const DB_WRITE_YIELD_CHUNK = 8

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

const FOLDER_SELECT = 'id,displayName,childFolderCount,unreadItemCount,totalItemCount'
const ATTACHMENT_SELECT = 'id,name,contentType,size,isInline,microsoft.graph.fileAttachment/contentId'
const LIGHT = 'id,isRead,isDraft,flag,parentFolderId,receivedDateTime'
const FULL = `${LIGHT},conversationId,internetMessageId,subject,bodyPreview,body,from,toRecipients,ccRecipients,bccRecipients,hasAttachments,internetMessageHeaders`
const FULL_WITH_ATTACHMENTS = `$select=${FULL}&$expand=attachments($select=${ATTACHMENT_SELECT})`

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
  attachments?: GraphAttachment[]
  'attachments@odata.nextLink'?: string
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
let expandAttachmentsSupported = true

export function resetMicrosoftSyncRuntimeCache(): void {
  foldersReadAt.clear()
  expandAttachmentsSupported = true
}

async function refreshFolders(account: Account, graph: GraphClient, db: GlassmailDB): Promise<void> {
  // Batch all well-known roles, hidden folders, and the root folder page in 1 /$batch POST
  const wellKnownEntries = Object.entries(WELL_KNOWN) as [Role, string][]
  const initRequests: GraphBatchRequest[] = [
    ...wellKnownEntries.map(([role, name]) => ({
      id: `wk:${role}`,
      method: 'GET' as const,
      url: `/me/mailFolders/${name}?$select=id`
    })),
    ...NOT_SHOWN.map((name, i) => ({
      id: `hide:${i}`,
      method: 'GET' as const,
      url: `/me/mailFolders/${name}?$select=id`
    })),
    {
      id: 'root',
      method: 'GET' as const,
      url: `/me/mailFolders?$top=100&$select=${FOLDER_SELECT}`
    }
  ]

  const initRes = await graphBatch(graph, initRequests)
  const roles = new Map<string, Role>()
  for (const [role] of wellKnownEntries) {
    const resp = initRes.get(`wk:${role}`)
    if (!resp) throw new Error(`Microsoft Graph batch response was missing folder role "${role}".`)
    if (resp.status === 404 || resp.status === 410) continue
    if (resp.status < 200 || resp.status >= 300) throw graphBatchError(resp)
    const id = (resp.body as GraphFolder | undefined)?.id
    if (id) roles.set(id, role)
  }

  const hidden = new Set<string>()
  for (let i = 0; i < NOT_SHOWN.length; i++) {
    const resp = initRes.get(`hide:${i}`)
    if (!resp) throw new Error(`Microsoft Graph batch response was missing hidden folder "${NOT_SHOWN[i]}".`)
    if (resp.status === 404 || resp.status === 410) continue
    if (resp.status < 200 || resp.status >= 300) throw graphBatchError(resp)
    const id = (resp.body as GraphFolder | undefined)?.id
    if (id) hidden.add(id)
  }

  const rootResp = initRes.get('root')
  if (!rootResp) throw new Error('Microsoft Graph batch response was missing root mailFolders.')
  if (rootResp.status < 200 || rootResp.status >= 300) throw graphBatchError(rootResp)

  const hasWellKnownArchive = [...roles.values()].includes('archive')
  const live: string[] = []
  const upserts: Folder[] = []
  let nextWave: { url: string; parent: string | null }[] = []

  const processPage = (
    page: { value?: GraphFolder[]; '@odata.nextLink'?: string },
    parent: string | null
  ): void => {
    for (const f of page.value || []) {
      if (hidden.has(f.id) || live.length >= MAX_FOLDERS || f['@odata.type'] === '#microsoft.graph.mailSearchFolder') continue
      // A mailbox with no Archive of its own can hold the one EveryBox made
      const isOwnArchive = !parent && f.displayName === 'Archive' && !hasWellKnownArchive
      const role = roles.get(f.id) ?? (isOwnArchive ? 'archive' : 'custom')
      // "/" separates folders here, and a person can write it in a folder's name
      const leaf = ROLE_NAMES[role] ?? f.displayName.replace(/\//g, '∕')
      const name = parent ? `${parent}/${leaf}` : leaf
      live.push(f.id)
      upserts.push({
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
      if (f.childFolderCount && live.length < MAX_FOLDERS) {
        nextWave.push({
          url: `${folderPath(f.id)}/childFolders?$top=100&$select=${FOLDER_SELECT}`,
          parent: name
        })
      }
    }
    if (page['@odata.nextLink'] && live.length < MAX_FOLDERS) {
      nextWave.push({ url: page['@odata.nextLink'], parent })
    }
  }

  processPage(rootResp.body as { value?: GraphFolder[]; '@odata.nextLink'?: string }, null)

  // Level-by-level BFS: batch up to 20 /childFolders and @odata.nextLink GETs per /$batch POST
  while (nextWave.length > 0 && live.length < MAX_FOLDERS) {
    const wave = nextWave
    nextWave = []
    const batchRes = await graphBatch(
      graph,
      wave.map((task, idx) => ({ id: String(idx), method: 'GET', url: task.url })),
      { concurrency: GRAPH_SYNC_BATCH_CONCURRENCY }
    )
    for (let idx = 0; idx < wave.length && live.length < MAX_FOLDERS; idx++) {
      const resp = batchRes.get(String(idx))
      if (!resp) throw new Error('Microsoft Graph batch response was missing a childFolders page.')
      if (resp.status === 404 || resp.status === 410) continue
      if (resp.status < 200 || resp.status >= 300) throw graphBatchError(resp)
      processPage(resp.body as { value?: GraphFolder[]; '@odata.nextLink'?: string }, wave[idx].parent)
    }
  }

  db.runTransaction(() => {
    for (const f of upserts) db.upsertFolder(f)
    db.pruneMissingFolders(account.id, live)
  })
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
      const { value = [] } = await graph.json<{ value?: GraphMessage[] }>(`${folderPath(id)}/messages?$top=200&$select=id`)
      if (value.length === 0) break
      const moveRes = await graphBatch(
        graph,
        value.map((m, idx) => ({
          id: String(idx),
          method: 'POST',
          url: `${messagePath(m.id)}/move`,
          body: { destinationId: destination }
        })),
        { concurrency: GRAPH_SYNC_BATCH_CONCURRENCY, retry429OnNonSendPost: true }
      )
      let anyMoved = false
      for (let idx = 0; idx < value.length; idx++) {
        const resp = moveRes.get(String(idx))
        if (!resp) throw new Error('Microsoft Graph batch response was missing a move status.')
        if (resp.status >= 200 && resp.status < 300) {
          anyMoved = true
        } else if (resp.status === 404 || resp.status === 410) {
          // One message can be gone
        } else {
          throw graphBatchError(resp)
        }
      }
      // One message can be gone; when none could be moved, the folder they should go to is
      if (!anyMoved) throw new Error('The mail in this folder could not be moved, so the folder was not deleted.')
    }
  }
  if (doomed.length === 1) {
    const { totalItemCount } = await graph.json<GraphFolder>(`${folderPath(doomed[0])}?$select=totalItemCount`)
    if (totalItemCount !== 0) throw new Error('The folder still has mail in it, so it was not deleted.')
  } else {
    const countRes = await graphBatch(
      graph,
      doomed.map((id, idx) => ({ id: String(idx), method: 'GET', url: `${folderPath(id)}?$select=totalItemCount` })),
      { concurrency: GRAPH_SYNC_BATCH_CONCURRENCY }
    )
    for (let idx = 0; idx < doomed.length; idx++) {
      const resp = countRes.get(String(idx))
      if (!resp) throw new Error('Microsoft Graph batch response was missing a folder count.')
      if (resp.status < 200 || resp.status >= 300) throw graphBatchError(resp)
      const { totalItemCount } = resp.body as GraphFolder
      if (totalItemCount !== 0) throw new Error('The folder still has mail in it, so it was not deleted.')
    }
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

/** Builds a stored `Message` from a fetched `GraphMessage` and its already-resolved attachment list. */
async function materializeMessage(
  account: Account,
  graph: GraphClient,
  stripPixels: boolean,
  remoteId: string,
  m: GraphMessage,
  rawAttachments: GraphAttachment[],
  folder: Folder
): Promise<Message> {
  const isHtml = m.body?.contentType?.toLowerCase() === 'html'
  const html = isHtml ? m.body?.content || '' : ''
  const isMeeting = Boolean(m['@odata.type']?.includes('eventMessage'))
  const files = rawAttachments.filter((a) => a['@odata.type'] !== '#microsoft.graph.referenceAttachment')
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
  const stripped = stripPixels ? stripTrackingPixels(html) : { html, trackersBlocked: 0 }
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

/**
 * Downloads a wave of messages via `/$batch` with `$expand=attachments(...)`, automatically falling back to
 * `$select=${FULL}` + batched `/attachments` if Graph rejects the nested `$expand` cast with `400`, and
 * returning any per-item error alongside successfully fetched messages so callers can persist partial progress.
 */
async function downloadMessageWave(
  account: Account,
  graph: GraphClient,
  stripPixels: boolean,
  remoteIds: string[],
  folderOf: (id?: string) => Folder | undefined
): Promise<{ items: { remoteId: string; message: Message | null }[]; firstError?: unknown }> {
  if (remoteIds.length === 0) return { items: [] }
  const query = expandAttachmentsSupported ? FULL_WITH_ATTACHMENTS : `$select=${FULL}`
  let batchRes = await graphBatch(
    graph,
    remoteIds.map((id, idx) => ({
      id: String(idx),
      method: 'GET',
      url: `${messagePath(id)}?${query}`
    })),
    { concurrency: GRAPH_SYNC_BATCH_CONCURRENCY }
  )

  // If Graph rejected the nested `$expand=attachments($select=.../contentId)` cast with 400, remember and retry without $expand
  if (expandAttachmentsSupported) {
    const expandRejectedIndices: number[] = []
    for (let idx = 0; idx < remoteIds.length; idx++) {
      if (batchRes.get(String(idx))?.status === 400) expandRejectedIndices.push(idx)
    }
    if (expandRejectedIndices.length > 0) {
      expandAttachmentsSupported = false
      const fallbackRes = await graphBatch(
        graph,
        expandRejectedIndices.map((idx) => ({
          id: String(idx),
          method: 'GET',
          url: `${messagePath(remoteIds[idx])}?$select=${FULL}`
        })),
        { concurrency: GRAPH_SYNC_BATCH_CONCURRENCY }
      )
      const merged = new Map(batchRes)
      for (const [k, v] of fallbackRes) merged.set(k, v)
      batchRes = merged
    }
  }

  const fetched: { idx: number; remoteId: string; msg: GraphMessage | null; folder: Folder | undefined }[] = []
  const attMap = new Map<number, GraphAttachment[]>()
  let attQueue: { idx: number; url: string }[] = []
  let firstError: unknown

  for (let idx = 0; idx < remoteIds.length; idx++) {
    const remoteId = remoteIds[idx]
    const resp = batchRes.get(String(idx))
    if (!resp) {
      if (firstError === undefined) {
        firstError = new Error(`Microsoft Graph batch response was missing message ${remoteId}.`)
      }
      continue
    }
    if (resp.status === 404 || resp.status === 410) {
      fetched.push({ idx, remoteId, msg: null, folder: undefined })
      continue
    }
    if (resp.status < 200 || resp.status >= 300) {
      if (firstError === undefined) firstError = graphBatchError(resp)
      continue
    }

    const m = resp.body as GraphMessage
    const folder = folderOf(m.parentFolderId)
    if (!folder) {
      fetched.push({ idx, remoteId, msg: null, folder: undefined })
      continue
    }
    fetched.push({ idx, remoteId, msg: m, folder })

    const isHtml = m.body?.contentType?.toLowerCase() === 'html'
    const html = isHtml ? m.body?.content || '' : ''
    if (Array.isArray(m.attachments)) {
      attMap.set(idx, [...m.attachments])
      if (m['attachments@odata.nextLink']) {
        attQueue.push({ idx, url: m['attachments@odata.nextLink'] })
      }
    } else if (m.hasAttachments || /\bcid:/i.test(html)) {
      attMap.set(idx, [])
      attQueue.push({ idx, url: `${messagePath(remoteId)}/attachments?$select=${ATTACHMENT_SELECT}` })
    } else {
      attMap.set(idx, [])
    }
  }

  // Batched pagination fallback for any message whose attachments overflowed $expand (or were omitted)
  const failedAttachmentIndices = new Set<number>()
  while (attQueue.length > 0) {
    const pageBatch = attQueue
    attQueue = []
    const attRes = await graphBatch(
      graph,
      pageBatch.map((task, i) => ({ id: String(i), method: 'GET', url: task.url })),
      { concurrency: GRAPH_SYNC_BATCH_CONCURRENCY }
    )
    for (let i = 0; i < pageBatch.length; i++) {
      const { idx } = pageBatch[i]
      const resp = attRes.get(String(i))
      if (!resp) {
        failedAttachmentIndices.add(idx)
        if (firstError === undefined) firstError = new Error('Microsoft Graph batch response was missing an attachments page.')
        continue
      }
      if (resp.status === 404 || resp.status === 410) continue
      if (resp.status < 200 || resp.status >= 300) {
        failedAttachmentIndices.add(idx)
        if (firstError === undefined) firstError = graphBatchError(resp)
        continue
      }
      const page = resp.body as { value?: GraphAttachment[]; '@odata.nextLink'?: string }
      const list = attMap.get(idx) ?? []
      for (const a of page.value || []) {
        if (list.length >= 500) break
        list.push(a)
      }
      attMap.set(idx, list)
      if (page['@odata.nextLink'] && list.length < 500) {
        attQueue.push({ idx, url: page['@odata.nextLink'] })
      }
    }
  }

  const ready = fetched.filter(({ idx }) => !failedAttachmentIndices.has(idx))
  const items = await Promise.all(
    ready.map(async ({ idx, remoteId, msg, folder }) => {
      if (!msg || !folder) return { remoteId, message: null }
      const message = await materializeMessage(account, graph, stripPixels, remoteId, msg, attMap.get(idx) || [], folder)
      return { remoteId, message }
    })
  )
  return { items, firstError }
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
  newest: number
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
  const localIds = db.listFolderRemoteIdsSince(
    account.id,
    folder.role,
    folder.role === 'custom' ? folder.name : undefined,
    since || ''
  )
  return {
    changed: items.filter((m) => !m['@removed']),
    gone: localIds.filter((remoteId) => !isLocalOnly(remoteId) && !listed.has(remoteId)),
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

  const feeds = await Promise.all(
    wanted.map((f) => readChanges(account, graph, db, f, f.role === 'inbox' ? 500 : 100))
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
    const local = new Map(
      db.getStoredMailByRemoteIds(account.id, [...changed.keys(), ...unclear]).map((m) => [m.remoteId, m])
    )
    const removed: string[] = []
    const feedChangedIds = new Set(feeds.flatMap((feed) => feed.changed.map((m) => m.id)))
    const unclearToCheck = [...unclear].filter((id) => local.has(id) || feedChangedIds.has(id))
    if (unclearToCheck.length > 0) {
      const checkRes = await graphBatch(
        graph,
        unclearToCheck.map((id, idx) => ({
          id: String(idx),
          method: 'GET',
          url: `${messagePath(id)}?$select=${LIGHT}`
        })),
        { concurrency: GRAPH_SYNC_BATCH_CONCURRENCY }
      )
      for (let idx = 0; idx < unclearToCheck.length; idx++) {
        const remoteId = unclearToCheck[idx]
        const resp = checkRes.get(String(idx))
        if (!resp) throw new Error(`Microsoft Graph batch response was missing status for message ${remoteId}.`)
        if (resp.status === 404 || resp.status === 410) {
          removed.push(remoteId)
        } else if (resp.status >= 200 && resp.status < 300) {
          changed.set(remoteId, { ...(resp.body as GraphMessage), rewritten: false })
        } else {
          throw graphBatchError(resp)
        }
      }
    }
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
    heldBack =
      updated.size > 0 &&
      db
        .getStoredMailByRemoteIds(account.id, [...updated.keys()])
        .some((m) => updated.has(m.remoteId) && differs(m, updated.get(m.remoteId)!))
    for (let i = 0; i < removed.length; i += 400) db.removeLocalMessagesByRemoteIds(account.id, removed.slice(i, i + 400))
    synced += removed.length

    // Newest first, so today's mail shows while an old mailbox is still being read
    download.sort((a, b) => (b.receivedDateTime || '').localeCompare(a.receivedDateTime || ''))
    const stripPixels = db.getSettings().privacy.stripTrackingPixels
    const waveSize = GRAPH_BATCH_MAX_REQUESTS
    for (let i = 0; i < download.length; i += waveSize) {
      const waveIds = download.slice(i, i + waveSize).map((m) => m.id)
      const { items: hydrated, firstError } = await downloadMessageWave(
        account,
        graph,
        stripPixels,
        waveIds,
        (at) => folders.get(at || '')
      )
      for (let j = 0; j < hydrated.length; j += DB_WRITE_YIELD_CHUNK) {
        const slice = hydrated.slice(j, j + DB_WRITE_YIELD_CHUNK)
        for (const { remoteId: id, message: msg } of slice) {
          if (local.has(id)) db.removeLocalMessagesByRemoteIds(account.id, [id], local.get(id)!.folderRole)
          if (!msg) continue
          db.upsertMessageAndThread(msg, msg.threadId.slice(account.id.length + 1))
          synced += 1
        }
        // The window's own requests get their turn between DB write slices
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      // Persist partial progress from succeeded messages in the wave before surfacing any leftover error (deltaLink not advanced)
      if (firstError !== undefined) throw firstError
    }
  }
  if (!heldBack) for (const feed of feeds) feed.save()
  return { synced }
}

// ---- Changing mail ----

export interface MicrosoftMutationOutcome {
  ok: boolean
  error?: unknown
}

export async function mutateMicrosoftMessages(
  account: Account,
  graph: GraphClient,
  db: GlassmailDB,
  opts: {
    remoteIds: string[]
    action: RemoteMutationAction
    targetRole?: Role
    targetFolderName?: string
    /** What the person said about the messages, for Microsoft's filter to learn from */
    report?: 'junk' | 'notJunk'
    allowPartialFailure?: boolean
  }
): Promise<Map<string, MicrosoftMutationOutcome>> {
  const { action } = opts
  const flags: Partial<Record<RemoteMutationAction, object>> = {
    read: { isRead: true },
    unread: { isRead: false },
    star: { flag: { flagStatus: 'flagged' } },
    unstar: { flag: { flagStatus: 'notFlagged' } }
  }
  const ids = Array.from(new Set(opts.remoteIds.filter((id) => !isLocalOnly(id))))
  const outcomes = new Map<string, MicrosoftMutationOutcome>()
  if (ids.length === 0) return outcomes

  const role = action === 'archive' || action === 'trash' ? action : opts.targetRole
  const destinationId =
    action === 'delete' || flags[action] ? undefined : await folderIdFor(account, graph, db, role || 'inbox', opts.targetFolderName)

  if (opts.report) await reportToMicrosoft(graph, ids, opts.report)

  if (ids.length === 1) {
    const id = ids[0]
    try {
      if (flags[action]) await graph.json(messagePath(id), { method: 'PATCH', body: flags[action] })
      else if (action === 'delete') await deleteForGood(graph, id)
      else await graph.json(`${messagePath(id)}/move`, { method: 'POST', body: { destinationId } })
      outcomes.set(id, { ok: true })
    } catch (err) {
      if (!isGraphNotFound(err)) {
        outcomes.set(id, { ok: false, error: err })
      } else {
        // The message is gone, which the next sync shows. When it is still there, the folder is what is missing.
        const exists = await graph.json(`${messagePath(id)}?$select=id`).then(
          () => true,
          () => false
        )
        outcomes.set(id, exists ? { ok: false, error: err } : { ok: true })
      }
    }
  } else {
    const isMove = !flags[action] && action !== 'delete'
    const batchReqs: GraphBatchRequest[] = ids.map((id, idx) => {
      if (flags[action]) {
        return { id: String(idx), method: 'PATCH', url: messagePath(id), body: flags[action] }
      }
      if (action === 'delete') {
        return { id: String(idx), method: 'DELETE', url: messagePath(id) }
      }
      return { id: String(idx), method: 'POST', url: `${messagePath(id)}/move`, body: { destinationId } }
    })

    const batchRes = await graphBatch(graph, batchReqs, {
      concurrency: GRAPH_SYNC_BATCH_CONCURRENCY,
      retry429OnNonSendPost: isMove
    })
    const moveNotFoundChecks: { remoteId: string; error: GraphError }[] = []

    for (let idx = 0; idx < ids.length; idx++) {
      const id = ids[idx]
      const resp = batchRes.get(String(idx))
      if (!resp) {
        outcomes.set(id, { ok: false, error: new Error(`Microsoft Graph batch response was missing status for message ${id}.`) })
        continue
      }
      if (resp.status >= 200 && resp.status < 300) {
        outcomes.set(id, { ok: true })
        continue
      }
      const err = graphBatchError(resp)
      if (action === 'delete' && (isGraphNotFound(err) || err.code === 'ErrorCannotDeleteObject')) {
        outcomes.set(id, { ok: true })
        continue
      }
      if (isGraphNotFound(err)) {
        if (isMove) {
          moveNotFoundChecks.push({ remoteId: id, error: err })
        } else {
          outcomes.set(id, { ok: true })
        }
        continue
      }
      outcomes.set(id, { ok: false, error: err })
    }

    // For 404/410 on /move, verify via /$batch whether the message still exists (meaning the destination folder is missing)
    if (moveNotFoundChecks.length > 0) {
      const existsRes = await graphBatch(
        graph,
        moveNotFoundChecks.map((item, idx) => ({
          id: String(idx),
          method: 'GET',
          url: `${messagePath(item.remoteId)}?$select=id`
        })),
        { concurrency: GRAPH_SYNC_BATCH_CONCURRENCY }
      )
      for (let idx = 0; idx < moveNotFoundChecks.length; idx++) {
        const { remoteId, error } = moveNotFoundChecks[idx]
        const resp = existsRes.get(String(idx))
        const exists = Boolean(resp && resp.status >= 200 && resp.status < 300)
        outcomes.set(remoteId, exists ? { ok: false, error } : { ok: true })
      }
    }
  }

  if (!opts.allowPartialFailure) {
    for (const outcome of outcomes.values()) {
      if (!outcome.ok) throw outcome.error
    }
  }
  return outcomes
}

// The move below is what the person asked for; a service that takes no report does not hold it up
async function reportToMicrosoft(graph: GraphClient, ids: string[], report: 'junk' | 'notJunk'): Promise<void> {
  await graphBatch(
    graph,
    ids.map((id, idx) => ({
      id: String(idx),
      method: 'POST',
      url: `${messagePath(id)}/reportMessage`,
      body: { IsMessageMoveRequested: false, ReportAction: report }
    })),
    { concurrency: GRAPH_SYNC_BATCH_CONCURRENCY }
  ).catch((err) => console.warn('[EveryBox] Microsoft did not take the junk report:', err instanceof Error ? err.message : String(err)))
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
  // Validate and read local / external-remote attachments first so a draft is never written with a missing file.
  // Attachments referencing this same `draftId` are deferred so unchanged files stay on the draft without re-downloading.
  const preparedAttachments = await Promise.all(
    (payload.attachments || []).map(async (att) => {
      if (att.localPath) return { att, data: readFileSync(att.localPath) as Buffer | undefined }
      if (!att.remoteMessageId || !att.remoteAttachmentId) {
        throw new Error(`Attachment "${att.filename}" is missing its file source and cannot be attached.`)
      }
      if (draftId && att.remoteMessageId === draftId) {
        return { att, data: undefined as Buffer | undefined }
      }
      return {
        att,
        data: (await fetchMicrosoftAttachment(graph, att.remoteMessageId, att.remoteAttachmentId)) as Buffer | undefined
      }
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
  let createdNewDraft = false
  if (draftId) {
    draft = await overwrite(draftId).catch((err) => {
      if (isGraphNotFound(err)) return undefined
      throw err
    })
  }
  // If the saved draft vanished on the server, hydrate any deferred attachments BEFORE creating a replacement draft
  // so a missing attachment fails cleanly without leaving an empty orphan draft behind.
  if (!draft) {
    for (const item of preparedAttachments) {
      if (item.data === undefined) {
        item.data = await fetchMicrosoftAttachment(graph, item.att.remoteMessageId!, item.att.remoteAttachmentId!)
      }
    }
  }
  if (!draft && payload.replyToMessageId) {
    const { value = [] } = await graph.json<{ value?: GraphMessage[] }>(
      `/me/messages?$filter=${encodeURIComponent(`internetMessageId eq '${payload.replyToMessageId.replace(/'/g, "''")}'`)}&$select=id,isDraft&$top=5`
    )
    const answered = value.find((m) => !m.isDraft)
    if (answered) {
      const reply = await graph.json<GraphMessage>(`${messagePath(answered.id)}/createReply`, { method: 'POST', body: {} })
      draft = await overwrite(reply.id)
      createdNewDraft = true
    }
  }
  if (!draft) {
    draft = await graph.json<GraphMessage>('/me/messages', { method: 'POST', body: message })
    hasFiles = false
    createdNewDraft = true
  }

  try {
    const attachmentsPath = `${messagePath(draft.id)}/attachments`
    const keptExistingIds = new Set<string>()
    const toDelete: GraphAttachment[] = []

    if (hasFiles) {
      const { items } = await graphPages<GraphAttachment>(graph, `${attachmentsPath}?$select=id,name,contentType,size`, 500)
      const existingById = new Map(items.map((a) => [a.id, a]))
      for (const item of preparedAttachments) {
        if (
          item.data === undefined &&
          item.att.remoteMessageId === draft.id &&
          item.att.remoteAttachmentId &&
          existingById.has(item.att.remoteAttachmentId)
        ) {
          const existing = existingById.get(item.att.remoteAttachmentId)!
          if (!item.att.filename || !existing.name || existing.name === item.att.filename) {
            keptExistingIds.add(item.att.remoteAttachmentId)
          }
        }
      }
      for (const old of items) {
        if (!keptExistingIds.has(old.id)) toDelete.push(old)
      }
    }

    // Hydrate any deferred attachments that were not kept on the target draft
    const toUpload: { att: (typeof preparedAttachments)[number]['att']; data: Buffer }[] = []
    for (const item of preparedAttachments) {
      if (
        item.data === undefined &&
        item.att.remoteMessageId === draft.id &&
        item.att.remoteAttachmentId &&
        keptExistingIds.has(item.att.remoteAttachmentId)
      ) {
        continue
      }
      const data =
        item.data ??
        (await fetchMicrosoftAttachment(graph, item.att.remoteMessageId!, item.att.remoteAttachmentId!))
      toUpload.push({ att: item.att, data })
    }

    // Batch attachment deletes via /$batch, chained with dependsOn so writes to one draft never race
    if (toDelete.length > 0) {
      for (let start = 0; start < toDelete.length; start += GRAPH_BATCH_MAX_REQUESTS) {
        let remaining = toDelete.slice(start, start + GRAPH_BATCH_MAX_REQUESTS)
        while (remaining.length > 0) {
          const deleteReqs: GraphBatchRequest[] = remaining.map((old, idx) => ({
            id: String(idx),
            method: 'DELETE',
            url: `${attachmentsPath}/${encodeURIComponent(old.id)}`,
            ...(idx > 0 ? { dependsOn: [String(idx - 1)] } : {})
          }))
          const deleteRes = await graphBatch(graph, deleteReqs, { concurrency: 1 })
          const nextRemaining: GraphAttachment[] = []
          for (let idx = 0; idx < remaining.length; idx++) {
            const resp = deleteRes.get(String(idx))
            if (!resp) throw new Error('Microsoft Graph batch response was missing an attachment delete status.')
            if (resp.status === 404 || resp.status === 410) continue
            if (resp.status === 424) {
              // Predecessor was 404/410 -> continue remaining deletes
              nextRemaining.push(remaining[idx])
              continue
            }
            if (resp.status < 200 || resp.status >= 300) throw graphBatchError(resp)
          }
          if (nextRemaining.length === remaining.length) {
            throw new Error('Microsoft Graph failed to delete draft attachments.')
          }
          remaining = nextRemaining
        }
      }
    }

    // Batch small (<3 MB) uploads via /$batch, chained with dependsOn to preserve order and avoid ErrorIrresolvableConflict
    const batchUploadGroups: GraphBatchRequest[][] = []
    let currentGroup: GraphBatchRequest[] = []
    let currentGroupBytes = 0
    const directSmallUploads: { body: Record<string, unknown> }[] = []
    const largeUploads: { att: (typeof toUpload)[number]['att']; data: Buffer }[] = []

    for (const { att, data } of toUpload) {
      const name = att.filename
      const contentType = att.mimeType || 'application/octet-stream'
      if (data.length > MAX_SMALL_ATTACHMENT_BYTES) {
        largeUploads.push({ att, data })
        continue
      }
      const contentBytes = data.toString('base64')
      const body = { '@odata.type': '#microsoft.graph.fileAttachment', name, contentType, contentBytes }
      const approxBytes = contentBytes.length + name.length + contentType.length + 256
      if (approxBytes > MAX_BATCH_ATTACHMENT_PAYLOAD_BYTES) {
        directSmallUploads.push({ body })
        continue
      }
      if (
        currentGroup.length >= GRAPH_BATCH_MAX_REQUESTS ||
        (currentGroup.length > 0 && currentGroupBytes + approxBytes > MAX_BATCH_ATTACHMENT_PAYLOAD_BYTES)
      ) {
        batchUploadGroups.push(currentGroup)
        currentGroup = []
        currentGroupBytes = 0
      }
      const idx = currentGroup.length
      currentGroup.push({
        id: String(idx),
        method: 'POST',
        url: attachmentsPath,
        body,
        ...(idx > 0 ? { dependsOn: [String(idx - 1)] } : {})
      })
      currentGroupBytes += approxBytes
    }
    if (currentGroup.length > 0) batchUploadGroups.push(currentGroup)

    for (const group of batchUploadGroups) {
      const uploadRes = await graphBatch(graph, group, { concurrency: 1, retry429OnNonSendPost: true })
      for (const req of group) {
        const resp = uploadRes.get(req.id)
        if (!resp) throw new Error('Microsoft Graph batch response was missing an attachment upload status.')
        if (resp.status < 200 || resp.status >= 300) throw graphBatchError(resp)
      }
    }

    for (const { body } of directSmallUploads) {
      await graph.json(attachmentsPath, { method: 'POST', body })
    }

    for (const { att, data } of largeUploads) {
      const name = att.filename
      const contentType = att.mimeType || 'application/octet-stream'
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
  } catch (err) {
    if (createdNewDraft) {
      await deleteMicrosoftDraft(graph, draft.id).catch(() => undefined)
    }
    throw err
  }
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
  const [book, sent] = await Promise.all([
    graphPages<{ displayName?: string; emailAddresses?: { address?: string }[] }>(
      graph,
      '/me/contacts?$select=displayName,emailAddresses&$top=500',
      2000
    ),
    graphPages<GraphMessage>(
      graph,
      '/me/mailFolders/sentitems/messages?$select=toRecipients,ccRecipients,bccRecipients,receivedDateTime&$top=500',
      maxSent
    )
  ])
  const now = Date.now()
  db.runTransaction(() => {
    const add = (address: EmailAddress, date: number, from: string): void => {
      if (address.email.toLowerCase() === own) return
      db.upsertContact(address.email, address.name, 'sent', date, from, account.id)
      seen.add(address.email.toLowerCase())
    }
    for (const c of book.items) {
      for (const a of mapAddresses((c.emailAddresses || []).map(({ address }) => ({ emailAddress: { name: c.displayName, address } })))) {
        add(a, now, 'microsoft')
      }
    }
    for (const m of sent.items) {
      for (const a of mapAddresses([...(m.toRecipients || []), ...(m.ccRecipients || []), ...(m.bccRecipients || [])])) {
        add(a, Date.parse(m.receivedDateTime || '') || now, 'microsoft-sent')
      }
    }
  })
  return seen.size
}
