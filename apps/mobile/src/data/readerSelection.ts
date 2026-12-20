export interface TabletReaderSelectionInput {
  hasReaderPane: boolean
  currentThreadId: string | null
  /** Ordered thread IDs currently displayed in the list. */
  visibleThreadIds: string[]
  /**
   * Thread IDs still belonging to the active folder/account/category scope
   * (excluding the unread-only filter so an explicitly opened unread thread stays open
   * after being marked read).
   */
  inScopeThreadIds: string[]
  /** All thread IDs currently loaded in the store (used when a thread was explicitly opened out of scope). */
  allThreadIds: string[]
  /** Previous ordered visible thread IDs before the latest render/update. */
  prevVisibleThreadIds: string[]
  /** True when the user explicitly dismissed the reader pane (Close button or Mark Unread). */
  dismissed: boolean
  /** True when the active folder, account, workspace, category, or unread filter just changed. */
  scopeChanged: boolean
  /** True when the current thread was explicitly opened from outside the active list scope (e.g. Snoozed sheet). */
  allowOutOfScopeCurrent: boolean
}

/**
 * Picks the next thread to display in the tablet reader pane after one or more
 * threads are removed from the current list (e.g. deleted, archived, moved, or snoozed).
 * Deleting the top email advances to the new top email; deleting a middle/bottom email
 * advances to the next neighbor at that position.
 */
export function pickNextTabletReaderThreadId(
  orderedIds: readonly string[],
  removedIds: Iterable<string>
): string | null {
  const removed = new Set(removedIds)
  if (removed.size === 0) return orderedIds[0] ?? null

  let firstRemovedIdx = -1
  for (let i = 0; i < orderedIds.length; i++) {
    if (removed.has(orderedIds[i])) {
      firstRemovedIdx = i
      break
    }
  }

  const remaining = orderedIds.filter((id) => !removed.has(id))
  if (remaining.length === 0) return null
  if (firstRemovedIdx === -1) return remaining[0]
  return remaining[Math.min(firstRemovedIdx, remaining.length - 1)] ?? null
}

/**
 * Resolves which thread should be shown in the tablet side-by-side reader pane.
 * - Defaults to the top visible email on launch and whenever the view scope changes.
 * - Keeps the user's open email steady during background syncs that prepend newer mail.
 * - Advances immediately to the next email when the open email leaves the list.
 * - Respects explicit dismissal until the user picks a thread or changes views.
 */
export function resolveTabletReaderThreadId(input: TabletReaderSelectionInput): string | null {
  const {
    hasReaderPane,
    currentThreadId,
    visibleThreadIds,
    inScopeThreadIds,
    allThreadIds,
    prevVisibleThreadIds,
    dismissed,
    scopeChanged,
    allowOutOfScopeCurrent
  } = input

  if (!hasReaderPane) return null
  if (dismissed && !scopeChanged) return null

  const topVisible = visibleThreadIds[0] ?? null
  if (scopeChanged) {
    return topVisible
  }

  if (currentThreadId !== null) {
    if (visibleThreadIds.includes(currentThreadId) || inScopeThreadIds.includes(currentThreadId)) {
      return currentThreadId
    }
    if (allowOutOfScopeCurrent && allThreadIds.includes(currentThreadId)) {
      return currentThreadId
    }

    const prevIdx = prevVisibleThreadIds.indexOf(currentThreadId)
    if (prevIdx !== -1) {
      const visibleSet = new Set(visibleThreadIds)
      for (let i = prevIdx + 1; i < prevVisibleThreadIds.length; i++) {
        if (visibleSet.has(prevVisibleThreadIds[i])) {
          return prevVisibleThreadIds[i]
        }
      }
      for (let i = prevIdx - 1; i >= 0; i--) {
        if (visibleSet.has(prevVisibleThreadIds[i])) {
          return prevVisibleThreadIds[i]
        }
      }
    }
    return topVisible
  }

  return topVisible
}
