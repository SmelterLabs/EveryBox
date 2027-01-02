import { discardPickedFiles, readFileBase64, readFileChunkBase64 } from '../data/attachmentFiles'
import { isGmailAccount } from '../data/folderLogic'
import { draftSendProblem, extractCompanionDraftIds, mayHaveBeenSent, recipientsIn, sendFailureReason, type OutgoingAttachment, type SourceDraftRef } from '../data/composeLogic'
import {
  classifyCategory,
  cleanEmailAddress,
  cleanSnippet,
  detectScamWarning,
  extractSignInCode,
  judgeSender,
  learnAuthServerOverTime,
  stripHiddenCharacters,
  stripTrackingPixels
} from '@everybox/shared'
import {
  applyImapMutation,
  applyImapMutations,
  sendImapMessage,
  showMailNotification,
  syncImapAccount,
  type NativeImapConfig,
  type NativeImapMessage
} from '../../modules/everybox-mail-native/src'
import {
  recomputeThreadsFromMessages,
  deleteMessagesByRemoteIds,
  deleteThreadsLocally,
  forgetMovedCopies,
  getKvSetting,
  setKvSetting,
  getActiveMutationGuard,
  getMessageRemoteRef,
  getMobileDb,
  listAccounts,
  loadThreadMessages,
  listInboxWithoutSenderVerdict,
  listStoredJunk,
  listKnownImapUidsByFolder,
  listKnownMessageKeysForAccount,
  listLocalMessagesByRemoteIds,
  listPendingQueueForAccount,
  markQueueItemComplete,
  markQueueItemFailedPermanently,
  markQueueItemRetry,
  openMobileDb,
  pruneCalendarEvents,
  pruneExpiredMutationGuards,
  reconcileFolderThreads,
  reconcileInboxThreads,
  replaceFoldersForAccount,
  setDesktopProvider,
  setSenderVerdicts,
  updateAccountSyncMeta,
  updateImapMessageFlags,
  updateMessagesByRemoteId,
  upsertCalendarEvents,
  upsertSyncedThreadsAndMessages,
  type StoredAccount,
  type StoredMessageRecord,
  type StoredThreadRecord
} from '../db/mobileDatabase'
import {
  applyCompanionMutation,
  COMPANION_FILE_CHUNK_BYTES,
  COMPANION_SYNC_PAGE_BYTES,
  fetchCompanionFolderThreads,
  moveCompanionThreads,
  searchCompanionMail,
  sendCompanionMessageWithExtras,
  syncCompanionAccount,
  uploadCompanionAttachmentChunk
} from './companionClient'
import {
  applyGmailMutation,
  applyGmailThreadMutation,
  moveGmailMessages,
  deleteGmailDraftMessage,
  fetchGmailDraftContent,
  fetchGmailSenderHeaders,
  GMAIL_AUTH_SERVER,
  sendGmailMessage,
  syncGmailAccount,
  type GmailNormalizedMessage
} from './gmailRest'
import {
  applyMicrosoftMutation,
  applyMicrosoftMutationsBatch,
  fetchMicrosoftSenderHeaders,
  MICROSOFT_AUTH_SERVER,
  fetchMicrosoftJunk,
  moveMicrosoftMessages,
  sendMicrosoftMessage,
  syncMicrosoftAccount,
  type MicrosoftBatchMutationItem,
  type MicrosoftMutationAction
} from './graphDelta'
import { shareSenderRules, sortArrivals } from './senderRules'
import { createImapThreader, loadImapThreadingCandidates } from './imapThreading'
import type { MobileFolder } from '../data/demoData'

export function secretKeyForAccount(accountId: string): string {
  return `imap_pass:${accountId}`
}

function buildNativeConfig(account: StoredAccount): NativeImapConfig {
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

function parseSpecialFolders(json?: string): Record<string, string> {
  if (!json) return {}
  try {
    return JSON.parse(json) as Record<string, string>
  } catch {
    return {}
  }
}

// How many messages the desktop is told this device already holds, newest first
const MAX_KNOWN_MESSAGES = 25_000

function listKnownThreadDates(accountId: string): Map<string, number> {
  const db = getMobileDb()
  const rows = db.getAllSync<{ id: string; last_message_at: number }>(
    'SELECT id, last_message_at FROM threads WHERE account_id = ?;',
    [accountId]
  )
  return new Map(rows.map((r) => [r.id, r.last_message_at]))
}

async function notifyNewUnreadThreads(
  account: StoredAccount,
  previousDates: Map<string, number>,
  threads: StoredThreadRecord[]
): Promise<void> {
  // Never spam notifications on initial account backfill
  if (!account.lastSyncAt) return
  let sent = 0
  for (const t of threads) {
    if (sent >= 3) break
    // New mail is a conversation not stored before, or a stored one with a newer message
    const before = previousDates.get(t.id)
    if (before !== undefined && t.lastMessageAt <= before) continue
    if (t.folderRole !== 'inbox' || t.isRead) continue
    // Cleaned as it is when stored, so a name cannot reorder, hide or push away the text beside it
    const from = cleanEmailAddress({ name: t.latestFromName.replace(/\s+/g, ' ').trim().slice(0, 80), email: t.latestFromEmail })
    await showMailNotification({
      threadId: t.id,
      senderName: from.name || from.email,
      senderEmail: from.email,
      subject: stripHiddenCharacters(t.subject),
      snippet: stripHiddenCharacters(t.snippet),
      accountName: account.name,
      category: t.category,
      signInCode: t.signInCode
    })
    sent += 1
  }
}

function isPermanentQueueError(err: unknown, message: string): boolean {
  const status = (err as { status?: number })?.status
  if (status === 400 || status === 404) return true
  if (/\b(?:400|404)\b/.test(message)) return true
  if (
    /unknown thread|unknown account|unknown destination|not found|move the conversation to trash first|has no (?:trash|junk) folder|invalid thread|cannot be moved to that folder/i.test(
      message
    )
  ) {
    return true
  }
  return false
}

// Kept across restarts, so a message that never arrives is given up even when the app is closed often
function loadFailedFetches(accountId: string): Record<string, number> {
  try {
    return JSON.parse(getKvSetting(`gmailFailedFetches:${accountId}`) || '{}') as Record<string, number>
  } catch {
    return {}
  }
}

// Messages being sent right now. A sync that takes too long is given up on while it may still be sending, and the
// next one must not send the same message beside it
const sendingNow = new Set<string>()

async function flushMicrosoftMutationRun(
  account: StoredAccount,
  items: ReturnType<typeof listPendingQueueForAccount>
): Promise<{ flushed: number; errors: string[] }> {
  let flushed = 0
  const errors: string[] = []
  if (items.length === 0) return { flushed, errors }

  // Partition into waves so mutations on the same thread (entityId) always run strictly in order
  // across waves, while distinct threads execute together in Graph /v1.0/$batch POSTs (up to 20/POST).
  type ParsedItem = {
    item: (typeof items)[number]
    action: MicrosoftMutationAction
    remoteIds: string[]
  }
  const waves: ParsedItem[][] = []
  const waveByEntity = new Map<string, number>()

  for (const item of items) {
    try {
      const payload = JSON.parse(item.payloadJson) as {
        targets?: Array<{ remoteId?: string }>
      }
      const remoteIds = Array.from(
        new Set((payload.targets || []).map((t) => t.remoteId).filter((id): id is string => Boolean(id)))
      )
      const entityKey = item.entityId || item.id
      const waveIdx = waveByEntity.get(entityKey) ?? 0
      waveByEntity.set(entityKey, waveIdx + 1)
      if (!waves[waveIdx]) waves[waveIdx] = []
      waves[waveIdx].push({
        item,
        action: item.action as MicrosoftMutationAction,
        remoteIds
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      errors.push(msg)
      markQueueItemFailedPermanently(item.id, msg)
    }
  }

  // Track threads whose earlier wave failed so later mutations on the same thread wait for retry
  const failedEntities = new Set<string>()

  for (const wave of waves) {
    const batchItems: MicrosoftBatchMutationItem[] = []
    const itemKeyLists = new Map<string, { parsed: ParsedItem; keys: string[] }>()

    for (const parsed of wave) {
      const entityKey = parsed.item.entityId || parsed.item.id
      if (failedEntities.has(entityKey)) continue
      if (parsed.remoteIds.length === 0) {
        markQueueItemComplete(parsed.item.id)
        flushed += 1
        continue
      }
      const keys: string[] = []
      for (let i = 0; i < parsed.remoteIds.length; i++) {
        const key = `${parsed.item.id}#${i}`
        keys.push(key)
        batchItems.push({
          key,
          action: parsed.action,
          remoteId: parsed.remoteIds[i]
        })
      }
      itemKeyLists.set(parsed.item.id, { parsed, keys })
    }

    if (batchItems.length === 0) continue

    try {
      const outcomes = await applyMicrosoftMutationsBatch(account.id, batchItems)
      for (const { parsed, keys } of itemKeyLists.values()) {
        const results = keys.map((k) => outcomes.get(k))
        if (results.every((r) => r?.ok)) {
          markQueueItemComplete(parsed.item.id)
          flushed += 1
          continue
        }
        const firstThrottled = results.find((r) => r && !r.ok && r.status === 429)
        const firstRetryable = results.find((r) => r && !r.ok && r.status !== 400 && r.status !== 404)
        const firstPermanent = results.find((r) => r && !r.ok && (r.status === 400 || r.status === 404))
        const errResult = firstThrottled ?? firstRetryable ?? firstPermanent
        const msg = errResult?.error || 'Microsoft Graph mutation failed.'
        errors.push(msg)
        failedEntities.add(parsed.item.entityId || parsed.item.id)
        if (!firstRetryable && firstPermanent) {
          markQueueItemFailedPermanently(parsed.item.id, msg)
        } else if (firstThrottled) {
          // Honour Retry-After and do not spend a failure attempt on server rate-limiting
          markQueueItemRetry(parsed.item.id, parsed.item.attempts, msg, {
            throttleMs: firstThrottled.retryAfterMs ?? 5_000
          })
        } else {
          markQueueItemRetry(parsed.item.id, parsed.item.attempts, msg)
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      errors.push(msg)
      for (const { parsed } of itemKeyLists.values()) {
        failedEntities.add(parsed.item.entityId || parsed.item.id)
        if (isPermanentQueueError(err, msg)) {
          markQueueItemFailedPermanently(parsed.item.id, msg)
        } else {
          markQueueItemRetry(parsed.item.id, parsed.item.attempts, msg)
        }
      }
    }
  }

  return { flushed, errors }
}

async function moveBetweenInboxAndJunk(
  account: StoredAccount,
  targets: Array<{ uid?: number; remoteId?: string; folderPath?: string }>,
  to: 'junk' | 'inbox',
  report: boolean
): Promise<void> {
  const remoteIds = targets.flatMap((t) => (t.remoteId ? [t.remoteId] : []))
  if (account.provider === 'gmail') return moveGmailMessages(account.id, remoteIds, to)
  if (account.provider === 'microsoft') return moveMicrosoftMessages(account.id, remoteIds, to, report)
  const folders = parseSpecialFolders(account.specialFoldersJson)
  const destination = to === 'junk' ? folders.junk : folders.inbox || 'INBOX'
  if (!destination) throw new Error('This account has no Junk folder, so the message was left where it is.')
  const uidsByFolder = new Map<string, number[]>()
  for (const t of targets) {
    if (!t.uid || !t.folderPath || t.folderPath.toLowerCase() === destination.toLowerCase()) continue
    uidsByFolder.set(t.folderPath, [...(uidsByFolder.get(t.folderPath) ?? []), t.uid])
  }
  for (const [folderPath, uids] of uidsByFolder) {
    // The native engine calls any move to a named folder 'archive'
    const result = await applyImapMutations(buildNativeConfig(account), 'archive', folderPath, uids, destination)
    if (!result.ok) throw new Error(result.error || 'The mail server did not accept the change.')
  }
}

/**
 * Files new mail by the list of blocked and allowed senders, before anybody is notified of it. A fault here must not
 * fail the sync that brought the mail.
 */
async function sortNewMail(account: StoredAccount, threads: StoredThreadRecord[]): Promise<void> {
  try {
    const sorted = sortArrivals(account.id, threads.map((t) => t.id))
    if (sorted.size === 0) return
    for (const t of threads) {
      // At Microsoft a message taken out of Junk is a new one in the Inbox; that one is announced when it comes in
      if (account.provider === 'microsoft' && sorted.get(t.id) === 'inbox') continue
      t.folderRole = sorted.get(t.id) ?? t.folderRole
    }
    await drainOfflineQueue(account)
  } catch (err) {
    console.warn('[EveryBox] New mail could not be sorted by sender:', err instanceof Error ? err.message : String(err))
  }
}

const RATE_LIMIT_DEFAULT_RETRY_MS = 60_000

async function drainOfflineQueue(account: StoredAccount): Promise<{ flushed: number; errors: string[] }> {
  const pending = listPendingQueueForAccount(account.id)
  if (pending.length === 0) return { flushed: 0, errors: [] }

  const specialFolders = parseSpecialFolders(account.specialFoldersJson)
  let flushed = 0
  const errors: string[] = []
  let deleteThrottleMs: number | null = null
  let deleteThrottleMsg = 'Too many delete requests. Waiting to retry.'

  for (let idx = 0; idx < pending.length; idx++) {
    const item = pending[idx]
    if (item.action === 'delete' && deleteThrottleMs !== null) {
      // Stop sending further deletes for this account in the current pass and defer them without burning attempts
      markQueueItemRetry(item.id, item.attempts, deleteThrottleMsg, { throttleMs: deleteThrottleMs })
      continue
    }
    // Coalesce contiguous pending non-send Microsoft mutations into Graph /v1.0/$batch POSTs (up to 20/POST)
    let hasMsBatch = false
    if (account.provider === 'microsoft' && item.action !== 'send' && item.action !== 'move') {
      try {
        hasMsBatch = typeof applyMicrosoftMutationsBatch === 'function'
      } catch {
        hasMsBatch = false
      }
    }
    if (hasMsBatch) {
      const run: typeof pending = [item]
      while (
        idx + 1 < pending.length &&
        pending[idx + 1].action !== 'send' &&
        pending[idx + 1].action !== 'move'
      ) {
        idx += 1
        run.push(pending[idx])
      }
      const batchRes = await flushMicrosoftMutationRun(account, run)
      flushed += batchRes.flushed
      errors.push(...batchRes.errors)
      continue
    }
    let unsent: { threadId?: string; to: string[]; subject: string } | undefined
    if (item.action === 'send') {
      // The list was read before the items ahead of this one were worked through
      if (sendingNow.has(item.id) || !listPendingQueueForAccount(account.id).some((q) => q.id === item.id)) continue
      sendingNow.add(item.id)
    }
    try {
      if (item.action === 'send') {
        const payload = JSON.parse(item.payloadJson) as {
          to: string[]
          cc?: string[]
          bcc?: string[]
          subject: string
          bodyText: string
          inReplyTo?: string
          references?: string
          threadId?: string
          gmailThreadId?: string
          attachments?: OutgoingAttachment[]
          /** A send time the desktop keeps; set only for accounts that send through it */
          scheduleAt?: number
          sourceDraft?: SourceDraftRef
          schedulingHoldBatchIds?: string[]
        }
        // An older version of the app stored a recipient as it was typed
        const plain = (list: string[]): string[] =>
          list.flatMap((entry) => {
            const found = recipientsIn(entry)
            return found.length > 0 ? found : [entry]
          })
        payload.to = plain(payload.to)
        payload.cc = payload.cc && plain(payload.cc)
        payload.bcc = payload.bcc && plain(payload.bcc)
        unsent = { threadId: payload.sourceDraft?.threadId, to: payload.to, subject: payload.subject }
        const files = Array.isArray(payload.attachments) ? payload.attachments : []
        if (files.length > 0 && account.provider !== 'companion' && account.provider !== 'gmail') {
          throw new Error('This account cannot send attachments from this device yet.')
        }
        const rawThreadId = payload.gmailThreadId || payload.threadId || ''
        const sep = rawThreadId.indexOf('::')
        const remoteThreadId = sep >= 0 ? rawThreadId.slice(sep + 2) : rawThreadId || undefined
        const sourceDraft = payload.sourceDraft
        if (sourceDraft && account.provider !== 'companion') {
          const unlisted =
            !sourceDraft.keepAttachments &&
            loadThreadMessages(sourceDraft.threadId).some((m) => m.id === sourceDraft.messageId && m.attachments?.length)
          const problem = unlisted
            ? 'An older version of the app prepared this message without the files on its draft. Open the draft and send it again.'
            : draftSendProblem(account, sourceDraft, files.reduce((sum, f) => sum + f.size, 0))
          if (problem) {
            const err = new Error(`${problem} The message was not sent.`) as Error & { status?: number }
            err.status = 400 // trying again cannot help
            throw err
          }
        }
        // An account can only remove its own draft: in another one, the same number names other mail
        const isOwnDraft = Boolean(sourceDraft?.messageId.startsWith(`${account.id}|`))
        const draftRemoteRef = sourceDraft ? getMessageRemoteRef(sourceDraft.messageId) : null

        if (account.provider === 'gmail') {
          const keepAttachments = sourceDraft?.keepAttachments ?? []
          const fromDraft =
            sourceDraft && (sourceDraft.preserveHtml || keepAttachments.length > 0)
              ? await fetchGmailDraftContent(account.id, sourceDraft.messageId.slice(account.id.length + 1), {
                  preserveHtml: sourceDraft.preserveHtml,
                  keepAttachments
                })
              : undefined
          const picked = await Promise.all(
            files.map(async (f) => ({ filename: f.name, mimeType: f.mimeType, base64: await readFileBase64(f.uri) }))
          )
          await sendGmailMessage(account.id, {
            fromEmail: account.email,
            to: payload.to,
            cc: payload.cc,
            bcc: payload.bcc,
            subject: payload.subject,
            bodyText: payload.bodyText,
            bodyHtml: fromDraft?.bodyHtml,
            inReplyTo: payload.inReplyTo,
            references: payload.references,
            threadId: remoteThreadId,
            attachments: [...(fromDraft?.attachments ?? []), ...picked]
          })
          if (isOwnDraft && draftRemoteRef?.remoteId) {
            await deleteGmailDraftMessage(account.id, draftRemoteRef.remoteId).catch(() => undefined)
          }
        } else if (account.provider === 'microsoft') {
          await sendMicrosoftMessage(account.id, {
            to: payload.to,
            cc: payload.cc,
            bcc: payload.bcc,
            subject: payload.subject,
            bodyText: payload.bodyText,
            inReplyTo: payload.inReplyTo,
            references: payload.references
          })
          if (isOwnDraft && draftRemoteRef?.remoteId) {
            await applyMicrosoftMutation(account.id, 'delete', draftRemoteRef.remoteId).catch(() => undefined)
          }
        } else if (account.provider === 'companion') {
          if (!account.imapHost || !account.username) {
            throw new Error('Companion desktop connection is not configured.')
          }
          // Each file goes up in pieces under an id tied to this queued message, so a retry starts the
          // same upload again from the beginning instead of leaving a second copy on the desktop
          const uploads: Array<{ uploadId: string; filename: string; mimeType: string }> = []
          for (let i = 0; i < files.length; i++) {
            const uploadId = `${item.id.replace(/[^A-Za-z0-9_-]/g, '')}-${i}`.slice(-64)
            let offset = 0
            do {
              const piece = await readFileChunkBase64(files[i].uri, offset, COMPANION_FILE_CHUNK_BYTES)
              const received = await uploadCompanionAttachmentChunk(account, uploadId, offset, piece)
              if (received <= offset && files[i].size > 0) throw new Error('The desktop did not accept the attachment.')
              offset = received
            } while (offset < files[i].size)
            uploads.push({ uploadId, filename: files[i].name, mimeType: files[i].mimeType })
          }
          const companionDraft = sourceDraft
            ? extractCompanionDraftIds(account.id, sourceDraft.threadId, sourceDraft.messageId)
            : null
          const companionHoldIds = (payload.schedulingHoldBatchIds || [])
            .filter((id) => id.startsWith('desktop:'))
            .map((id) => id.slice('desktop:'.length))
          await sendCompanionMessageWithExtras(account, {
            to: payload.to,
            cc: payload.cc,
            bcc: payload.bcc,
            subject: payload.subject,
            bodyText: payload.bodyText,
            inReplyTo: payload.inReplyTo,
            references: payload.references,
            threadId: remoteThreadId,
            attachments: uploads,
            scheduleAt: payload.scheduleAt,
            requestId: item.id,
            ...(companionHoldIds.length > 0 ? { schedulingHoldBatchIds: companionHoldIds } : {}),
            ...(companionDraft
              ? {
                  draftThreadId: companionDraft.desktopThreadId,
                  draftMessageId: companionDraft.desktopMessageId,
                  preserveDraftHtml: sourceDraft?.preserveHtml,
                  keepDraftAttachmentIds: sourceDraft?.keepAttachmentIds
                }
              : {})
          })
        } else {
          await sendImapMessage(buildNativeConfig(account), {
            fromName: account.name,
            to: payload.to,
            cc: payload.cc,
            bcc: payload.bcc,
            subject: payload.subject,
            bodyText: payload.bodyText,
            inReplyTo: payload.inReplyTo,
            references: payload.references,
            sentFolderPath: specialFolders.sent
          })
          if (sourceDraft && isOwnDraft) {
            const row = getMobileDb().getFirstSync<{ remote_uid: number; remote_folder: string }>(
              'SELECT remote_uid, remote_folder FROM messages WHERE id = ?;',
              [sourceDraft.messageId]
            )
            if (row && Number(row.remote_uid) > 0 && row.remote_folder) {
              await applyImapMutation(
                buildNativeConfig(account),
                'delete',
                String(row.remote_folder),
                Number(row.remote_uid),
                null
              ).catch(() => undefined)
            }
          }
        }
        markQueueItemComplete(item.id)
        discardPickedFiles(files)
        if (payload.schedulingHoldBatchIds && payload.schedulingHoldBatchIds.length > 0) {
          const sentHoldIds = payload.schedulingHoldBatchIds
          const sentAt = Date.now()
          void import('../store/useWorkflowStore')
            .then(({ useWorkflowStore }) => {
              const wf = useWorkflowStore.getState()
              if (account.provider === 'companion') {
                if (payload.scheduleAt) {
                  // Desktop now owns the scheduled email and rebound its holds to scheduled:<id>.
                  wf.dropPendingDesktopSchedulingHolds(sentHoldIds)
                } else {
                  wf.finalizeSchedulingHoldsOnSend({
                    batchIds: sentHoldIds,
                    accountId: account.id,
                    threadId: payload.gmailThreadId
                      ? `${account.id}::${payload.gmailThreadId}`
                      : payload.threadId || null,
                    subject: payload.subject,
                    recipients: [...payload.to, ...(payload.cc || [])],
                    sentAt
                  })
                }
                void wf.refreshFromDesktop()
              } else {
                wf.finalizeSchedulingHoldsOnSend({
                  batchIds: sentHoldIds,
                  accountId: account.id,
                  threadId: payload.gmailThreadId
                    ? `${account.id}::${payload.gmailThreadId}`
                    : payload.threadId || null,
                  subject: payload.subject,
                  recipients: [...payload.to, ...(payload.cc || [])],
                  sentAt
                })
              }
            })
            .catch(() => undefined)
        }
        if (sourceDraft && (isOwnDraft || account.provider === 'companion')) {
          const remaining = loadThreadMessages(sourceDraft.threadId)
          if (remaining.length <= 1) {
            deleteThreadsLocally([sourceDraft.threadId])
          } else {
            getMobileDb().runSync('DELETE FROM messages WHERE id = ?;', [sourceDraft.messageId])
            recomputeThreadsFromMessages(getMobileDb(), [sourceDraft.threadId])
          }
        }
        flushed += 1
      } else if (item.action === 'move') {
        const payload = JSON.parse(item.payloadJson) as {
          threadId?: string
          targetRole?: string
          targetFolderName?: string | null
          spam?: boolean
          targets?: Array<{ uid?: number; remoteId?: string; folderPath?: string }>
        }
        // Filing into any folder is carried out by the desktop; an account signed in on this device directly
        // moves mail only between Inbox and Junk here, and to Archive and Trash (queued as those actions)
        if (account.provider !== 'companion') {
          if (payload.targetRole !== 'junk' && payload.targetRole !== 'inbox') {
            throw new Error('This account cannot be moved to that folder from this device.')
          }
          await moveBetweenInboxAndJunk(account, payload.targets || [], payload.targetRole, payload.spam !== undefined)
          markQueueItemComplete(item.id)
          flushed += 1
          continue
        }
        const desktopThreadIds = new Set<string>()
        for (const t of payload.targets || []) {
          if (t.remoteId) desktopThreadIds.add(t.remoteId)
        }
        if (desktopThreadIds.size === 0) {
          const raw = payload.threadId || item.entityId || ''
          const sep = raw.indexOf('::')
          if (sep >= 0) desktopThreadIds.add(raw.slice(sep + 2))
        }
        const role = payload.targetRole
        if (
          desktopThreadIds.size === 0 ||
          (role !== 'inbox' && role !== 'archive' && role !== 'trash' && role !== 'junk' && role !== 'custom')
        ) {
          throw new Error('Unknown destination folder for this move.')
        }
        await moveCompanionThreads({
          account,
          desktopThreadIds: Array.from(desktopThreadIds),
          folderRole: role,
          folderName: payload.targetFolderName,
          spam: payload.spam
        })
        markQueueItemComplete(item.id)
        flushed += 1
      } else {
        // Queued by an older version, which offered it: Google refuses it, and the mail is already in Gmail's Trash
        if (item.action === 'delete' && isGmailAccount(account)) {
          markQueueItemComplete(item.id)
          flushed += 1
          continue
        }
        const mutAction = item.action
        const payload = JSON.parse(item.payloadJson) as {
          threadId?: string
          targets: Array<{ uid?: number; remoteId?: string; folderPath?: string }>
        }
        const targets = payload.targets || []

        if (account.provider === 'gmail') {
          const sep = (payload.threadId || item.entityId || '').indexOf('::')
          const gmailThreadId = sep >= 0 ? (payload.threadId || item.entityId).slice(sep + 2) : ''
          if (mutAction === 'delete') throw new Error('Gmail mail is not deleted for good from this device.')
          if (gmailThreadId) {
            await applyGmailThreadMutation(account.id, mutAction, gmailThreadId)
          } else {
            await Promise.all(
              targets
                .filter((t) => Boolean(t.remoteId))
                .map((t) => applyGmailMutation(account.id, mutAction, t.remoteId!))
            )
          }
        } else if (account.provider === 'microsoft') {
          await Promise.all(
            targets
              .filter((t) => Boolean(t.remoteId))
              .map((t) => applyMicrosoftMutation(account.id, mutAction, t.remoteId!))
          )
        } else if (account.provider === 'companion') {
          if (!account.imapHost || !account.username) {
            throw new Error('Companion desktop connection is not configured.')
          }
          // All messages in a companion thread share the same desktop threadId: send /mutate once per thread
          const uniqueDesktopThreadIds = new Set<string>()
          for (const t of targets) {
            if (t.remoteId) uniqueDesktopThreadIds.add(t.remoteId)
          }
          if (uniqueDesktopThreadIds.size === 0) {
            const sep = (payload.threadId || item.entityId || '').indexOf('::')
            if (sep >= 0) uniqueDesktopThreadIds.add((payload.threadId || item.entityId).slice(sep + 2))
          }
          if (uniqueDesktopThreadIds.size === 0) {
            throw new Error('Missing desktop thread ID for companion mutation.')
          }
          for (const desktopThreadId of uniqueDesktopThreadIds) {
            await applyCompanionMutation({
              mobileAccountId: account.id,
              baseUrl: account.imapHost,
              desktopThreadId,
              action: mutAction
            })
          }
        } else {
          const targetFolder =
            mutAction === 'archive'
              ? specialFolders.archive ?? null
              : mutAction === 'trash'
                ? specialFolders.trash ?? null
                : mutAction === 'unarchive'
                  ? specialFolders.inbox || 'INBOX'
                  : null
          // Without a destination folder nothing is touched on the server, so mail is never deleted by accident
          if (((mutAction === 'archive' || mutAction === 'trash') && !targetFolder) || (mutAction === 'delete' && !specialFolders.trash)) {
            throw new Error(
              `This account has no ${mutAction === 'archive' ? 'Archive' : 'Trash'} folder, so the message was left where it is.`
            )
          }
          // Native IMAP engine uses 'archive' action with targetFolderPath to move messages between folders
          const nativeAction = mutAction === 'unarchive' ? 'archive' : mutAction
          // Group UIDs by folder so a multi-message thread uses one IMAP connection and one MOVE/STORE
          const uidsByFolder = new Map<string, number[]>()
          for (const t of targets) {
            if (t.uid && t.folderPath) {
              // Deleting for good reaches only the Trash folder, whatever was queued (older versions named
              // every message of the conversation)
              if (mutAction === 'delete' && t.folderPath.toLowerCase() !== specialFolders.trash?.toLowerCase()) continue
              if (
                mutAction === 'unarchive' &&
                targetFolder &&
                t.folderPath.toLowerCase() === targetFolder.toLowerCase()
              ) {
                continue
              }
              const arr = uidsByFolder.get(t.folderPath) ?? []
              arr.push(t.uid)
              uidsByFolder.set(t.folderPath, arr)
            }
          }
          const cfg = buildNativeConfig(account)
          for (const [folderPath, uids] of uidsByFolder.entries()) {
            const result =
              uids.length > 1
                ? await applyImapMutations(cfg, nativeAction, folderPath, uids, targetFolder)
                : await applyImapMutation(cfg, nativeAction, folderPath, uids[0], targetFolder)
            if (!result.ok) throw new Error(result.error || 'The mail server did not accept the change.')
          }
        }
        markQueueItemComplete(item.id)
        flushed += 1
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      errors.push(msg)
      let givenUp = true
      const errStatus = (err as { status?: number })?.status
      if (errStatus === 429) {
        const rawRetryAfter = (err as { retryAfterMs?: number })?.retryAfterMs
        const throttleMs =
          typeof rawRetryAfter === 'number' && Number.isFinite(rawRetryAfter) && rawRetryAfter > 0
            ? Math.max(1_000, Math.min(300_000, rawRetryAfter))
            : RATE_LIMIT_DEFAULT_RETRY_MS
        givenUp = markQueueItemRetry(item.id, item.attempts, msg, { throttleMs })
        if (item.action === 'delete') {
          deleteThrottleMs = throttleMs
          deleteThrottleMsg = msg
        }
      } else if (isPermanentQueueError(err, msg) || (item.action === 'send' && mayHaveBeenSent(msg))) {
        markQueueItemFailedPermanently(item.id, msg)
      } else {
        givenUp = markQueueItemRetry(item.id, item.attempts, msg)
      }
      // The Mail screen lists it too, but the app may be closed
      if (givenUp && unsent) {
        await showMailNotification({
          threadId: unsent.threadId,
          senderName: mayHaveBeenSent(msg) ? 'Message may not have been sent' : 'Message not sent',
          subject: stripHiddenCharacters(unsent.subject),
          snippet: `To ${unsent.to.join(', ')}. ${sendFailureReason(msg)}`,
          accountName: account.name,
          category: 'people'
        })
      }
    } finally {
      sendingNow.delete(item.id)
    }
  }

  return { flushed, errors }
}

/** The warning a conversation carries when the sender of its newest received message looks like an imitation. */
function scamWarningFor(m: { isSelf: boolean; fromName: string; fromEmail: string; subject: string }): string | null {
  return m.isSelf ? null : detectScamWarning({ name: m.fromName, email: m.fromEmail }, m.subject) ?? null
}

function buildRecordsFromNormalized(
  account: StoredAccount,
  messages: GmailNormalizedMessage[]
): { threads: StoredThreadRecord[]; messages: StoredMessageRecord[] } {
  const buckets = new Map<string, GmailNormalizedMessage[]>()
  for (const m of messages) {
    const tid = `${account.id}::${m.threadId}`
    const arr = buckets.get(tid) ?? []
    arr.push(m)
    buckets.set(tid, arr)
  }

  const threadRecords: StoredThreadRecord[] = []
  const messageRecords: StoredMessageRecord[] = []

  for (const [threadId, msgs] of buckets.entries()) {
    msgs.sort((a, b) => a.sentAt - b.sentAt)
    const latest = msgs[msgs.length - 1]
    const latestExternal = [...msgs].reverse().find((m) => !m.isSelf) ?? latest
    const allOmitted = msgs.length > 0 && msgs.every((m) => Boolean(m.bodyOmitted))

    let folderRole: StoredThreadRecord['folderRole'] =
      account.provider === 'companion' && latest.threadFolderRole
        ? latest.threadFolderRole
        : msgs.some((m) => m.folderRole === 'inbox')
          ? 'inbox'
          : latest.folderRole
    let isRead =
      account.provider === 'companion' && typeof latest.threadIsRead === 'boolean'
        ? latest.threadIsRead
        : msgs.every((m) => m.isRead || m.isSelf)
    let isStarred =
      account.provider === 'companion' && typeof latest.threadIsStarred === 'boolean'
        ? latest.threadIsStarred
        : msgs.some((m) => m.isStarred)
    const isReplied =
      account.provider === 'companion' && typeof latest.threadIsReplied === 'boolean'
        ? latest.threadIsReplied
        : msgs.some((m) => m.isReplied || m.isSelf)
    const hasAttachments = msgs.some((m) => m.attachments.length > 0)

    const guard = getActiveMutationGuard(`thread:${threadId}`)
    if (guard) {
      if (
        guard.folderRole === 'inbox' ||
        guard.folderRole === 'archive' ||
        guard.folderRole === 'trash' ||
        guard.folderRole === 'junk' ||
        guard.folderRole === 'custom'
      ) {
        folderRole = guard.folderRole
      }
      if (guard.isRead !== null && guard.isRead !== undefined) isRead = Boolean(guard.isRead)
      if (guard.isStarred !== null && guard.isStarred !== undefined) isStarred = Boolean(guard.isStarred)
    }

    const desktopCategory = latest.threadCategory ?? latestExternal.threadCategory
    const category: 'people' | 'updates' =
      desktopCategory ??
      (latestExternal.inferenceClassification === 'other'
        ? 'updates'
        : classifyCategory({
            from: { name: latestExternal.fromName, email: latestExternal.fromEmail },
            subject: latest.subject,
            hasListUnsubscribe: Boolean(latestExternal.listUnsubscribe || latest.threadListUnsubscribe),
            isAutoSubmitted: Boolean(latestExternal.isAutoSubmitted),
            isSent: latest.isSelf && msgs.length === 1
          }))

    const desktopSignInCode =
      latest.threadSignInCode !== undefined ? latest.threadSignInCode : latestExternal.threadSignInCode
    const signInCode =
      desktopSignInCode !== undefined
        ? desktopSignInCode
        : allOmitted
          ? null
          : extractSignInCode(latest.subject, latest.bodyText || latest.snippet) ?? null

    const scamWarning =
      account.provider === 'companion'
        ? latest.threadScamWarning ?? latestExternal.threadScamWarning ?? null
        : scamWarningFor(latestExternal)
    const threadListUnsubscribe =
      latest.threadListUnsubscribe ?? latestExternal.listUnsubscribe ?? latest.listUnsubscribe ?? null

    let totalTrackersBlocked = 0

    for (const m of msgs) {
      const stripped =
        !m.bodyOmitted && m.bodyHtml ? stripTrackingPixels(m.bodyHtml) : { html: '', trackersBlocked: 0 }
      totalTrackersBlocked += stripped.trackersBlocked
      messageRecords.push({
        id: `${account.id}|${m.localId || m.remoteId}`,
        threadId,
        accountId: account.id,
        remoteUid: 0,
        remoteId: m.remoteId,
        remoteFolder: m.folderRole,
        folderRole: m.folderRole,
        // Undefined for sources that do not sync folder names or labels, which leaves stored values alone
        folderName: m.folderName,
        labelsJson: m.labels ? JSON.stringify(m.labels) : undefined,
        calendarInviteJson:
          m.calendarInvite === undefined ? undefined : m.calendarInvite ? JSON.stringify(m.calendarInvite) : null,
        messageIdHeader: m.messageIdHeader,
        fromName: m.fromName,
        fromEmail: m.fromEmail,
        toLabel: m.toLabel,
        toJson: JSON.stringify(m.toAddresses ?? []),
        ccJson: JSON.stringify(m.ccAddresses ?? []),
        bccJson: JSON.stringify(m.bccAddresses ?? []),
        listUnsubscribe: m.listUnsubscribe ?? null,
        subject: m.subject,
        snippet: cleanSnippet(m.snippet || m.bodyText.slice(0, 160)),
        bodyText: m.bodyText,
        bodyHtml: stripped.html,
        bodyOmitted: m.bodyOmitted,
        attachmentsJson: JSON.stringify(m.attachments),
        sentAt: m.sentAt,
        isSelf: m.isSelf,
        senderVerified: m.senderVerified,
        isRead: m.isRead,
        isStarred: m.isStarred,
        isReplied: m.isReplied
      })
    }

    const desktopTrackers =
      typeof latest.threadTrackersBlocked === 'number'
        ? latest.threadTrackersBlocked
        : typeof latestExternal.threadTrackersBlocked === 'number'
          ? latestExternal.threadTrackersBlocked
          : 0

    threadRecords.push({
      id: threadId,
      accountId: account.id,
      subject: latest.subject,
      snippet: cleanSnippet(latest.snippet || latest.bodyText.slice(0, 160)),
      latestFromName: latestExternal.fromName,
      latestFromEmail: latestExternal.fromEmail,
      lastMessageAt: latest.sentAt,
      messageCount: msgs.length,
      isRead,
      isStarred,
      isReplied,
      hasAttachments,
      category,
      folderRole,
      labelsJson: latest.threadLabels ? JSON.stringify(latest.threadLabels) : undefined,
      implicitEventJson:
        latest.threadImplicitEvent === undefined
          ? undefined
          : latest.threadImplicitEvent
            ? JSON.stringify(latest.threadImplicitEvent)
            : null,
      signInCode,
      scamWarning,
      listUnsubscribe: threadListUnsubscribe,
      trackersBlocked: Math.max(desktopTrackers, totalTrackersBlocked)
    })
  }

  return { threads: threadRecords, messages: messageRecords }
}

/**
 * Asks the mail service who sent the newest stored Inbox mail that has no answer to that yet: what just came in
 * without one, and mail stored by an older version. The rest waits for the next syncs, as does everything when
 * the service does not answer.
 */
async function judgeStoredSenders(
  account: StoredAccount,
  server: string,
  readHeaders: (accountId: string, remoteIds: string[]) => Promise<Map<string, string>>
): Promise<void> {
  const stored = listInboxWithoutSenderVerdict(account.id, 40)
  if (stored.length === 0) return
  try {
    const headers = await readHeaders(account.id, stored.map((m) => m.remoteId))
    setSenderVerdicts(
      stored
        .filter((m) => headers.has(m.remoteId))
        .map((m) => ({ id: m.id, verified: judgeSender(headers.get(m.remoteId)!, m.fromEmail, server).verified === true }))
    )
  } catch (err) {
    console.warn('[EveryBox] The senders of stored mail could not be checked:', err instanceof Error ? err.message : String(err))
  }
}

// The sync each account is running or waiting for, if any, and when it was asked for
const syncing = new Map<string, { settled: Promise<unknown>; askedAt: number }>()
// Per-account incremental sync tokens & periodic reconciliation timestamps
const companionMailSyncTokens = new Map<string, string>()
const companionDeviceStateReady = new Set<string>()
const companionSyncResumeCursors = new Map<string, string>()
const companionCalendarFingerprints = new Map<string, string>()
const lastCompanionCalSyncAt = new Map<string, number>()
const lastGmailReconcileAt = new Map<string, number>()
const lastImapReconcileAt = new Map<string, number>()
const COMPANION_CAL_SYNC_MS = 2 * 60_000
let lastRulesSharedAt = 0
const SHARE_RULES_MS = 5 * 60_000
const GMAIL_RECONCILE_INTERVAL_MS = 5 * 60_000
const IMAP_RECONCILE_INTERVAL_MS = 3 * 60_000
const COMPANION_SYNC_MAX_PAGES = 64
const DEFAULT_COMPANION_PAGE_BYTES = 1024 * 1024
// A request with no time limit can wait for ever on a dead connection. A sync older than this is given up
// on, so it cannot block the account's later syncs. (Judged by the clock: timers stop in the background.)
const SYNC_GIVE_UP_MS = 2 * 60_000

const syncProgressListeners = new Set<(accountId: string) => void>()

/** Registers a listener invoked after each intermediate page of a paginated sync is persisted to SQLite. */
export function subscribeSyncProgress(listener: (accountId: string) => void): () => void {
  syncProgressListeners.add(listener)
  return () => {
    syncProgressListeners.delete(listener)
  }
}

function notifySyncProgress(accountId: string): void {
  for (const listener of syncProgressListeners) {
    try {
      listener(accountId)
    } catch {
      // Non-fatal UI listener failure
    }
  }
}

function companionCursorKvKey(accountId: string): string {
  return `companionSyncCursor:${accountId}`
}

function loadCompanionResumeCursor(accountId: string): string | null {
  const mem = companionSyncResumeCursors.get(accountId)
  if (mem) return mem
  try {
    if (typeof getKvSetting === 'function') {
      const stored = getKvSetting(companionCursorKvKey(accountId))
      if (stored) {
        companionSyncResumeCursors.set(accountId, stored)
        return stored
      }
    }
  } catch {
    // Partial test mock without getKvSetting
  }
  return null
}

function saveCompanionResumeCursor(accountId: string, cursor: string | null): void {
  if (cursor) {
    companionSyncResumeCursors.set(accountId, cursor)
  } else {
    companionSyncResumeCursors.delete(accountId)
  }
  try {
    if (typeof setKvSetting === 'function') {
      setKvSetting(companionCursorKvKey(accountId), cursor ?? '')
    }
  } catch {
    // Partial test mock without setKvSetting
  }
}

function clearCompanionMailSyncState(accountId: string): void {
  companionMailSyncTokens.delete(accountId)
  companionDeviceStateReady.delete(accountId)
  saveCompanionResumeCursor(accountId, null)
}

function companionPageBytes(): number {
  try {
    if (typeof COMPANION_SYNC_PAGE_BYTES === 'number' && COMPANION_SYNC_PAGE_BYTES > 0) {
      return COMPANION_SYNC_PAGE_BYTES
    }
  } catch {
    // Partial test mock without COMPANION_SYNC_PAGE_BYTES
  }
  return DEFAULT_COMPANION_PAGE_BYTES
}

function busySync(accountId: string): Promise<unknown> | undefined {
  const current = syncing.get(accountId)
  return current && Date.now() - current.askedAt < SYNC_GIVE_UP_MS ? current.settled : undefined
}

/**
 * Flushes ONLY the pending offline mutations (archive, trash, read, star, send) for one account,
 * without triggering a full inbox pull or syncing any other accounts or calendars.
 */
export function flushAccountQueue(accountId: string): Promise<{ flushed: number; errors: string[] }> {
  const run = (busySync(accountId) ?? Promise.resolve()).then(async () => {
    await openMobileDb()
    const account = listAccounts().find((a) => a.id === accountId && a.isEnabled)
    if (!account) return { flushed: 0, errors: [] }
    const result = await drainOfflineQueue(account)
    if (result.flushed > 0 && account.provider === 'companion') {
      // Desktop state just changed because of our own mutation; invalidate cached mail token
      clearCompanionMailSyncState(account.id)
    }
    return result
  })
  const settled = run.catch(() => {}).then(() => {
    if (syncing.get(accountId)?.settled === settled) syncing.delete(accountId)
  })
  syncing.set(accountId, { settled, askedAt: Date.now() })
  return run
}

/**
 * Fetches the conversations filed in one custom folder and stores them, after the account's queued
 * changes have been sent. Only accounts paired with EveryBox Desktop list custom folders.
 * Returns how many messages and refiled conversations changed.
 */
export function syncFolderContents(accountId: string, folder: MobileFolder): Promise<number> {
  const run = (busySync(accountId) ?? Promise.resolve()).then(async () => {
    await openMobileDb()
    const account = listAccounts().find((a) => a.id === accountId && a.isEnabled)
    if (!account || account.provider !== 'companion') return 0
    const drained = await drainOfflineQueue(account)
    if (drained.flushed > 0) clearCompanionMailSyncState(account.id)
    const res = await fetchCompanionFolderThreads(account, folder, {
      knownMessageIds: listKnownMessageKeysForAccount(account.id, MAX_KNOWN_MESSAGES)
    })
    const { threads, messages } = buildRecordsFromNormalized(account, res.messages)
    if (threads.length > 0 || messages.length > 0) {
      upsertSyncedThreadsAndMessages(threads, messages)
    }
    const refiled = reconcileFolderThreads(
      account.id,
      folder.name,
      new Set(res.threadIds.map((tid) => `${account.id}::${tid}`)),
      { truncated: res.truncated }
    )
    return messages.length + refiled
  })
  const settled = run.catch(() => {}).then(() => {
    if (syncing.get(accountId)?.settled === settled) syncing.delete(accountId)
  })
  syncing.set(accountId, { settled, askedAt: Date.now() })
  return run
}

/**
 * Searches the mail the desktop holds for every account that syncs through it, stores what it finds
 * so the conversations open like any other, and returns their ids. Accounts that fail are skipped:
 * the search on this device still answers.
 */
export async function searchDesktopMail(
  query: string,
  filters: Record<string, unknown>,
  opts: { accountId?: string; includeTrashAndJunk?: boolean }
): Promise<{ threadIds: string[]; truncated: boolean; searched: number; failed: number }> {
  await openMobileDb()
  const accounts = listAccounts().filter(
    (a) => a.isEnabled && a.provider === 'companion' && (!opts.accountId || opts.accountId === 'all' || a.id === opts.accountId)
  )
  const threadIds: string[] = []
  let truncated = false
  let failed = 0
  await Promise.all(
    accounts.map(async (account) => {
      try {
        const res = await searchCompanionMail(account, query, filters, {
          knownMessageIds: listKnownMessageKeysForAccount(account.id, MAX_KNOWN_MESSAGES),
          includeTrashAndJunk: opts.includeTrashAndJunk
        })
        const { threads, messages } = buildRecordsFromNormalized(account, res.messages)
        if (threads.length > 0 || messages.length > 0) upsertSyncedThreadsAndMessages(threads, messages)
        for (const tid of res.threadIds) threadIds.push(`${account.id}::${tid}`)
        if (res.truncated) truncated = true
      } catch {
        failed += 1
      }
    })
  )
  return { threadIds, truncated, searched: accounts.length, failed }
}

/** Forgets the desktop's "nothing changed" marker, so the next sync of this account reads everything again. */
export function forgetCompanionSyncToken(accountId: string): void {
  clearCompanionMailSyncState(accountId)
}

/**
 * Syncs one account. An account runs one sync at a time and is read again when its turn comes: the screen,
 * the open-app timer, a server announcement and the background check can all ask at once.
 */
export function syncSingleAccount(
  asked: StoredAccount,
  /** IMAP: fetch only the newest Inbox mail (the server has just announced a message) */
  newestInboxOnly = false,
  /** Explicit user pull-to-refresh or startup sync: force calendar & inbox reconciliation */
  forceFull = false
): Promise<{ syncedCount: number }> {
  const run = (busySync(asked.id) ?? Promise.resolve()).then(() => {
    const account = listAccounts().find((a) => a.id === asked.id)
    return account ? syncAccountNow(account, newestInboxOnly, forceFull) : { syncedCount: 0 }
  })
  const settled = run.catch(() => {}).then(() => {
    if (syncing.get(asked.id)?.settled === settled) syncing.delete(asked.id)
  })
  syncing.set(asked.id, { settled, askedAt: Date.now() })
  return run
}

/**
 * The quiet mail check behind the open-app timer, a server announcement and the background schedule:
 * no toast, new mail is stored and announced. Returns how many messages/changes came in.
 */
export async function checkMail(opts: {
  accountId?: string
  polledOnly?: boolean
  forceFull?: boolean
  companionOnly?: boolean
}): Promise<number> {
  await openMobileDb()
  const now = Date.now()
  const accounts = listAccounts().filter(
    (account) =>
      account.isEnabled &&
      (!opts.accountId || account.id === opts.accountId) &&
      (!opts.companionOnly || account.provider === 'companion') &&
      // IMAP servers announce new mail (InboxWatcher), so foreground ticks skip them except for a
      // periodic full reconcile every 3 minutes so flags/archives/deletions never drift
      !(
        opts.polledOnly &&
        account.provider === 'imap' &&
        now - (lastImapReconcileAt.get(account.id) ?? 0) < IMAP_RECONCILE_INTERVAL_MS
      ) &&
      // A timer round does not queue up behind a sync that is still running; a named account or
      // explicit full refresh always queues behind any in-flight sync so it never gets skipped
      (opts.accountId || opts.forceFull || !busySync(account.id))
  )
  // Side by side, so one slow or unreachable server does not hold up the others.
  // A failure is already on the account row; the other accounts are still checked.
  // A named account is one whose server has just announced mail
  const counts = await Promise.all(
    accounts.map((account) =>
      syncSingleAccount(account, Boolean(opts.accountId), Boolean(opts.forceFull)).then(
        (r) => r.syncedCount,
        () => 0
      )
    )
  )
  return counts.reduce((sum, n) => sum + n, 0)
}

async function syncAccountNow(
  account: StoredAccount,
  newestInboxOnly: boolean,
  forceFull: boolean
): Promise<{ syncedCount: number }> {
  if (!account.isEnabled) return { syncedCount: 0 }

  if (account.syncBackoffUntil && account.syncBackoffUntil > Date.now()) {
    return { syncedCount: 0 }
  }

  const previousThreadIds = listKnownThreadDates(account.id)
  updateAccountSyncMeta(account.id, { syncStatus: 'syncing', lastError: null })
  pruneExpiredMutationGuards()

  try {
    // Step A: Strict Drain-Before-Pull
    const drained = await drainOfflineQueue(account)
    if (drained.flushed > 0 && account.provider === 'companion') {
      clearCompanionMailSyncState(account.id)
    }
    if (account.provider === 'companion' && (drained.flushed > 0 || Date.now() - lastRulesSharedAt >= SHARE_RULES_MS)) {
      lastRulesSharedAt = Date.now()
      // An older desktop has no list to share; the one on this device still applies
      await shareSenderRules(account).catch(() => undefined)
    }

    if (account.provider === 'gmail') {
      const now = Date.now()
      const lastReconcile = lastGmailReconcileAt.get(account.id) ?? 0
      const reconcileInbox = forceFull || !account.gmailHistoryId || now - lastReconcile >= GMAIL_RECONCILE_INTERVAL_MS
      const res = await syncGmailAccount({
        accountId: account.id,
        accountEmail: account.email,
        historyId: account.gmailHistoryId,
        reconcileInbox,
        failedFetches: loadFailedFetches(account.id),
        lookupLocalMessages: (remoteIds) => {
          try {
            return typeof listLocalMessagesByRemoteIds === 'function'
              ? listLocalMessagesByRemoteIds(account.id, remoteIds)
              : new Map()
          } catch {
            return new Map()
          }
        }
      })
      const { threads, messages } = buildRecordsFromNormalized(account, res.messages)
      const db = getMobileDb()
      if (res.deletedRemoteIds.length > 0) {
        db.withTransactionSync(() => {
          for (const remoteId of res.deletedRemoteIds) {
            db.runSync('DELETE FROM messages WHERE account_id = ? AND remote_id = ?;', [
              account.id,
              remoteId
            ])
          }
          db.runSync(
            'DELETE FROM threads WHERE account_id = ? AND id NOT IN (SELECT DISTINCT thread_id FROM messages WHERE account_id = ?);',
            [account.id, account.id]
          )
        })
      }
      let labelUpdateCount = 0
      if (res.labelUpdates && res.labelUpdates.length > 0) {
        try {
          if (typeof updateMessagesByRemoteId === 'function') {
            labelUpdateCount = updateMessagesByRemoteId(account.id, res.labelUpdates) || res.labelUpdates.length
          }
        } catch {
          // Partial test mock
        }
      }
      if (threads.length > 0 || messages.length > 0) {
        upsertSyncedThreadsAndMessages(threads, messages)
      }
      await judgeStoredSenders(account, GMAIL_AUTH_SERVER, fetchGmailSenderHeaders)
      await sortNewMail(account, threads)
      // Reconcile local inbox threads that were archived or trashed on another device
      let reconciledCount = 0
      if (res.inboxThreadIds !== null) {
        lastGmailReconcileAt.set(account.id, now)
        const remoteInboxSet = new Set(res.inboxThreadIds.map((tid) => `${account.id}::${tid}`))
        reconciledCount = reconcileInboxThreads(account.id, remoteInboxSet, {
          truncated: res.inboxTruncated
        })
      }
      updateAccountSyncMeta(account.id, {
        syncStatus: 'idle',
        lastSyncAt: Date.now(),
        lastError: null,
        gmailHistoryId: res.historyId,
        syncBackoffUntil: null
      })
      setKvSetting(`gmailFailedFetches:${account.id}`, JSON.stringify(res.failedFetches ?? {}))
      await notifyNewUnreadThreads(account, previousThreadIds, threads)
      return {
        syncedCount: messages.length + res.deletedRemoteIds.length + labelUpdateCount + reconciledCount
      }
    }

    if (account.provider === 'microsoft') {
      let existingDelta: string | null = null
      // Set while the mail that was already there when the account was added is still coming in
      let fillingUp = false
      if (account.graphDeltaLinksJson) {
        try {
          const saved = JSON.parse(account.graphDeltaLinksJson) as { inbox?: string; fillingUp?: boolean }
          existingDelta = saved.inbox ?? null
          fillingUp = saved.fillingUp === true
        } catch {}
      }
      let fromStart = existingDelta === null
      let res = await syncMicrosoftAccount({
        accountId: account.id,
        accountEmail: account.email,
        deltaLink: existingDelta
      })
      if (res.deltaExpired) {
        // Delta token expired (HTTP 410): clear stored deltaLink and perform a fresh full delta sync
        updateAccountSyncMeta(account.id, {
          syncStatus: 'syncing',
          graphDeltaLinksJson: ''
        })
        fromStart = true
        res = await syncMicrosoftAccount({
          accountId: account.id,
          accountEmail: account.email,
          deltaLink: null
        })
      }
      let removedCount = 0
      if (res.removedRemoteIds.length > 0) {
        removedCount = deleteMessagesByRemoteIds(account.id, res.removedRemoteIds)
      }
      if (res.flagUpdates.length > 0) {
        updateMessagesByRemoteId(account.id, res.flagUpdates)
      }
      const storedJunk = listStoredJunk(account.id)
      const junk = await fetchMicrosoftJunk(account.id, new Set(storedJunk)).catch((err) => {
        console.warn('[EveryBox] Junk could not be read:', err instanceof Error ? err.message : String(err))
        return { messages: [], allIds: null }
      })
      if (junk.allIds) {
        const inJunk = new Set(junk.allIds)
        const gone = storedJunk.filter((id) => !inJunk.has(id))
        if (gone.length > 0) removedCount += deleteMessagesByRemoteIds(account.id, gone)
      }
      const { threads, messages } = buildRecordsFromNormalized(account, [...res.messages, ...junk.messages])
      if (threads.length > 0 || messages.length > 0) {
        upsertSyncedThreadsAndMessages(threads, messages)
        forgetMovedCopies(
          account.id,
          messages.map((m) => ({ ...m, messageId: m.messageIdHeader, folderRole: m.folderRole ?? '' }))
        )
      }
      await judgeStoredSenders(account, MICROSOFT_AUTH_SERVER, fetchMicrosoftSenderHeaders)
      await sortNewMail(account, threads)
      updateAccountSyncMeta(account.id, {
        syncStatus: 'idle',
        lastSyncAt: Date.now(),
        lastError: null,
        graphDeltaLinksJson: res.deltaLink
          ? JSON.stringify({ inbox: res.deltaLink, fillingUp: !res.caughtUp && (fromStart || fillingUp) })
          : '',
        syncBackoffUntil: null
      })
      if (!fillingUp) await notifyNewUnreadThreads(account, previousThreadIds, threads)
      return { syncedCount: messages.length + removedCount + res.flagUpdates.length }
    }

    if (account.provider === 'companion') {
      if (!account.imapHost || !account.username) return { syncedCount: 0 }
      const now = Date.now()
      const lastCal = lastCompanionCalSyncAt.get(account.id) ?? 0
      const includeCalendar = forceFull || now - lastCal >= COMPANION_CAL_SYNC_MS
      if (forceFull) {
        saveCompanionResumeCursor(account.id, null)
      }
      let cursor = forceFull ? null : loadCompanionResumeCursor(account.id)
      let activeToken = forceFull || cursor ? null : companionMailSyncTokens.get(account.id) ?? null
      let omitKnown = Boolean(!forceFull && ((activeToken && companionDeviceStateReady.has(account.id)) || cursor))
      let knownMessageIds: string[] | undefined = omitKnown
        ? undefined
        : listKnownMessageKeysForAccount(account.id, MAX_KNOWN_MESSAGES)
      const pageBytes = companionPageBytes()
      let retriedWithKnown = false
      let askedProvider = Boolean(account.desktopProvider)

      const allThreads: StoredThreadRecord[] = []
      let totalMessages = 0
      let foldersChanged = false
      let reconciledCount = 0
      let finalCalendarSynced = false
      let finalCalendarEventCount = 0

      for (let page = 0; page < COMPANION_SYNC_MAX_PAGES; page++) {
        const res = await syncCompanionAccount({
          mobileAccountId: account.id,
          baseUrl: account.imapHost,
          desktopAccountId: account.username,
          mailSyncToken: cursor ? null : activeToken,
          calendarFingerprint: forceFull ? null : companionCalendarFingerprints.get(account.id) ?? null,
          knownMessageIds: omitKnown ? undefined : knownMessageIds,
          omitKnownMessages: omitKnown,
          pageBytes,
          cursor,
          includeCalendar,
          includeFolders: true,
          askProvider: !askedProvider
        })
        askedProvider = true
        if (res.desktopProvider) setDesktopProvider(account.id, res.desktopProvider)

        // Desktop restarted or evicted per-device state while phone omitted knownMessageIds:
        // fall back once with full knownMessageIds instead of downloading redundant bodies.
        // If a second needKnownMessages arrives (or we already sent knownMessageIds), fail loudly
        // instead of ever falling through to final-page inbox pruning.
        if (res.needKnownMessages) {
          if (omitKnown && !retriedWithKnown) {
            retriedWithKnown = true
            companionDeviceStateReady.delete(account.id)
            cursor = null
            saveCompanionResumeCursor(account.id, null)
            omitKnown = false
            knownMessageIds = listKnownMessageKeysForAccount(account.id, MAX_KNOWN_MESSAGES)
            continue
          }
          companionDeviceStateReady.delete(account.id)
          saveCompanionResumeCursor(account.id, null)
          throw new Error('EveryBox Desktop reset sync state mid-transfer. Try syncing again.')
        }

        if (res.unchanged && !res.hasMore && page === 0) {
          if (res.mailSyncToken) {
            companionMailSyncTokens.set(account.id, res.mailSyncToken)
            if (res.incrementalCapable) companionDeviceStateReady.add(account.id)
          }
          if (res.calendarFingerprint) {
            companionCalendarFingerprints.set(account.id, res.calendarFingerprint)
          }
          if (includeCalendar) {
            lastCompanionCalSyncAt.set(account.id, now)
          }
          saveCompanionResumeCursor(account.id, null)
          updateAccountSyncMeta(account.id, {
            syncStatus: 'idle',
            lastSyncAt: Date.now(),
            lastError: null,
            syncBackoffUntil: null
          })
          return { syncedCount: 0 }
        }

        // Persist this page immediately to SQLite BEFORE updating any sync token or resume cursor
        const { threads, messages } = buildRecordsFromNormalized(account, res.messages)
        if (threads.length > 0 || messages.length > 0) {
          upsertSyncedThreadsAndMessages(threads, messages)
        }
        allThreads.push(...threads)
        totalMessages += messages.length

        // No list in the reply (unchanged mail, or a desktop from before folders were shared) keeps the stored one
        if (Array.isArray(res.folders) && replaceFoldersForAccount(account.id, res.folders)) {
          foldersChanged = true
        }

        if (res.hasMore && res.nextCursor) {
          // Intermediate page: persist resume cursor and notify UI progressively; never prune inbox
          // or commit mailSyncToken until the final page completes.
          cursor = res.nextCursor
          activeToken = null
          omitKnown = true
          saveCompanionResumeCursor(account.id, cursor)
          notifySyncProgress(account.id)
          continue
        }

        // Final page (or older desktop without pagination): reconcile inbox and calendar first
        if (res.inboxThreadIds !== null) {
          const remoteInboxSet = new Set(res.inboxThreadIds.map((tid) => `${account.id}::${tid}`))
          reconciledCount += reconcileInboxThreads(account.id, remoteInboxSet, {
            truncated: res.inboxTruncated
          })
        }
        if (res.calendarSynced) {
          if (res.calendarEvents.length > 0) {
            upsertCalendarEvents(res.calendarEvents)
          }
          if (!res.calendarCut) {
            pruneCalendarEvents(
              account.id,
              'companion',
              res.calendarEvents.map((e) => e.id)
            )
          }
        }

        // CRITICAL: commit sync tokens and clear resume cursor strictly AFTER all SQLite writes succeed
        if (res.mailSyncToken) {
          companionMailSyncTokens.set(account.id, res.mailSyncToken)
          if (res.incrementalCapable) {
            companionDeviceStateReady.add(account.id)
          }
        } else {
          companionDeviceStateReady.delete(account.id)
        }
        if (res.calendarFingerprint) {
          companionCalendarFingerprints.set(account.id, res.calendarFingerprint)
        }
        if (includeCalendar) {
          lastCompanionCalSyncAt.set(account.id, now)
        }
        saveCompanionResumeCursor(account.id, null)
        finalCalendarSynced = res.calendarSynced
        finalCalendarEventCount = res.calendarEvents.length
        break
      }

      updateAccountSyncMeta(account.id, {
        syncStatus: 'idle',
        lastSyncAt: Date.now(),
        lastError: null,
        syncBackoffUntil: null
      })
      await notifyNewUnreadThreads(account, previousThreadIds, allThreads)
      // Count calendarSynced as at least 1 change even when calendarEvents is empty (e.g. last event deleted)
      const calendarChanges = finalCalendarSynced ? Math.max(1, finalCalendarEventCount) : 0
      return { syncedCount: totalMessages + reconciledCount + (foldersChanged ? 1 : 0) + calendarChanges }
    }

    // Default: IMAP via native Angus Mail engine
    if (!account.imapHost) return { syncedCount: 0 }
    const previousStates = JSON.parse(account.imapSyncStateJson || '{}') as Record<
      string,
      { role?: string; uidValidity?: number; lastUid?: number; messageCount?: number }
    >
    const knownUidsByFolder = listKnownImapUidsByFolder(account.id, previousStates)
    // Stored Inbox mail without an answer to who sent it is downloaded again: once to learn the server that
    // checks senders, and once more when that is known
    const authSampleKey = `imapAuthServers:${account.id}:${account.imapHost}`
    const readAgainKey = `imapSendersRead:${account.id}`
    const serverKnown = learnAuthServerOverTime(getKvSetting(authSampleKey), []).server !== undefined
    const readBefore = getKvSetting(readAgainKey)
    const readAgain = new Set(
      newestInboxOnly || readBefore === 'judged' || (readBefore === 'sampled' && !serverKnown)
        ? []
        : listInboxWithoutSenderVerdict(account.id, 40).map((m) => m.id)
    )
    for (const [folderPath, known] of Object.entries(knownUidsByFolder)) {
      known.uids = known.uids.filter((uid) => !readAgain.has(`${account.id}|${folderPath}|${known.uidValidity}|${uid}`))
    }
    const hasKnown = Object.keys(knownUidsByFolder).length > 0
    // Pass already-cached UIDs so the native engine fetches flags only for stored messages and
    // downloads full MIME bodies only for messages not yet in SQLite
    const res = newestInboxOnly
      ? hasKnown
        ? await syncImapAccount(buildNativeConfig(account), 8, 0, knownUidsByFolder)
        : await syncImapAccount(buildNativeConfig(account), 8, 0)
      : hasKnown
        ? await syncImapAccount(buildNativeConfig(account), 40, 15, knownUidsByFolder)
        : await syncImapAccount(buildNativeConfig(account), 40, 15)

    // A message is named by its folder's UIDVALIDITY as well as its UID. Rows of a folder that are
    // not under its current UIDVALIDITY name messages the server has since renumbered, so they are
    // dropped (with any thread left empty) before this sync stores the folder again; when the
    // UIDVALIDITY changed, queued actions aimed at the folder's old UIDs are dropped too.
    const db = getMobileDb()
    db.withTransactionSync(() => {
      for (const [folderPath, state] of Object.entries(res.folderStates)) {
        const prefix = `${account.id}|${folderPath}|${state.uidValidity}|`
        db.runSync(
          'DELETE FROM messages WHERE account_id = ? AND remote_folder = ? AND substr(id, 1, ?) <> ?;',
          [account.id, folderPath, prefix.length, prefix]
        )
        const before = previousStates[folderPath]?.uidValidity
        if (before !== undefined && before !== state.uidValidity) {
          db.runSync(
            `DELETE FROM offline_queue WHERE account_id = ? AND action <> 'send'
               AND EXISTS (SELECT 1 FROM json_each(payload_json, '$.targets') WHERE json_extract(value, '$.folderPath') = ?);`,
            [account.id, folderPath]
          )
        }
      }
      db.runSync(
        'DELETE FROM threads WHERE account_id = ? AND NOT EXISTS (SELECT 1 FROM messages WHERE messages.thread_id = threads.id);',
        [account.id]
      )
    })
    const uidValidityOf = (folderPath: string) => res.folderStates[folderPath]?.uidValidity ?? 0

    const { server: authServer, sample } = learnAuthServerOverTime(
      getKvSetting(authSampleKey),
      res.messages
        .filter((m) => m.folderRole === 'inbox')
        // The time shown for a message is when the server received it
        .map((m) => ({ key: `${uidValidityOf(m.folderPath)}|${m.uid}`, headers: m.senderCheckHeaders, receivedAt: m.sentAt }))
    )
    setKvSetting(authSampleKey, sample)
    if (!newestInboxOnly) {
      const got = new Set(res.messages.map((m) => `${account.id}|${m.folderPath}|${uidValidityOf(m.folderPath)}|${m.uid}`))
      const stillThere = Object.entries(res.folderStates).flatMap(([folderPath, state]) =>
        (state.presentUids ?? []).map((uid) => `${account.id}|${folderPath}|${state.uidValidity}|${uid}`)
      )
      // Time can run out before all of it is read; then the next sync goes on
      if (!stillThere.some((id) => readAgain.has(id) && !got.has(id))) {
        const judged = readBefore === 'judged' || (authServer !== undefined && (serverKnown || readBefore === null))
        setKvSetting(readAgainKey, judged ? 'judged' : 'sampled')
      }
    }

    // Fast path: apply flag updates for already-cached messages without re-downloading bodies
    let flagChanges = 0
    if (res.flagUpdates && res.flagUpdates.length > 0) {
      flagChanges = updateImapMessageFlags(
        account.id,
        res.flagUpdates.map((u) => ({
          id: `${account.id}|${u.folderPath}|${uidValidityOf(u.folderPath)}|${u.uid}`,
          isRead: u.isRead,
          isStarred: u.isStarred,
          isReplied: u.isReplied
        }))
      )
    }

    const threadRecords: StoredThreadRecord[] = []
    const messageRecords: StoredMessageRecord[] = []

    if (res.messages.length > 0) {
      const now = Date.now()
      const assignThread = createImapThreader({
        accountId: account.id,
        accountEmail: account.email,
        now,
        stored: loadImapThreadingCandidates(db, {
          accountId: account.id,
          accountEmail: account.email,
          now,
          messages: res.messages
        })
      })
      const threadBuckets = new Map<string, NativeImapMessage[]>()
      for (const m of [...res.messages].sort((a, b) => a.sentAt - b.sentAt)) {
        const tid = assignThread({
          messageId: m.messageId,
          inReplyTo: m.inReplyTo,
          references: m.references,
          subject: m.subject || '',
          from: m.fromEmail,
          fallbackKey: `${account.id}|${m.folderPath}|${uidValidityOf(m.folderPath)}|${m.uid}`,
          sentAt: m.sentAt,
          fromJunk: m.folderRole === 'junk'
        })
        const list = threadBuckets.get(tid) ?? []
        list.push(m)
        threadBuckets.set(tid, list)
      }

      for (const [threadId, msgs] of threadBuckets.entries()) {
        msgs.sort((a, b) => a.sentAt - b.sentAt)
        const latest = msgs[msgs.length - 1]
        const latestExternal = [...msgs].reverse().find((m) => !m.isSelf) ?? latest

        let folderRole: StoredThreadRecord['folderRole'] = msgs.some((m) => m.folderRole === 'inbox')
          ? 'inbox'
          : (latest.folderRole as StoredThreadRecord['folderRole'])
        let isRead = msgs.every((m) => m.isRead || m.isSelf)
        let isStarred = msgs.some((m) => m.isStarred)
        const isReplied = msgs.some((m) => m.isReplied || m.isSelf)
        const hasAttachments = msgs.some((m) => (m.attachments?.length ?? 0) > 0)

        const guard = getActiveMutationGuard(`thread:${threadId}`)
        if (guard) {
          if (
            guard.folderRole === 'inbox' ||
            guard.folderRole === 'archive' ||
            guard.folderRole === 'trash' ||
            guard.folderRole === 'junk'
          ) {
            folderRole = guard.folderRole
          }
          if (guard.isRead !== null && guard.isRead !== undefined) isRead = Boolean(guard.isRead)
          if (guard.isStarred !== null && guard.isStarred !== undefined) isStarred = Boolean(guard.isStarred)
        }

        const category = classifyCategory({
          from: { name: latestExternal.fromName, email: latestExternal.fromEmail },
          subject: latest.subject,
          hasListUnsubscribe: Boolean(latestExternal.listUnsubscribe),
          isAutoSubmitted: Boolean(latestExternal.autoSubmitted),
          isSent: latest.isSelf && msgs.length === 1
        })

        const signInCode = extractSignInCode(latest.subject, latest.bodyText || latest.snippet)
        let totalTrackersBlocked = 0

        for (const m of msgs) {
          const stripped = m.bodyHtml ? stripTrackingPixels(m.bodyHtml) : { html: '', trackersBlocked: 0 }
          totalTrackersBlocked += stripped.trackersBlocked
          const toAddresses = m.toAddresses ?? m.to ?? []
          const ccAddresses = m.ccAddresses ?? m.cc ?? []
          const bccAddresses = m.bccAddresses ?? []
          const toLabel =
            toAddresses.length > 0
              ? `to ${toAddresses.map((addr) => addr.name || addr.email).join(', ')}`
              : 'to you'

          messageRecords.push({
            id: `${account.id}|${m.folderPath}|${uidValidityOf(m.folderPath)}|${m.uid}`,
            threadId,
            accountId: account.id,
            remoteUid: m.uid,
            remoteId: String(m.uid),
            remoteFolder: m.folderPath,
            folderRole: m.folderRole,
            messageIdHeader: (m.messageId ?? '').trim(),
            fromName: m.fromName || m.fromEmail || 'Unknown',
            fromEmail: m.fromEmail || '',
            toLabel,
            toJson: JSON.stringify(toAddresses),
            ccJson: JSON.stringify(ccAddresses),
            bccJson: JSON.stringify(bccAddresses),
            listUnsubscribe: m.listUnsubscribe ?? null,
            subject: m.subject || '(No subject)',
            snippet: cleanSnippet(m.snippet || m.bodyText.slice(0, 160)),
            bodyText: m.bodyText || '',
            bodyHtml: stripped.html,
            attachmentsJson: JSON.stringify(m.attachments || []),
            sentAt: m.sentAt,
            isSelf: m.isSelf,
            senderVerified:
              authServer === undefined ? undefined : judgeSender(m.senderCheckHeaders || '', m.fromEmail || '', authServer).verified === true,
            isRead: m.isRead,
            isStarred: m.isStarred,
            isReplied: m.isReplied
          })
        }

        threadRecords.push({
          id: threadId,
          accountId: account.id,
          subject: latest.subject || '(No subject)',
          snippet: cleanSnippet(latest.snippet || latest.bodyText.slice(0, 160)),
          latestFromName: latestExternal.fromName || latestExternal.fromEmail || 'Unknown',
          latestFromEmail: latestExternal.fromEmail || '',
          lastMessageAt: latest.sentAt,
          messageCount: msgs.length,
          isRead,
          isStarred,
          isReplied,
          hasAttachments,
          category,
          folderRole,
          signInCode: signInCode ?? null,
          scamWarning: scamWarningFor(latestExternal),
          listUnsubscribe: latestExternal.listUnsubscribe ?? latest.listUnsubscribe ?? null,
          trackersBlocked: totalTrackersBlocked
        })
      }

      upsertSyncedThreadsAndMessages(threadRecords, messageRecords)
      forgetMovedCopies(
        account.id,
        messageRecords.map((m) => ({ ...m, messageId: m.messageIdHeader, folderRole: m.folderRole ?? '' })),
        (role) => res.specialFolders[role] ?? (role === 'inbox' ? 'INBOX' : undefined)
      )
      await sortNewMail({ ...account, specialFoldersJson: JSON.stringify(res.specialFolders) }, threadRecords)
    }

    // Reconcile local IMAP Inbox threads that were archived/deleted on another device.
    // Runs on full syncs, and also on InboxWatcher ticks whenever res.inboxUids is provided.
    let reconciledCount = 0
    const inboxEntry = Object.entries(res.folderStates).find(([, st]) => st.role === 'inbox')
    const presentUids = Array.isArray(res.inboxUids)
      ? res.inboxUids
      : !newestInboxOnly && inboxEntry && Array.isArray(inboxEntry[1].presentUids)
        ? inboxEntry[1].presentUids
        : null
    if (presentUids !== null) {
      const inboxFolder = inboxEntry?.[0] ?? res.specialFolders?.inbox ?? 'INBOX'
      const inboxTruncated =
        typeof res.inboxTruncated === 'boolean'
          ? res.inboxTruncated
          : Boolean(inboxEntry?.[1]?.truncated)
      const presentSet = new Set(presentUids.map((u) => Number(u)))
      const storedInboxMsgs = db.getAllSync<{ thread_id: string; remote_uid: number }>(
        'SELECT thread_id, remote_uid FROM messages WHERE account_id = ? AND remote_folder = ?;',
        [account.id, inboxFolder]
      )
      const remoteInboxThreads = new Set<string>()
      for (const row of storedInboxMsgs) {
        if (presentSet.has(Number(row.remote_uid))) {
          remoteInboxThreads.add(row.thread_id)
        }
      }
      reconciledCount = reconcileInboxThreads(account.id, remoteInboxThreads, {
        truncated: inboxTruncated
      })
      lastImapReconcileAt.set(account.id, Date.now())
    } else if (!newestInboxOnly) {
      lastImapReconcileAt.set(account.id, Date.now())
    }

    // Persist compact folder states without storing presentUids arrays in the accounts table
    const compactStates: Record<string, { role: string; uidValidity: number; lastUid: number; messageCount: number }> = {}
    for (const [fp, st] of Object.entries(res.folderStates)) {
      compactStates[fp] = {
        role: st.role,
        uidValidity: st.uidValidity,
        lastUid: st.lastUid,
        messageCount: st.messageCount
      }
    }

    updateAccountSyncMeta(account.id, {
      syncStatus: 'idle',
      lastSyncAt: Date.now(),
      lastError: null,
      specialFoldersJson: JSON.stringify(res.specialFolders),
      imapSyncStateJson: JSON.stringify({ ...previousStates, ...compactStates }),
      syncBackoffUntil: null
    })
    await notifyNewUnreadThreads(account, previousThreadIds, threadRecords)

    return { syncedCount: messageRecords.length + flagChanges + reconciledCount }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const retryAfterMs = (err as { retryAfterMs?: number })?.retryAfterMs
    updateAccountSyncMeta(account.id, {
      syncStatus: 'error',
      lastError: msg,
      syncBackoffUntil: retryAfterMs ? Date.now() + retryAfterMs : null
    })
    throw err
  }
}

export async function syncAllAccounts(opts?: { forceFull?: boolean }): Promise<{
  accountCount: number
  syncedMessages: number
  errors: string[]
}> {
  const accounts = listAccounts().filter((a) => a.isEnabled)
  let syncedMessages = 0
  const errors: string[] = []

  // Sync all enabled accounts in parallel so one slow server never delays the rest
  await Promise.all(
    accounts.map(async (acc) => {
      try {
        const r = await syncSingleAccount(acc, false, Boolean(opts?.forceFull))
        syncedMessages += r.syncedCount
      } catch (err) {
        errors.push(`${acc.name}: ${err instanceof Error ? err.message : String(err)}`)
      }
    })
  )

  return {
    accountCount: accounts.length,
    syncedMessages,
    errors
  }
}
