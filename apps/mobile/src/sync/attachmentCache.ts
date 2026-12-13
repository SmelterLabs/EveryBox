import { sha256 } from '@noble/hashes/sha2'

type LegacyFileSystemModule = typeof import('expo-file-system/legacy')
let cachedLegacyFs: LegacyFileSystemModule | null = null
function getLegacyFs(): LegacyFileSystemModule {
  if (!cachedLegacyFs) {
    // Lazy-loaded so Node/Vitest environments that inject an AttachmentFsAdapter
    // never pull in expo-modules-core / react-native at import time.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cachedLegacyFs = require('expo-file-system/legacy') as LegacyFileSystemModule
  }
  return cachedLegacyFs
}

export const ATTACHMENT_CACHE_MAX_BYTES = 100 * 1024 * 1024 // 100 MB LRU budget
export const MAX_OUTBOUND_ATTACHMENTS_BYTES = 25 * 1024 * 1024 // 25 MB Compose guardrail

/**
 * Safe file extensions that may be handed off directly via Android ACTION_VIEW (FileProvider).
 * Mirrors `src/main/security/attachments.ts` OPENS_DIRECTLY allowlist.
 * Any other extension (executables, APKs, scripts, HTML, archives, unknown) falls back to Share/Save.
 */
export const OPENS_DIRECTLY: ReadonlySet<string> = new Set([
  '.pdf',
  '.txt',
  '.csv',
  '.docx',
  '.xlsx',
  '.pptx',
  '.doc',
  '.xls',
  '.ppt',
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

const WINDOWS_RESERVED_FILENAME =
  /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[1-9]|lpt[1-9])(\.|$)/i

function extractBasename(raw: string): string {
  const normalized = raw.replace(/\\/g, '/')
  const parts = normalized.split('/').filter((p) => p.length > 0)
  return parts.length > 0 ? parts[parts.length - 1] : 'attachment'
}

export function extractExtension(filename: string): string {
  const base = extractBasename(filename)
  const dotIdx = base.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx === base.length - 1) return ''
  return base.slice(dotIdx).toLowerCase()
}

/**
 * Sanitizes an untrusted attachment filename before writing to disk.
 * Mirrors `sanitizeAttachmentFilename` in `src/main/security/attachments.ts`.
 */
export function sanitizeAttachmentFilename(raw: string | undefined): string {
  let name = extractBasename(String(raw || 'attachment').normalize('NFKC'))
  if (name.length > 180) {
    const ext = extractExtension(name).slice(0, 20)
    name = name.slice(0, 180 - ext.length) + ext
  }
  name = name
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/^[\s\p{Z}]+|[.\s\p{Z}]+$/gu, '')
  if (!name || name === '.' || name === '..') return 'attachment'
  return WINDOWS_RESERVED_FILENAME.test(name) ? `_${name}` : name
}

export function canOpenAttachmentDirectly(filename: string): boolean {
  const safe = sanitizeAttachmentFilename(filename)
  const ext = extractExtension(safe)
  return Boolean(ext && OPENS_DIRECTLY.has(ext))
}

export function formatAttachmentBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function buildAttachmentCacheKey(input: {
  accountId: string
  messageId: string
  attachmentId?: string
  partId?: string
  filename: string
}): string {
  const payload = JSON.stringify([
    input.accountId,
    input.messageId,
    input.attachmentId || '',
    input.partId || '',
    input.filename
  ])
  const bytes = new Uint8Array(payload.length)
  for (let i = 0; i < payload.length; i++) {
    bytes[i] = payload.charCodeAt(i) & 0xff
  }
  const digest = sha256(bytes)
  let hex = ''
  for (let i = 0; i < 16; i++) {
    hex += digest[i].toString(16).padStart(2, '0')
  }
  return hex
}

export interface StagedOutboundAttachment {
  id: string
  filename: string
  mimeType: string
  size: number
  /** `file://...` URI for Expo FileSystem / Sharing */
  localUri: string
  /** Plain filesystem path without `file://` prefix for native Kotlin SMTP streaming */
  localPath: string
}

export interface AttachmentFsAdapter {
  cacheDirectory: string | null
  documentDirectory: string | null
  getInfoAsync(uri: string): Promise<{ exists: boolean; size?: number; isDirectory?: boolean }>
  makeDirectoryAsync(uri: string, opts?: { intermediates?: boolean }): Promise<void>
  readAsStringAsync(uri: string, opts?: { encoding?: 'utf8' | 'base64' }): Promise<string>
  writeAsStringAsync(uri: string, contents: string, opts?: { encoding?: 'utf8' | 'base64' }): Promise<void>
  copyAsync(opts: { from: string; to: string }): Promise<void>
  deleteAsync(uri: string, opts?: { idempotent?: boolean }): Promise<void>
}

const defaultFsAdapter: AttachmentFsAdapter = {
  get cacheDirectory() {
    return getLegacyFs().cacheDirectory
  },
  get documentDirectory() {
    return getLegacyFs().documentDirectory
  },
  getInfoAsync: (uri) => getLegacyFs().getInfoAsync(uri),
  makeDirectoryAsync: (uri, opts) => getLegacyFs().makeDirectoryAsync(uri, opts),
  readAsStringAsync: (uri, opts) => {
    const fs = getLegacyFs()
    return fs.readAsStringAsync(uri, {
      encoding: opts?.encoding === 'base64' ? fs.EncodingType.Base64 : fs.EncodingType.UTF8
    })
  },
  writeAsStringAsync: (uri, contents, opts) => {
    const fs = getLegacyFs()
    return fs.writeAsStringAsync(uri, contents, {
      encoding: opts?.encoding === 'base64' ? fs.EncodingType.Base64 : fs.EncodingType.UTF8
    })
  },
  copyAsync: (opts) => getLegacyFs().copyAsync(opts),
  deleteAsync: (uri, opts) => getLegacyFs().deleteAsync(uri, opts)
}

let activeFs: AttachmentFsAdapter = defaultFsAdapter

export function setAttachmentFsAdapterForTests(adapter: AttachmentFsAdapter | null): void {
  activeFs = adapter ?? defaultFsAdapter
}

export function fileUriToNativePath(uri: string): string {
  if (uri.startsWith('file://')) {
    return decodeURIComponent(uri.slice('file://'.length))
  }
  return uri
}

function ensureTrailingSlash(dir: string): string {
  return dir.endsWith('/') ? dir : `${dir}/`
}

function getCacheRootDir(): string {
  const base = activeFs.cacheDirectory || activeFs.documentDirectory
  if (!base) {
    throw new Error('Local storage directory is unavailable.')
  }
  return `${ensureTrailingSlash(base)}everybox-attachments/`
}

function getOutboxStagingRootDir(): string {
  const base = activeFs.documentDirectory || activeFs.cacheDirectory
  if (!base) {
    throw new Error('Persistent document directory is unavailable.')
  }
  return `${ensureTrailingSlash(base)}everybox-outbox-attachments/`
}

interface CacheIndexEntry {
  key: string
  fileUri: string
  dirUri: string
  filename: string
  size: number
  lastAccessedAt: number
}

interface CacheIndex {
  entries: Record<string, CacheIndexEntry>
}

async function readCacheIndex(): Promise<CacheIndex> {
  const indexUri = `${getCacheRootDir()}index.json`
  try {
    const info = await activeFs.getInfoAsync(indexUri)
    if (!info.exists) return { entries: {} }
    const raw = await activeFs.readAsStringAsync(indexUri, { encoding: 'utf8' })
    const parsed = JSON.parse(raw) as Partial<CacheIndex>
    if (parsed && typeof parsed.entries === 'object' && parsed.entries !== null) {
      return { entries: parsed.entries as Record<string, CacheIndexEntry> }
    }
  } catch {
    // Corrupted or missing index — rebuild cleanly
  }
  return { entries: {} }
}

async function writeCacheIndex(index: CacheIndex): Promise<void> {
  const root = getCacheRootDir()
  await activeFs.makeDirectoryAsync(root, { intermediates: true })
  await activeFs.writeAsStringAsync(`${root}index.json`, JSON.stringify(index), { encoding: 'utf8' })
}

export async function getCachedAttachmentUri(key: string): Promise<string | null> {
  try {
    const index = await readCacheIndex()
    const entry = index.entries[key]
    if (!entry) return null
    const info = await activeFs.getInfoAsync(entry.fileUri)
    if (!info.exists || (typeof info.size === 'number' && info.size === 0 && entry.size > 0)) {
      delete index.entries[key]
      await writeCacheIndex(index).catch(() => {})
      return null
    }
    entry.lastAccessedAt = Date.now()
    await writeCacheIndex(index).catch(() => {})
    return entry.fileUri
  } catch {
    return null
  }
}

export async function isAttachmentKeyCached(key: string): Promise<boolean> {
  try {
    const index = await readCacheIndex()
    const entry = index.entries[key]
    if (!entry) return false
    const info = await activeFs.getInfoAsync(entry.fileUri)
    return Boolean(info.exists)
  } catch {
    return false
  }
}

export async function prepareNativeCacheDestination(
  key: string,
  filename: string
): Promise<{ fileUri: string; dirUri: string; nativePath: string; safeName: string }> {
  const safeName = sanitizeAttachmentFilename(filename)
  const dirUri = `${getCacheRootDir()}${key}/`
  await activeFs.makeDirectoryAsync(dirUri, { intermediates: true })
  const fileUri = `${dirUri}${safeName}`
  return {
    fileUri,
    dirUri,
    nativePath: fileUriToNativePath(fileUri),
    safeName
  }
}

export async function evictLruCacheIfNeeded(
  maxBytes = ATTACHMENT_CACHE_MAX_BYTES,
  protectedKey?: string
): Promise<{ evictedKeys: string[]; totalBytes: number }> {
  const index = await readCacheIndex()
  const entries = Object.values(index.entries)
  let totalBytes = entries.reduce((sum, e) => sum + Math.max(0, e.size || 0), 0)
  const evictedKeys: string[] = []

  if (totalBytes <= maxBytes) {
    return { evictedKeys, totalBytes }
  }

  // Sort oldest-accessed first (LRU)
  entries.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt)

  for (const entry of entries) {
    if (totalBytes <= maxBytes) break
    if (protectedKey && entry.key === protectedKey) continue
    try {
      await activeFs.deleteAsync(entry.dirUri, { idempotent: true })
    } catch {
      // Best-effort file cleanup
    }
    delete index.entries[entry.key]
    totalBytes = Math.max(0, totalBytes - Math.max(0, entry.size || 0))
    evictedKeys.push(entry.key)
  }

  await writeCacheIndex(index)
  return { evictedKeys, totalBytes }
}

export async function recordCachedAttachment(
  key: string,
  fileUri: string,
  dirUri: string,
  safeName: string,
  sizeBytes?: number,
  maxBytes = ATTACHMENT_CACHE_MAX_BYTES
): Promise<{ fileUri: string; size: number }> {
  let size = typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) ? sizeBytes : 0
  if (size <= 0) {
    const info = await activeFs.getInfoAsync(fileUri)
    size = typeof info.size === 'number' ? info.size : 0
  }
  const index = await readCacheIndex()
  index.entries[key] = {
    key,
    fileUri,
    dirUri,
    filename: safeName,
    size,
    lastAccessedAt: Date.now()
  }
  await writeCacheIndex(index)
  await evictLruCacheIfNeeded(maxBytes, key)
  return { fileUri, size }
}

export async function writeBase64ToCache(
  key: string,
  filename: string,
  contentBase64: string,
  sizeBytes?: number,
  maxBytes = ATTACHMENT_CACHE_MAX_BYTES
): Promise<{ fileUri: string; safeName: string; size: number }> {
  const dest = await prepareNativeCacheDestination(key, filename)
  await activeFs.writeAsStringAsync(dest.fileUri, contentBase64, { encoding: 'base64' })
  const estimatedSize =
    typeof sizeBytes === 'number' && sizeBytes > 0
      ? sizeBytes
      : Math.floor((contentBase64.replace(/=+$/, '').length * 3) / 4)
  const recorded = await recordCachedAttachment(
    key,
    dest.fileUri,
    dest.dirUri,
    dest.safeName,
    estimatedSize,
    maxBytes
  )
  return { fileUri: recorded.fileUri, safeName: dest.safeName, size: recorded.size }
}

export async function stageOutboundAttachment(opts: {
  sourceUri: string
  filename: string
  mimeType: string
  size?: number
}): Promise<StagedOutboundAttachment> {
  const safeName = sanitizeAttachmentFilename(opts.filename)
  const stageId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const dirUri = `${getOutboxStagingRootDir()}${stageId}/`
  await activeFs.makeDirectoryAsync(dirUri, { intermediates: true })
  const destUri = `${dirUri}${safeName}`
  await activeFs.copyAsync({ from: opts.sourceUri, to: destUri })
  let size = typeof opts.size === 'number' && opts.size > 0 ? opts.size : 0
  if (size <= 0) {
    const info = await activeFs.getInfoAsync(destUri)
    size = typeof info.size === 'number' ? info.size : 0
  }
  return {
    id: stageId,
    filename: safeName,
    mimeType: opts.mimeType || 'application/octet-stream',
    size,
    localUri: destUri,
    localPath: fileUriToNativePath(destUri)
  }
}

export async function stageBase64OutboundAttachment(opts: {
  contentBase64: string
  filename: string
  mimeType: string
  size?: number
}): Promise<StagedOutboundAttachment> {
  const safeName = sanitizeAttachmentFilename(opts.filename)
  const stageId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const dirUri = `${getOutboxStagingRootDir()}${stageId}/`
  await activeFs.makeDirectoryAsync(dirUri, { intermediates: true })
  const destUri = `${dirUri}${safeName}`
  await activeFs.writeAsStringAsync(destUri, opts.contentBase64, { encoding: 'base64' })
  const size =
    typeof opts.size === 'number' && opts.size > 0
      ? opts.size
      : Math.floor((opts.contentBase64.replace(/=+$/, '').length * 3) / 4)
  return {
    id: stageId,
    filename: safeName,
    mimeType: opts.mimeType || 'application/octet-stream',
    size,
    localUri: destUri,
    localPath: fileUriToNativePath(destUri)
  }
}

export async function readStagedAttachmentBase64(localUri: string): Promise<string> {
  const info = await activeFs.getInfoAsync(localUri)
  if (!info.exists) {
    throw new Error('Staged attachment file is missing from disk.')
  }
  return activeFs.readAsStringAsync(localUri, { encoding: 'base64' })
}

export async function cleanupStagedAttachments(
  attachments?: Array<{ localUri?: string }>
): Promise<void> {
  if (!attachments || attachments.length === 0) return
  const root = getOutboxStagingRootDir()
  for (const att of attachments) {
    if (!att.localUri || !att.localUri.startsWith(root)) continue
    const rel = att.localUri.slice(root.length)
    const stageFolder = rel.split('/')[0]
    if (!stageFolder) continue
    try {
      await activeFs.deleteAsync(`${root}${stageFolder}/`, { idempotent: true })
    } catch {
      // Best-effort cleanup
    }
  }
}
