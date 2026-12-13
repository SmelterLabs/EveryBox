import {
  downloadImapAttachment,
  openAttachmentFile,
  type NativeImapConfig
} from '../../modules/everybox-mail-native/src'

export interface SharingAdapter {
  isAvailableAsync(): Promise<boolean>
  shareAsync(url: string, options?: { mimeType?: string; dialogTitle?: string }): Promise<void>
}

type ExpoSharingModule = typeof import('expo-sharing')
let cachedExpoSharing: ExpoSharingModule | null = null
function getExpoSharing(): ExpoSharingModule {
  if (!cachedExpoSharing) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cachedExpoSharing = require('expo-sharing') as ExpoSharingModule
  }
  return cachedExpoSharing
}

const defaultSharingAdapter: SharingAdapter = {
  isAvailableAsync: () => getExpoSharing().isAvailableAsync(),
  shareAsync: (url, options) => getExpoSharing().shareAsync(url, options)
}

let activeSharing: SharingAdapter = defaultSharingAdapter

export function setSharingAdapterForTests(adapter: SharingAdapter | null): void {
  activeSharing = adapter ?? defaultSharingAdapter
}
import { listAccounts, type StoredAccount } from '../db/mobileDatabase'
import {
  buildAttachmentCacheKey,
  canOpenAttachmentDirectly,
  getCachedAttachmentUri,
  isAttachmentKeyCached,
  prepareNativeCacheDestination,
  recordCachedAttachment,
  stageOutboundAttachment,
  writeBase64ToCache,
  type StagedOutboundAttachment
} from './attachmentCache'
import { downloadCompanionAttachment } from './companionClient'
import { downloadGmailAttachment } from './gmailRest'
import { downloadMicrosoftAttachment } from './graphDelta'
import { secretKeyForAccount } from './syncCoordinator'

export interface AttachmentDownloadRequest {
  accountId: string
  threadId: string
  messageId: string
  remoteMessageId?: string
  remoteUid?: number
  remoteFolder?: string
  attachmentId?: string
  remoteAttachmentId?: string
  partId?: string
  filename: string
  mimeType?: string
  size?: number
}

function buildNativeImapConfig(account: StoredAccount): NativeImapConfig {
  return {
    email: account.email,
    username: account.username || account.email,
    passwordSecretKey: secretKeyForAccount(account.id),
    imapHost: account.imapHost || '',
    imapPort: account.imapPort || 993,
    imapSecure: account.imapSecure !== false,
    smtpHost: account.smtpHost || '',
    smtpPort: account.smtpPort || 465,
    smtpSecure: account.smtpSecure !== false
  }
}

export function getCacheKeyForRequest(req: AttachmentDownloadRequest): string {
  return buildAttachmentCacheKey({
    accountId: req.accountId,
    messageId: req.messageId,
    attachmentId: req.remoteAttachmentId || req.attachmentId,
    partId: req.partId,
    filename: req.filename
  })
}

export async function isAttachmentCached(req: AttachmentDownloadRequest): Promise<boolean> {
  return isAttachmentKeyCached(getCacheKeyForRequest(req))
}

export async function ensureAttachmentCached(
  req: AttachmentDownloadRequest,
  onProgress?: (percent: number) => void,
  accountOverride?: StoredAccount
): Promise<{ fileUri: string; cached: boolean; size: number }> {
  const key = getCacheKeyForRequest(req)
  const existingUri = await getCachedAttachmentUri(key)
  if (existingUri) {
    onProgress?.(100)
    return { fileUri: existingUri, cached: true, size: req.size ?? 0 }
  }

  const account = accountOverride ?? listAccounts().find((a) => a.id === req.accountId)
  if (!account) {
    throw new Error('Account not found for attachment download.')
  }

  onProgress?.(15)

  if (account.provider === 'gmail') {
    const remoteMsgId = req.remoteMessageId || req.messageId.split('|')[1] || ''
    const remoteAttId = req.remoteAttachmentId || req.attachmentId || ''
    if (!remoteMsgId || !remoteAttId) {
      throw new Error('Attachment identifier is missing for this Gmail message.')
    }
    const downloaded = await downloadGmailAttachment(account.id, remoteMsgId, remoteAttId)
    onProgress?.(80)
    const written = await writeBase64ToCache(key, req.filename, downloaded.contentBase64, downloaded.size)
    onProgress?.(100)
    return { fileUri: written.fileUri, cached: false, size: written.size }
  }

  if (account.provider === 'microsoft') {
    const remoteMsgId = req.remoteMessageId || req.messageId.split('|')[1] || ''
    const remoteAttId = req.remoteAttachmentId || req.attachmentId || ''
    if (!remoteMsgId || !remoteAttId) {
      throw new Error('Attachment identifier is missing for this Microsoft message.')
    }
    const downloaded = await downloadMicrosoftAttachment(account.id, remoteMsgId, remoteAttId)
    onProgress?.(80)
    const written = await writeBase64ToCache(key, req.filename, downloaded.contentBase64, downloaded.size)
    onProgress?.(100)
    return { fileUri: written.fileUri, cached: false, size: written.size }
  }

  if (account.provider === 'companion') {
    if (!account.imapHost || !account.username) {
      throw new Error('Companion desktop connection is not configured.')
    }
    const sep = req.threadId.indexOf('::')
    const desktopThreadId = sep >= 0 ? req.threadId.slice(sep + 2) : req.remoteMessageId || req.threadId
    const desktopMessageId = req.messageId.includes('|') ? req.messageId.split('|')[1] : req.messageId
    const downloaded = await downloadCompanionAttachment({
      mobileAccountId: account.id,
      baseUrl: account.imapHost,
      desktopAccountId: account.username,
      desktopThreadId,
      messageId: desktopMessageId,
      attachmentId: req.attachmentId,
      remoteAttachmentId: req.remoteAttachmentId,
      filename: req.filename
    })
    onProgress?.(80)
    const written = await writeBase64ToCache(key, req.filename, downloaded.contentBase64, downloaded.size)
    onProgress?.(100)
    return { fileUri: written.fileUri, cached: false, size: written.size }
  }

  // Native IMAP: stream bytes directly to disk in Kotlin without base64 bridge overhead
  const uid = typeof req.remoteUid === 'number' && req.remoteUid > 0 ? req.remoteUid : Number(req.remoteMessageId || 0)
  const folderPath = req.remoteFolder || 'INBOX'
  if (!Number.isFinite(uid) || uid <= 0) {
    throw new Error('IMAP message UID is missing for this attachment.')
  }
  const dest = await prepareNativeCacheDestination(key, req.filename)
  const result = await downloadImapAttachment(
    buildNativeImapConfig(account),
    folderPath,
    uid,
    req.partId || req.attachmentId || null,
    req.filename,
    dest.nativePath
  )
  onProgress?.(85)
  const recorded = await recordCachedAttachment(key, dest.fileUri, dest.dirUri, dest.safeName, result.size)
  onProgress?.(100)
  return { fileUri: recorded.fileUri, cached: false, size: recorded.size }
}

export async function openOrShareCachedAttachment(
  fileUri: string,
  filename: string,
  mimeType?: string
): Promise<{ ok: boolean; mode: 'viewer' | 'share'; error?: string }> {
  const safeMime = mimeType && mimeType.includes('/') ? mimeType : 'application/octet-stream'

  // Security guardrail: only allowlisted safe extensions may open directly via Android ACTION_VIEW
  if (canOpenAttachmentDirectly(filename)) {
    const viewed = await openAttachmentFile(fileUri, safeMime)
    if (viewed.ok) {
      return { ok: true, mode: 'viewer' }
    }
  }

  const canShare = await activeSharing.isAvailableAsync().catch(() => false)
  if (!canShare) {
    return {
      ok: false,
      mode: 'share',
      error: 'No viewer or share target is available on this device.'
    }
  }
  await activeSharing.shareAsync(fileUri, {
    mimeType: safeMime,
    dialogTitle: filename
  })
  return { ok: true, mode: 'share' }
}

export async function downloadAndOpenAttachment(
  req: AttachmentDownloadRequest,
  onProgress?: (percent: number) => void,
  accountOverride?: StoredAccount
): Promise<{ ok: boolean; mode: 'viewer' | 'share'; fileUri: string; cached: boolean; error?: string }> {
  const { fileUri, cached } = await ensureAttachmentCached(req, onProgress, accountOverride)
  const opened = await openOrShareCachedAttachment(fileUri, req.filename, req.mimeType)
  return {
    ...opened,
    fileUri,
    cached
  }
}

export async function shareCachedAttachment(
  req: AttachmentDownloadRequest,
  onProgress?: (percent: number) => void,
  accountOverride?: StoredAccount
): Promise<{ ok: boolean; fileUri: string; error?: string }> {
  const { fileUri } = await ensureAttachmentCached(req, onProgress, accountOverride)
  const safeMime = req.mimeType && req.mimeType.includes('/') ? req.mimeType : 'application/octet-stream'
  const canShare = await activeSharing.isAvailableAsync().catch(() => false)
  if (!canShare) {
    return { ok: false, fileUri, error: 'System sharing is unavailable on this device.' }
  }
  await activeSharing.shareAsync(fileUri, { mimeType: safeMime, dialogTitle: req.filename })
  return { ok: true, fileUri }
}

export async function stageReceivedAttachmentForForward(
  req: AttachmentDownloadRequest,
  accountOverride?: StoredAccount
): Promise<StagedOutboundAttachment> {
  const { fileUri, size } = await ensureAttachmentCached(req, undefined, accountOverride)
  return stageOutboundAttachment({
    sourceUri: fileUri,
    filename: req.filename,
    mimeType: req.mimeType || 'application/octet-stream',
    size: size || req.size
  })
}
