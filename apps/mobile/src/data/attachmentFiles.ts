// Files on the device: bringing a received attachment into the app's cache, handing it to another
// app to open or share, and picking files to send. Cached copies live in the system cache folder,
// which Android may clear when storage runs low; picked files must outlast that, as their message may
// wait or fail for days, so they live in the app's own folder.
import * as DocumentPicker from 'expo-document-picker'
import * as LegacyFileSystem from 'expo-file-system'
import { Directory, File, Paths } from 'expo-file-system/next'
import * as IntentLauncher from 'expo-intent-launcher'
import * as Sharing from 'expo-sharing'
import { stripHiddenCharacters } from '@everybox/shared'
import { getMessageRemoteRef, listAccounts, type StoredAccount } from '../db/mobileDatabase'
import { COMPANION_FILE_CHUNK_BYTES, fetchCompanionAttachmentChunk } from '../sync/companionClient'
import { fetchGmailAttachmentBase64 } from '../sync/gmailRest'
import { ATTACHMENT_MAX_BYTES, type OutgoingAttachment } from './composeLogic'

const CACHE_FOLDER = 'attachments'
const PICKED_FOLDER = 'outgoing'
// Android's flag that lets the app receiving the file read it
const FLAG_GRANT_READ_URI_PERMISSION = 1

export interface AttachmentRef {
  /** The phone's id of the message that carries the file */
  messageId: string
  /** The attachment's id as synced, when the account's provider gives one */
  attachmentId?: string
  /** Its position among the message's attachments */
  index: number
  filename: string
  mimeType?: string
}

export interface CachedAttachment {
  uri: string
  filename: string
  mimeType: string
  size: number
}

function base64ToBytes(base64: string): Uint8Array {
  const bin = atob(base64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

/** A file name that is safe as one path segment. */
export function safeFileName(name: string): string {
  const clean = stripHiddenCharacters(name || '')
    .replace(/[\\/:*?"<>|\0-\x1f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120)
  return clean || 'attachment'
}

function cacheKey(ref: AttachmentRef): string {
  // Message ids carry "|" and other characters a folder name cannot
  const raw = `${ref.messageId}#${ref.attachmentId || ref.index}`
  let h1 = 0x811c9dc5
  let h2 = 0x1b873593
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
}

function cachedFile(ref: AttachmentRef, filename: string): File {
  const dir = new Directory(Paths.cache, CACHE_FOLDER, cacheKey(ref))
  if (!dir.exists) dir.create({ intermediates: true })
  return new File(dir, safeFileName(filename))
}

/** Whether this account's attachments can be opened on the phone. */
export function canDownloadAttachments(account: Pick<StoredAccount, 'provider'> | undefined): boolean {
  return account?.provider === 'companion' || account?.provider === 'gmail'
}

/**
 * Brings one attachment onto the device, or returns the copy already here. `onProgress` gets a value
 * from 0 to 1 while the file arrives.
 */
export async function downloadAttachment(
  ref: AttachmentRef,
  onProgress?: (fraction: number) => void
): Promise<CachedAttachment> {
  const mimeType = ref.mimeType || 'application/octet-stream'
  const target = cachedFile(ref, ref.filename)
  if (target.exists && (target.size ?? 0) > 0) {
    return { uri: target.uri, filename: safeFileName(ref.filename), mimeType, size: target.size ?? 0 }
  }
  const remote = getMessageRemoteRef(ref.messageId)
  const account = remote ? listAccounts().find((a) => a.id === remote.accountId) : undefined
  if (!remote || !account) throw new Error('This message is no longer on this device.')
  const localMessageId = ref.messageId.startsWith(`${account.id}|`)
    ? ref.messageId.slice(account.id.length + 1)
    : ref.messageId

  // Written under a temporary name, so a download that stops halfway is never mistaken for the file
  const partial = new File(target.uri + '.part')
  if (partial.exists) partial.delete()
  partial.create()
  try {
    if (account.provider === 'companion') {
      if (!ref.attachmentId) throw new Error('Sync this account again, then open the file.')
      const handle = partial.open()
      try {
        let offset = 0
        for (;;) {
          const chunk = await fetchCompanionAttachmentChunk(
            account,
            { threadId: remote.remoteId, messageId: localMessageId, attachmentId: ref.attachmentId },
            offset
          )
          if (chunk.size > ATTACHMENT_MAX_BYTES) throw new Error('This file is larger than 25 MB. Open it on your computer.')
          const bytes = base64ToBytes(chunk.data)
          handle.offset = offset
          handle.writeBytes(bytes)
          offset += bytes.length
          onProgress?.(chunk.size > 0 ? Math.min(1, offset / chunk.size) : 1)
          if (chunk.done || bytes.length === 0) break
          if (bytes.length > COMPANION_FILE_CHUNK_BYTES * 2) throw new Error('The desktop sent more than was asked for.')
        }
      } finally {
        handle.close()
      }
    } else if (account.provider === 'gmail') {
      const base64 = await fetchGmailAttachmentBase64(account.id, localMessageId, ref.filename, ref.index)
      partial.write(base64ToBytes(base64))
      onProgress?.(1)
    } else {
      throw new Error('Attachments for this account open in EveryBox on your computer.')
    }
    if (target.exists) target.delete()
    partial.move(target)
  } catch (err) {
    if (partial.exists) partial.delete()
    throw err
  }
  const done = cachedFile(ref, ref.filename)
  return { uri: done.uri, filename: safeFileName(ref.filename), mimeType, size: done.size ?? 0 }
}

/** Opens the file in whichever app on the device handles its type. */
export async function openCachedAttachment(file: CachedAttachment): Promise<void> {
  const contentUri = await LegacyFileSystem.getContentUriAsync(file.uri)
  try {
    await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
      data: contentUri,
      type: file.mimeType,
      flags: FLAG_GRANT_READ_URI_PERMISSION
    })
  } catch {
    throw new Error('No app on this device opens this kind of file. Try Share instead.')
  }
}

/** Offers the file to other apps through the system share sheet. */
export async function shareCachedAttachment(file: CachedAttachment): Promise<void> {
  if (!(await Sharing.isAvailableAsync())) throw new Error('Sharing is not available on this device.')
  await Sharing.shareAsync(file.uri, { mimeType: file.mimeType, dialogTitle: file.filename })
}

/** A place in the app's own folder for a file to send, so the copy survives until the message has gone. */
function outgoingFile(name: string): File {
  const dir = new Directory(Paths.document, PICKED_FOLDER)
  if (!dir.exists) dir.create({ intermediates: true })
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  return new File(dir, `${unique}-${safeFileName(name)}`)
}

/** Brings a received attachment onto the device as a file to send, for forwarding it. */
export async function attachReceivedFile(ref: AttachmentRef): Promise<OutgoingAttachment> {
  const cached = await downloadAttachment(ref)
  const kept = outgoingFile(cached.filename)
  new File(cached.uri).copy(kept)
  return { uri: kept.uri, name: cached.filename, mimeType: cached.mimeType, size: cached.size }
}

/** Lets the person choose files to attach; an empty list when they back out. */
export async function pickFilesToAttach(kind: 'any' | 'images'): Promise<OutgoingAttachment[]> {
  const result = await DocumentPicker.getDocumentAsync({
    type: kind === 'images' ? 'image/*' : '*/*',
    multiple: true,
    copyToCacheDirectory: true
  })
  if (result.canceled || !result.assets) return []
  const picked: OutgoingAttachment[] = []
  for (const asset of result.assets) {
    const kept = outgoingFile(asset.name)
    const source = new File(asset.uri)
    source.move(kept)
    picked.push({
      uri: kept.uri,
      name: safeFileName(asset.name),
      mimeType: asset.mimeType || 'application/octet-stream',
      size: kept.size ?? asset.size ?? 0
    })
  }
  return picked
}

/** Removes picked files once their message has been sent or thrown away. */
export function discardPickedFiles(files: Array<{ uri: string }>): void {
  for (const f of files) {
    try {
      const file = new File(f.uri)
      if (file.exists) file.delete()
    } catch {
      // Already gone, or never ours: the cache folder is cleared by the system either way
    }
  }
}

/** Removes picked files that no message needs any more, such as those of one that was never finished. */
export function sweepPickedFiles(neededUris: string[]): void {
  const dir = new Directory(Paths.document, PICKED_FOLDER)
  if (!dir.exists) return
  for (const entry of dir.list()) {
    // The start of the name, made in outgoingFile: when it was picked, and a random part
    const [pickedAt, random] = (entry.uri.replace(/\/$/, '').split('/').pop() ?? '').split('-')
    const isRecent = Date.now() - Number.parseInt(pickedAt, 36) < 86_400_000
    if (!isRecent && !neededUris.some((uri) => uri.includes(`/${pickedAt}-${random}-`))) entry.delete()
  }
}

/** Reads part of a picked file as standard base64, for sending in pieces. */
export function readFileChunkBase64(uri: string, offset: number, length: number): Promise<string> {
  return LegacyFileSystem.readAsStringAsync(uri, {
    encoding: LegacyFileSystem.EncodingType.Base64,
    position: offset,
    length
  })
}

export function readFileBase64(uri: string): Promise<string> {
  return LegacyFileSystem.readAsStringAsync(uri, { encoding: LegacyFileSystem.EncodingType.Base64 })
}
