import { useCallback, useLayoutEffect, useRef, useState } from 'react'

export function resolveThreadIdAtPoint(x: number, y: number): string | null {
  if (typeof document === 'undefined' || typeof document.elementFromPoint !== 'function') {
    return null
  }
  const el = document.elementFromPoint(x, y)
  const row = el?.closest?.('[data-thread-id]')
  return row?.getAttribute('data-thread-id') ?? null
}

/**
 * Tracks which email row is currently under the pointer without waiting for
 * Chromium's delayed CSS `:hover` re-hit-test after a row is removed or scrolled
 * out from under a stationary cursor.
 *
 * When a row is deleted or archived, the next row slides under the cursor and
 * `useLayoutEffect` synchronously resolves its `[data-thread-id]` before paint
 * so hover action buttons (like Delete) are immediately visible and clickable.
 */
export function useInstantRowHover(layoutKey: string) {
  const [hoveredThreadId, setHoveredThreadId] = useState<string | null>(null)
  const pointerPosRef = useRef<{ x: number; y: number } | null>(null)

  const syncHoverFromPointer = useCallback(() => {
    const pos = pointerPosRef.current
    if (!pos) return
    const nextId = resolveThreadIdAtPoint(pos.x, pos.y)
    setHoveredThreadId((prev) => (prev === nextId ? prev : nextId))
  }, [])

  useLayoutEffect(() => {
    syncHoverFromPointer()
  }, [layoutKey, syncHoverFromPointer])

  const containerProps = {
    onPointerMove: (e: React.PointerEvent) => {
      pointerPosRef.current = { x: e.clientX, y: e.clientY }
    },
    onPointerDown: (e: React.PointerEvent) => {
      pointerPosRef.current = { x: e.clientX, y: e.clientY }
    },
    onMouseLeave: () => {
      pointerPosRef.current = null
      setHoveredThreadId(null)
    },
    onScroll: () => {
      syncHoverFromPointer()
    }
  }

  const getRowHoverProps = (threadId: string) => ({
    onMouseEnter: (e: React.MouseEvent) => {
      pointerPosRef.current = { x: e.clientX, y: e.clientY }
      setHoveredThreadId((prev) => (prev === threadId ? prev : threadId))
    },
    onMouseLeave: () => {
      setHoveredThreadId((prev) => (prev === threadId ? null : prev))
    }
  })

  return {
    hoveredThreadId,
    containerProps,
    getRowHoverProps
  }
}
