import { describe, expect, it } from 'vitest'
import {
  pickNextTabletReaderThreadId,
  resolveTabletReaderThreadId
} from '../apps/mobile/src/data/readerSelection'

describe('pickNextTabletReaderThreadId', () => {
  it('advances to the next top email when the top email is deleted', () => {
    expect(pickNextTabletReaderThreadId(['t1', 't2', 't3'], ['t1'])).toBe('t2')
  })

  it('advances across consecutive deletes down to empty', () => {
    const afterFirst = pickNextTabletReaderThreadId(['t1', 't2', 't3'], ['t1'])
    expect(afterFirst).toBe('t2')
    const afterSecond = pickNextTabletReaderThreadId(['t2', 't3'], ['t2'])
    expect(afterSecond).toBe('t3')
    const afterThird = pickNextTabletReaderThreadId(['t3'], ['t3'])
    expect(afterThird).toBeNull()
  })

  it('picks the next neighbor when deleting a middle email and falls back to previous at the end', () => {
    expect(pickNextTabletReaderThreadId(['t1', 't2', 't3'], ['t2'])).toBe('t3')
    expect(pickNextTabletReaderThreadId(['t1', 't2', 't3'], ['t3'])).toBe('t2')
  })

  it('handles bulk removal of multiple emails', () => {
    expect(pickNextTabletReaderThreadId(['t1', 't2', 't3', 't4'], ['t1', 't2'])).toBe('t3')
    expect(pickNextTabletReaderThreadId(['t1', 't2'], ['t1', 't2'])).toBeNull()
  })

  it('falls back to the top remaining email when the removed thread is no longer in the visible list', () => {
    expect(pickNextTabletReaderThreadId(['t2', 't3'], ['t1'])).toBe('t2')
  })
})

describe('resolveTabletReaderThreadId', () => {
  const base = {
    hasReaderPane: true,
    currentThreadId: null as string | null,
    visibleThreadIds: ['t1', 't2', 't3'],
    inScopeThreadIds: ['t1', 't2', 't3'],
    allThreadIds: ['t1', 't2', 't3'],
    prevVisibleThreadIds: [] as string[],
    dismissed: false,
    scopeChanged: false,
    allowOutOfScopeCurrent: false
  }

  it('defaults to the top email on tablet launch and returns null on phone layouts', () => {
    expect(resolveTabletReaderThreadId(base)).toBe('t1')
    expect(resolveTabletReaderThreadId({ ...base, hasReaderPane: false })).toBeNull()
  })

  it('moves to the next top email when the open top email leaves the list', () => {
    expect(
      resolveTabletReaderThreadId({
        ...base,
        currentThreadId: 't1',
        prevVisibleThreadIds: ['t1', 't2', 't3'],
        visibleThreadIds: ['t2', 't3'],
        inScopeThreadIds: ['t2', 't3'],
        allThreadIds: ['t2', 't3']
      })
    ).toBe('t2')
  })

  it('keeps the currently displayed email when background sync prepends a newer email', () => {
    expect(
      resolveTabletReaderThreadId({
        ...base,
        currentThreadId: 't2',
        prevVisibleThreadIds: ['t1', 't2', 't3'],
        visibleThreadIds: ['t0', 't1', 't2', 't3'],
        inScopeThreadIds: ['t0', 't1', 't2', 't3'],
        allThreadIds: ['t0', 't1', 't2', 't3']
      })
    ).toBe('t2')
  })

  it('selects the top email of the new view when switching folder, account, or filter', () => {
    expect(
      resolveTabletReaderThreadId({
        ...base,
        currentThreadId: 't2',
        dismissed: true,
        scopeChanged: true,
        visibleThreadIds: ['a1', 'a2'],
        inScopeThreadIds: ['a1', 'a2'],
        allThreadIds: ['a1', 'a2', 't2']
      })
    ).toBe('a1')
  })

  it('keeps an explicitly opened unread thread visible in unread-only mode until it leaves the folder', () => {
    expect(
      resolveTabletReaderThreadId({
        ...base,
        currentThreadId: 't1',
        prevVisibleThreadIds: ['t1', 't2'],
        visibleThreadIds: ['t2'],
        inScopeThreadIds: ['t1', 't2'],
        allThreadIds: ['t1', 't2']
      })
    ).toBe('t1')
  })

  it('keeps a thread explicitly opened from outside the active scope (e.g. Snoozed sheet) while it exists', () => {
    expect(
      resolveTabletReaderThreadId({
        ...base,
        currentThreadId: 'snoozed-1',
        allowOutOfScopeCurrent: true,
        visibleThreadIds: ['t1', 't2'],
        inScopeThreadIds: ['t1', 't2'],
        allThreadIds: ['t1', 't2', 'snoozed-1']
      })
    ).toBe('snoozed-1')
  })

  it('stays dismissed after explicit close until scope changes or another email is opened', () => {
    expect(
      resolveTabletReaderThreadId({
        ...base,
        currentThreadId: null,
        dismissed: true,
        scopeChanged: false
      })
    ).toBeNull()
  })
})
