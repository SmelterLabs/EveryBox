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
