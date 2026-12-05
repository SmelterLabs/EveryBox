import { describe, expect, it } from 'vitest'
import { pruneCheckedThreads, resolveRowActionTargets } from '../src/renderer/src/utils/threadSelection'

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
