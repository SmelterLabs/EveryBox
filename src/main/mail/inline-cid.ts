import type { ThreadDetail } from '../../shared/types'
import type { GlassmailDB } from '../db/database'
import { getGoogleOAuthClientSecret, type SecretStore } from '../security/secrets'
import { getAuthorizedGoogleClient } from './gmail-oauth'
import { fetchGmailAttachment } from './gmail-sync'
import { fetchImapAttachment } from './imap-sync'

export const SAFE_INLINE_IMAGE_MIME = /^image\/(png|jpeg|jpg|gif|webp|bmp|avif)$/i
export const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024 // 4 MiB per inline image
const MAX_INLINE_IMAGES_PER_MESSAGE = 20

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

/**
 * Resolves `cid:` inline raster images in a thread's HTML messages on demand and persists
 * the rewritten `body_html` in SQLite so subsequent opens are instant and offline-ready.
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
    if (!msg.bodyHtml || !/cid:/i.test(msg.bodyHtml)) continue
    const referenced = extractReferencedCidIds(msg.bodyHtml)
    if (referenced.size === 0) continue

    const candidates = (msg.attachments || [])
      .filter((att) => {
        if (!att.contentId) return false
        if (!isSafeInlineImageMime(att.mimeType)) return false
        if (att.size && att.size > MAX_INLINE_IMAGE_BYTES) return false
        return referenced.has(normalizeContentId(att.contentId))
      })
      .slice(0, MAX_INLINE_IMAGES_PER_MESSAGE)

    if (candidates.length === 0) continue

    const cidDataUrls = new Map<string, string>()

    await Promise.allSettled(
      candidates.map(async (att) => {
        const mime = att.mimeType.trim().split(';')[0].trim().toLowerCase()
        const key = normalizeContentId(att.contentId!)
        let buf: Buffer | null = null

        if (account.provider === 'gmail' && msg.remoteId && att.remoteAttachmentId) {
          const auth = await getGmailAuth()
          if (auth) {
            buf = await fetchGmailAttachment(auth, msg.remoteId, att.remoteAttachmentId)
          }
        } else if (account.provider === 'imap' && msg.remoteId && att.filename) {
          const uid = Number(msg.remoteId)
          if (Number.isFinite(uid) && uid > 0) {
            buf = await fetchImapAttachment(account, secrets, {
              uid,
              folderRole: msg.folderRole || 'inbox',
              folderName: msg.folderName,
              filename: att.filename
            })
          }
        }

        if (buf && buf.length > 0 && buf.length <= MAX_INLINE_IMAGE_BYTES) {
          cidDataUrls.set(key, `data:${mime};base64,${buf.toString('base64')}`)
        }
      })
    )

    if (cidDataUrls.size === 0) continue

    const { html, replacedCount } = replaceCidImagesInHtml(msg.bodyHtml, cidDataUrls)
    if (replacedCount > 0) {
      msg.bodyHtml = html
      try {
        db.updateMessageBodyHtml(msg.id, html)
      } catch {
        // Non-fatal: still return resolved HTML for this view
      }
    }
  }

  return detail
}
