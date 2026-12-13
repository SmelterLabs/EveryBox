import { requireOptionalNativeModule } from 'expo-modules-core'

export interface NativeBridgeStatus {
  engine: string
  platform: string
  sdkInt: number
  ready: boolean
  capabilities?: string[]
}

export interface NativeImapConfig {
  email: string
  username?: string
  password?: string
  passwordSecretKey?: string
  imapHost: string
  imapPort: number
  imapSecure: boolean
  smtpHost: string
  smtpPort: number
  smtpSecure: boolean
  smtpUsername?: string
  smtpPassword?: string
  smtpPasswordSecretKey?: string
}

export interface NativeImapAddress {
  name: string
  email: string
}

export interface NativeImapAttachment {
  id?: string
  partId?: string
  filename: string
  contentType: string
  mimeType?: string
  size: number
}

export interface NativeImapMessage {
  uid: number
  folderRole: 'inbox' | 'sent' | 'drafts' | 'archive' | 'trash' | 'junk'
  folderPath: string
  // Absent when the message has no Message-ID header
  messageId?: string | null
  inReplyTo?: string | null
  references?: string | null
  listUnsubscribe?: string | null
  autoSubmitted?: boolean
  fromName: string
  fromEmail: string
  to: NativeImapAddress[]
  cc: NativeImapAddress[]
  toAddresses?: Array<{ name?: string; email: string }>
  ccAddresses?: Array<{ name?: string; email: string }>
  bccAddresses?: Array<{ name?: string; email: string }>
  subject: string
  snippet: string
  bodyText: string
  bodyHtml: string
  sentAt: number
  isRead: boolean
  isStarred: boolean
  isReplied: boolean
  isSelf: boolean
  attachments: NativeImapAttachment[]
}

// One HTTPS GET with redirects turned off; location is already resolved against the requested
// address, and body is only filled for a 2xx answer
export interface NativeHttpsResponse {
  status: number
  location: string | null
  body: string
}

export interface NativeTestConnectionResult {
  ok: boolean
  specialFolders: Record<string, string>
}

export interface NativeImapFlagUpdate {
  uid: number
  folderPath: string
  folderRole: 'inbox' | 'sent' | 'drafts' | 'archive' | 'trash' | 'junk'
  isRead: boolean
  isStarred: boolean
  isReplied: boolean
}

export interface NativeSyncResult {
  ok: boolean
  specialFolders: Record<string, string>
  folderStates: Record<
    string,
    {
      role: string
      uidValidity: number
      lastUid: number
      messageCount: number
      presentUids?: number[]
      truncated?: boolean
    }
  >
  messages: NativeImapMessage[]
  flagUpdates?: NativeImapFlagUpdate[]
  inboxUids?: number[]
  inboxTruncated?: boolean
}

export interface NativeSendAttachment {
  localPath: string
  filename: string
  mimeType: string
}

export interface NativeSendPayload {
  fromName?: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  bodyText: string
  inReplyTo?: string
  references?: string
  sentFolderPath?: string
  attachments?: NativeSendAttachment[]
}

export interface NativeNetworkState {
  isConnected: boolean
  isWifi: boolean
  isMetered: boolean
}

interface EveryBoxMailNativeModuleType {
  getNativeBridgeStatus(): NativeBridgeStatus
  setSecret(key: string, value: string): Promise<boolean>
  getSecret(key: string): Promise<string | null>
  deleteSecret(key: string): Promise<boolean>
  hasSecret(key: string): Promise<boolean>
  testImapConnection(config: NativeImapConfig): Promise<NativeTestConnectionResult>
  syncImapAccount(
    config: NativeImapConfig,
    maxInbox: number,
    maxSent: number
  ): Promise<NativeSyncResult>
  syncImapAccountIncremental?(
    config: NativeImapConfig,
    maxInbox: number,
    maxSent: number,
    knownUidsJson: string
  ): Promise<NativeSyncResult>
  applyImapMutation(
    config: NativeImapConfig,
    action: string,
    folderPath: string,
    uid: number,
    targetFolderPath: string | null
  ): Promise<{ ok: boolean; skipped?: boolean; error?: string }>
  applyImapMutations?(
    config: NativeImapConfig,
    action: string,
    folderPath: string,
    uids: number[],
    targetFolderPath: string | null
  ): Promise<{ ok: boolean; skipped?: boolean; error?: string }>
  sendImapMessage(
    config: NativeImapConfig,
    payload: NativeSendPayload
  ): Promise<{ ok: boolean; messageId: string }>
  downloadImapAttachment?(
    config: NativeImapConfig,
    folderPath: string,
    uid: number,
    partId: string | null,
    filename: string | null,
    destPath: string
  ): Promise<{ ok: boolean; localPath?: string; sizeBytes?: number; error?: string }>
  getNetworkState?(): Promise<NativeNetworkState>
  openAttachmentExternally?(
    localPath: string,
    mimeType: string
  ): Promise<{ ok: boolean; error?: string }>
  saveAttachmentToDownloads?(
    localPath: string,
    filename: string,
    mimeType: string
  ): Promise<{ ok: boolean; savedPath?: string; error?: string }>
  resizeImageFile?(
    inputPath: string,
    maxDimension: number,
    quality: number
  ): Promise<{ ok: boolean; localPath?: string; sizeBytes?: number; mimeType?: string; error?: string }>
  ensureNotificationChannels(): Promise<boolean>
  showMailNotification(payload: {
    id?: number
    senderName: string
    senderEmail?: string
    subject: string
    snippet?: string
    accountName: string
    category: 'people' | 'updates'
    signInCode?: string | null
    threadId?: string
  }): Promise<boolean>
  setInstantNotifications(enabled: boolean): Promise<boolean>
  mailCheckFinished(checkId: number): Promise<boolean>
  watchInboxesWhileOpen(open: boolean): Promise<boolean>
  configureBackgroundSync(
    enabled: boolean,
    intervalMinutes: number,
    accountsJson: string
  ): Promise<boolean>
  triggerBackgroundSyncNow(): Promise<boolean>
  httpsGetWithoutRedirects(url: string, maxBytes: number, timeoutMs: number): Promise<NativeHttpsResponse>
}

const NativeModule = requireOptionalNativeModule<EveryBoxMailNativeModuleType>('EveryBoxMailNative')

export function getNativeBridgeStatus(): NativeBridgeStatus {
  if (NativeModule) {
    try {
      return NativeModule.getNativeBridgeStatus()
    } catch {
      // Fall through to safe fallback
    }
  }
  return {
    engine: 'everybox-mail-native',
    platform: 'unavailable',
    sdkInt: 0,
    ready: false
  }
}

function requireNative(): EveryBoxMailNativeModuleType {
  if (!NativeModule) {
    throw new Error('EveryBox native Android mail engine is unavailable in this runtime.')
  }
  return NativeModule
}

export function setSecret(key: string, value: string): Promise<boolean> {
  return requireNative().setSecret(key, value)
}

export function getSecret(key: string): Promise<string | null> {
  return requireNative().getSecret(key)
}

export function deleteSecret(key: string): Promise<boolean> {
  return requireNative().deleteSecret(key)
}

export function hasSecret(key: string): Promise<boolean> {
  return requireNative().hasSecret(key)
}

export function httpsGetWithoutRedirects(url: string, maxBytes: number, timeoutMs: number): Promise<NativeHttpsResponse> {
  return requireNative().httpsGetWithoutRedirects(url, maxBytes, timeoutMs)
}

export function testImapConnection(config: NativeImapConfig): Promise<NativeTestConnectionResult> {
  return requireNative().testImapConnection(config)
}

export function syncImapAccount(
  config: NativeImapConfig,
  maxInbox = 40,
  maxSent = 15,
  knownUidsByFolder?: Record<string, { uidValidity: number; uids: number[] }>
): Promise<NativeSyncResult> {
  const native = requireNative()
  if (knownUidsByFolder && Object.keys(knownUidsByFolder).length > 0 && native.syncImapAccountIncremental) {
    return native.syncImapAccountIncremental(config, maxInbox, maxSent, JSON.stringify(knownUidsByFolder))
  }
  return native.syncImapAccount(config, maxInbox, maxSent)
}

export function applyImapMutation(
  config: NativeImapConfig,
  action: 'read' | 'unread' | 'star' | 'unstar' | 'archive' | 'trash' | 'delete',
  folderPath: string,
  uid: number,
  targetFolderPath: string | null = null
): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  return requireNative().applyImapMutation(config, action, folderPath, uid, targetFolderPath)
}

export async function applyImapMutations(
  config: NativeImapConfig,
  action: 'read' | 'unread' | 'star' | 'unstar' | 'archive' | 'trash' | 'delete',
  folderPath: string,
  uids: number[],
  targetFolderPath: string | null = null
): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const native = requireNative()
  if (native.applyImapMutations) {
    return native.applyImapMutations(config, action, folderPath, uids, targetFolderPath)
  }
  for (const uid of uids) {
    const res = await native.applyImapMutation(config, action, folderPath, uid, targetFolderPath)
    if (!res.ok) return res
  }
  return { ok: true }
}

export function sendImapMessage(
  config: NativeImapConfig,
  payload: NativeSendPayload
): Promise<{ ok: boolean; messageId: string }> {
  return requireNative().sendImapMessage(config, payload)
}

export function downloadImapAttachment(
  config: NativeImapConfig,
  folderPath: string,
  uid: number,
  partId: string | null,
  filename: string | null,
  destPath: string
): Promise<{ ok: boolean; localPath?: string; sizeBytes?: number; error?: string }> {
  const native = requireNative()
  if (!native.downloadImapAttachment) {
    return Promise.resolve({ ok: false, error: 'Native IMAP attachment download unavailable.' })
  }
  return native.downloadImapAttachment(config, folderPath, uid, partId, filename, destPath)
}

export async function getNetworkState(): Promise<NativeNetworkState> {
  if (!NativeModule?.getNetworkState) {
    return { isConnected: true, isWifi: false, isMetered: true }
  }
  try {
    return await NativeModule.getNetworkState()
  } catch {
    return { isConnected: false, isWifi: false, isMetered: true }
  }
}

export async function openAttachmentExternally(
  localPath: string,
  mimeType: string
): Promise<{ ok: boolean; error?: string }> {
  if (!NativeModule?.openAttachmentExternally) {
    return { ok: false, error: 'External open is unavailable on this platform.' }
  }
  return NativeModule.openAttachmentExternally(localPath, mimeType)
}

export async function saveAttachmentToDownloads(
  localPath: string,
  filename: string,
  mimeType: string
): Promise<{ ok: boolean; savedPath?: string; error?: string }> {
  if (!NativeModule?.saveAttachmentToDownloads) {
    return { ok: false, error: 'Saving to Downloads is unavailable on this platform.' }
  }
  return NativeModule.saveAttachmentToDownloads(localPath, filename, mimeType)
}

export async function resizeImageFile(
  inputPath: string,
  maxDimension = 1600,
  quality = 80
): Promise<{ ok: boolean; localPath?: string; sizeBytes?: number; mimeType?: string; error?: string }> {
  if (!NativeModule?.resizeImageFile) {
    return { ok: false, error: 'Image compression is unavailable on this platform.' }
  }
  return NativeModule.resizeImageFile(inputPath, maxDimension, quality)
}

export async function ensureNotificationChannels(): Promise<boolean> {
  if (!NativeModule) return false
  try {
    return await NativeModule.ensureNotificationChannels()
  } catch {
    return false
  }
}

export async function showMailNotification(payload: {
  id?: number
  senderName: string
  senderEmail?: string
  subject: string
  snippet?: string
  accountName: string
  category: 'people' | 'updates'
  signInCode?: string | null
  /** The conversation a tap on the notification opens */
  threadId?: string
}): Promise<boolean> {
  if (!NativeModule) return false
  try {
    return await NativeModule.showMailNotification(payload)
  } catch {
    return false
  }
}

export async function configureBackgroundSync(
  enabled: boolean,
  intervalMinutes: number,
  accountsJson: string
): Promise<boolean> {
  if (!NativeModule) return false
  try {
    return await NativeModule.configureBackgroundSync(enabled, intervalMinutes, accountsJson)
  } catch {
    return false
  }
}

/** Tells the native side that the mail check it started is over, so it can let the phone sleep again. */
export function mailCheckFinished(checkId: number): void {
  void NativeModule?.mailCheckFinished(checkId).catch(() => {})
}

/** Instant notifications: the opt-in service that keeps watching for mail while the app is closed. */
export async function setInstantNotifications(enabled: boolean): Promise<boolean> {
  if (!NativeModule) return false
  try {
    return await NativeModule.setInstantNotifications(enabled)
  } catch {
    return false
  }
}

/** While the app is on screen, IMAP servers announce new mail over an open Inbox connection. */
export async function watchInboxesWhileOpen(open: boolean): Promise<boolean> {
  if (!NativeModule) return false
  try {
    return await NativeModule.watchInboxesWhileOpen(open)
  } catch {
    return false
  }
}

export async function triggerBackgroundSyncNow(): Promise<boolean> {
  if (!NativeModule) return false
  try {
    return await NativeModule.triggerBackgroundSyncNow()
  } catch {
    return false
  }
}
