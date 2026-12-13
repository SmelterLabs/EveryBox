import {
  downloadImapAttachment,
  getNetworkState,
  type NativeImapConfig
} from '../../modules/everybox-mail-native/src'
import {
  clearAllCachedAttachmentState,
  getAttachmentById,
  getAttachmentCacheStats,
  getMessageLocatorInfo,
  listAccounts,
  listCachedAttachmentsLru,
  listPrefetchCandidates,
  resetAttachmentToRemote,
  touchAttachmentAccess,
  updateAttachmentCacheState,
  type StoredAccount
} from '../db/mobileDatabase'
import { downloadCompanionAttachment } from '../sync/companionClient'
import { downloadGmailAttachment } from '../sync/gmailRest'
import { downloadMicrosoftAttachment } from '../sync/graphDelta'
import { sanitizeAttachmentFilename } from './attachmentSecurity'

export const AUTO_PREFETCH_MAX_BYTES = 2 * 1024 * 1024 // 2 MB

export interface AttachmentFsAdapter {
  getCacheRootUri(): string
  ensureDir(dirUri: string): Promise<void>
  exists(fileUri: string): Promise<boolean>
  writeBytes(fileUri: string, bytes: Uint8Array): Promise<number>
  readBase64(fileUri: string): Promise<string>
  readUtf8(fileUri: string): Promise<string>
  getFileSize(fileUri: string): Promise<number>
  deleteFile(fileUri: string): Promise<void>
}

export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000
  let bin = ''
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const sub = bytes.subarray(i, i + CHUNK)
    for (let j = 0; j < sub.length; j++) {
      bin += String.fromCharCode(sub[j])
    }
  }
  return btoa(bin)
}

function defaultExpoFsAdapter(): AttachmentFsAdapter {
  const joinUri = (base: string, ...parts: string[]) => {
    const trimmedBase = base.replace(/\/+$/, '')
    return [trimmedBase, ...parts.map((p) => p.replace(/^\/+|\/+$/g, ''))].join('/')
  }
  const loadExpoFs = () => import('expo-file-system')
  let cachedRootUri: string | null = null

  return {
    getCacheRootUri() {
      if (cachedRootUri) return cachedRootUri
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const mod = require('expo-file-system') as typeof import('expo-file-system')
        const root = mod.Paths?.cache?.uri || 'file:///tmp'
        cachedRootUri = joinUri(root, 'everybox-attachments')
        return cachedRootUri
      } catch {
        return 'file:///tmp/everybox-attachments'
      }
    },
    async ensureDir(dirUri: string) {
      const { Directory } = await loadExpoFs()
      const dir = new Directory(dirUri)
      if (!dir.exists) {
        dir.create({ intermediates: true, idempotent: true })
      }
    },
    async exists(fileUri: string) {
      try {
        const { File } = await loadExpoFs()
        const f = new File(fileUri)
        return Boolean(f.exists)
      } catch {
        return false
      }
    },
    async writeBytes(fileUri: string, bytes: Uint8Array) {
      const { File } = await loadExpoFs()
      const f = new File(fileUri)
      f.create({ intermediates: true, overwrite: true })
      f.write(bytes)
      return bytes.byteLength
    },
    async readBase64(fileUri: string) {
      const { File } = await loadExpoFs()
      const f = new File(fileUri)
      return await f.base64()
    },
    async readUtf8(fileUri: string) {
      const { File } = await loadExpoFs()
      const f = new File(fileUri)
      return await f.text()
    },
    async getFileSize(fileUri: string) {
      try {
        const { File } = await loadExpoFs()
        const f = new File(fileUri)
        return Number(f.size || 0)
      } catch {
        return 0
      }
    },
    async deleteFile(fileUri: string) {
      try {
        const { File } = await loadExpoFs()
        const f = new File(fileUri)
        if (f.exists) f.delete()
      } catch {
        // Ignore already-deleted files
      }
    }
  }
}

let fsAdapter: AttachmentFsAdapter = defaultExpoFsAdapter()

export function setAttachmentFsAdapterForTests(adapter: AttachmentFsAdapter | null): void {
  fsAdapter = adapter ?? defaultExpoFsAdapter()
}

function safePathSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48)
  return cleaned || 'item'
}

function buildCacheFileUri(accountId: string, attachmentId: string, filename: string): string {
  const root = fsAdapter.getCacheRootUri().replace(/\/+$/, '')
  const safeAcc = safePathSegment(accountId)
  // Compact hash-like folder segment from attachmentId so paths stay short on Android/Windows
  let hash = 2166136261
  for (let i = 0; i < attachmentId.length; i++) {
    hash ^= attachmentId.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  const bucket = (hash >>> 0).toString(16).padStart(8, '0')
  const safeName = sanitizeAttachmentFilename(filename)
  return `${root}/${safeAcc}/${bucket}/${safeName}`
}

function buildImapNativeConfig(account: StoredAccount): NativeImapConfig {
  return {
    email: account.email,
    username: account.username || account.email,
    passwordSecretKey: `imap_pass:${account.id}`,
    imapHost: account.imapHost || '',
    imapPort: account.imapPort || 993,
    imapSecure: account.imapSecure !== false,
    smtpHost: account.smtpHost || '',
    smtpPort: account.smtpPort || 465,
    smtpSecure: account.smtpSecure !== false
  }
}

export async function evictCacheToCap(): Promise<{ evictedCount: number; freedBytes: number }> {
  const stats = getAttachmentCacheStats()
  if (stats.totalBytes <= stats.capBytes) {
    return { evictedCount: 0, freedBytes: 0 }
  }
  const lru = listCachedAttachmentsLru()
  let currentBytes = stats.totalBytes
  let evictedCount = 0
  let freedBytes = 0

  for (const rec of lru) {
    if (currentBytes <= stats.capBytes) break
    if (rec.localPath) {
      await fsAdapter.deleteFile(rec.localPath)
    }
    resetAttachmentToRemote(rec.id)
    const size = Math.max(0, rec.cacheBytes || rec.sizeBytes)
    currentBytes = Math.max(0, currentBytes - size)
    freedBytes += size
    evictedCount += 1
  }

  return { evictedCount, freedBytes }
}

export interface AttachmentCacheSummary {
  totalBytes: number
  cachedCount: number
  capBytes: number
}

export async function clearAttachmentCache(): Promise<{
  clearedCount: number
  freedBytes: number
}> {
  const before = getAttachmentCacheStats()
  const paths = clearAllCachedAttachmentState()
  for (const p of paths) {
    await fsAdapter.deleteFile(p)
  }
  return { clearedCount: paths.length, freedBytes: before.totalBytes }
}

export function getAttachmentCacheSummary(): AttachmentCacheSummary {
  return getAttachmentCacheStats()
}

export async function readLocalAttachmentBase64(localPath: string): Promise<string> {
  return fsAdapter.readBase64(localPath)
}

export async function readLocalAttachmentUtf8(localPath: string): Promise<string> {
  return fsAdapter.readUtf8(localPath)
}

export async function readLocalAttachmentSize(localPath: string): Promise<number> {
  return fsAdapter.getFileSize(localPath)
}

export async function ensureAttachmentCached(
  attachmentId: string,
  opts?: { onProgress?: (percent: number) => void }
): Promise<{ localPath: string; sizeBytes: number; fromCache: boolean }> {
  const rec = getAttachmentById(attachmentId)
  if (!rec) {
    throw new Error('Attachment metadata not found.')
  }

  const now = Date.now()
  if (rec.cacheState === 'cached' && rec.localPath && (await fsAdapter.exists(rec.localPath))) {
    touchAttachmentAccess(rec.id, now)
    opts?.onProgress?.(100)
    return {
      localPath: rec.localPath,
      sizeBytes: rec.cacheBytes || rec.sizeBytes,
      fromCache: true
    }
  }

  const account = listAccounts().find((a) => a.id === rec.accountId)
  if (!account) {
    throw new Error('Account for attachment not found.')
  }
  const msgInfo = getMessageLocatorInfo(rec.messageId)
  if (!msgInfo) {
    throw new Error('Parent message for attachment not found.')
  }

  updateAttachmentCacheState(rec.id, { cacheState: 'downloading' })
  opts?.onProgress?.(10)

  const destUri = buildCacheFileUri(rec.accountId, rec.id, rec.filename)
  const parentDir = destUri.slice(0, destUri.lastIndexOf('/'))
  await fsAdapter.ensureDir(parentDir)

  try {
    let writtenBytes = 0
    let finalPath = destUri

    if (account.provider === 'gmail') {
      if (!msgInfo.remoteId || !rec.providerLocator) {
        throw new Error('Missing Gmail attachment locator.')
      }
      opts?.onProgress?.(35)
      const bytes = await downloadGmailAttachment(account.id, msgInfo.remoteId, rec.providerLocator)
      opts?.onProgress?.(85)
      writtenBytes = await fsAdapter.writeBytes(destUri, bytes)
    } else if (account.provider === 'microsoft') {
      if (!msgInfo.remoteId || !rec.providerLocator) {
        throw new Error('Missing Microsoft Graph attachment locator.')
      }
      opts?.onProgress?.(35)
      const res = await downloadMicrosoftAttachment(account.id, msgInfo.remoteId, rec.providerLocator)
      opts?.onProgress?.(85)
      writtenBytes = await fsAdapter.writeBytes(destUri, res.bytes)
    } else if (account.provider === 'companion') {
      if (!account.imapHost || !account.username) {
        throw new Error('Desktop Companion connection is not configured.')
      }
      const sep = rec.messageId.indexOf('|')
      const desktopMsgId = sep >= 0 ? rec.messageId.slice(sep + 1) : rec.messageId
      opts?.onProgress?.(35)
      const res = await downloadCompanionAttachment({
        mobileAccountId: account.id,
        baseUrl: account.imapHost,
        desktopAccountId: account.username,
        threadId: msgInfo.remoteId || undefined,
        messageId: desktopMsgId,
        attachmentId: rec.providerLocator,
        remoteAttachmentId: rec.providerLocator,
        filename: rec.filename
      })
      opts?.onProgress?.(85)
      writtenBytes = await fsAdapter.writeBytes(destUri, res.bytes)
    } else {
      // Native Kotlin IMAP streams directly to destUri to avoid JS bridge memory spikes
      opts?.onProgress?.(35)
      const res = await downloadImapAttachment(
        buildImapNativeConfig(account),
        msgInfo.remoteFolder,
        msgInfo.remoteUid,
        rec.providerLocator || null,
        rec.filename,
        destUri
      )
      if (!res.ok) {
        throw new Error(res.error || 'Could not download IMAP attachment.')
      }
      finalPath = res.localPath || destUri
      writtenBytes = Number(res.sizeBytes || 0) || (await fsAdapter.getFileSize(finalPath))
    }

    const cachedAt = Date.now()
    updateAttachmentCacheState(rec.id, {
      localPath: finalPath,
      cacheState: 'cached',
      cachedAt,
      lastAccessedAt: cachedAt,
      cacheBytes: writtenBytes,
      sizeBytes: writtenBytes > 0 ? writtenBytes : rec.sizeBytes
    })
    await evictCacheToCap()
    opts?.onProgress?.(100)
    return { localPath: finalPath, sizeBytes: writtenBytes, fromCache: false }
  } catch (err) {
    updateAttachmentCacheState(rec.id, { cacheState: 'error' })
    throw err
  }
}

export async function prefetchSmallAttachmentsForAccount(
  account: StoredAccount,
  opts?: { maxBytes?: number; limit?: number }
): Promise<{ prefetched: number; skippedReason?: string }> {
  const net = await getNetworkState()
  if (!net.isConnected) {
    return { prefetched: 0, skippedReason: 'offline' }
  }
  if (!net.isWifi || net.isMetered) {
    return { prefetched: 0, skippedReason: 'metered-or-cellular' }
  }

  const maxBytes = Math.min(AUTO_PREFETCH_MAX_BYTES, opts?.maxBytes ?? AUTO_PREFETCH_MAX_BYTES)
  const candidates = listPrefetchCandidates(account.id, maxBytes, opts?.limit ?? 15)
  let prefetched = 0

  for (const att of candidates) {
    if (att.sizeBytes > AUTO_PREFETCH_MAX_BYTES) continue
    try {
      const res = await ensureAttachmentCached(att.id)
      if (!res.fromCache) prefetched += 1
    } catch {
      // Non-fatal: background prefetch skips failed items without interrupting mail sync
    }
  }

  return { prefetched }
}
