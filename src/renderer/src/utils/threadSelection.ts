export interface RowActionTarget {
  targetIds: string[]
  isBulk: boolean
}

/**
 * Resolves which thread IDs a row-level action (hover button, context menu, drag)
 * should apply to. When multiple threads are checked and the hovered/clicked row
 * is part of that selection, the action applies to all checked threads; otherwise
 * it applies only to the single row.
 */
export function resolveRowActionTargets(
  rowThreadId: string,
  checkedThreadIds: readonly string[]
): RowActionTarget {
  if (checkedThreadIds.length > 1 && checkedThreadIds.includes(rowThreadId)) {
    return {
      targetIds: [...checkedThreadIds],
      isBulk: true
    }
  }
  return {
    targetIds: [rowThreadId],
    isBulk: false
  }
}

/**
 * Removes acted-on thread IDs from the current multi-selection without discarding
 * unrelated checked threads.
 */
export function pruneCheckedThreads(
  checkedThreadIds: readonly string[],
  lastCheckedThreadId: string | null,
  removedIds: ReadonlySet<string>
): { checkedThreadIds: string[]; lastCheckedThreadId: string | null } {
  const nextChecked = checkedThreadIds.filter((id) => !removedIds.has(id))
  const nextLast =
    nextChecked.length === 0 || (lastCheckedThreadId && removedIds.has(lastCheckedThreadId))
      ? null
      : lastCheckedThreadId
  return {
    checkedThreadIds: nextChecked,
    lastCheckedThreadId: nextLast
  }
}

export interface MultiSelectState {
  checkedThreadIds: string[]
  lastCheckedThreadId: string | null
}

/**
 * Computes the next multi-selection state for a Ctrl/Cmd+Click on a thread row.
 * If no rows are checked yet and another visible row is currently selected,
 * both the previously selected row and the clicked row become checked.
 */
export function computeCtrlToggleSelection(
  targetId: string,
  checkedThreadIds: readonly string[],
  selectedThreadId: string | null,
  orderedIds?: readonly string[]
): MultiSelectState {
  if (checkedThreadIds.length === 0) {
    const includeSelected =
      Boolean(selectedThreadId) &&
      selectedThreadId !== targetId &&
      (!orderedIds || orderedIds.includes(selectedThreadId as string))
    return {
      checkedThreadIds: includeSelected ? [selectedThreadId as string, targetId] : [targetId],
      lastCheckedThreadId: targetId
    }
  }

  if (checkedThreadIds.includes(targetId)) {
    const next = checkedThreadIds.filter((id) => id !== targetId)
    return {
      checkedThreadIds: next,
      lastCheckedThreadId: next.length > 0 ? next[next.length - 1] : null
    }
  }

  return {
    checkedThreadIds: [...checkedThreadIds, targetId],
    lastCheckedThreadId: targetId
  }
}

/**
 * Computes the next multi-selection state for a Shift+Click (or Shift+Arrow) range.
 * Anchors on lastCheckedThreadId, falling back to the latest checked thread and
 * then the currently selected thread.
 */
export function computeRangeSelection(
  targetId: string,
  orderedIds: readonly string[],
  checkedThreadIds: readonly string[],
  lastCheckedThreadId: string | null,
  selectedThreadId: string | null
): MultiSelectState {
  const targetIdx = orderedIds.indexOf(targetId)
  if (targetIdx === -1) {
    const exists = checkedThreadIds.includes(targetId)
    const next = exists
      ? checkedThreadIds.filter((id) => id !== targetId)
      : [...checkedThreadIds, targetId]
    return {
      checkedThreadIds: next,
      lastCheckedThreadId: next.length > 0 ? targetId : null
    }
  }

  const anchorId =
    lastCheckedThreadId && orderedIds.includes(lastCheckedThreadId)
      ? lastCheckedThreadId
      : checkedThreadIds.length > 0 && orderedIds.includes(checkedThreadIds[checkedThreadIds.length - 1])
        ? checkedThreadIds[checkedThreadIds.length - 1]
        : selectedThreadId && orderedIds.includes(selectedThreadId)
          ? selectedThreadId
          : null

  if (!anchorId) {
    const next = checkedThreadIds.includes(targetId) ? [...checkedThreadIds] : [...checkedThreadIds, targetId]
    return { checkedThreadIds: next, lastCheckedThreadId: targetId }
  }

  const anchorIdx = orderedIds.indexOf(anchorId)
  const [start, end] = anchorIdx <= targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx]
  const rangeIds = orderedIds.slice(start, end + 1)
  const merged = Array.from(new Set([...checkedThreadIds, ...rangeIds]))
  return { checkedThreadIds: merged, lastCheckedThreadId: targetId }
}

/**
 * Returns thread IDs in current display order, pruning any stale visibleThreadIds
 * (e.g. already removed during rapid deletes or left over from a previous folder)
 * and falling back to the store's thread order when no valid visible IDs remain.
 */
export function resolveOrderedThreadIds(
  threads: readonly { id: string }[],
  visibleThreadIds: readonly string[]
): string[] {
  if (threads.length === 0) return []
  if (visibleThreadIds.length > 0) {
    const present = new Set(threads.map((t) => t.id))
    const valid = visibleThreadIds.filter((id) => present.has(id))
    if (valid.length > 0) return valid
  }
  return threads.map((t) => t.id)
}

/**
 * Determines which thread should be displayed after one or more threads leave the list.
 * Returns `undefined` when the current selection should remain unchanged.
 */
export function resolveNextThreadAfterRemoval(
  orderedIds: readonly string[],
  selectedThreadId: string | null,
  removedIds: ReadonlySet<string>,
  autoSelectTop: boolean
): string | null | undefined {
  const remaining = orderedIds.filter((id) => !removedIds.has(id))
  if (selectedThreadId && removedIds.has(selectedThreadId)) {
    const currentIdx = orderedIds.indexOf(selectedThreadId)
    if (currentIdx === -1) return remaining[0] ?? null
    return remaining[currentIdx] ?? remaining[currentIdx - 1] ?? null
  }
  if (!selectedThreadId && autoSelectTop) {
    return remaining[0] ?? null
  }
  return undefined
}
