import { randomUUID } from 'crypto'
import { readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Account, Attachment, Message, ThreadDetail } from '../../shared/types'
import type { GlassmailDB } from '../db/database'
import { getGoogleOAuthClientSecret, type SecretStore } from '../security/secrets'
import { MAX_INLINED_HTML_CHARS, normalizeContentId, replaceCidImagesInHtml } from './cid-html'
import { getAuthorizedGoogleClient } from './gmail-oauth'
import { fetchGmailAttachment } from './gmail-sync'
import { fetchImapInlineImages } from './imap-sync'
import { createGraphClient, GRAPH_BATCH_MAX_REQUESTS, graphBatch } from './microsoft-graph'
import { fetchMicrosoftAttachment } from './microsoft-sync'
import { saveOutlookComAttachmentsBatch } from './outlook-com-sync'

export { MAX_INLINED_HTML_CHARS, normalizeContentId, replaceCidImagesInHtml }

export const SAFE_INLINE_IMAGE_MIME = /^image\/(png|jpeg|jpg|gif|webp|bmp|avif)$/i
export const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024 // 4 MiB per inline image
const MAX_INLINE_IMAGES_PER_MESSAGE = 20

// Matches an `<img ... src="data:image/..."` tag that was truncated before its closing quote & `>`
// by an earlier version of stripTrackingPixels (which capped returned tags at 4096 bytes).
// `[^<>]` keeps each try inside one tag, so repeated unterminated `<img ` stays linear.
const TRUNCATED_DATA_IMG_RE = /<img\b[^<>]*\bsrc=["']data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,[A-Za-z0-9+/=\s]*(?=<)/gi

export function isSafeInlineImageMime(mimeType: string): boolean {
  return SAFE_INLINE_IMAGE_MIME.test((mimeType || '').trim().split(';')[0].trim())
}

export function extractReferencedCidIds(bodyHtml: string): Set<string> {
  const ids = new Set<string>()
  if (!bodyHtml || !/cid:/i.test(bodyHtml)) return ids
  const re = /cid:([^"'\s)<>]+)/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(bodyHtml)) !== null) {
    let raw = m[1]
    try {
      raw = decodeURIComponent(raw)
    } catch {
      // keep raw
    }
    const norm = normalizeContentId(raw)
    if (norm) ids.add(norm)
  }
  return ids
}

export function hasTruncatedDataImageTag(bodyHtml: string): boolean {
  if (!bodyHtml || !bodyHtml.includes('data:image/')) return false
  TRUNCATED_DATA_IMG_RE.lastIndex = 0
  return TRUNCATED_DATA_IMG_RE.test(bodyHtml)
}

// A cut-off tag is replaced by the next picture. Those left over when the pictures run out are removed: a
// browser cannot show them, a sender can write any number of them, and each would start this work again.
export function repairTruncatedDataImageTags(
  bodyHtml: string,
  replacementDataUrls: string[]
): { html: string; replacedCount: number } {
  if (!bodyHtml || replacementDataUrls.length === 0) return { html: bodyHtml, replacedCount: 0 }
  let idx = 0
  let replacedCount = 0
  let length = bodyHtml.length
  TRUNCATED_DATA_IMG_RE.lastIndex = 0
  const html = bodyHtml.replace(TRUNCATED_DATA_IMG_RE, () => {
    const dataUrl = replacementDataUrls[idx]
    if (!dataUrl || length + dataUrl.length > MAX_INLINED_HTML_CHARS) return ''
    idx += 1
    length += dataUrl.length
    replacedCount += 1
    return `<img src="${dataUrl}" style="max-width:100%;height:auto;display:block;" />`
  })
  return { html, replacedCount }
}

// Fetches the given inline images of one message, keyed by attachment id.
async function fetchInlineImages(
  account: Account,
  msg: Message,
  images: Attachment[],
  secrets: SecretStore,
  getGmailAuth: () => ReturnType<typeof getAuthorizedGoogleClient>
): Promise<Map<string, Buffer>> {
  const found = new Map<string, Buffer>()
  if (account.provider === 'imap') {
    // One connection, and only the image parts themselves, matched by Content-ID
    const byCid = await fetchImapInlineImages(account, secrets, {
      uid: Number(msg.remoteId),
      folderRole: msg.folderRole || 'inbox',
      folderName: msg.folderName,
      contentIds: new Set(images.flatMap((att) => (att.contentId ? [normalizeContentId(att.contentId)] : []))),
      maxBytes: MAX_INLINE_IMAGE_BYTES,
      known: { messageId: msg.messageIdHeader, sender: msg.from?.email, draft: msg.isDraft }
    })
    for (const att of images) {
      const buf = att.contentId ? byCid.get(normalizeContentId(att.contentId)) : undefined
      if (buf) found.set(att.id, buf)
    }
    return found
  }

  if (account.provider === 'microsoft' && msg.remoteId) {
    const eligible = images.filter((att) => Boolean(att.remoteAttachmentId))
    if (eligible.length === 0) return found
    const graph = createGraphClient(account.id, secrets)
    const basePath = `/me/messages/${encodeURIComponent(msg.remoteId)}`

    // Split /$batch groups so each stays <= 20 sub-requests and <= 4 MiB cumulative attachment size
    const groups: Attachment[][] = []
    let curGroup: Attachment[] = []
    let curBytes = 0
    for (const att of eligible) {
      const estSize = att.size && att.size > 0 ? att.size : 0
      if (
        curGroup.length >= GRAPH_BATCH_MAX_REQUESTS ||
        (curGroup.length > 0 && curBytes + estSize > MAX_INLINE_IMAGE_BYTES)
      ) {
        groups.push(curGroup)
        curGroup = []
        curBytes = 0
      }
      curGroup.push(att)
      curBytes += estSize
    }
    if (curGroup.length > 0) groups.push(curGroup)

    const fallbackAtts: Attachment[] = []
    for (const group of groups) {
      const batchRes = await graphBatch(
        graph,
        group.map((att, idx) => ({
          id: String(idx),
          method: 'GET',
          url: `${basePath}/attachments/${encodeURIComponent(att.remoteAttachmentId!)}?$select=contentBytes`
        })),
        { concurrency: 2 }
      )
      for (let idx = 0; idx < group.length; idx++) {
        const att = group[idx]
        const resp = batchRes.get(String(idx))
        if (!resp) {
          fallbackAtts.push(att)
          continue
        }
        if (resp.status === 404 || resp.status === 410) continue
        if (resp.status >= 200 && resp.status < 300) {
          const b64 = (resp.body as { contentBytes?: unknown } | undefined)?.contentBytes
          if (typeof b64 === 'string' && b64.length > 0) {
            const buf = Buffer.from(b64, 'base64')
            if (buf.length > 0 && buf.length <= MAX_INLINE_IMAGE_BYTES) found.set(att.id, buf)
            continue
          }
          fallbackAtts.push(att)
          continue
        }
        if (resp.status === 400) {
          fallbackAtts.push(att)
        }
      }
    }

    if (fallbackAtts.length > 0) {
      await Promise.all(
        fallbackAtts.map(async (att) => {
          const buf = await fetchMicrosoftAttachment(graph, msg.remoteId, att.remoteAttachmentId!).catch(() => null)
          if (buf && buf.length > 0 && buf.length <= MAX_INLINE_IMAGE_BYTES) found.set(att.id, buf)
        })
      )
    }
    return found
  }

  if (account.provider === 'outlook-local' && msg.remoteId) {
    const eligible = images.filter((att) => Boolean(att.filename))
    if (eligible.length === 0) return found
    const plan = eligible.map((att) => ({
      att,
      tempPath: join(tmpdir(), `everybox-cid-${randomUUID()}.bin`)
    }))
    try {
      const outcomes = await saveOutlookComAttachmentsBatch(
        msg.remoteId,
        plan.map(({ att, tempPath }) => ({
          id: att.id,
          filename: att.filename,
          destPath: tempPath,
          contentId: att.contentId ? normalizeContentId(att.contentId) : undefined
        }))
      )
      for (const { att, tempPath } of plan) {
        if (!outcomes.get(att.id)?.ok) continue
        const buf = await readFile(tempPath).catch(() => null)
        if (buf && buf.length > 0 && buf.length <= MAX_INLINE_IMAGE_BYTES) found.set(att.id, buf)
      }
    } finally {
      await Promise.all(plan.map(({ tempPath }) => rm(tempPath, { force: true })))
    }
    return found
  }

  for (const att of images) {
    let buf: Buffer | null = null
    if (account.provider === 'gmail' && msg.remoteId && att.remoteAttachmentId) {
      const auth = await getGmailAuth()
      if (auth) buf = await fetchGmailAttachment(auth, msg.remoteId, att.remoteAttachmentId)
    }
    if (buf && buf.length > 0 && buf.length <= MAX_INLINE_IMAGE_BYTES) found.set(att.id, buf)
  }
  return found
}

// When the pictures of a message were last fetched. A message that still names pictures after that (one could
// not be fetched, or the message is as long as it may get) is not tried again until LOOKUP_RETRY_MS has
// passed, so a broken or hostile message is not refetched on every open.
const lastLookups = new Map<string, number>()
const LOOKUP_RETRY_MS = 30 * 60_000
// A thread that is still being resolved; another open of it waits for that work instead of fetching again.
const inFlight = new Map<string, Promise<ThreadDetail | null>>()

/**
 * Resolves `cid:` inline raster images (and repairs any previously truncated `data:image/` tags)
 * in a thread's HTML messages on demand and persists the rewritten `body_html` in SQLite so
 * subsequent opens are instant and offline-ready.
 */
export function resolveInlineCidImagesForThread(
  detail: ThreadDetail | null,
  db: GlassmailDB,
  secrets: SecretStore
): Promise<ThreadDetail | null> {
  if (!detail || !detail.messages || detail.messages.length === 0) return Promise.resolve(detail)
  const running = inFlight.get(detail.id)
  if (running) return running

  const account = db.getAccount(detail.accountId)
  if (!account || account.isDemo) return Promise.resolve(detail)

  let gmailAuthPromise: ReturnType<typeof getAuthorizedGoogleClient> | null = null
  const getGmailAuth = () => {
    if (!gmailAuthPromise) {
      const settings = db.getSettings()
      gmailAuthPromise = getAuthorizedGoogleClient(
        account.id,
        settings.googleOAuthClientId || '',
        getGoogleOAuthClientSecret(settings, secrets),
        secrets
      )
    }
    return gmailAuthPromise
  }

  const job = (async () => {
    for (const msg of detail.messages) {
      if (!msg.bodyHtml) continue
      const triedAt = lastLookups.get(msg.id)
      if (triedAt !== undefined && Date.now() - triedAt < LOOKUP_RETRY_MS) continue
      const referenced = extractReferencedCidIds(msg.bodyHtml)
      const truncated = hasTruncatedDataImageTag(msg.bodyHtml)
      if (referenced.size === 0 && !truncated) continue

      const images = (msg.attachments || []).filter(
        (att) => isSafeInlineImageMime(att.mimeType) && !(att.size && att.size > MAX_INLINE_IMAGE_BYTES)
      )
      const cidImages = images
        .filter((att) => att.contentId && referenced.has(normalizeContentId(att.contentId)))
        .slice(0, MAX_INLINE_IMAGES_PER_MESSAGE)
      const repairImages = truncated
        ? images.filter((att) => att.isInline || att.contentId).slice(0, MAX_INLINE_IMAGES_PER_MESSAGE)
        : []
      const wanted = Array.from(new Set([...cidImages, ...repairImages]))
      if (wanted.length === 0) continue

      // A failed fetch only leaves the images out; the thread still opens
      const buffers = await fetchInlineImages(account, msg, wanted, secrets, getGmailAuth).catch(
        () => new Map<string, Buffer>()
      )
      if (lastLookups.size > 5000) lastLookups.clear()
      lastLookups.set(msg.id, Date.now())
      const dataUrl = (att: Attachment): string[] => {
        const buf = buffers.get(att.id)
        const rawMime = att.mimeType.trim().split(';')[0].trim().toLowerCase()
        const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime
        return buf ? [`data:${mime};base64,${buf.toString('base64')}`] : []
      }

      let updatedHtml = replaceCidImagesInHtml(
        msg.bodyHtml,
        new Map(cidImages.flatMap((att) => dataUrl(att).map((url) => [normalizeContentId(att.contentId!), url] as const)))
      ).html
      if (truncated) updatedHtml = repairTruncatedDataImageTags(updatedHtml, repairImages.flatMap(dataUrl)).html

      if (updatedHtml !== msg.bodyHtml) {
        msg.bodyHtml = updatedHtml
        try {
          db.updateMessageBodyHtml(msg.id, updatedHtml)
        } catch {
          // Non-fatal: still return resolved HTML for this view
        }
      }
    }
    return detail
  })().finally(() => inFlight.delete(detail.id))
  inFlight.set(detail.id, job)
  return job
}
