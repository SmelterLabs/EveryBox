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
  return Object.hasOwn(MIME_TO_EXT, base) ? MIME_TO_EXT[base] : ''
}

/**
 * The lowercase dotted extension (e.g. ".pdf") the file will be saved with: the name is cleaned like
 * sanitizeAttachmentFilename in the main process does. The sender's MIME type counts only when the name has
 * no extension at all, so it never covers up another type.
 */
export function resolveAttachmentExtension(filename: string, mimeType?: string | null): string {
  const name = (filename || '')
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu, '')
    .replace(/^[\s\p{Z}]+|[.\s\p{Z}]+$/gu, '')
  const lastDot = name.lastIndexOf('.')
  if (lastDot <= 0) return extensionFromMimeType(mimeType)
  const extension = name.slice(lastDot).toLowerCase()
  return /^\.[a-z0-9]{1,12}$/.test(extension) ? extension : ''
}
