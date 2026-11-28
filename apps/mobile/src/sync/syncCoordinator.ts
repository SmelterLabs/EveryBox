import {
  classifyCategory,
  cleanSnippet,
  extractSignInCode,
  stripTrackingPixels
} from '@everybox/shared'
import {
  applyImapMutation,
  sendImapMessage,
  syncImapAccount,
  type NativeImapConfig,
  type NativeImapMessage
} from '../../modules/everybox-mail-native/src'
import {
  getActiveMutationGuard,
  listAccounts,
  listPendingQueueForAccount,
  markQueueItemComplete,
  markQueueItemRetry,
  pruneExpiredMutationGuards,
  updateAccountSyncMeta,
  upsertSyncedThreadsAndMessages,
  type StoredAccount,
  type StoredMessageRecord,
  type StoredThreadRecord
} from '../db/mobileDatabase'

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

function normalizeSubjectForThread(subject: string): string {
  return subject
    .replace(/^(?:\s*(?:re|fwd?|fw)\s*:\s*)+/i, '')
    .trim()
    .toLowerCase()
}

function computeThreadKey(accountId: string, msg: NativeImapMessage): string {
  const norm = normalizeSubjectForThread(msg.subject || '(no subject)')
  const base = norm || msg.messageId
  return `${accountId}::${base}`
}

async function drainOfflineQueue(account: StoredAccount): Promise<void> {
  const pending = listPendingQueueForAccount(account.id)
  if (pending.length === 0) return

  const cfg = buildNativeConfig(account)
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
        await sendImapMessage(cfg, {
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
        markQueueItemComplete(item.id)
      } else {
        const payload = JSON.parse(item.payloadJson) as {
          targets: Array<{ uid: number; folderPath: string }>
        }
        const targetFolder =
          item.action === 'archive'
            ? specialFolders.archive ?? null
            : item.action === 'trash'
              ? specialFolders.trash ?? null
              : null

        for (const t of payload.targets || []) {
          if (!t.uid || !t.folderPath) continue
          await applyImapMutation(cfg, item.action, t.folderPath, t.uid, targetFolder)
        }
        markQueueItemComplete(item.id)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      markQueueItemRetry(item.id, item.attempts, msg)
    }
  }
}

export async function syncSingleAccount(account: StoredAccount): Promise<{ syncedCount: number }> {
  if (!account.isEnabled || !account.imapHost) {
    return { syncedCount: 0 }
  }

  updateAccountSyncMeta(account.id, { syncStatus: 'syncing', lastError: null })
  pruneExpiredMutationGuards()

  try {
    // Step A: Strict Drain-Before-Pull so local mutations settle before remote fetch
    await drainOfflineQueue(account)

    // Step B: Pull latest messages from native Angus Mail IMAP engine
    const cfg = buildNativeConfig(account)
    const res = await syncImapAccount(cfg, 40, 15)

    // Group messages into threads while enforcing persisted mutation_guards
    const threadBuckets = new Map<string, NativeImapMessage[]>()
    for (const m of res.messages) {
      const tid = computeThreadKey(account.id, m)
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

      // Apply persisted zombie-email mutation guard
      const guard = getActiveMutationGuard(`thread:${threadId}`)
      if (guard) {
        if (guard.folderRole === 'archive' || guard.folderRole === 'trash') {
          folderRole = guard.folderRole
        }
        if (guard.isRead !== null && guard.isRead !== undefined) {
          isRead = Boolean(guard.isRead)
        }
        if (guard.isStarred !== null && guard.isStarred !== undefined) {
          isStarred = Boolean(guard.isStarred)
        }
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
          id: `${account.id}|${m.folderPath}|${m.uid}`,
          threadId,
          accountId: account.id,
          remoteUid: m.uid,
          remoteFolder: m.folderPath,
          messageIdHeader: m.messageId,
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
      imapSyncStateJson: JSON.stringify(res.folderStates)
    })

    return { syncedCount: messageRecords.length }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    updateAccountSyncMeta(account.id, {
      syncStatus: 'error',
      lastError: msg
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
