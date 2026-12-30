import type { ThreadDetail, ThreadStateFingerprint } from '../shared/types'

const MAX_TRACKED_CONTENT_REVISIONS = 2000

/**
 * Tracks per-thread content revisions for updates that mutate message HTML without
 * altering lightweight metadata columns (for example, background inline `cid:` image
 * resolution after `mail:get-thread`).
 */
export class ThreadContentRevisionTracker {
  private revisions = new Map<string, number>()

  constructor(private readonly maxEntries = MAX_TRACKED_CONTENT_REVISIONS) {}

  bump(threadId: string): number {
    if (!threadId) return 0
    const next = (this.revisions.get(threadId) ?? 0) + 1
    // Refresh insertion order for bounded LRU eviction
    this.revisions.delete(threadId)
    this.revisions.set(threadId, next)
    if (this.revisions.size > this.maxEntries) {
      const oldestKey = this.revisions.keys().next().value
      if (oldestKey !== undefined) {
        this.revisions.delete(oldestKey)
      }
    }
    return next
  }

  get(threadId: string): number {
    return this.revisions.get(threadId) ?? 0
  }

  clear(): void {
    this.revisions.clear()
  }
}

/**
 * Build a compact, deterministic metadata fingerprint from `db.getThreadMetadata(...)`
 * plus the thread's inline-content revision counter so pop-out windows can verify
 * whether their conversation changed without reading message bodies or reloading
 * unrelated store slices.
 */
export function buildThreadStateFingerprint(
  meta: ThreadDetail | null,
  contentRevision = 0
): ThreadStateFingerprint | null {
  if (!meta) return null

  const labelsDigest = Array.isArray(meta.labels) ? [...meta.labels].sort().join(',') : ''
  const messagesDigest = meta.messages
    .map((m) =>
      [
        m.id,
        m.date,
        m.isRead ? '1' : '0',
        m.isStarred ? '1' : '0',
        m.isDraft ? '1' : '0',
        m.folderRole,
        m.folderName ?? '',
        m.hasAttachments ? '1' : '0',
        m.attachments?.length ?? 0
      ].join(':')
    )
    .join('|')

  const fingerprint = [
    meta.id,
    meta.subject ?? '',
    meta.folderRole,
    meta.folderName ?? '',
    meta.isRead ? '1' : '0',
    meta.isStarred ? '1' : '0',
    meta.snoozedUntil ?? '',
    meta.lastMessageAt,
    meta.messageCount,
    labelsDigest,
    meta.scamWarning ?? '',
    meta.trackersBlocked ?? 0,
    contentRevision,
    messagesDigest
  ].join('\x1f')

  return {
    threadId: meta.id,
    fingerprint,
    contentRevision,
    isRead: meta.isRead,
    isStarred: meta.isStarred,
    folderRole: meta.folderRole,
    folderName: meta.folderName,
    messageCount: meta.messageCount,
    lastMessageAt: meta.lastMessageAt
  }
}
