import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveThreadIdAtPoint } from '../src/renderer/src/hooks/useInstantRowHover'

describe('resolveThreadIdAtPoint', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('returns null when document is unavailable', () => {
    vi.stubGlobal('document', undefined)
    expect(resolveThreadIdAtPoint(100, 200)).toBeNull()
  })

  it('resolves the closest ancestor data-thread-id for the element under the pointer', () => {
    const rowEl = {
      getAttribute: (name: string) => (name === 'data-thread-id' ? 'thread-42' : null)
    }
    const childEl = {
      closest: (selector: string) => (selector === '[data-thread-id]' ? rowEl : null)
    }
    vi.stubGlobal('document', {
      elementFromPoint: vi.fn((x: number, y: number) => (x === 320 && y === 180 ? childEl : null))
    })

    expect(resolveThreadIdAtPoint(320, 180)).toBe('thread-42')
    expect(resolveThreadIdAtPoint(0, 0)).toBeNull()
  })

  it('returns null when the element under the pointer is not inside a thread row', () => {
    const nonRowEl = {
      closest: () => null
    }
    vi.stubGlobal('document', {
      elementFromPoint: vi.fn(() => nonRowEl)
    })

    expect(resolveThreadIdAtPoint(50, 50)).toBeNull()
  })
})
