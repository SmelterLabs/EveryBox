import { basename, extname, isAbsolute, join, normalize, sep } from 'path'
import { createHash } from 'crypto'
import { realpath } from 'fs/promises'
import { tmpdir } from 'os'

// Attachments fetched from mail are written here, one folder per attachment.
export const ATTACHMENT_CACHE_DIR = join(tmpdir(), 'everybox-attachments')

// The real path of a file inside the attachment cache, or null. The name is checked as text
// first, so a network path is refused before anything opens it; the real path is checked
// again so a link inside the cache cannot point elsewhere.
export async function attachmentCachePath(candidate: string): Promise<string | null> {
  const inside = (p: string, root: string): boolean => {
    const prefix = root.endsWith(sep) ? root : `${root}${sep}`
    return process.platform === 'win32' ? p.toLowerCase().startsWith(prefix.toLowerCase()) : p.startsWith(prefix)
  }
  if (!isAbsolute(candidate) || !inside(normalize(candidate), ATTACHMENT_CACHE_DIR)) return null
  const real = await Promise.all([realpath(candidate), realpath(ATTACHMENT_CACHE_DIR)]).catch(() => null)
  return real && inside(real[0], real[1]) ? real[0] : null
}

// The only types an attachment may be opened as straight from email: everyday documents
// without macros, images, audio, video and plain text. Anything else (scripts, shortcuts,
// installers, macro documents, web pages, disk images, archives the shell opens as folders)
// is shown in its folder instead, so a type nobody listed is never opened by default.
export const OPENS_DIRECTLY: ReadonlySet<string> = new Set([
  '.pdf',
  '.txt',
  '.csv',
  '.docx',
  '.xlsx',
  '.pptx',
  // Older Office formats: Office opens a file that carries the download mark in Protected View
  '.doc',
  '.xls',
  '.ppt',
  // Calendar invites and contact cards, which open in the calendar or contacts app
  '.ics',
  '.vcf',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
  '.heic',
  '.mp3',
  '.wav',
  '.m4a',
  '.aac',
  '.flac',
  '.ogg',
  '.mp4',
  '.mov',
  '.m4v',
  '.webm',
  '.avi',
  '.mkv'
])

const WINDOWS_RESERVED_FILENAME = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[1-9]|lpt[1-9])(\.|$)/i

// A file name that is safe to create in a folder of the app's choosing. Windows drops trailing
// dots and spaces when it opens a path, so the name never ends in a dot or in any blank or
// invisible character: the type that is checked is then the type of the file that opens.
export function sanitizeAttachmentFilename(raw: string | undefined): string {
  let name = basename(String(raw || 'attachment').normalize('NFKC'))
  if (name.length > 180) {
    const ext = extname(name).slice(0, 20)
    name = name.slice(0, 180 - ext.length) + ext
  }
  name = name
    // Control, format (direction overrides, zero-width) and other invisible characters, and
    // halves of a character pair split by the cut above
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/^[\s\p{Z}]+|[.\s\p{Z}]+$/gu, '')
  if (!name) return 'attachment'
  return WINDOWS_RESERVED_FILENAME.test(name) ? `_${name}` : name
}

// Name of the cache folder for one attachment: a hash of everything that identifies it, so a
// file cached for one email, folder or account is never served for another. 32 hex characters
// (128 bits) keep the folder short enough to leave room for a long file name on Windows.
export function attachmentCacheKey(input: {
  accountId: string
  remoteMessageId?: string
  remoteAttachmentId?: string
  folderRole?: string
  folderName?: string
  filename: string
}): string {
  const parts = [input.accountId, input.remoteMessageId, input.remoteAttachmentId, input.folderRole, input.folderName, input.filename]
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
}
