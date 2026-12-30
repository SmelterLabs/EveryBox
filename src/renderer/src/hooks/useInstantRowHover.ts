import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

export const INSTANT_HOVER_ATTR = 'data-instant-hover'

export function resolveThreadRowAtPoint(x: number, y: number): HTMLElement | null {
  if (typeof document === 'undefined' || typeof document.elementFromPoint !== 'function') {
    return null
  }
  const el = document.elementFromPoint(x, y)
  const row = el?.closest?.('[data-thread-id]')
  return (row as HTMLElement | null) ?? null
}

export function resolveThreadIdAtPoint(x: number, y: number): string | null {
  return resolveThreadRowAtPoint(x, y)?.getAttribute('data-thread-id') ?? null
}

/**
 * Tracks which email row is currently under the pointer without waiting for
 * Chromium's delayed CSS `:hover` re-hit-test after a row is removed or scrolled
 * out from under a stationary cursor.
 *
 * When a row is deleted or archived, the next row slides under the cursor and
 * `useLayoutEffect` synchronously resolves its `[data-thread-id]` before paint
 * so hover action buttons (like Delete) are immediately visible and clickable.
 * Scroll hit-tests are coalesced via `requestAnimationFrame` to avoid forcing
 * synchronous layout on every scroll event.
 */
export function useInstantRowHover(layoutKey: string) {
  const [hoveredThreadId, setHoveredThreadId] = useState<string | null>(null)
  const pointerPosRef = useRef<{ x: number; y: number } | null>(null)
  const scrollRafRef = useRef<number | null>(null)

  const cancelScrollRaf = useCallback(() => {
    if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollRafRef.current)
      scrollRafRef.current = null
    }
  }, [])

  const syncHoverFromPointer = useCallback(() => {
    const pos = pointerPosRef.current
    if (!pos) return
    const nextId = resolveThreadIdAtPoint(pos.x, pos.y)
    setHoveredThreadId((prev) => (prev === nextId ? prev : nextId))
  }, [])

  const scheduleScrollSync = useCallback(() => {
    if (!pointerPosRef.current) return
    if (scrollRafRef.current !== null) return
    const run = () => {
      scrollRafRef.current = null
      syncHoverFromPointer()
    }
    if (typeof requestAnimationFrame === 'function') {
      scrollRafRef.current = requestAnimationFrame(run)
    } else {
      run()
    }
  }, [syncHoverFromPointer])

  useLayoutEffect(() => {
    syncHoverFromPointer()
  }, [layoutKey, syncHoverFromPointer])

  useEffect(() => cancelScrollRaf, [cancelScrollRaf])

  const containerProps = useMemo(
    () => ({
      onPointerMove: (e: React.PointerEvent) => {
        pointerPosRef.current = { x: e.clientX, y: e.clientY }
      },
      onPointerDown: (e: React.PointerEvent) => {
        pointerPosRef.current = { x: e.clientX, y: e.clientY }
      },
      onMouseLeave: () => {
        cancelScrollRaf()
        pointerPosRef.current = null
        setHoveredThreadId(null)
      },
      onScroll: () => {
        scheduleScrollSync()
      }
    }),
    [cancelScrollRaf, scheduleScrollSync]
  )

  const getRowHoverProps = useCallback(
    (threadId: string) => ({
      onMouseEnter: (e: React.MouseEvent) => {
        pointerPosRef.current = { x: e.clientX, y: e.clientY }
        setHoveredThreadId((prev) => (prev === threadId ? prev : threadId))
      },
      onMouseLeave: () => {
        setHoveredThreadId((prev) => (prev === threadId ? null : prev))
      }
    }),
    []
  )

  return {
    hoveredThreadId,
    containerProps,
    getRowHoverProps
  }
}

/**
 * Zero-re-render variant of `useInstantRowHover` for large non-virtualized thread
 * lists (Gmail and Outlook Classic shells). Stamps `data-instant-hover="true"`
 * directly on the hovered `[data-thread-id]` DOM node so pointer motion, scroll,
 * and post-archive row shifts never trigger React re-renders of the shell or its rows.
 */
export function useInstantRowHoverDom(layoutKey: string) {
  const pointerPosRef = useRef<{ x: number; y: number } | null>(null)
  const hoveredElRef = useRef<HTMLElement | null>(null)
  const scrollRafRef = useRef<number | null>(null)

  const setHoveredEl = useCallback((nextEl: HTMLElement | null) => {
    const prevEl = hoveredElRef.current
    if (prevEl === nextEl) return
    if (prevEl) {
      prevEl.removeAttribute(INSTANT_HOVER_ATTR)
    }
    hoveredElRef.current = nextEl
    if (nextEl) {
      nextEl.setAttribute(INSTANT_HOVER_ATTR, 'true')
    }
  }, [])

  const cancelScrollRaf = useCallback(() => {
    if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollRafRef.current)
      scrollRafRef.current = null
    }
  }, [])

  const syncHoverFromPointer = useCallback(() => {
    const pos = pointerPosRef.current
    if (!pos) return
    const nextEl = resolveThreadRowAtPoint(pos.x, pos.y)
    setHoveredEl(nextEl)
  }, [setHoveredEl])

  const scheduleScrollSync = useCallback(() => {
    if (!pointerPosRef.current) return
    if (scrollRafRef.current !== null) return
    const run = () => {
      scrollRafRef.current = null
      syncHoverFromPointer()
    }
    if (typeof requestAnimationFrame === 'function') {
      scrollRafRef.current = requestAnimationFrame(run)
    } else {
      run()
    }
  }, [syncHoverFromPointer])

  useLayoutEffect(() => {
    syncHoverFromPointer()
  }, [layoutKey, syncHoverFromPointer])

  useEffect(() => {
    return () => {
      cancelScrollRaf()
      if (hoveredElRef.current) {
        hoveredElRef.current.removeAttribute(INSTANT_HOVER_ATTR)
        hoveredElRef.current = null
      }
    }
  }, [cancelScrollRaf])

  const containerProps = useMemo(
    () => ({
      onPointerMove: (e: React.PointerEvent) => {
        pointerPosRef.current = { x: e.clientX, y: e.clientY }
      },
      onPointerDown: (e: React.PointerEvent) => {
        pointerPosRef.current = { x: e.clientX, y: e.clientY }
      },
      onMouseLeave: () => {
        cancelScrollRaf()
        pointerPosRef.current = null
        setHoveredEl(null)
      },
      onScroll: () => {
        scheduleScrollSync()
      }
    }),
    [cancelScrollRaf, scheduleScrollSync, setHoveredEl]
  )

  const onRowMouseEnter = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      pointerPosRef.current = { x: e.clientX, y: e.clientY }
      setHoveredEl(e.currentTarget)
    },
    [setHoveredEl]
  )

  const onRowMouseLeave = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (hoveredElRef.current === e.currentTarget) {
        setHoveredEl(null)
      }
    },
    [setHoveredEl]
  )

  return {
    containerProps,
    onRowMouseEnter,
    onRowMouseLeave
  }
}
