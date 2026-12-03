import {
  classifyCategory,
  cleanSnippet,
  extractSignInCode,
  stripTrackingPixels
} from '@everybox/shared'
import {
  applyImapMutation,
  sendImapMessage,
  showMailNotification,
  syncImapAccount,
  type NativeImapConfig,
  type NativeImapMessage
} from '../../modules/everybox-mail-native/src'
import {
  getActiveMutationGuard,
  getMobileDb,
  listAccounts,
  listPendingQueueForAccount,
  markQueueItemComplete,
  markQueueItemRetry,
  openMobileDb,
  pruneExpiredMutationGuards,
  updateAccountSyncMeta,
  upsertCalendarEvents,
  upsertSyncedThreadsAndMessages,
  type StoredAccount,
  type StoredMessageRecord,
  type StoredThreadRecord
} from '../db/mobileDatabase'
import {
  applyCompanionMutation,
  sendCompanionMessage,
  syncCompanionAccount
} from './companionClient'
import {
  applyGmailMutation,
  sendGmailMessage,
  syncGmailAccount,
  type GmailNormalizedMessage
} from './gmailRest'
import {
  applyMicrosoftMutation,
  sendMicrosoftMessage,
  syncMicrosoftAccount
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

async function drainOfflineQueue(account: StoredAccount): Promise<void> {
  const pending = listPendingQueueForAccount(account.id)
  if (pending.length === 0) return

  const specialFolders = parseSpecialFolders(account.specialFoldersJson)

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
        }
        if (account.provider === 'gmail') {
          await sendGmailMessage(account.id, {
            fromEmail: account.email,
            to: payload.to,
            cc: payload.cc,
            bcc: payload.bcc,
            subject: payload.subject,
            bodyText: payload.bodyText,
            inReplyTo: payload.inReplyTo
          })
        } else if (account.provider === 'microsoft') {
          await sendMicrosoftMessage(account.id, {
            to: payload.to,
            cc: payload.cc,
            bcc: payload.bcc,
            subject: payload.subject,
            bodyText: payload.bodyText
          })
        } else if (account.provider === 'companion') {
          if (account.imapHost && account.username) {
            await sendCompanionMessage({
              mobileAccountId: account.id,
              baseUrl: account.imapHost,
              desktopAccountId: account.username,
              to: payload.to,
              cc: payload.cc,
              bcc: payload.bcc,
              subject: payload.subject,
              bodyText: payload.bodyText,
              inReplyTo: payload.inReplyTo
            })
          }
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
      } else {
        const payload = JSON.parse(item.payloadJson) as {
          targets: Array<{ uid?: number; remoteId?: string; folderPath?: string }>
        }
        for (const t of payload.targets || []) {
          if (account.provider === 'gmail') {
            if (t.remoteId) {
              await applyGmailMutation(account.id, item.action, t.remoteId)
            }
          } else if (account.provider === 'microsoft') {
            if (t.remoteId) {
              await applyMicrosoftMutation(account.id, item.action, t.remoteId)
            }
          } else if (account.provider === 'companion') {
            if (t.remoteId && account.imapHost) {
              await applyCompanionMutation({
                mobileAccountId: account.id,
                baseUrl: account.imapHost,
                desktopThreadId: t.remoteId,
                action: item.action
              })
            }
          } else if (t.uid && t.folderPath) {
            const targetFolder =
              item.action === 'archive'
                ? specialFolders.archive ?? null
                : item.action === 'trash'
                  ? specialFolders.trash ?? null
                  : null
            // Without a destination folder nothing is touched on the server, so mail is never deleted by accident
            if ((item.action === 'archive' || item.action === 'trash') && !targetFolder) {
              throw new Error(
                `This account has no ${item.action === 'archive' ? 'Archive' : 'Trash'} folder, so the message was left where it is.`
              )
            }
            const result = await applyImapMutation(
              buildNativeConfig(account),
              item.action,
              t.folderPath,
              t.uid,
              targetFolder
            )
            if (!result.ok) throw new Error(result.error || 'The mail server did not accept the change.')
          }
        }
        markQueueItemComplete(item.id)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      markQueueItemRetry(item.id, item.attempts, msg)
    }
  }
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

    let folderRole: StoredThreadRecord['folderRole'] = msgs.some((m) => m.folderRole === 'inbox')
      ? 'inbox'
      : latest.folderRole
    let isRead = msgs.every((m) => m.isRead || m.isSelf)
    let isStarred = msgs.some((m) => m.isStarred)
    const isReplied = msgs.some((m) => m.isReplied || m.isSelf)
    const hasAttachments = msgs.some((m) => m.attachments.length > 0)

    const guard = getActiveMutationGuard(`thread:${threadId}`)
    if (guard) {
      if (guard.folderRole === 'archive' || guard.folderRole === 'trash') {
        folderRole = guard.folderRole
      }
      if (guard.isRead !== null && guard.isRead !== undefined) isRead = Boolean(guard.isRead)
      if (guard.isStarred !== null && guard.isStarred !== undefined) isStarred = Boolean(guard.isStarred)
    }

    const category = classifyCategory({
      from: { name: latestExternal.fromName, email: latestExternal.fromEmail },
      subject: latest.subject,
      hasListUnsubscribe: Boolean(latestExternal.listUnsubscribe),
      isAutoSubmitted: false,
      isSent: latest.isSelf && msgs.length === 1
    })

    const signInCode = extractSignInCode(latest.subject, latest.bodyText || latest.snippet)
    let totalTrackersBlocked = 0

    for (const m of msgs) {
      const stripped = m.bodyHtml ? stripTrackingPixels(m.bodyHtml) : { html: '', trackersBlocked: 0 }
      totalTrackersBlocked += stripped.trackersBlocked
      messageRecords.push({
        id: `${account.id}|${m.remoteId}`,
        threadId,
        accountId: account.id,
        remoteUid: 0,
        remoteId: m.remoteId,
        remoteFolder: m.folderRole,
        messageIdHeader: m.messageIdHeader,
        fromName: m.fromName,
        fromEmail: m.fromEmail,
        toLabel: m.toLabel,
        subject: m.subject,
        snippet: cleanSnippet(m.snippet || m.bodyText.slice(0, 160)),
        bodyText: m.bodyText,
        bodyHtml: stripped.html,
        attachmentsJson: JSON.stringify(m.attachments),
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
      signInCode: signInCode ?? null,
      trackersBlocked: totalTrackersBlocked
    })
  }

  return { threads: threadRecords, messages: messageRecords }
}

// The sync each account is running or waiting for, if any, and when it was asked for
const syncing = new Map<string, { settled: Promise<unknown>; askedAt: number }>()
// A request with no time limit can wait for ever on a dead connection. A sync older than this is given up
// on, so it cannot block the account's later syncs. (Judged by the clock: timers stop in the background.)
const SYNC_GIVE_UP_MS = 2 * 60_000

function busySync(accountId: string): Promise<unknown> | undefined {
  const current = syncing.get(accountId)
  return current && Date.now() - current.askedAt < SYNC_GIVE_UP_MS ? current.settled : undefined
}

/**
 * Syncs one account. An account runs one sync at a time and is read again when its turn comes: the screen,
 * the open-app timer, a server announcement and the background check can all ask at once.
 */
export function syncSingleAccount(
  asked: StoredAccount,
  /** IMAP: fetch only the newest Inbox mail (the server has just announced a message) */
  newestInboxOnly = false
): Promise<{ syncedCount: number }> {
  const run = (busySync(asked.id) ?? Promise.resolve()).then(() => {
    const account = listAccounts().find((a) => a.id === asked.id)
    return account ? syncAccountNow(account, newestInboxOnly) : { syncedCount: 0 }
  })
  const settled = run.catch(() => {}).then(() => {
    if (syncing.get(asked.id)?.settled === settled) syncing.delete(asked.id)
  })
  syncing.set(asked.id, { settled, askedAt: Date.now() })
  return run
}

/**
 * The quiet mail check behind the open-app timer, a server announcement and the background schedule:
 * no toast, new mail is stored and announced. Returns how many messages came in.
 */
export async function checkMail(opts: { accountId?: string; polledOnly?: boolean }): Promise<number> {
  await openMobileDb()
  const accounts = listAccounts().filter(
    (account) =>
      account.isEnabled &&
      (!opts.accountId || account.id === opts.accountId) &&
      // IMAP servers announce their own mail (InboxWatcher), so the timer skips them
      !(opts.polledOnly && account.provider === 'imap') &&
      // A timer round does not queue up behind a sync that is still running; a named account always runs,
      // because its server has just announced mail the running sync may have missed
      (opts.accountId || !busySync(account.id))
  )
  // Side by side, so one slow or unreachable server does not hold up the others.
  // A failure is already on the account row; the other accounts are still checked.
  // A named account is one whose server has just announced mail
  const counts = await Promise.all(
    accounts.map((account) =>
      syncSingleAccount(account, Boolean(opts.accountId)).then((r) => r.syncedCount, () => 0)
    )
  )
  return counts.reduce((sum, n) => sum + n, 0)
}

async function syncAccountNow(account: StoredAccount, newestInboxOnly: boolean): Promise<{ syncedCount: number }> {
  if (!account.isEnabled) return { syncedCount: 0 }

  if (account.syncBackoffUntil && account.syncBackoffUntil > Date.now()) {
    return { syncedCount: 0 }
  }

  const previousThreadIds = listKnownThreadDates(account.id)
  updateAccountSyncMeta(account.id, { syncStatus: 'syncing', lastError: null })
  pruneExpiredMutationGuards()

  try {
    // Step A: Strict Drain-Before-Pull
    await drainOfflineQueue(account)

    if (account.provider === 'gmail') {
      const res = await syncGmailAccount({
        accountId: account.id,
        accountEmail: account.email,
        historyId: account.gmailHistoryId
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
      if (res.inboxThreadIds !== null) {
        const remoteInboxSet = new Set(res.inboxThreadIds.map((tid) => `${account.id}::${tid}`))
        const localInboxRows = db.getAllSync<{ id: string; last_message_at: number }>(
          "SELECT id, last_message_at FROM threads WHERE account_id = ? AND folder_role = 'inbox';",
          [account.id]
        )
        let oldestRemoteInboxAt: number | null = null
        if (res.inboxTruncated) {
          for (const row of localInboxRows) {
            if (remoteInboxSet.has(row.id)) {
              if (oldestRemoteInboxAt === null || row.last_message_at < oldestRemoteInboxAt) {
                oldestRemoteInboxAt = row.last_message_at
              }
            }
          }
        }
        const staleIds: string[] = []
        for (const row of localInboxRows) {
          if (remoteInboxSet.has(row.id)) continue
          if (getActiveMutationGuard(`thread:${row.id}`)) continue
          if (!res.inboxTruncated || oldestRemoteInboxAt === null || row.last_message_at >= oldestRemoteInboxAt) {
            staleIds.push(row.id)
          }
        }
        if (staleIds.length > 0) {
          db.withTransactionSync(() => {
            for (const tid of staleIds) {
              db.runSync("UPDATE threads SET folder_role = 'archive' WHERE id = ? AND folder_role = 'inbox';", [tid])
            }
          })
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
      return { syncedCount: messages.length }
    }

    if (account.provider === 'microsoft') {
      let existingDelta: string | null = null
      if (account.graphDeltaLinksJson) {
        try {
          existingDelta = (JSON.parse(account.graphDeltaLinksJson) as { inbox?: string }).inbox ?? null
        } catch {}
      }
      const res = await syncMicrosoftAccount({
        accountId: account.id,
        accountEmail: account.email,
        deltaLink: existingDelta
      })
      const { threads, messages } = buildRecordsFromNormalized(account, res.messages)
      if (threads.length > 0 || messages.length > 0) {
        upsertSyncedThreadsAndMessages(threads, messages)
      }
      updateAccountSyncMeta(account.id, {
        syncStatus: 'idle',
        lastSyncAt: Date.now(),
        lastError: null,
        graphDeltaLinksJson: res.deltaLink ? JSON.stringify({ inbox: res.deltaLink }) : null,
        syncBackoffUntil: null
      })
      await notifyNewUnreadThreads(account, previousThreadIds, threads)
      return { syncedCount: messages.length }
    }

    if (account.provider === 'companion') {
      if (!account.imapHost || !account.username) return { syncedCount: 0 }
      const res = await syncCompanionAccount({
        mobileAccountId: account.id,
        accountEmail: account.email,
        baseUrl: account.imapHost,
        desktopAccountId: account.username
      })
      const { threads, messages } = buildRecordsFromNormalized(account, res.messages)
      if (threads.length > 0 || messages.length > 0) {
        upsertSyncedThreadsAndMessages(threads, messages)
      }
      if (res.calendarEvents.length > 0) {
        upsertCalendarEvents(res.calendarEvents)
      }
      updateAccountSyncMeta(account.id, {
        syncStatus: 'idle',
        lastSyncAt: Date.now(),
        lastError: null,
        syncBackoffUntil: null
      })
      await notifyNewUnreadThreads(account, previousThreadIds, threads)
      return { syncedCount: messages.length }
    }

    // Default: IMAP via native Angus Mail engine
    if (!account.imapHost) return { syncedCount: 0 }
    // The engine downloads every message it is asked for in full, about half a second each, so a server
    // announcement fetches just the newest few of the Inbox and leaves the wider pass to the regular sync
    const res = newestInboxOnly
      ? await syncImapAccount(buildNativeConfig(account), 8, 0)
      : await syncImapAccount(buildNativeConfig(account), 40, 15)

    // A message is named by its folder's UIDVALIDITY as well as its UID. Rows of a folder that are
    // not under its current UIDVALIDITY name messages the server has since renumbered, so they are
    // dropped (with any thread left empty) before this sync stores the folder again; when the
    // UIDVALIDITY changed, queued actions aimed at the folder's old UIDs are dropped too.
    const previousStates = JSON.parse(account.imapSyncStateJson || '{}') as typeof res.folderStates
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

    const threadRecords: StoredThreadRecord[] = []
    const messageRecords: StoredMessageRecord[] = []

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
        if (guard.folderRole === 'archive' || guard.folderRole === 'trash') {
          folderRole = guard.folderRole
        }
        if (guard.isRead !== null && guard.isRead !== undefined) isRead = Boolean(guard.isRead)
        if (guard.isStarred !== null && guard.isStarred !== undefined) isStarred = Boolean(guard.isStarred)
      }

      const category = classifyCategory({
        from: { name: latestExternal.fromName, email: latestExternal.fromEmail },
        subject: latest.subject,
        hasListUnsubscribe: Boolean(latestExternal.listUnsubscribe),
        isAutoSubmitted: false,
        isSent: latest.isSelf && msgs.length === 1
      })

      const signInCode = extractSignInCode(latest.subject, latest.bodyText || latest.snippet)
      let totalTrackersBlocked = 0

      for (const m of msgs) {
        const stripped = m.bodyHtml ? stripTrackingPixels(m.bodyHtml) : { html: '', trackersBlocked: 0 }
        totalTrackersBlocked += stripped.trackersBlocked
        const toLabel =
          m.to && m.to.length > 0
            ? `to ${m.to.map((addr) => addr.name || addr.email).join(', ')}`
            : 'to you'

        messageRecords.push({
          id: `${account.id}|${m.folderPath}|${uidValidityOf(m.folderPath)}|${m.uid}`,
          threadId,
          accountId: account.id,
          remoteUid: m.uid,
          remoteId: String(m.uid),
          remoteFolder: m.folderPath,
          messageIdHeader: m.messageId ?? '',
          fromName: m.fromName || m.fromEmail || 'Unknown',
          fromEmail: m.fromEmail || '',
          toLabel,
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
        trackersBlocked: totalTrackersBlocked
      })
    }

    upsertSyncedThreadsAndMessages(threadRecords, messageRecords)
    updateAccountSyncMeta(account.id, {
      syncStatus: 'idle',
      lastSyncAt: Date.now(),
      lastError: null,
      specialFoldersJson: JSON.stringify(res.specialFolders),
      imapSyncStateJson: JSON.stringify({ ...previousStates, ...res.folderStates }),
      syncBackoffUntil: null
    })
    await notifyNewUnreadThreads(account, previousThreadIds, threadRecords)

    return { syncedCount: messageRecords.length }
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

export async function syncAllAccounts(): Promise<{
  accountCount: number
  syncedMessages: number
  errors: string[]
}> {
  const accounts = listAccounts().filter((a) => a.isEnabled)
  let syncedMessages = 0
  const errors: string[] = []

  for (const acc of accounts) {
    try {
      const r = await syncSingleAccount(acc)
      syncedMessages += r.syncedCount
    } catch (err) {
      errors.push(`${acc.name}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return {
    accountCount: accounts.length,
    syncedMessages,
    errors
  }
}
