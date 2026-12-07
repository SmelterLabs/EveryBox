const MIME_TO_EXT: Record<string, string> = {
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/html': '.html',
  'text/csv': '.csv',
  'text/calendar': '.ics',
  'application/ics': '.ics',
  'text/vcard': '.vcf',
  'text/x-vcard': '.vcf',
  'text/markdown': '.md',
  'application/json': '.json',
  'application/xml': '.xml',
  'text/xml': '.xml',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/rtf': '.rtf',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'application/x-7z-compressed': '.7z',
  'application/vnd.rar': '.rar',
  'application/gzip': '.gz',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'image/heic': '.heic',
  'image/avif': '.avif',
  'image/tiff': '.tiff',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/mp4': '.m4a',
  'audio/ogg': '.ogg',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'message/rfc822': '.eml'
}

/**
 * Returns a lowercase dotted extension (e.g. ".pdf", ".txt") for a known MIME type,
 * or "" when unknown / generic.
 */
export function extensionFromMimeType(mimeType?: string | null): string {
  if (!mimeType) return ''
  const base = mimeType.split(';')[0].trim().toLowerCase()
  return MIME_TO_EXT[base] || ''
}

/**
 * Extracts a clean lowercase dotted extension (e.g. ".pdf") from a filename,
 * falling back to the attachment's MIME type when the filename has no extension.
 */
export function resolveAttachmentExtension(filename: string, mimeType?: string | null): string {
  const trimmed = (filename || '').trim()
  const lastDot = trimmed.lastIndexOf('.')
  if (lastDot > 0 && lastDot < trimmed.length - 1) {
    const candidate = trimmed.slice(lastDot).toLowerCase()
    if (/^\.[a-z0-9]{1,12}$/.test(candidate)) {
      return candidate
    }
  }
  return extensionFromMimeType(mimeType)
}
