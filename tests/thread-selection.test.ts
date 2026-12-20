import { describe, expect, it } from 'vitest'
import {
  computeCtrlToggleSelection,
  computeRangeSelection,
  pruneCheckedThreads,
  resolveNextThreadAfterRemoval,
  resolveOrderedThreadIds,
  resolveRowActionTargets
} from '../src/renderer/src/utils/threadSelection'

describe('resolveRowActionTargets', () => {
  it('targets all checked threads when hovering a checked row during multi-selection', () => {
    const result = resolveRowActionTargets('thread-2', ['thread-1', 'thread-2', 'thread-3'])
    expect(result).toEqual({
      targetIds: ['thread-1', 'thread-2', 'thread-3'],
      isBulk: true
    })
  })

  it('targets only the hovered row when it is not part of the multi-selection', () => {
    const result = resolveRowActionTargets('thread-9', ['thread-1', 'thread-2', 'thread-3'])
    expect(result).toEqual({
      targetIds: ['thread-9'],
      isBulk: false
    })
  })

  it('targets only the hovered row when zero or one thread is checked', () => {
    expect(resolveRowActionTargets('thread-1', [])).toEqual({
      targetIds: ['thread-1'],
      isBulk: false
    })
    expect(resolveRowActionTargets('thread-1', ['thread-1'])).toEqual({
      targetIds: ['thread-1'],
      isBulk: false
    })
  })

  it('returns a fresh array copy so callers cannot mutate selection state', () => {
    const checked = ['thread-1', 'thread-2']
    const result = resolveRowActionTargets('thread-1', checked)
    result.targetIds.push('thread-3')
    expect(checked).toEqual(['thread-1', 'thread-2'])
  })
})

describe('pruneCheckedThreads', () => {
  it('clears selection when all checked threads are removed', () => {
    const result = pruneCheckedThreads(
      ['thread-1', 'thread-2'],
      'thread-2',
      new Set(['thread-1', 'thread-2'])
    )
    expect(result).toEqual({
      checkedThreadIds: [],
      lastCheckedThreadId: null
    })
  })

  it('preserves unrelated checked threads when an unchecked row is removed', () => {
    const result = pruneCheckedThreads(
      ['thread-1', 'thread-2'],
      'thread-2',
      new Set(['thread-9'])
    )
    expect(result).toEqual({
      checkedThreadIds: ['thread-1', 'thread-2'],
      lastCheckedThreadId: 'thread-2'
    })
  })

  it('clears lastCheckedThreadId if that anchor thread was removed', () => {
    const result = pruneCheckedThreads(
      ['thread-1', 'thread-2'],
      'thread-2',
      new Set(['thread-2'])
    )
    expect(result).toEqual({
      checkedThreadIds: ['thread-1'],
      lastCheckedThreadId: null
    })
  })
})

describe('computeCtrlToggleSelection', () => {
  const ordered = ['t1', 't2', 't3', 't4', 't5']

  it('includes the currently selected row when Ctrl+Clicking a second row from single-selection', () => {
    expect(computeCtrlToggleSelection('t3', [], 't1', ordered)).toEqual({
      checkedThreadIds: ['t1', 't3'],
      lastCheckedThreadId: 't3'
    })
  })

  it('checks only the clicked row when Ctrl+Clicking the already-selected row', () => {
    expect(computeCtrlToggleSelection('t1', [], 't1', ordered)).toEqual({
      checkedThreadIds: ['t1'],
      lastCheckedThreadId: 't1'
    })
  })

  it('does not include a selected row that is not in the visible list', () => {
    expect(computeCtrlToggleSelection('t2', [], 't99', ordered)).toEqual({
      checkedThreadIds: ['t2'],
      lastCheckedThreadId: 't2'
    })
  })

  it('toggles rows on and off when multi-selection is already active', () => {
    const added = computeCtrlToggleSelection('t4', ['t1', 't3'], 't1', ordered)
    expect(added).toEqual({
      checkedThreadIds: ['t1', 't3', 't4'],
      lastCheckedThreadId: 't4'
    })

    const removed = computeCtrlToggleSelection('t3', added.checkedThreadIds, 't1', ordered)
    expect(removed).toEqual({
      checkedThreadIds: ['t1', 't4'],
      lastCheckedThreadId: 't4'
    })
  })
})

describe('computeRangeSelection', () => {
  const ordered = ['t1', 't2', 't3', 't4', 't5']

  it('anchors on selectedThreadId when Shift+Clicking before any row is checked', () => {
    expect(computeRangeSelection('t4', ordered, [], null, 't2')).toEqual({
      checkedThreadIds: ['t2', 't3', 't4'],
      lastCheckedThreadId: 't4'
    })
  })

  it('supports upward ranges from selectedThreadId', () => {
    expect(computeRangeSelection('t1', ordered, [], null, 't4')).toEqual({
      checkedThreadIds: ['t1', 't2', 't3', 't4'],
      lastCheckedThreadId: 't1'
    })
  })

  it('anchors on lastCheckedThreadId and preserves prior disjoint selections', () => {
    expect(computeRangeSelection('t5', ordered, ['t1', 't3'], 't3', 't1')).toEqual({
      checkedThreadIds: ['t1', 't3', 't4', 't5'],
      lastCheckedThreadId: 't5'
    })
  })

  it('selects just the target row when there is no valid anchor', () => {
    expect(computeRangeSelection('t3', ordered, [], null, null)).toEqual({
      checkedThreadIds: ['t3'],
      lastCheckedThreadId: 't3'
    })
  })
})

describe('resolveOrderedThreadIds', () => {
  it('preserves display order while pruning stale visible IDs', () => {
    const threads = [{ id: 't2' }, { id: 't3' }]
    expect(resolveOrderedThreadIds(threads, ['t1', 't3', 't2'])).toEqual(['t3', 't2'])
  })

  it('falls back to store thread order when visibleThreadIds are all stale or empty', () => {
    const threads = [{ id: 's1' }, { id: 's2' }]
    expect(resolveOrderedThreadIds(threads, ['old-1', 'old-2'])).toEqual(['s1', 's2'])
    expect(resolveOrderedThreadIds(threads, [])).toEqual(['s1', 's2'])
    expect(resolveOrderedThreadIds([], ['t1'])).toEqual([])
  })
})

describe('resolveNextThreadAfterRemoval', () => {
  it('moves to the next top email when the selected top email is deleted', () => {
    expect(resolveNextThreadAfterRemoval(['t1', 't2', 't3'], 't1', new Set(['t1']), true)).toBe('t2')
  })

  it('moves to the previous email when the selected last email is deleted', () => {
    expect(resolveNextThreadAfterRemoval(['t1', 't2'], 't2', new Set(['t2']), true)).toBe('t1')
  })

  it('returns null when deleting the last remaining email', () => {
    expect(resolveNextThreadAfterRemoval(['t1'], 't1', new Set(['t1']), true)).toBeNull()
  })

  it('keeps an unrelated open email unchanged when another row is deleted', () => {
    expect(resolveNextThreadAfterRemoval(['t1', 't2', 't3'], 't3', new Set(['t1']), true)).toBeUndefined()
  })

  it('picks the next top email if nothing was selected and autoSelectTop is enabled', () => {
    expect(resolveNextThreadAfterRemoval(['t1', 't2'], null, new Set(['t1']), true)).toBe('t2')
    expect(resolveNextThreadAfterRemoval(['t1', 't2'], null, new Set(['t1']), false)).toBeUndefined()
  })
})
