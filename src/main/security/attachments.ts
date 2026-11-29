import { basename, extname } from 'path'
import { createHash } from 'crypto'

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

const WINDOWS_RESERVED_FILENAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i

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
