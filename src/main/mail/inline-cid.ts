import { randomUUID } from 'crypto'
import { readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Account, Attachment, Message, ThreadDetail } from '../../shared/types'
import type { GlassmailDB } from '../db/database'
import { getGoogleOAuthClientSecret, type SecretStore } from '../security/secrets'
import { getAuthorizedGoogleClient } from './gmail-oauth'
import { fetchGmailAttachment } from './gmail-sync'
import { fetchImapAttachment } from './imap-sync'
import { saveOutlookComAttachment } from './outlook-com-sync'

export const SAFE_INLINE_IMAGE_MIME = /^image\/(png|jpeg|jpg|gif|webp|bmp|avif)$/i
export const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024 // 4 MiB per inline image
const MAX_INLINE_IMAGES_PER_MESSAGE = 20

// Matches an `<img ... src="data:image/..."` tag that was truncated before its closing quote & `>`
// by an earlier version of stripTrackingPixels (which capped returned tags at 4096 bytes).
// `[^<>]` keeps each try inside one tag, so repeated unterminated `<img ` stays linear.
const TRUNCATED_DATA_IMG_RE = /<img\b[^<>]*\bsrc=["']data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,[A-Za-z0-9+/=\s]*(?=<)/gi

export function normalizeContentId(raw: string): string {
  return raw.trim().replace(/^<|>$/g, '').toLowerCase()
}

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

export function repairTruncatedDataImageTags(
  bodyHtml: string,
  replacementDataUrls: string[]
): { html: string; replacedCount: number } {
  if (!bodyHtml || replacementDataUrls.length === 0) return { html: bodyHtml, replacedCount: 0 }
  let idx = 0
  let replacedCount = 0
  TRUNCATED_DATA_IMG_RE.lastIndex = 0
  const html = bodyHtml.replace(TRUNCATED_DATA_IMG_RE, (full) => {
    const dataUrl = replacementDataUrls[idx]
    if (!dataUrl) return full
    idx += 1
    replacedCount += 1
    return `<img src="${dataUrl}" style="max-width:100%;height:auto;display:block;" />`
  })
  return { html, replacedCount }
}

export function replaceCidImagesInHtml(
  bodyHtml: string,
  cidDataUrls: Map<string, string>
): { html: string; replacedCount: number } {
  if (!bodyHtml || cidDataUrls.size === 0) return { html: bodyHtml, replacedCount: 0 }
  let replacedCount = 0
  const html = bodyHtml.replace(/cid:([^"'\s)<>]+)/gi, (full, rawId: string) => {
    let decoded = rawId
    try {
      decoded = decodeURIComponent(rawId)
    } catch {
      // keep raw
    }
    const key = normalizeContentId(decoded)
    const dataUrl = cidDataUrls.get(key)
    if (!dataUrl) return full
    replacedCount += 1
    return dataUrl
  })
  return { html, replacedCount }
}

async function fetchAttachmentBuffer(
  account: Account,
  msg: Message,
  att: Attachment,
  secrets: SecretStore,
  getGmailAuth: () => ReturnType<typeof getAuthorizedGoogleClient>
): Promise<Buffer | null> {
  if (account.provider === 'gmail' && msg.remoteId && att.remoteAttachmentId) {
    const auth = await getGmailAuth()
    if (auth) {
      return fetchGmailAttachment(auth, msg.remoteId, att.remoteAttachmentId)
    }
    return null
  }
  if (account.provider === 'imap' && msg.remoteId && att.filename) {
    const uid = Number(msg.remoteId)
    if (Number.isFinite(uid) && uid > 0) {
      return fetchImapAttachment(account, secrets, {
        uid,
        folderRole: msg.folderRole || 'inbox',
        folderName: msg.folderName,
        filename: att.filename
      })
    }
    return null
  }
  if (account.provider === 'outlook-local' && msg.remoteId && att.filename) {
    const tempPath = join(tmpdir(), `everybox-cid-${randomUUID()}.bin`)
    try {
      const res = await saveOutlookComAttachment(msg.remoteId, att.filename, tempPath)
      if (!res.ok) return null
      return await readFile(tempPath)
    } catch {
      return null
    } finally {
      await rm(tempPath, { force: true }).catch(() => {})
    }
  }
  return null
}

/**
 * Resolves `cid:` inline raster images (and repairs any previously truncated `data:image/` tags)
 * in a thread's HTML messages on demand and persists the rewritten `body_html` in SQLite so
 * subsequent opens are instant and offline-ready.
 */
export async function resolveInlineCidImagesForThread(
  detail: ThreadDetail | null,
  db: GlassmailDB,
  secrets: SecretStore
): Promise<ThreadDetail | null> {
  if (!detail || !detail.messages || detail.messages.length === 0) return detail

  const account = db.getAccount(detail.accountId)
  if (!account || account.isDemo) return detail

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

  for (const msg of detail.messages) {
    if (!msg.bodyHtml) continue
    const hasCid = /cid:/i.test(msg.bodyHtml)
    const hasTruncatedDataImg = hasTruncatedDataImageTag(msg.bodyHtml)
    if (!hasCid && !hasTruncatedDataImg) continue

    let updatedHtml = msg.bodyHtml
    let changed = false

    if (hasCid) {
      const referenced = extractReferencedCidIds(updatedHtml)
      if (referenced.size > 0) {
        const candidates = (msg.attachments || [])
          .filter((att) => {
            if (!att.contentId) return false
            if (!isSafeInlineImageMime(att.mimeType)) return false
            if (att.size && att.size > MAX_INLINE_IMAGE_BYTES) return false
            return referenced.has(normalizeContentId(att.contentId))
          })
          .slice(0, MAX_INLINE_IMAGES_PER_MESSAGE)

        if (candidates.length > 0) {
          const cidDataUrls = new Map<string, string>()
          await Promise.allSettled(
            candidates.map(async (att) => {
              const mime = att.mimeType.trim().split(';')[0].trim().toLowerCase()
              const key = normalizeContentId(att.contentId!)
              const buf = await fetchAttachmentBuffer(account, msg, att, secrets, getGmailAuth)
              if (buf && buf.length > 0 && buf.length <= MAX_INLINE_IMAGE_BYTES) {
                cidDataUrls.set(key, `data:${mime};base64,${buf.toString('base64')}`)
              }
            })
          )
          if (cidDataUrls.size > 0) {
            const { html, replacedCount } = replaceCidImagesInHtml(updatedHtml, cidDataUrls)
            if (replacedCount > 0) {
              updatedHtml = html
              changed = true
            }
          }
        }
      }
    }

    if (hasTruncatedDataImageTag(updatedHtml)) {
      const inlineImages = (msg.attachments || [])
        .filter((att) => {
          if (!att.isInline && !att.contentId) return false
          if (!isSafeInlineImageMime(att.mimeType)) return false
          if (att.size && att.size > MAX_INLINE_IMAGE_BYTES) return false
          return true
        })
        .slice(0, MAX_INLINE_IMAGES_PER_MESSAGE)

      if (inlineImages.length > 0) {
        const dataUrls: string[] = []
        for (const att of inlineImages) {
          const mime = att.mimeType.trim().split(';')[0].trim().toLowerCase()
          const buf = await fetchAttachmentBuffer(account, msg, att, secrets, getGmailAuth)
          if (buf && buf.length > 0 && buf.length <= MAX_INLINE_IMAGE_BYTES) {
            dataUrls.push(`data:${mime};base64,${buf.toString('base64')}`)
          }
        }
        if (dataUrls.length > 0) {
          const { html, replacedCount } = repairTruncatedDataImageTags(updatedHtml, dataUrls)
          if (replacedCount > 0) {
            updatedHtml = html
            changed = true
          }
        }
      }
    }

    if (changed) {
      msg.bodyHtml = updatedHtml
      try {
        db.updateMessageBodyHtml(msg.id, updatedHtml)
      } catch {
        // Non-fatal: still return resolved HTML for this view
      }
    }
  }

  return detail
}
