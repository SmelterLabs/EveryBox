import { randomUUID } from 'crypto'
import { readFileSync } from 'fs'
import { Readable } from 'stream'
import type { gmail_v1 } from 'googleapis'
import type { OAuth2Client } from 'google-auth-library'
import { createGmailClient } from './google-apis'
import type { GlassmailDB } from '../db/database'
import type { Account, Attachment, EmailAddress, Folder, Message, SendEmailPayload } from '../../shared/types'
import { cleanSnippet } from '../../shared/html-entities'
import { htmlToText } from '../../shared/html-text'
import {
  classifyCategory,
  detectScamWarning,
  extractSignInCode,
  parseIcsInvite,
  parseListUnsubscribe,
  stripTrackingPixels
} from './classifier'
import { replaceCidImagesInHtml } from './cid-html'
import { isGmailNotFoundError } from './gmail-rate-limit'
import { MaybeSentError, prepareOutgoingBodies } from './rfc822-builder'
import { trackOperation } from '../diagnostics/stall-logger'
import { headerLines, judgeSender } from '../../../packages/shared/src/sender-verification'

const FETCH_CHUNK_SIZE = 3
// The name Gmail signs its check of a sender with
const GMAIL_AUTH_SERVER = 'google.com'
const MAX_HISTORY_PAGES = 5
const CACHED_LABEL_REFRESH_LIMIT = 50
const LABELS_REFRESH_INTERVAL_MS = 15 * 60_000
const lastLabelsRefreshByAccount = new Map<string, number>()
// Gmail's change feed only reports what changed after it was first read, so mail it never mentions
// (already in the Inbox, moved back in bulk, lost locally) is found by comparing the Inbox itself.
const INBOX_CHECK_INTERVAL_MS = 10 * 60_000
const INBOX_CHECK_MAX_IDS = 500
const lastInboxCheckByAccount = new Map<string, number>()

const GMAIL_BUILTIN_LABELS = new Set([
  'INBOX',
  'SENT',
  'DRAFT',
  'SPAM',
  'TRASH',
  'UNREAD',
  'STARRED',
  'IMPORTANT',
  'CHAT',
  'CATEGORY_PERSONAL',
  'CATEGORY_SOCIAL',
  'CATEGORY_PROMOTIONS',
  'CATEGORY_UPDATES',
  'CATEGORY_FORUMS'
])

// One mailbox: `Name <address>`, `"Name" <address>` or a bare address. A bracket inside a quoted name or a
// comment is text the sender chose, never the address. One pass: a sender decides how long this is.
function parseAddressString(raw?: string | null, quotes = true, comments = true): EmailAddress {
  if (!raw) return { name: '', email: '' }
  let name = ''
  let bare = ''
  let address = ''
  let inAddress = false
  let inQuotes = false
  let depth = 0
  for (let i = 0; i < raw.length; i += 1) {
    const escaped = inQuotes && raw[i] === '\\' && i + 1 < raw.length
    const ch = escaped ? raw[(i += 1)] : raw[i]
    if (ch === '"' && !escaped && quotes && depth === 0) {
      inQuotes = !inQuotes
      if (inAddress) address += ch
      else bare += ch
    } else if (inQuotes) {
      if (inAddress) address += ch
      else {
        name += ch
        bare += ch
      }
    } else if (inAddress) {
      if (ch === '>') inAddress = false
      else if (ch === '<') address = ''
      else address += ch
    } else if (ch === '(' && comments) depth += 1
    else if (ch === ')' && comments) depth = Math.max(0, depth - 1)
    else if (depth > 0) continue
    else if (ch === '<') {
      inAddress = true
      address = ''
    } else {
      name += ch
      bare += ch
    }
  }
  // A quote that never closes is a stray character, not the start of a name
  if (inQuotes) return parseAddressString(raw, false, comments)
  // Nor is a parenthesis that never closes the start of a comment ("Sad :( <a@b.example>")
  if (depth > 0) return parseAddressString(raw, quotes, false)
  name = quotes ? name.trim() : name.replace(/"/g, '').trim()
  address = address.trim()
  if (address && !inAddress) return { name: name || address, email: address }
  const email = bare.trim() || raw.trim()
  return { name: email.replace(/@[^@]*$/, '') || email, email }
}

export function parseAddressList(raw?: string | null): EmailAddress[] {
  if (!raw) return []
  // A comma separates two addresses when an even number of quotes follows it. Read from the end, in one pass:
  // a sender decides how long this header is.
  const parts: string[] = []
  let end = raw.length
  let quoted = false
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    if (raw[i] === '"') quoted = !quoted
    else if (raw[i] === ',' && !quoted) {
      parts.push(raw.slice(i + 1, end))
      end = i
    }
  }
  parts.push(raw.slice(0, end))
  parts.reverse()
  return parts
    .map((s) => parseAddressString(s.trim()))
    .filter((a) => a.email)
}

function decodeBase64Url(data?: string | null): string {
  if (!data) return ''
  const norm = data.replace(/-/g, '+').replace(/_/g, '/')
  return Buffer.from(norm, 'base64').toString('utf8')
}

const INLINE_IMAGE_EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/avif': '.avif'
}

export function extractBodyParts(
  payload: gmail_v1.Schema$MessagePart | undefined,
  messageId: string
): { text: string; html: string; attachments: Attachment[]; icsRaw?: string } {
  let text = ''
  let html = ''
  let icsRaw: string | undefined
  const attachments: Attachment[] = []
  const inlineDataUrls = new Map<string, string>()

  const walk = (part?: gmail_v1.Schema$MessagePart) => {
    if (!part) return
    const rawMime = (part.mimeType || '').toLowerCase()
    const mime = rawMime.split(';')[0].trim()
    const contentIdHeader = part.headers?.find((h) => h.name?.toLowerCase() === 'content-id')?.value || undefined
    const normalizedCid = contentIdHeader?.trim().replace(/^<|>$/g, '') || undefined
    const hasFilename = Boolean(part.filename && part.filename.length > 0)
    const isUnnamedInlineImage =
      !hasFilename &&
      Boolean(normalizedCid) &&
      mime.startsWith('image/') &&
      Boolean(part.body?.attachmentId || part.body?.data)

    if (hasFilename || isUnnamedInlineImage) {
      const ext = Object.hasOwn(INLINE_IMAGE_EXT_BY_MIME, mime) ? INLINE_IMAGE_EXT_BY_MIME[mime] : ''
      const filename = hasFilename ? part.filename! : `inline-${part.partId || attachments.length}${ext}`
      attachments.push({
        id: `${messageId}|${part.partId || attachments.length}`,
        messageId,
        filename,
        mimeType: mime || 'application/octet-stream',
        size: Number(part.body?.size || 0),
        contentId: normalizedCid,
        isInline: Boolean(normalizedCid),
        remoteAttachmentId: part.body?.attachmentId || undefined
      })
      if (
        normalizedCid &&
        !part.body?.attachmentId &&
        part.body?.data &&
        Object.hasOwn(INLINE_IMAGE_EXT_BY_MIME, mime)
      ) {
        const buf = decodeBase64UrlBuffer(part.body.data)
        if (buf.length > 0 && buf.length <= 4 * 1024 * 1024) {
          const canonicalMime = mime === 'image/jpg' ? 'image/jpeg' : mime
          inlineDataUrls.set(normalizedCid.toLowerCase(), `data:${canonicalMime};base64,${buf.toString('base64')}`)
        }
      }
      if (
        (mime === 'text/calendar' || mime === 'application/ics' || filename.toLowerCase().endsWith('.ics')) &&
        part.body?.data
      ) {
        icsRaw = decodeBase64Url(part.body.data)
      }
    } else if (mime === 'text/plain' && part.body?.data) {
      text += decodeBase64Url(part.body.data)
    } else if (mime === 'text/html' && part.body?.data) {
      html += decodeBase64Url(part.body.data)
    } else if ((mime === 'text/calendar' || mime === 'application/ics') && part.body?.data) {
      icsRaw = decodeBase64Url(part.body.data)
    }
    if (part.parts) {
      for (const child of part.parts) walk(child)
    }
  }

  walk(payload)
  html = replaceCidImagesInHtml(html, inlineDataUrls).html
  if (!text && html) text = htmlToText(html)
  return { text, html, attachments, icsRaw }
}

function mapGmailLabelsToRole(labelIds: string[]): Folder['role'] {
  if (labelIds.includes('TRASH')) return 'trash'
  if (labelIds.includes('SPAM')) return 'junk'
  if (labelIds.includes('DRAFT')) return 'drafts'
  if (labelIds.includes('INBOX')) return 'inbox'
  if (labelIds.includes('SENT')) return 'sent'
  return 'archive'
}

function folderNameForRole(role: Folder['role']): string {
  if (role === 'inbox') return 'Inbox'
  if (role === 'junk') return 'Spam'
  return role.charAt(0).toUpperCase() + role.slice(1)
}

function buildLabelMapFromDb(db: GlassmailDB, accountId: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const f of db.listFolders([accountId])) {
    if (f.remoteId) map.set(f.remoteId, f.name)
  }
  return map
}

async function refreshGmailLabels(
  gmail: gmail_v1.Gmail,
  account: Account,
  db: GlassmailDB
): Promise<Map<string, string>> {
  const labelsRes = await gmail.users.labels.list({ userId: 'me' })
  const labelMap = new Map<string, string>()
  const liveRemoteIds: string[] = []
  const gmailSystemFolders: Record<string, { name: string; role: Folder['role'] }> = {
    INBOX: { name: 'Inbox', role: 'inbox' },
    SENT: { name: 'Sent', role: 'sent' },
    DRAFT: { name: 'Drafts', role: 'drafts' },
    SPAM: { name: 'Spam', role: 'junk' },
    TRASH: { name: 'Trash', role: 'trash' }
  }
  for (const lbl of labelsRes.data.labels || []) {
    if (!lbl.id || !lbl.name) continue
    labelMap.set(lbl.id, lbl.name)
    liveRemoteIds.push(lbl.id)
    const sys = gmailSystemFolders[lbl.id]
    if (sys) {
      db.upsertFolder({
        id: `${account.id}|${lbl.id}`,
        accountId: account.id,
        remoteId: lbl.id,
        name: sys.name,
        path: lbl.id,
        parentPath: null,
        delimiter: '/',
        role: sys.role,
        unreadCount: Number(lbl.messagesUnread || 0),
        totalCount: Number(lbl.messagesTotal || 0),
        isSelectable: true
      })
    } else if (lbl.type === 'user') {
      const slashIdx = lbl.name.lastIndexOf('/')
      const parentPath = slashIdx > 0 ? lbl.name.slice(0, slashIdx) : null
      db.upsertFolder({
        id: `${account.id}|${lbl.id}`,
        accountId: account.id,
        remoteId: lbl.id,
        name: lbl.name,
        path: lbl.name,
        parentPath,
        delimiter: '/',
        color: lbl.color?.backgroundColor ?? null,
        role: 'custom',
        unreadCount: Number(lbl.messagesUnread || 0),
        totalCount: Number(lbl.messagesTotal || 0),
        isSelectable: true
      })
    }
  }
  if (liveRemoteIds.length > 0) {
    db.pruneMissingFolders(account.id, liveRemoteIds)
  }
  lastLabelsRefreshByAccount.set(account.id, Date.now())
  return labelMap
}

function applyLabelIdsLocally(
  db: GlassmailDB,
  accountId: string,
  remoteId: string,
  labelIds: string[],
  labelMap: Map<string, string>
): boolean {
  const folderRole = mapGmailLabelsToRole(labelIds)
  return db.updateLocalMessageLabelsByRemoteId(accountId, remoteId, {
    isRead: !labelIds.includes('UNREAD'),
    isStarred: labelIds.includes('STARRED'),
    isDraft: labelIds.includes('DRAFT'),
    folderRole,
    folderName: folderNameForRole(folderRole),
    labels: labelIds.map((id) => labelMap.get(id) || id)
  })
}

async function refreshGmailCachedMessageLabels(
  gmail: gmail_v1.Gmail,
  account: Account,
  db: GlassmailDB,
  cachedRemoteIds: string[],
  labelMap: Map<string, string>,
  limit = CACHED_LABEL_REFRESH_LIMIT
): Promise<number> {
  // Mail stored by a version that did not keep Gmail's word on the sender: its headers are read once, some of it
  // at each check, whatever folder it is in
  const unjudged = new Map(
    trackOperation('sync:gmail-unjudged', () => db.listMailWithoutSenderVerdict(account.id, limit)).map((m) => [m.remoteId, m])
  )
  const idsToCheck = [...new Set([...cachedRemoteIds.slice(0, limit), ...unjudged.keys()])]
  if (idsToCheck.length === 0) return 0
  let updated = 0
  for (let i = 0; i < idsToCheck.length; i += FETCH_CHUNK_SIZE) {
    const chunk = idsToCheck.slice(i, i + FETCH_CHUNK_SIZE)
    await Promise.all(
      chunk.map(async (id) => {
        try {
          const stored = unjudged.get(id)
          const minRes = await gmail.users.messages.get({
            userId: 'me',
            id,
            ...(stored ? { format: 'metadata', metadataHeaders: ['Authentication-Results', 'Received'] } : { format: 'minimal' })
          })
          if (stored) db.setSenderVerdict(stored.id, judgeSender(headerLines(minRes.data.payload?.headers), stored.from, GMAIL_AUTH_SERVER))
          if (minRes.data.labelIds && applyLabelIdsLocally(db, account.id, id, minRes.data.labelIds, labelMap)) {
            updated += 1
          }
        } catch (err) {
          if (isGmailNotFoundError(err)) {
            db.removeLocalMessagesByRemoteIds(account.id, [id])
            return
          }
          throw err
        }
      })
    )
  }
  return updated
}

async function syncGmailIncremental(
  account: Account,
  gmail: gmail_v1.Gmail,
  db: GlassmailDB,
  savedHistoryId: string,
  maxMessages: number
): Promise<{ synced: number; mode: 'incremental'; hasOverflow?: boolean } | null> {
  const records: gmail_v1.Schema$History[] = []
  let latestHistoryId = savedHistoryId
  let pageToken: string | undefined
  let pages = 0

  while (pages < MAX_HISTORY_PAGES) {
    let res: { data: gmail_v1.Schema$ListHistoryResponse }
    try {
      res = await gmail.users.history.list({
        userId: 'me',
        startHistoryId: savedHistoryId,
        maxResults: 100,
        pageToken,
        historyTypes: ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved']
      })
    } catch (err) {
      if (isGmailNotFoundError(err)) {
        // History ID expired (e.g. offline for weeks) -> fall back cleanly to bounded full sync
        db.clearGmailHistoryId(account.id)
        return null
      }
      throw err
    }

    if (res.data.historyId) latestHistoryId = String(res.data.historyId)
    if (res.data.history && res.data.history.length > 0) {
      records.push(...res.data.history)
    }
    pageToken = res.data.nextPageToken || undefined
    pages += 1
    if (!pageToken) break
  }

  // If too many history pages accumulated while offline, fall back to bounded full sync
  if (pageToken) {
    return null
  }

  let labelMap = buildLabelMapFromDb(db, account.id)
  const lastRefresh = lastLabelsRefreshByAccount.get(account.id) || 0
  const labelsStale = labelMap.size === 0 || Date.now() - lastRefresh >= LABELS_REFRESH_INTERVAL_MS

  if (records.length === 0) {
    if (labelsStale) {
      await refreshGmailLabels(gmail, account, db)
    }
    db.setGmailHistoryId(account.id, latestHistoryId)
    return { synced: 0, mode: 'incremental' }
  }

  const deletedIds = new Set<string>()
  const addedIds = new Set<string>()
  // Map of remoteId -> latest full labelIds array (or null if Gmail omitted message.labelIds)
  const touchedLabels = new Map<string, string[] | null>()
  const referencedLabelIds = new Set<string>()

  for (const h of records) {
    for (const item of h.messagesAdded || []) {
      const id = item.message?.id
      if (!id) continue
      deletedIds.delete(id)
      addedIds.add(id)
      if (item.message?.labelIds) {
        touchedLabels.set(id, item.message.labelIds)
        for (const lid of item.message.labelIds) referencedLabelIds.add(lid)
      }
    }
    for (const item of h.messagesDeleted || []) {
      const id = item.message?.id
      if (!id) continue
      deletedIds.add(id)
      addedIds.delete(id)
      touchedLabels.delete(id)
    }
    for (const item of h.labelsAdded || []) {
      const id = item.message?.id
      if (!id || deletedIds.has(id)) continue
      const lids = item.message?.labelIds ?? null
      touchedLabels.set(id, lids)
      for (const lid of lids || item.labelIds || []) referencedLabelIds.add(lid)
    }
    for (const item of h.labelsRemoved || []) {
      const id = item.message?.id
      if (!id || deletedIds.has(id)) continue
      const lids = item.message?.labelIds ?? null
      touchedLabels.set(id, lids)
      for (const lid of lids || item.labelIds || []) referencedLabelIds.add(lid)
    }
  }

  let hasUnknownLabel = false
  for (const lid of referencedLabelIds) {
    if (!GMAIL_BUILTIN_LABELS.has(lid) && !labelMap.has(lid)) {
      hasUnknownLabel = true
      break
    }
  }
  if (labelsStale || hasUnknownLabel) {
    labelMap = await refreshGmailLabels(gmail, account, db)
  }

  if (deletedIds.size > 0) {
    db.removeLocalMessagesByRemoteIds(account.id, Array.from(deletedIds))
  }

  const knownRemoteIds = db.getKnownRemoteIds(account.id)
  const idsToFetchFull: string[] = []
  const idsToFetchFullSet = new Set<string>()
  const knownIdsNeedingMinimal: string[] = []
  let synced = 0

  for (const id of addedIds) {
    if (!knownRemoteIds.has(id) && !idsToFetchFullSet.has(id)) {
      idsToFetchFullSet.add(id)
      idsToFetchFull.push(id)
    }
  }

  for (const [id, labelIds] of touchedLabels.entries()) {
    if (knownRemoteIds.has(id)) {
      if (labelIds) {
        if (applyLabelIdsLocally(db, account.id, id, labelIds, labelMap)) {
          synced += 1
        }
      } else {
        knownIdsNeedingMinimal.push(id)
      }
    } else if (
      !idsToFetchFullSet.has(id) &&
      labelIds &&
      (labelIds.includes('INBOX') || labelIds.includes('SENT') || labelIds.includes('DRAFT'))
    ) {
      // A previously uncached message was moved into Inbox/Sent/Drafts -> fetch it now
      idsToFetchFullSet.add(id)
      idsToFetchFull.push(id)
    }
  }

  // Lightweight minimal fetch (1 quota unit) only for cached messages whose history entry omitted labelIds
  for (let i = 0; i < knownIdsNeedingMinimal.length; i += FETCH_CHUNK_SIZE) {
    const chunk = knownIdsNeedingMinimal.slice(i, i + FETCH_CHUNK_SIZE)
    await Promise.all(
      chunk.map(async (id) => {
        try {
          const minRes = await gmail.users.messages.get({ userId: 'me', id, format: 'minimal' })
          if (minRes.data.labelIds && applyLabelIdsLocally(db, account.id, id, minRes.data.labelIds, labelMap)) {
            synced += 1
          }
        } catch (err) {
          if (isGmailNotFoundError(err)) {
            db.removeLocalMessagesByRemoteIds(account.id, [id])
            return
          }
          throw err
        }
      })
    )
  }

  // Cap full fetches per pass (keep newest additions) so burst spikes never happen.
  // Never advance historyId past unfetched messages: leave the cursor at savedHistoryId
  // so the next incremental pass picks up the remaining unfetched messages cleanly.
  const hasOverflow = idsToFetchFull.length > maxMessages
  const cappedRefs = idsToFetchFull.slice(-maxMessages).map((id) => ({ id }))
  if (cappedRefs.length > 0) {
    synced += await fetchAndUpsertGmailMessages(gmail, account, db, cappedRefs, labelMap)
  }

  if (!hasOverflow) {
    db.setGmailHistoryId(account.id, latestHistoryId)
  }
  return { synced, mode: 'incremental', hasOverflow }
}

/**
 * Make the local Inbox match Gmail's: download Inbox mail that is not stored yet, refresh flags/labels
 * for recently cached Inbox mail, and drop local Inbox copies Gmail no longer lists.
 */
async function syncGmailInbox(
  account: Account,
  gmail: gmail_v1.Gmail,
  db: GlassmailDB,
  labelMap: Map<string, string>
): Promise<number> {
  const listRes = await gmail.users.messages.list({
    userId: 'me',
    labelIds: ['INBOX'],
    maxResults: INBOX_CHECK_MAX_IDS
  })
  const refs = listRes.data.messages || []
  const liveIds = refs.map((m) => m.id).filter((id): id is string => Boolean(id))

  const knownRemoteIds = db.getKnownRemoteIds(account.id)
  const missingRefs: gmail_v1.Schema$Message[] = []
  const cachedIds: string[] = []
  for (const ref of refs) {
    if (!ref.id) continue
    if (knownRemoteIds.has(ref.id)) {
      cachedIds.push(ref.id)
    } else {
      missingRefs.push(ref)
    }
  }

  let synced = await fetchAndUpsertGmailMessages(gmail, account, db, missingRefs, labelMap)
  synced += await refreshGmailCachedMessageLabels(gmail, account, db, cachedIds, labelMap)

  // A full page means Gmail holds older Inbox mail beyond it: only judge local mail inside the listed window.
  const windowFloor = listRes.data.nextPageToken ? db.getMinMessageDateForRemoteIds(account.id, liveIds) : undefined
  if (!listRes.data.nextPageToken || windowFloor !== undefined) {
    db.reconcileFolderMessages(account.id, 'inbox', liveIds, windowFloor)
  }
  lastInboxCheckByAccount.set(account.id, Date.now())
  return synced
}

async function syncGmailFull(
  account: Account,
  gmail: gmail_v1.Gmail,
  db: GlassmailDB
): Promise<{ synced: number; mode: 'full' }> {
  // Capture baseline historyId BEFORE listing so any message arriving mid-sync is caught on the next incremental poll
  const profileRes = await gmail.users.getProfile({ userId: 'me' })
  const baselineHistoryId = profileRes.data.historyId ? String(profileRes.data.historyId) : null

  const labelMap = await refreshGmailLabels(gmail, account, db)

  // Fetch recent messages across SENT, SPAM, TRASH + real Drafts via q:'in:draft' (the Inbox is synced below)
  // Never swallow errors into empty lists: a 429 or transient failure must throw so local cache is never wiped.
  const buckets: { labelId: string; maxResults: number; includeSpamTrash?: boolean }[] = [
    { labelId: 'SENT', maxResults: 30 },
    { labelId: 'SPAM', maxResults: 20, includeSpamTrash: true },
    { labelId: 'TRASH', maxResults: 20, includeSpamTrash: true }
  ]

  const [listResults, draftsRes] = await Promise.all([
    Promise.all(
      buckets.map((b) =>
        gmail.users.messages.list({
          userId: 'me',
          labelIds: [b.labelId],
          maxResults: b.maxResults,
          includeSpamTrash: b.includeSpamTrash ?? false
        })
      )
    ),
    gmail.users.messages.list({ userId: 'me', q: 'in:draft', maxResults: 25 })
  ])

  const draftRefs: gmail_v1.Schema$Message[] = draftsRes.data.messages || []
  const draftLiveIds = draftRefs.map((m) => m.id).filter((id): id is string => Boolean(id))
  const draftFetchCapped = draftLiveIds.length >= 25
  let minSyncedDraftDate: number | undefined

  const seenIds = new Set<string>()
  const messageRefs: gmail_v1.Schema$Message[] = []
  for (const res of listResults) {
    for (const ref of res.data.messages || []) {
      if (ref.id && !seenIds.has(ref.id)) {
        seenIds.add(ref.id)
        messageRefs.push(ref)
      }
    }
  }
  for (const ref of draftRefs) {
    if (ref.id && !seenIds.has(ref.id)) {
      seenIds.add(ref.id)
      messageRefs.push(ref)
    }
  }

  // Skip full-body downloads for messages already cached in SQLite, but refresh their minimal
  // labelIds so read/star/archive changes made on other devices reconcile after history expiry.
  const knownRemoteIds = db.getKnownRemoteIds(account.id)
  const missingRefs: gmail_v1.Schema$Message[] = []
  const cachedIds: string[] = []
  for (const ref of messageRefs) {
    if (!ref.id) continue
    if (knownRemoteIds.has(ref.id)) {
      cachedIds.push(ref.id)
    } else {
      missingRefs.push(ref)
    }
  }

  let synced = await fetchAndUpsertGmailMessages(gmail, account, db, missingRefs, labelMap, (msg, internalDate) => {
    if (msg.folderRole === 'drafts' && internalDate > 0) {
      if (minSyncedDraftDate === undefined || internalDate < minSyncedDraftDate) {
        minSyncedDraftDate = internalDate
      }
    }
  })
  synced += await refreshGmailCachedMessageLabels(gmail, account, db, cachedIds, labelMap)

  // Include cached message dates when computing the capped window floor so reconciliation never evicts older messages
  const cachedMinDraftDate = db.getMinMessageDateForRemoteIds(account.id, draftLiveIds)
  if (cachedMinDraftDate !== undefined) {
    minSyncedDraftDate =
      minSyncedDraftDate === undefined ? cachedMinDraftDate : Math.min(minSyncedDraftDate, cachedMinDraftDate)
  }

  // Reconcile Gmail INBOX and DRAFT so messages sent/archived/deleted in Gmail web/mobile disappear locally
  synced += await syncGmailInbox(account, gmail, db, labelMap)
  if (draftLiveIds.length > 0 || !draftFetchCapped) {
    db.reconcileFolderMessages(account.id, 'drafts', draftLiveIds, draftFetchCapped ? minSyncedDraftDate : undefined)
  }

  if (baselineHistoryId) {
    db.setGmailHistoryId(account.id, baselineHistoryId)
  }

  return { synced, mode: 'full' }
}

export async function syncGmailAccountWithClient(
  account: Account,
  gmail: gmail_v1.Gmail,
  db: GlassmailDB,
  maxMessages = 60
): Promise<{ synced: number; mode: 'incremental' | 'full' }> {
  const savedHistoryId = db.getGmailHistoryId(account.id)
  if (savedHistoryId) {
    const inc = await syncGmailIncremental(account, gmail, db, savedHistoryId, maxMessages)
    if (inc) {
      if (!inc.hasOverflow && Date.now() - (lastInboxCheckByAccount.get(account.id) || 0) >= INBOX_CHECK_INTERVAL_MS) {
        inc.synced += await syncGmailInbox(account, gmail, db, buildLabelMapFromDb(db, account.id))
      }
      return { synced: inc.synced, mode: inc.mode }
    }
  }
  return syncGmailFull(account, gmail, db)
}

export async function syncGmailAccount(
  account: Account,
  auth: OAuth2Client,
  db: GlassmailDB,
  maxMessages = 60
): Promise<{ synced: number; mode: 'incremental' | 'full' }> {
  const gmail = createGmailClient(auth)
  return syncGmailAccountWithClient(account, gmail, db, maxMessages)
}

export function resetGmailSyncRuntimeCache(accountId?: string): void {
  if (accountId) {
    lastLabelsRefreshByAccount.delete(accountId)
    lastInboxCheckByAccount.delete(accountId)
  } else {
    lastLabelsRefreshByAccount.clear()
    lastInboxCheckByAccount.clear()
  }
}

// The history cursor moves on only after every message of a pass is stored, so a body the parser
// throws on would be fetched again, and fail again, on every later pass. It is shown by its preview.
function readBodyParts(data: gmail_v1.Schema$Message, msgId: string): ReturnType<typeof extractBodyParts> {
  try {
    return extractBodyParts(data.payload, msgId)
  } catch (err) {
    console.error('[EveryBox Gmail] A message body could not be read:', err instanceof Error ? err.message : String(err))
    return { text: data.snippet || '', html: '', attachments: [] }
  }
}

async function fetchAndUpsertGmailMessages(
  gmail: gmail_v1.Gmail,
  account: Account,
  db: GlassmailDB,
  messageRefs: gmail_v1.Schema$Message[],
  labelMap: Map<string, string>,
  onMessage?: (msg: Message, internalDate: number) => void
): Promise<number> {
  let synced = 0
  const privacy = db.getSettings().privacy

  // Batch fetch in small chunks of 3 to avoid per-second Gmail quota bursts
  for (let i = 0; i < messageRefs.length; i += FETCH_CHUNK_SIZE) {
    const chunk = messageRefs.slice(i, i + FETCH_CHUNK_SIZE)
    await Promise.all(
      chunk.map(async (ref) => {
        if (!ref.id) return
        let full: { data: gmail_v1.Schema$Message }
        try {
          full = await gmail.users.messages.get({ userId: 'me', id: ref.id, format: 'full' })
        } catch (err) {
          if (isGmailNotFoundError(err)) return
          throw err
        }
        const data = full.data
        const headers = data.payload?.headers || []
        const h = (name: string) => headers.find((x) => x.name?.toLowerCase() === name.toLowerCase())?.value || ''

        const from = parseAddressString(h('From'))
        const to = parseAddressList(h('To'))
        const cc = parseAddressList(h('Cc'))
        const bcc = parseAddressList(h('Bcc'))
        const subject = h('Subject') || '(No subject)'
        const labelIds = data.labelIds || []
        const isRead = !labelIds.includes('UNREAD')
        const isStarred = labelIds.includes('STARRED')
        const isDraft = labelIds.includes('DRAFT')
        const isFromSelf = from.email.toLowerCase() === account.email.toLowerCase()
        // Only Gmail's SENT label makes a message the user's own: anyone can write the account's address into From.
        // A message in INBOX from a different sender can still carry the SENT label
        // (e.g. delegated/shared Workspace senders or SMTP relays); treat it as received, not sent.
        // Drafts are unsent even though From matches the account address.
        const isSent = !isDraft && labelIds.includes('SENT') && (isFromSelf || !labelIds.includes('INBOX'))
        const folderRole = mapGmailLabelsToRole(labelIds)
        const msgId = `${account.id}|${data.id}`
        const threadId = `${account.id}|${data.threadId || data.id}`

        const { text, html, attachments, icsRaw } = readBodyParts(data, msgId)
        const stripped = privacy.stripTrackingPixels ? stripTrackingPixels(html) : { html, trackersBlocked: 0 }
        const unsub = parseListUnsubscribe(h('List-Unsubscribe'))
        const isAutoSubmitted = Boolean(h('Auto-Submitted') && h('Auto-Submitted').toLowerCase() !== 'no')
        const category = classifyCategory({
          from,
          subject,
          hasListUnsubscribe: Boolean(unsub.url || unsub.mailto),
          isAutoSubmitted,
          isSent
        })
        const signInCode = extractSignInCode(subject, text)
        const scamWarning = detectScamWarning(from, subject)
        const calendarInvite = icsRaw ? parseIcsInvite(icsRaw, account.email) : undefined
        const sender = judgeSender(headerLines(headers), from.email, GMAIL_AUTH_SERVER)
        if (calendarInvite && sender.refused) calendarInvite.senderRefused = true

        const msg: Message = {
          id: msgId,
          accountId: account.id,
          threadId,
          remoteId: data.id!,
          messageIdHeader: h('Message-ID') || undefined,
          from,
          to,
          cc,
          bcc,
          subject,
          snippet: cleanSnippet(data.snippet || text.slice(0, 140)),
          bodyText: text,
          bodyHtml:
            stripped.html ||
            `<pre style="white-space:pre-wrap;font-family:inherit;">${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</pre>`,
          date: Number(data.internalDate || Date.now()),
          isRead,
          isStarred,
          isDraft,
          isSent,
          folderRole,
          folderName:
            folderRole === 'inbox'
              ? 'Inbox'
              : folderRole === 'junk'
                ? 'Spam'
                : folderRole.charAt(0).toUpperCase() + folderRole.slice(1),
          labels: labelIds.map((id) => labelMap.get(id) || id),
          category,
          hasAttachments: attachments.some((a) => !a.isInline),
          attachments,
          signInCode,
          trackersBlocked: stripped.trackersBlocked,
          scamWarning,
          unsubscribeUrl: unsub.url,
          unsubscribeMailto: unsub.mailto,
          calendarInvite,
          senderVerified: sender.verified
        }

        onMessage?.(msg, Number(data.internalDate || 0))
        db.upsertMessageAndThread(msg, data.threadId || data.id!)
        synced += 1
        // Yield to the event loop so UI IPC calls stay responsive during multi-message Gmail sync batches
        await new Promise<void>((r) => setImmediate(r))
      })
    )
  }

  return synced
}

export async function syncGmailLabelWithClient(
  account: Account,
  gmail: gmail_v1.Gmail,
  db: GlassmailDB,
  folder: Folder,
  maxMessages = 50
): Promise<{ synced: number }> {
  const labelMap = buildLabelMapFromDb(db, account.id)
  const needsLabels = labelMap.size === 0 || Date.now() - (lastLabelsRefreshByAccount.get(account.id) || 0) >= LABELS_REFRESH_INTERVAL_MS

  const [resolvedLabelMap, labelInfoRes, listRes] = await Promise.all([
    needsLabels ? refreshGmailLabels(gmail, account, db) : Promise.resolve(labelMap),
    gmail.users.labels.get({ userId: 'me', id: folder.remoteId }).catch((err) => {
      if (isGmailNotFoundError(err)) return null
      throw err
    }),
    gmail.users.messages.list({
      userId: 'me',
      labelIds: [folder.remoteId],
      maxResults: maxMessages
    })
  ])

  if (labelInfoRes?.data) {
    db.upsertFolder({
      ...folder,
      unreadCount: Number(labelInfoRes.data.threadsUnread ?? labelInfoRes.data.messagesUnread ?? folder.unreadCount),
      totalCount: Number(labelInfoRes.data.threadsTotal ?? labelInfoRes.data.messagesTotal ?? folder.totalCount)
    })
  }

  const knownRemoteIds = db.getKnownRemoteIds(account.id)
  const missingRefs = (listRes.data.messages || []).filter((ref) => ref.id && !knownRemoteIds.has(ref.id))
  const synced = await fetchAndUpsertGmailMessages(gmail, account, db, missingRefs, resolvedLabelMap)
  return { synced }
}

export async function syncGmailLabel(
  account: Account,
  auth: OAuth2Client,
  db: GlassmailDB,
  folder: Folder,
  maxMessages = 50
): Promise<{ synced: number }> {
  const gmail = createGmailClient(auth)
  return syncGmailLabelWithClient(account, gmail, db, folder, maxMessages)
}

export async function modifyGmailThread(
  auth: OAuth2Client,
  remoteThreadId: string,
  addLabelIds: string[],
  removeLabelIds: string[]
): Promise<void> {
  const gmail = createGmailClient(auth)
  await gmail.users.threads.modify({
    userId: 'me',
    id: remoteThreadId,
    requestBody: { addLabelIds, removeLabelIds }
  })
}

export async function trashGmailThread(auth: OAuth2Client, remoteThreadId: string): Promise<void> {
  const gmail = createGmailClient(auth)
  await gmail.users.threads.trash({ userId: 'me', id: remoteThreadId })
}

export async function trashGmailMessages(auth: OAuth2Client, remoteMessageIds: string[]): Promise<void> {
  const gmail = createGmailClient(auth)
  for (const id of remoteMessageIds) {
    try {
      await gmail.users.messages.trash({ userId: 'me', id })
    } catch (err) {
      // Already gone
      if (!isGmailNotFoundError(err)) throw err
    }
  }
}

async function findGmailDraftIdByMessageId(
  gmail: gmail_v1.Gmail,
  remoteMessageId: string
): Promise<string | null> {
  if (!remoteMessageId || remoteMessageId.startsWith('local-draft-')) return null
  let pageToken: string | undefined
  for (let page = 0; page < 5; page += 1) {
    const list = await gmail.users.drafts.list({ userId: 'me', maxResults: 100, pageToken })
    const match = (list.data.drafts || []).find((d) => d.message?.id === remoteMessageId)
    if (match?.id) return match.id
    pageToken = list.data.nextPageToken || undefined
    if (!pageToken) break
  }
  return null
}

export async function deleteGmailDraftByMessageId(auth: OAuth2Client, remoteMessageId: string): Promise<void> {
  if (!remoteMessageId) return
  const gmail = createGmailClient(auth)
  try {
    const draftId = await findGmailDraftIdByMessageId(gmail, remoteMessageId)
    if (draftId) {
      await gmail.users.drafts.delete({ userId: 'me', id: draftId })
      return
    }
  } catch {
    // Fall through to trash message fallback
  }
  try {
    await gmail.users.messages.trash({ userId: 'me', id: remoteMessageId })
  } catch {
    // Already deleted or sent
  }
}

function decodeBase64UrlBuffer(data?: string | null): Buffer {
  if (!data) return Buffer.alloc(0)
  const norm = data.replace(/-/g, '+').replace(/_/g, '/')
  return Buffer.from(norm, 'base64')
}

export async function fetchGmailAttachment(
  auth: OAuth2Client,
  remoteMessageId: string,
  remoteAttachmentId: string
): Promise<Buffer> {
  const gmail = createGmailClient(auth)
  const res = await gmail.users.messages.attachments.get({
    userId: 'me',
    messageId: remoteMessageId,
    id: remoteAttachmentId
  })
  return decodeBase64UrlBuffer(res.data.data)
}

function encodeMimeHeader(value: string): string {
  const clean = value.replace(/[\r\n]+/g, ' ')
  if (!/[^\x20-\x7E]/.test(clean)) return clean
  const words: string[] = []
  let chunk = ''
  for (const ch of clean) {
    const next = chunk + ch
    if (Buffer.byteLength(next, 'utf8') > 45 && chunk) {
      words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`)
      chunk = ch
    } else {
      chunk = next
    }
  }
  if (chunk) {
    words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`)
  }
  return words.join('\r\n ')
}

function stripMimeHeaderBreaks(val: string): string {
  return (val || '').replace(/[\r\n\0]+/g, ' ').trim()
}

function sanitizeMimeType(mimeType: string | undefined): string {
  const cleaned = stripMimeHeaderBreaks(mimeType || '')
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(cleaned) ? cleaned : 'application/octet-stream'
}

function formatMimeFrom(name: string, email: string): string {
  const safeEmail = stripMimeHeaderBreaks(email)
  const trimmed = stripMimeHeaderBreaks(name)
  if (!trimmed) return safeEmail
  if (/[^\x20-\x7E]/.test(trimmed)) {
    return `${encodeMimeHeader(trimmed)} <${safeEmail}>`
  }
  const safe = trimmed.replace(/["\\]/g, '\\$&')
  return `"${safe}" <${safeEmail}>`
}

function encodeBase64MimeBody(content: string): string {
  return Buffer.from(content, 'utf8')
    .toString('base64')
    .replace(/.{1,76}/g, '$&\r\n')
    .trimEnd()
}

export function buildGmailRawMime(
  account: Pick<Account, 'name' | 'email'>,
  payload: SendEmailPayload,
  resolvedAttachments: { filename: string; mimeType: string; data: Buffer }[] = []
): string {
  const safeReplyTo = payload.replyToMessageId ? stripMimeHeaderBreaks(payload.replyToMessageId) : ''
  const baseHeaders = [
    `From: ${formatMimeFrom(account.name, account.email)}`,
    `To: ${payload.to.map(stripMimeHeaderBreaks).filter(Boolean).join(', ')}`,
    ...(payload.cc?.length ? [`Cc: ${payload.cc.map(stripMimeHeaderBreaks).filter(Boolean).join(', ')}`] : []),
    ...(payload.bcc?.length ? [`Bcc: ${payload.bcc.map(stripMimeHeaderBreaks).filter(Boolean).join(', ')}`] : []),
    `Subject: ${encodeMimeHeader(payload.subject || '')}`,
    ...(safeReplyTo ? [`In-Reply-To: ${safeReplyTo}`, `References: ${safeReplyTo}`] : []),
    'MIME-Version: 1.0'
  ]

  const { text, html } = prepareOutgoingBodies(payload.bodyText, payload.bodyHtml)
  const textBodyB64 = encodeBase64MimeBody(text)
  const htmlBodyB64 = encodeBase64MimeBody(html)
  const altBoundary = `----=_EveryBox_Alt_${randomUUID().replace(/-/g, '')}`

  const alternativeBodyLines = [
    `--${altBoundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    textBodyB64,
    `--${altBoundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    htmlBodyB64,
    `--${altBoundary}--`
  ]

  if (resolvedAttachments.length === 0) {
    return [
      ...baseHeaders,
      `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
      '',
      ...alternativeBodyLines
    ].join('\r\n')
  }

  const mixedBoundary = `----=_EveryBox_Mix_${randomUUID().replace(/-/g, '')}`
  const parts: string[] = [
    ...baseHeaders,
    `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
    '',
    `--${mixedBoundary}`,
    `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
    '',
    ...alternativeBodyLines
  ]
  for (const att of resolvedAttachments) {
    const safeName = stripMimeHeaderBreaks(att.filename).replace(/"/g, '_')
    const safeMime = sanitizeMimeType(att.mimeType)
    const b64 = att.data.toString('base64').replace(/.{1,76}/g, '$&\r\n').trimEnd()
    parts.push(
      `--${mixedBoundary}`,
      `Content-Type: ${safeMime}; name="${safeName}"`,
      `Content-Disposition: attachment; filename="${safeName}"`,
      'Content-Transfer-Encoding: base64',
      '',
      b64
    )
  }
  parts.push(`--${mixedBoundary}--`)
  return parts.join('\r\n')
}

async function buildEncodedGmailRaw(
  account: Account,
  gmail: gmail_v1.Gmail,
  payload: SendEmailPayload
): Promise<string> {
  // Resolve every attached file (local disk files OR existing remote Gmail draft attachments).
  // Fail loudly if any attachment cannot be read or fetched so we never send or save with missing files.
  const resolvedAttachments: { filename: string; mimeType: string; data: Buffer }[] = []
  for (const att of payload.attachments || []) {
    if (att.localPath) {
      let data: Buffer
      try {
        data = readFileSync(att.localPath)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        throw new Error(`Failed to read attachment "${att.filename}": ${reason}`)
      }
      resolvedAttachments.push({
        filename: att.filename,
        mimeType: att.mimeType || 'application/octet-stream',
        data
      })
    } else if (att.remoteMessageId && att.remoteAttachmentId) {
      let data: Buffer
      try {
        const res = await gmail.users.messages.attachments.get({
          userId: 'me',
          messageId: att.remoteMessageId,
          id: att.remoteAttachmentId
        })
        if (res.data.data === undefined || res.data.data === null) {
          throw new Error('Gmail returned an empty attachment payload.')
        }
        data = decodeBase64UrlBuffer(res.data.data)
        if (data.length === 0 && att.size > 0) {
          throw new Error('Gmail returned zero bytes for a non-empty attachment.')
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        throw new Error(`Failed to fetch attachment "${att.filename}" from Gmail: ${reason}`)
      }
      resolvedAttachments.push({
        filename: att.filename,
        mimeType: att.mimeType || 'application/octet-stream',
        data
      })
    } else {
      throw new Error(`Attachment "${att.filename}" is missing its file source and cannot be attached.`)
    }
  }

  const rawMime = buildGmailRawMime(account, payload, resolvedAttachments)

  return Buffer.from(rawMime, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

export async function sendGmailMessageWithClient(
  account: Account,
  gmail: gmail_v1.Gmail,
  payload: SendEmailPayload,
  remoteThreadId?: string
): Promise<void> {
  const raw = await buildEncodedGmailRaw(account, gmail, payload)
  try {
    await gmail.users.messages.send({
      userId: 'me',
      requestBody: {
        raw,
        threadId: remoteThreadId
      }
    })
  } catch (err) {
    // No answer, and not because Gmail could not be reached at all
    const { response, code, status } = err as { response?: unknown; code?: unknown; status?: unknown }
    if (!response && !status && /^(?:ECONNRESET|ETIMEDOUT|ESOCKETTIMEDOUT|EPIPE|ECONNABORTED|ERR_STREAM_PREMATURE_CLOSE)$/.test(String(code))) {
      throw new MaybeSentError(err)
    }
    throw err
  }
}

export async function sendGmailMessage(
  account: Account,
  auth: OAuth2Client,
  payload: SendEmailPayload,
  remoteThreadId?: string
): Promise<void> {
  const gmail = createGmailClient(auth)
  await sendGmailMessageWithClient(account, gmail, payload, remoteThreadId)
}

export interface UpsertGmailDraftResult {
  draftId: string
  messageId: string
  threadId?: string
}

export async function upsertGmailDraftWithClient(
  account: Account,
  gmail: gmail_v1.Gmail,
  payload: SendEmailPayload,
  opts?: {
    remoteDraftId?: string
    remoteMessageId?: string
    remoteThreadId?: string
  }
): Promise<UpsertGmailDraftResult> {
  const raw = await buildEncodedGmailRaw(account, gmail, payload)
  const remoteThreadId = opts?.remoteThreadId
  const messageBody: gmail_v1.Schema$Message = {
    raw,
    ...(remoteThreadId ? { threadId: remoteThreadId } : {})
  }

  let existingDraftId = opts?.remoteDraftId?.trim() || ''
  if (!existingDraftId) {
    const candidateMessageId = opts?.remoteMessageId || payload.draftRemoteId
    if (candidateMessageId && !candidateMessageId.startsWith('local-draft-')) {
      existingDraftId = (await findGmailDraftIdByMessageId(gmail, candidateMessageId)) || ''
    }
  }

  if (existingDraftId) {
    try {
      const updated = await gmail.users.drafts.update({
        userId: 'me',
        id: existingDraftId,
        requestBody: {
          id: existingDraftId,
          message: messageBody
        }
      })
      const draftId = updated.data.id || existingDraftId
      const messageId = updated.data.message?.id || ''
      if (!messageId) {
        throw new Error('Gmail did not return a message ID when updating draft.')
      }
      return {
        draftId,
        messageId,
        threadId: updated.data.message?.threadId || remoteThreadId
      }
    } catch (err) {
      if (!isGmailNotFoundError(err)) throw err
      // Draft was already deleted/sent remotely; fall through to create a fresh draft
    }
  }

  const created = await gmail.users.drafts.create({
    userId: 'me',
    requestBody: {
      message: messageBody
    }
  })
  const draftId = created.data.id || ''
  const messageId = created.data.message?.id || ''
  if (!draftId || !messageId) {
    throw new Error('Gmail did not return a valid draft ID.')
  }
  return {
    draftId,
    messageId,
    threadId: created.data.message?.threadId || remoteThreadId
  }
}

export async function upsertGmailDraft(
  account: Account,
  auth: OAuth2Client,
  payload: SendEmailPayload,
  opts?: {
    remoteDraftId?: string
    remoteMessageId?: string
    remoteThreadId?: string
  }
): Promise<UpsertGmailDraftResult> {
  const gmail = createGmailClient(auth)
  return upsertGmailDraftWithClient(account, gmail, payload, opts)
}

// ---- Gmail Label CRUD ----

// Official Gmail API label color palette pairs (backgroundColor -> textColor)
const GMAIL_LABEL_COLOR_PALETTE: { bg: string; fg: string }[] = [
  { bg: '#000000', fg: '#ffffff' },
  { bg: '#434343', fg: '#ffffff' },
  { bg: '#666666', fg: '#ffffff' },
  { bg: '#999999', fg: '#ffffff' },
  { bg: '#cccccc', fg: '#000000' },
  { bg: '#efefef', fg: '#000000' },
  { bg: '#fb4c2f', fg: '#ffffff' },
  { bg: '#cc3a21', fg: '#ffffff' },
  { bg: '#e66550', fg: '#ffffff' },
  { bg: '#ff7537', fg: '#ffffff' },
  { bg: '#ffad47', fg: '#000000' },
  { bg: '#eaa041', fg: '#000000' },
  { bg: '#fad165', fg: '#000000' },
  { bg: '#f2c960', fg: '#000000' },
  { bg: '#16a766', fg: '#ffffff' },
  { bg: '#43d692', fg: '#000000' },
  { bg: '#0b804b', fg: '#ffffff' },
  { bg: '#2da2bb', fg: '#ffffff' },
  { bg: '#4a86e8', fg: '#ffffff' },
  { bg: '#3c78d8', fg: '#ffffff' },
  { bg: '#6d9eeb', fg: '#000000' },
  { bg: '#a479e2', fg: '#ffffff' },
  { bg: '#8e63ce', fg: '#ffffff' },
  { bg: '#f691b3', fg: '#000000' },
  { bg: '#e07798', fg: '#ffffff' },
  { bg: '#b65775', fg: '#ffffff' }
]

function parseHexRgb(hex: string): [number, number, number] | null {
  const m = hex.trim().replace(/^#/, '').match(/^([0-9a-f]{6})$/i)
  if (!m) return null
  const n = parseInt(m[1], 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

export function mapHexToGmailLabelColor(hex: string): { backgroundColor: string; textColor: string } | null {
  const rgb = parseHexRgb(hex)
  if (!rgb) return null
  let best = GMAIL_LABEL_COLOR_PALETTE[0]
  let bestDist = Infinity
  for (const entry of GMAIL_LABEL_COLOR_PALETTE) {
    const c = parseHexRgb(entry.bg)!
    const dist = (rgb[0] - c[0]) ** 2 + (rgb[1] - c[1]) ** 2 + (rgb[2] - c[2]) ** 2
    if (dist < bestDist) {
      bestDist = dist
      best = entry
    }
  }
  return { backgroundColor: best.bg, textColor: best.fg }
}

export async function createGmailLabel(
  auth: OAuth2Client,
  name: string,
  color?: string | null
): Promise<{ id: string; name: string; color?: string | null }> {
  const gmail = createGmailClient(auth)
  const mappedColor = color ? mapHexToGmailLabelColor(color) : null
  const res = await gmail.users.labels.create({
    userId: 'me',
    requestBody: {
      name,
      labelListVisibility: 'labelShow',
      messageListVisibility: 'show',
      ...(mappedColor ? { color: mappedColor } : {})
    }
  })
  if (!res.data.id || !res.data.name) {
    throw new Error('Gmail did not return a valid label ID.')
  }
  return {
    id: res.data.id,
    name: res.data.name,
    color: res.data.color?.backgroundColor ?? color ?? null
  }
}

export async function renameGmailLabel(
  auth: OAuth2Client,
  labelId: string,
  oldPath: string,
  newPath: string
): Promise<{ id: string; name: string; childRenames: { remoteId: string; oldPath: string; newPath: string }[] }> {
  const gmail = createGmailClient(auth)

  // Discover any child labels under oldPath/* before patching so we can batch-patch them cleanly
  const listRes = await gmail.users.labels.list({ userId: 'me' })
  const prefix = `${oldPath}/`
  const prefixLow = prefix.toLowerCase()
  const children = (listRes.data.labels || []).filter(
    (l) => l.type === 'user' && l.id && l.id !== labelId && l.name && l.name.toLowerCase().startsWith(prefixLow)
  )

  const primaryRes = await gmail.users.labels.patch({
    userId: 'me',
    id: labelId,
    requestBody: { name: newPath }
  })

  const childRenames: { remoteId: string; oldPath: string; newPath: string }[] = []
  for (const child of children) {
    if (!child.id || !child.name) continue
    const nextChildPath = `${newPath}${child.name.slice(oldPath.length)}`
    await gmail.users.labels.patch({
      userId: 'me',
      id: child.id,
      requestBody: { name: nextChildPath }
    })
    childRenames.push({
      remoteId: child.id,
      oldPath: child.name,
      newPath: nextChildPath
    })
  }

  return {
    id: primaryRes.data.id || labelId,
    name: primaryRes.data.name || newPath,
    childRenames
  }
}

export async function deleteGmailLabel(
  auth: OAuth2Client,
  labelId: string,
  opts?: { deleteChildren?: boolean; oldPath?: string }
): Promise<{ deletedIds: string[] }> {
  const gmail = createGmailClient(auth)
  const deletedIds: string[] = []

  if (opts?.deleteChildren && opts.oldPath) {
    const listRes = await gmail.users.labels.list({ userId: 'me' })
    const prefixLow = `${opts.oldPath}/`.toLowerCase()
    const children = (listRes.data.labels || [])
      .filter(
        (l) => l.type === 'user' && l.id && l.id !== labelId && l.name && l.name.toLowerCase().startsWith(prefixLow)
      )
      .sort((a, b) => (b.name?.length || 0) - (a.name?.length || 0))

    for (const child of children) {
      if (!child.id) continue
      try {
        await gmail.users.labels.delete({ userId: 'me', id: child.id })
        deletedIds.push(child.id)
      } catch (err) {
        if (!isGmailNotFoundError(err)) throw err
      }
    }
  }

  try {
    await gmail.users.labels.delete({ userId: 'me', id: labelId })
    deletedIds.push(labelId)
  } catch (err) {
    if (!isGmailNotFoundError(err)) throw err
  }

  return { deletedIds }
}

export async function updateGmailLabelColor(
  auth: OAuth2Client,
  labelId: string,
  hexColor: string | null
): Promise<void> {
  const gmail = createGmailClient(auth)
  const mapped = hexColor ? mapHexToGmailLabelColor(hexColor) : null
  await gmail.users.labels.patch({
    userId: 'me',
    id: labelId,
    requestBody: {
      color: mapped ? mapped : undefined
    }
  })
}

export async function fetchGmailRawMessage(
  auth: OAuth2Client,
  remoteMessageId: string
): Promise<{ raw: Buffer; isRead: boolean; isStarred: boolean; internalDate?: Date } | null> {
  if (!remoteMessageId) return null
  const gmail = createGmailClient(auth)
  const res = await gmail.users.messages.get({
    userId: 'me',
    id: remoteMessageId,
    format: 'raw'
  })
  const rawBuf = decodeBase64UrlBuffer(res.data.raw)
  if (rawBuf.length === 0) return null
  const labelIds = res.data.labelIds || []
  const internalMs = res.data.internalDate ? Number(res.data.internalDate) : NaN
  return {
    raw: rawBuf,
    isRead: !labelIds.includes('UNREAD'),
    isStarred: labelIds.includes('STARRED'),
    internalDate: Number.isFinite(internalMs) ? new Date(internalMs) : undefined
  }
}

export async function insertGmailRawMessage(
  auth: OAuth2Client,
  opts: {
    raw: Buffer
    targetRole: Folder['role']
    targetFolderName?: string
    targetLabelId?: string
    isRead?: boolean
    isStarred?: boolean
    threadId?: string
  }
): Promise<{ ok: boolean; id?: string; threadId?: string; error?: string }> {
  const gmail = createGmailClient(auth)
  const labelIds: string[] = []

  if (opts.targetRole === 'inbox') {
    labelIds.push('INBOX')
  } else if (opts.targetRole === 'trash') {
    labelIds.push('TRASH')
  } else if (opts.targetRole === 'junk') {
    labelIds.push('SPAM')
  } else if (opts.targetRole === 'custom') {
    let labelId = opts.targetLabelId?.trim() || ''
    if (!labelId && opts.targetFolderName?.trim()) {
      const labelsRes = await gmail.users.labels.list({ userId: 'me' })
      const targetLow = opts.targetFolderName.trim().toLowerCase()
      const hit = (labelsRes.data.labels || []).find(
        (l) => l.id && (l.name?.toLowerCase() === targetLow || l.id.toLowerCase() === targetLow)
      )
      if (hit?.id) labelId = hit.id
    }
    if (!labelId) {
      return {
        ok: false,
        error: `Destination label "${opts.targetFolderName || 'custom'}" was not found in Gmail.`
      }
    }
    labelIds.push(labelId)
  }
  // archive -> no INBOX label (lives in All Mail)

  if (opts.isRead === false) labelIds.push('UNREAD')
  if (opts.isStarred === true) labelIds.push('STARRED')

  const res = await gmail.users.messages.insert({
    userId: 'me',
    internalDateSource: 'dateHeader',
    requestBody: {
      labelIds,
      ...(opts.threadId ? { threadId: opts.threadId } : {})
    },
    media: {
      mimeType: 'message/rfc822',
      body: Readable.from(opts.raw)
    }
  })

  return {
    ok: true,
    id: res.data.id || undefined,
    threadId: res.data.threadId || undefined
  }
}
