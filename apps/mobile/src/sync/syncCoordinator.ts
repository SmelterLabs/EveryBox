import {
  classifyCategory,
  cleanSnippet,
  extractSignInCode,
  stripTrackingPixels
} from '@everybox/shared'
import {
  applyImapMutation,
  applyImapMutations,
  fetchImapFolderMessages,
  sendImapMessage,
  showMailNotification,
  syncImapAccount,
  type NativeImapConfig,
  type NativeImapMessage
} from '../../modules/everybox-mail-native/src'
import {
  deleteMessagesByRemoteIds,
  getActiveMutationGuard,
  getMobileDb,
  listAccounts,
  listKnownImapUidsByFolder,
  listKnownMessageKeysForAccount,
  listPendingQueueForAccount,
  markCustomFolderSynced,
  markQueueItemComplete,
  markQueueItemFailedPermanently,
  markQueueItemRetry,
  openMobileDb,
  pruneCalendarEvents,
  pruneExpiredMutationGuards,
  reconcileInboxThreads,
  updateAccountSyncMeta,
  updateImapMessageFlags,
  updateMessagesByRemoteId,
  upsertAccountFolders,
  upsertCalendarEvents,
  upsertSyncedThreadsAndMessages,
  type StoredAccount,
  type StoredCustomFolder,
  type StoredMessageRecord,
  type StoredThreadRecord
} from '../db/mobileDatabase'
import {
  applyCompanionMutation,
  fetchCompanionCustomFolderMessages,
  sendCompanionMessage,
  syncCompanionAccount
} from './companionClient'
import {
  applyGmailMutation,
  applyGmailThreadMove,
  applyGmailThreadMutation,
  fetchGmailCustomFolderMessages,
  listGmailCustomFolders,
  sendGmailMessage,
  syncGmailAccount,
  type GmailNormalizedMessage
} from './gmailRest'
import {
  applyMicrosoftMutation,
  fetchMicrosoftCustomFolderMessages,
  GRAPH_STANDARD_FOLDERS,
  listMicrosoftCustomFolders,
  sendMicrosoftMessage,
  syncMicrosoftStandardFolders,
  type GraphStandardFolderRole
} from './graphDelta'
import { createImapThreader } from './imapThreading'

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

/** Each stored conversation of the account and when its newest message arrived, as it was before a sync. */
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
    await showMailNotification({
      threadId: t.id,
      senderName: t.latestFromName,
      senderEmail: t.latestFromEmail,
      subject: t.subject,
      snippet: t.snippet,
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
    /unknown thread|unknown account|not found|move the conversation to trash first|invalid thread/i.test(
      message
    )
  ) {
    return true
  }
  return false
}

async function drainOfflineQueue(account: StoredAccount): Promise<{ flushed: number; errors: string[] }> {
  const pending = listPendingQueueForAccount(account.id)
  if (pending.length === 0) return { flushed: 0, errors: [] }

  const specialFolders = parseSpecialFolders(account.specialFoldersJson)
  let flushed = 0
  const errors: string[] = []

  for (const item of pending) {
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
        }
        const rawThreadId = payload.gmailThreadId || payload.threadId || ''
        const sep = rawThreadId.indexOf('::')
        const remoteThreadId = sep >= 0 ? rawThreadId.slice(sep + 2) : rawThreadId || undefined

        if (account.provider === 'gmail') {
          await sendGmailMessage(account.id, {
            fromEmail: account.email,
            to: payload.to,
            cc: payload.cc,
            bcc: payload.bcc,
            subject: payload.subject,
            bodyText: payload.bodyText,
            inReplyTo: payload.inReplyTo,
            references: payload.references,
            threadId: remoteThreadId
          })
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
        } else if (account.provider === 'companion') {
          if (!account.imapHost || !account.username) {
            throw new Error('Companion desktop connection is not configured.')
          }
          await sendCompanionMessage({
            mobileAccountId: account.id,
            baseUrl: account.imapHost,
            desktopAccountId: account.username,
            to: payload.to,
            cc: payload.cc,
            bcc: payload.bcc,
            subject: payload.subject,
            bodyText: payload.bodyText,
            inReplyTo: payload.inReplyTo,
            references: payload.references,
            threadId: remoteThreadId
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
        }
        markQueueItemComplete(item.id)
        flushed += 1
      } else if (item.action === 'move') {
        const payload = JSON.parse(item.payloadJson) as {
          threadId?: string
          targetFolderRole: GmailNormalizedMessage['folderRole']
          targetCustomFolderId?: string | null
          targetFolderName?: string
          previousCustomFolderId?: string | null
          targets: Array<{ uid?: number; remoteId?: string; folderPath?: string }>
        }
        const targets = payload.targets || []
        if (account.provider === 'gmail') {
          const sep = (payload.threadId || item.entityId || '').indexOf('::')
          const gmailThreadId = sep >= 0 ? (payload.threadId || item.entityId).slice(sep + 2) : ''
          if (!gmailThreadId) throw new Error('Unknown Gmail thread for move.')
          await applyGmailThreadMove(account.id, gmailThreadId, {
            targetFolderRole: payload.targetFolderRole,
            targetCustomFolderId: payload.targetCustomFolderId,
            previousCustomFolderId: payload.previousCustomFolderId
          })
        } else if (account.provider === 'microsoft') {
          const destinationId =
            payload.targetCustomFolderId ||
            GRAPH_STANDARD_FOLDERS.find((f) => f.role === payload.targetFolderRole)?.wellKnownName ||
            'archive'
          await Promise.all(
            targets
              .filter((t) => Boolean(t.remoteId))
              .map((t) => applyMicrosoftMutation(account.id, 'move', t.remoteId!, destinationId))
          )
        } else if (account.provider === 'companion') {
          if (!account.imapHost || !account.username) {
            throw new Error('Companion desktop connection is not configured.')
          }
          const uniqueDesktopThreadIds = new Set<string>()
          for (const t of targets) {
            if (t.remoteId) uniqueDesktopThreadIds.add(t.remoteId)
          }
          if (uniqueDesktopThreadIds.size === 0) {
            const sep = (payload.threadId || item.entityId || '').indexOf('::')
            if (sep >= 0) uniqueDesktopThreadIds.add((payload.threadId || item.entityId).slice(sep + 2))
          }
          for (const desktopThreadId of uniqueDesktopThreadIds) {
            await applyCompanionMutation({
              mobileAccountId: account.id,
              baseUrl: account.imapHost,
              desktopThreadId,
              action: 'move',
              targetFolderRole: payload.targetCustomFolderId ? 'custom' : payload.targetFolderRole,
              targetFolderName: payload.targetFolderName
            })
          }
        } else {
          const targetFolder =
            payload.targetCustomFolderId ||
            specialFolders[payload.targetFolderRole] ||
            (payload.targetFolderRole === 'inbox' ? 'INBOX' : null)
          if (!targetFolder) {
            throw new Error(`This account has no ${payload.targetFolderName || payload.targetFolderRole} folder.`)
          }
          const uidsByFolder = new Map<string, number[]>()
          for (const t of targets) {
            if (t.uid && t.folderPath && t.folderPath.toLowerCase() !== targetFolder.toLowerCase()) {
              const arr = uidsByFolder.get(t.folderPath) ?? []
              arr.push(t.uid)
              uidsByFolder.set(t.folderPath, arr)
            }
          }
          const cfg = buildNativeConfig(account)
          for (const [folderPath, uids] of uidsByFolder.entries()) {
            const result =
              uids.length > 1
                ? await applyImapMutations(cfg, 'move', folderPath, uids, targetFolder)
                : await applyImapMutation(cfg, 'move', folderPath, uids[0], targetFolder)
            if (!result.ok) throw new Error(result.error || 'The mail server did not accept the move.')
          }
        }
        markQueueItemComplete(item.id)
        flushed += 1
      } else {
        const mutAction = item.action
        const payload = JSON.parse(item.payloadJson) as {
          threadId?: string
          targets: Array<{ uid?: number; remoteId?: string; folderPath?: string }>
        }
        const targets = payload.targets || []

        if (account.provider === 'gmail') {
          const sep = (payload.threadId || item.entityId || '').indexOf('::')
          const gmailThreadId = sep >= 0 ? (payload.threadId || item.entityId).slice(sep + 2) : ''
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
          if ((mutAction === 'archive' || mutAction === 'trash') && !targetFolder) {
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
      if (isPermanentQueueError(err, msg)) {
        markQueueItemFailedPermanently(item.id, msg)
      } else {
        markQueueItemRetry(item.id, item.attempts, msg)
      }
    }
  }

  return { flushed, errors }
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
      if (guard.folderRole === 'inbox' || guard.folderRole === 'archive' || guard.folderRole === 'trash') {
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

    const scamWarning = latest.threadScamWarning ?? latestExternal.threadScamWarning ?? null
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
        remoteFolder: m.customFolderId || m.folderRole,
        folderRole: m.folderRole,
        customFolderId: m.customFolderId ?? null,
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
      customFolderId: [...msgs].reverse().find((m) => Boolean(m.customFolderId))?.customFolderId ?? null,
      signInCode,
      scamWarning,
      listUnsubscribe: threadListUnsubscribe,
      trackersBlocked: Math.max(desktopTrackers, totalTrackersBlocked)
    })
  }

  return { threads: threadRecords, messages: messageRecords }
}

// The sync each account is running or waiting for, if any, and when it was asked for
const syncing = new Map<string, { settled: Promise<unknown>; askedAt: number }>()
// Per-account incremental sync tokens & periodic reconciliation timestamps
const companionMailSyncTokens = new Map<string, string>()
const companionCalendarFingerprints = new Map<string, string>()
const lastCompanionCalSyncAt = new Map<string, number>()
const lastGmailReconcileAt = new Map<string, number>()
const lastImapReconcileAt = new Map<string, number>()
const COMPANION_CAL_SYNC_MS = 10 * 60_000
const GMAIL_RECONCILE_INTERVAL_MS = 5 * 60_000
const IMAP_RECONCILE_INTERVAL_MS = 3 * 60_000
// A request with no time limit can wait for ever on a dead connection. A sync older than this is given up
// on, so it cannot block the account's later syncs. (Judged by the clock: timers stop in the background.)
const SYNC_GIVE_UP_MS = 2 * 60_000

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
      companionMailSyncTokens.delete(account.id)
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
 * Syncs one account. An account runs one sync at a time and is read again when its turn comes: the screen,
 * the open-app timer, a server announcement and the background check can all ask at once.
 */
export function syncSingleAccount(
  asked: StoredAccount,
  /** IMAP: fetch only the newest Inbox mail (the server has just announced a message) */
  newestInboxOnly = false,
  /** Explicit user pull-to-refresh or startup sync: force calendar & inbox reconciliation */
  forceFull = false
): Promise<{ syncedCount: number; queueErrors: string[] }> {
  const run = (busySync(asked.id) ?? Promise.resolve()).then(() => {
    const account = listAccounts().find((a) => a.id === asked.id)
    return account ? syncAccountNow(account, newestInboxOnly, forceFull) : { syncedCount: 0, queueErrors: [] }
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
}): Promise<number> {
  await openMobileDb()
  const now = Date.now()
  const accounts = listAccounts().filter(
    (account) =>
      account.isEnabled &&
      (!opts.accountId || account.id === opts.accountId) &&
      // IMAP servers announce new mail (InboxWatcher), so foreground ticks skip them except for a
      // periodic full reconcile every 3 minutes so flags/archives/deletions never drift
      !(
        opts.polledOnly &&
        account.provider === 'imap' &&
        now - (lastImapReconcileAt.get(account.id) ?? 0) < IMAP_RECONCILE_INTERVAL_MS
      ) &&
      // A timer round does not queue up behind a sync that is still running; a named account always runs,
      // because its server has just announced mail the running sync may have missed
      (opts.accountId || !busySync(account.id))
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
): Promise<{ syncedCount: number; queueErrors: string[] }> {
  if (!account.isEnabled) return { syncedCount: 0, queueErrors: [] }

  if (account.syncBackoffUntil && account.syncBackoffUntil > Date.now()) {
    return { syncedCount: 0, queueErrors: [] }
  }

  const previousThreadIds = listKnownThreadDates(account.id)
  updateAccountSyncMeta(account.id, { syncStatus: 'syncing', lastError: null })
  pruneExpiredMutationGuards()

  try {
    // Step A: Strict Drain-Before-Pull
    const drained = await drainOfflineQueue(account)
    if (drained.flushed > 0 && account.provider === 'companion') {
      companionMailSyncTokens.delete(account.id)
    }
    const queueErrors = drained.errors

    if (account.provider === 'gmail') {
      const now = Date.now()
      const lastReconcile = lastGmailReconcileAt.get(account.id) ?? 0
      const reconcileInbox = forceFull || !account.gmailHistoryId || now - lastReconcile >= GMAIL_RECONCILE_INTERVAL_MS
      const res = await syncGmailAccount({
        accountId: account.id,
        accountEmail: account.email,
        historyId: account.gmailHistoryId,
        reconcileInbox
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
      if (threads.length > 0 || messages.length > 0) {
        upsertSyncedThreadsAndMessages(threads, messages)
      }
      // Reconcile local inbox threads that were archived or trashed on another device
      let reconciledCount = 0
      if (res.inboxThreadIds !== null) {
        lastGmailReconcileAt.set(account.id, now)
        const remoteInboxSet = new Set(res.inboxThreadIds.map((tid) => `${account.id}::${tid}`))
        reconciledCount = reconcileInboxThreads(account.id, remoteInboxSet, {
          truncated: res.inboxTruncated
        })
      }
      if (forceFull || !account.gmailHistoryId) {
        try {
          if (
            typeof listGmailCustomFolders === 'function' &&
            typeof upsertAccountFolders === 'function'
          ) {
            const customFolders = await listGmailCustomFolders(account.id)
            upsertAccountFolders(account.id, customFolders)
          }
        } catch {
          // Non-fatal: custom label list failure never blocks standard sync
        }
      }
      updateAccountSyncMeta(account.id, {
        syncStatus: 'idle',
        lastSyncAt: Date.now(),
        lastError: null,
        gmailHistoryId: res.historyId,
        syncBackoffUntil: null
      })
      await notifyNewUnreadThreads(account, previousThreadIds, threads)
      return { syncedCount: messages.length + res.deletedRemoteIds.length + reconciledCount, queueErrors }
    }

    if (account.provider === 'microsoft') {
      let existingDeltas: Partial<Record<GraphStandardFolderRole, string>> = {}
      if (account.graphDeltaLinksJson) {
        try {
          existingDeltas = JSON.parse(account.graphDeltaLinksJson) as Partial<
            Record<GraphStandardFolderRole, string>
          >
        } catch {}
      }
      const res = await syncMicrosoftStandardFolders({
        accountId: account.id,
        accountEmail: account.email,
        deltaLinks: existingDeltas
      })
      const activeRemoteIds = new Set(res.messages.map((m) => m.remoteId))
      const trulyRemovedIds = res.removedRemoteIds.filter((id) => !activeRemoteIds.has(id))
      let removedCount = 0
      if (trulyRemovedIds.length > 0) {
        removedCount = deleteMessagesByRemoteIds(account.id, trulyRemovedIds)
      }
      if (res.flagUpdates.length > 0) {
        updateMessagesByRemoteId(account.id, res.flagUpdates)
      }
      const { threads, messages } = buildRecordsFromNormalized(account, res.messages)
      if (threads.length > 0 || messages.length > 0) {
        upsertSyncedThreadsAndMessages(threads, messages)
      }
      if (forceFull || Object.keys(existingDeltas).length === 0) {
        try {
          if (
            typeof listMicrosoftCustomFolders === 'function' &&
            typeof upsertAccountFolders === 'function'
          ) {
            const customFolders = await listMicrosoftCustomFolders(account.id)
            upsertAccountFolders(account.id, customFolders)
          }
        } catch {
          // Non-fatal: custom folder list failure never blocks standard sync
        }
      }
      updateAccountSyncMeta(account.id, {
        syncStatus: 'idle',
        lastSyncAt: Date.now(),
        lastError: null,
        graphDeltaLinksJson:
          Object.keys(res.deltaLinks).length > 0 ? JSON.stringify(res.deltaLinks) : '',
        syncBackoffUntil: null
      })
      await notifyNewUnreadThreads(account, previousThreadIds, threads)
      return { syncedCount: messages.length + removedCount + res.flagUpdates.length, queueErrors }
    }

    if (account.provider === 'companion') {
      if (!account.imapHost || !account.username) return { syncedCount: 0, queueErrors }
      const now = Date.now()
      const lastCal = lastCompanionCalSyncAt.get(account.id) ?? 0
      const includeCalendar = forceFull || now - lastCal >= COMPANION_CAL_SYNC_MS
      const knownMessageIds = listKnownMessageKeysForAccount(account.id)
      const res = await syncCompanionAccount({
        mobileAccountId: account.id,
        accountEmail: account.email,
        baseUrl: account.imapHost,
        desktopAccountId: account.username,
        mailSyncToken: forceFull ? null : companionMailSyncTokens.get(account.id) ?? null,
        calendarFingerprint: forceFull ? null : companionCalendarFingerprints.get(account.id) ?? null,
        knownMessageIds,
        includeCalendar,
        includeFolders: true
      })
      if (res.mailSyncToken) {
        companionMailSyncTokens.set(account.id, res.mailSyncToken)
      }
      if (res.calendarFingerprint) {
        companionCalendarFingerprints.set(account.id, res.calendarFingerprint)
      }
      if (includeCalendar) {
        lastCompanionCalSyncAt.set(account.id, now)
      }
      if (res.unchanged) {
        updateAccountSyncMeta(account.id, {
          syncStatus: 'idle',
          lastSyncAt: Date.now(),
          lastError: null,
          syncBackoffUntil: null
        })
        return { syncedCount: 0, queueErrors }
      }
      const { threads, messages } = buildRecordsFromNormalized(account, res.messages)
      if (threads.length > 0 || messages.length > 0) {
        upsertSyncedThreadsAndMessages(threads, messages)
      }
      if (Array.isArray(res.customFolders)) {
        try {
          if (typeof upsertAccountFolders === 'function') {
            upsertAccountFolders(account.id, res.customFolders)
          }
        } catch {}
      }
      let reconciledCount = 0
      if (res.inboxThreadIds !== null) {
        const remoteInboxSet = new Set(res.inboxThreadIds.map((tid) => `${account.id}::${tid}`))
        reconciledCount = reconcileInboxThreads(account.id, remoteInboxSet, {
          truncated: res.inboxTruncated
        })
      }
      if (res.calendarSynced) {
        if (res.calendarEvents.length > 0) {
          upsertCalendarEvents(res.calendarEvents)
        }
        pruneCalendarEvents(
          account.id,
          'companion',
          res.calendarEvents.map((e) => e.id)
        )
      }
      updateAccountSyncMeta(account.id, {
        syncStatus: 'idle',
        lastSyncAt: Date.now(),
        lastError: null,
        syncBackoffUntil: null
      })
      await notifyNewUnreadThreads(account, previousThreadIds, threads)
      return { syncedCount: messages.length + reconciledCount + res.calendarEvents.length, queueErrors }
    }

    // Default: IMAP via native Angus Mail engine
    if (!account.imapHost) return { syncedCount: 0, queueErrors }
    const previousStates = JSON.parse(account.imapSyncStateJson || '{}') as Record<
      string,
      { role?: string; uidValidity?: number; lastUid?: number; messageCount?: number }
    >
    const knownUidsByFolder = listKnownImapUidsByFolder(account.id, previousStates)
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
      const assignThread = createImapThreader({
        accountId: account.id,
        accountEmail: account.email,
        now: Date.now(),
        stored: db.getAllSync<{
          threadId: string
          subject: string
          lastMessageAt: number
          messageIdHeader: string
          fromEmail: string
        }>(
          `SELECT m.thread_id AS threadId, t.subject AS subject, t.last_message_at AS lastMessageAt,
                  m.message_id_header AS messageIdHeader, m.from_email AS fromEmail
             FROM messages m JOIN threads t ON t.id = m.thread_id
            WHERE m.account_id = ?`,
          [account.id]
        )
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
          sentAt: m.sentAt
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
          if (guard.folderRole === 'inbox' || guard.folderRole === 'archive' || guard.folderRole === 'trash') {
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
            messageIdHeader: m.messageId ?? '',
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
          scamWarning: null,
          listUnsubscribe: latestExternal.listUnsubscribe ?? latest.listUnsubscribe ?? null,
          trackersBlocked: totalTrackersBlocked
        })
      }

      upsertSyncedThreadsAndMessages(threadRecords, messageRecords)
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

    if (Array.isArray(res.customFolders)) {
      try {
        if (typeof upsertAccountFolders === 'function') {
          upsertAccountFolders(account.id, res.customFolders)
        }
      } catch {}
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

    return { syncedCount: messageRecords.length + flagChanges + reconciledCount, queueErrors }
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
        for (const qErr of r.queueErrors) {
          errors.push(`${acc.name}: ${qErr}`)
        }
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

/**
 * Fetches messages for a single custom folder on demand and caches them in SQLite.
 * Never called on background ticks to protect mobile battery and API quotas.
 */
export async function fetchCustomFolderMessages(
  accountId: string,
  folder: StoredCustomFolder,
  maxMessages = 30
): Promise<{ syncedCount: number }> {
  await openMobileDb()
  const account = listAccounts().find((a) => a.id === accountId && a.isEnabled)
  if (!account) return { syncedCount: 0 }

  if (account.provider === 'gmail') {
    const fetched = await fetchGmailCustomFolderMessages({
      accountId: account.id,
      accountEmail: account.email,
      labelId: folder.remoteId,
      maxMessages
    })
    const { threads, messages } = buildRecordsFromNormalized(account, fetched)
    if (threads.length > 0 || messages.length > 0) {
      upsertSyncedThreadsAndMessages(threads, messages)
    }
    if (typeof markCustomFolderSynced === 'function') {
      markCustomFolderSynced(account.id, folder.remoteId)
    }
    return { syncedCount: messages.length }
  }

  if (account.provider === 'microsoft') {
    const fetched = await fetchMicrosoftCustomFolderMessages({
      accountId: account.id,
      accountEmail: account.email,
      folderId: folder.remoteId,
      maxMessages
    })
    const { threads, messages } = buildRecordsFromNormalized(account, fetched)
    if (threads.length > 0 || messages.length > 0) {
      upsertSyncedThreadsAndMessages(threads, messages)
    }
    if (typeof markCustomFolderSynced === 'function') {
      markCustomFolderSynced(account.id, folder.remoteId)
    }
    return { syncedCount: messages.length }
  }

  if (account.provider === 'companion') {
    if (!account.imapHost || !account.username) return { syncedCount: 0 }
    const fetched = await fetchCompanionCustomFolderMessages({
      mobileAccountId: account.id,
      accountEmail: account.email,
      baseUrl: account.imapHost,
      desktopAccountId: account.username,
      folderName: folder.fullPath || folder.name,
      customFolderId: folder.remoteId,
      limit: maxMessages
    })
    const { threads, messages } = buildRecordsFromNormalized(account, fetched)
    if (threads.length > 0 || messages.length > 0) {
      upsertSyncedThreadsAndMessages(threads, messages)
    }
    if (typeof markCustomFolderSynced === 'function') {
      markCustomFolderSynced(account.id, folder.remoteId)
    }
    return { syncedCount: messages.length }
  }

  if (!account.imapHost) return { syncedCount: 0 }
  const res = await fetchImapFolderMessages(buildNativeConfig(account), folder.fullPath || folder.remoteId, maxMessages)
  if (!res.ok) {
    throw new Error(res.error || `Could not open folder ${folder.name}`)
  }
  const uidValidity = res.uidValidity ?? 0
  const db = getMobileDb()
  const threadRecords: StoredThreadRecord[] = []
  const messageRecords: StoredMessageRecord[] = []

  if (res.messages.length > 0) {
    const assignThread = createImapThreader({
      accountId: account.id,
      accountEmail: account.email,
      now: Date.now(),
      stored: db.getAllSync<{
        threadId: string
        subject: string
        lastMessageAt: number
        messageIdHeader: string
        fromEmail: string
      }>(
        `SELECT m.thread_id AS threadId, t.subject AS subject, t.last_message_at AS lastMessageAt,
                m.message_id_header AS messageIdHeader, m.from_email AS fromEmail
           FROM messages m JOIN threads t ON t.id = m.thread_id
          WHERE m.account_id = ?`,
        [account.id]
      )
    })
    const buckets = new Map<string, NativeImapMessage[]>()
    for (const m of [...res.messages].sort((a, b) => a.sentAt - b.sentAt)) {
      const tid = assignThread({
        messageId: m.messageId,
        inReplyTo: m.inReplyTo,
        references: m.references,
        subject: m.subject || '',
        from: m.fromEmail,
        fallbackKey: `${account.id}|${m.folderPath}|${uidValidity}|${m.uid}`,
        sentAt: m.sentAt
      })
      const list = buckets.get(tid) ?? []
      list.push(m)
      buckets.set(tid, list)
    }
    for (const [threadId, msgs] of buckets.entries()) {
      msgs.sort((a, b) => a.sentAt - b.sentAt)
      const latest = msgs[msgs.length - 1]
      const latestExternal = [...msgs].reverse().find((m) => !m.isSelf) ?? latest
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
          id: `${account.id}|${m.folderPath}|${uidValidity}|${m.uid}`,
          threadId,
          accountId: account.id,
          remoteUid: m.uid,
          remoteId: String(m.uid),
          remoteFolder: m.folderPath,
          folderRole: 'archive',
          customFolderId: folder.remoteId,
          messageIdHeader: m.messageId ?? '',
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
        isRead: msgs.every((m) => m.isRead || m.isSelf),
        isStarred: msgs.some((m) => m.isStarred),
        isReplied: msgs.some((m) => m.isReplied || m.isSelf),
        hasAttachments: msgs.some((m) => (m.attachments?.length ?? 0) > 0),
        category: classifyCategory({
          from: { name: latestExternal.fromName, email: latestExternal.fromEmail },
          subject: latest.subject,
          hasListUnsubscribe: Boolean(latestExternal.listUnsubscribe),
          isAutoSubmitted: Boolean(latestExternal.autoSubmitted),
          isSent: latest.isSelf && msgs.length === 1
        }),
        folderRole: 'archive',
        customFolderId: folder.remoteId,
        signInCode: extractSignInCode(latest.subject, latest.bodyText || latest.snippet) ?? null,
        scamWarning: null,
        listUnsubscribe: latestExternal.listUnsubscribe ?? latest.listUnsubscribe ?? null,
        trackersBlocked: totalTrackersBlocked
      })
    }
    upsertSyncedThreadsAndMessages(threadRecords, messageRecords)
  }
  if (typeof markCustomFolderSynced === 'function') {
    markCustomFolderSynced(account.id, folder.remoteId)
  }
  return { syncedCount: messageRecords.length }
}
