// How long a message may become by having its pictures written into it. A sender can name one picture any
// number of times, and the result is stored and handed to the window each time the conversation is opened.
export const MAX_INLINED_HTML_CHARS = 20 * 1024 * 1024
export const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024 // 4 MiB per inline image
export const MAX_INLINE_IMAGES_PER_MESSAGE = 20

export const SAFE_INLINE_IMAGE_MIME = /^image\/(png|jpeg|jpg|gif|webp|bmp|avif)$/i

export function isSafeInlineImageMime(mimeType: string): boolean {
  return SAFE_INLINE_IMAGE_MIME.test((mimeType || '').trim().split(';')[0].trim())
}

export function normalizeContentId(raw: string): string {
  return raw.trim().replace(/^<|>$/g, '').toLowerCase()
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

/**
 * Replaces `cid:` references with the data URL of their picture (keys as `normalizeContentId` gives them).
 * Every picture is filled in once; one that is there already and would take the message past
 * `MAX_INLINED_HTML_CHARS` by being repeated stays a reference.
 */
export function replaceCidImagesInHtml(
  bodyHtml: string,
  cidDataUrls: Map<string, string>
): { html: string; replacedCount: number } {
  if (!bodyHtml || cidDataUrls.size === 0) return { html: bodyHtml, replacedCount: 0 }
  let replacedCount = 0
  let length = bodyHtml.length
  const shown = new Set<string>()
  const isShown = (dataUrl: string): boolean => shown.has(dataUrl) || bodyHtml.includes(dataUrl)
  const html = bodyHtml.replace(/cid:([^"'\s)<>]+)/gi, (full, rawId: string) => {
    let decoded = rawId
    try {
      decoded = decodeURIComponent(rawId)
    } catch {
      // keep raw
    }
    const dataUrl = cidDataUrls.get(normalizeContentId(decoded))
    if (!dataUrl || (length + dataUrl.length - full.length > MAX_INLINED_HTML_CHARS && isShown(dataUrl))) return full
    shown.add(dataUrl)
    length += dataUrl.length - full.length
    replacedCount += 1
    return dataUrl
  })
  return { html, replacedCount }
}
