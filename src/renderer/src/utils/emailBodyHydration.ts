import { flushSync } from 'react-dom'

export const DEFERRED_PLACEHOLDER_HEIGHT_PX = 240
export const OFFSCREEN_ROOT_MARGIN = '800px 0px'
export const INITIAL_IDLE_HYDRATION_DELAY_MS = 180

interface ObserverPool {
  observer: IntersectionObserver
  callbacks: Map<Element, () => void>
}

interface InternalDeferredEntry {
  id: number
  element: HTMLElement
  scopeKey?: string
  hydrate: () => void
}

interface ScrollAnchorBatch {
  pendingCount: number
  totalDelta: number
}

export interface ScrollAnchorToken {
  scrollContainer: HTMLElement
  prevHeight: number
  completed: boolean
}

const rootObserverPools = new WeakMap<HTMLElement, ObserverPool>()
let viewportObserverPool: ObserverPool | null = null

const pendingEntries = new Map<number, InternalDeferredEntry>()
let nextEntryId = 1

let idleDelayTimer: ReturnType<typeof setTimeout> | null = null
let idleCallbackHandle: number | null = null
let idleFallbackTimer: ReturnType<typeof setTimeout> | null = null
let globalListenersAttached = false

const scrollAnchorBatches = new WeakMap<HTMLElement, ScrollAnchorBatch>()

export function canObserveIntersection(): boolean {
  return typeof window !== 'undefined' && typeof window.IntersectionObserver === 'function'
}

function getOrCreateObserverPool(scrollRoot: HTMLElement | null): ObserverPool {
  if (scrollRoot) {
    const existing = rootObserverPools.get(scrollRoot)
    if (existing) return existing
  } else if (viewportObserverPool) {
    return viewportObserverPool
  }

  const callbacks = new Map<Element, () => void>()
  const observer = new window.IntersectionObserver(
    (entries) => {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]
        if (!entry.isIntersecting && entry.intersectionRatio <= 0) continue
        const target = entry.target
        const cb = callbacks.get(target)
        if (!cb) continue
        callbacks.delete(target)
        observer.unobserve(target)
        cb()
      }
      if (callbacks.size === 0) {
        observer.disconnect()
        if (scrollRoot) {
          if (rootObserverPools.get(scrollRoot)?.observer === observer) {
            rootObserverPools.delete(scrollRoot)
          }
        } else if (viewportObserverPool?.observer === observer) {
          viewportObserverPool = null
        }
      }
    },
    {
      root: scrollRoot,
      rootMargin: OFFSCREEN_ROOT_MARGIN,
      threshold: 0
    }
  )

  const pool: ObserverPool = { observer, callbacks }
  if (scrollRoot) {
    rootObserverPools.set(scrollRoot, pool)
  } else {
    viewportObserverPool = pool
  }
  return pool
}

export function observeDeferredEmailBody(
  element: Element,
  scrollRoot: HTMLElement | null,
  onIntersect: () => void
): () => void {
  if (!canObserveIntersection()) {
    onIntersect()
    return () => {}
  }

  const effectiveRoot = scrollRoot && scrollRoot.contains(element) ? scrollRoot : null
  const pool = getOrCreateObserverPool(effectiveRoot)
  pool.callbacks.set(element, onIntersect)
  pool.observer.observe(element)

  return () => {
    if (!pool.callbacks.has(element)) return
    pool.callbacks.delete(element)
    pool.observer.unobserve(element)
    if (pool.callbacks.size === 0) {
      pool.observer.disconnect()
      if (effectiveRoot) {
        if (rootObserverPools.get(effectiveRoot) === pool) {
          rootObserverPools.delete(effectiveRoot)
        }
      } else if (viewportObserverPool === pool) {
        viewportObserverPool = null
      }
    }
  }
}

function cancelIdleScheduling(): void {
  if (idleDelayTimer !== null) {
    clearTimeout(idleDelayTimer)
    idleDelayTimer = null
  }
  if (idleCallbackHandle !== null) {
    if (typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
      window.cancelIdleCallback(idleCallbackHandle)
    }
    idleCallbackHandle = null
  }
  if (idleFallbackTimer !== null) {
    clearTimeout(idleFallbackTimer)
    idleFallbackTimer = null
  }
}

function runIdleHydrationStep(): void {
  idleCallbackHandle = null
  idleFallbackTimer = null
  if (pendingEntries.size === 0) {
    detachGlobalHydrationListeners()
    return
  }

  const next = pendingEntries.entries().next()
  if (next.done) return
  const [id, entry] = next.value
  pendingEntries.delete(id)
  if (pendingEntries.size === 0) {
    detachGlobalHydrationListeners()
  }

  entry.hydrate()

  if (pendingEntries.size > 0) {
    scheduleIdleCallback()
  }
}

function scheduleIdleCallback(): void {
  if (idleCallbackHandle !== null || idleFallbackTimer !== null || pendingEntries.size === 0) return
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    idleCallbackHandle = window.requestIdleCallback(() => runIdleHydrationStep(), { timeout: 1000 })
  } else {
    idleFallbackTimer = setTimeout(() => runIdleHydrationStep(), 50)
  }
}

function ensureIdleHydrationScheduled(): void {
  if (pendingEntries.size === 0) return
  if (idleDelayTimer !== null || idleCallbackHandle !== null || idleFallbackTimer !== null) return
  idleDelayTimer = setTimeout(() => {
    idleDelayTimer = null
    if (pendingEntries.size > 0) {
      scheduleIdleCallback()
    }
  }, INITIAL_IDLE_HYDRATION_DELAY_MS)
}

function isEditableElement(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el || typeof el.tagName !== 'string') return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

function handleBeforePrint(): void {
  hydrateAllDeferredEmailBodies({ sync: true })
}

function handleGlobalKeyDown(e: KeyboardEvent): void {
  if ((!e.ctrlKey && !e.metaKey) || e.altKey) return
  const key = e.key.toLowerCase()
  if (key === 'f' || key === 'p') {
    hydrateAllDeferredEmailBodies()
    return
  }
  if (key === 'a') {
    if (isEditableElement(e.target)) return
    const targetEl = e.target as Element | null
    if (targetEl?.closest?.('[data-reading-pane="true"], [data-triage-view="true"]')) {
      hydrateAllDeferredEmailBodies({ sync: true })
    }
  }
}

function handleGlobalCopy(): void {
  if (pendingEntries.size === 0) return
  const sel = typeof window !== 'undefined' ? window.getSelection?.() : null
  if (!sel || sel.isCollapsed) return
  for (const entry of pendingEntries.values()) {
    try {
      if (sel.containsNode(entry.element, true)) {
        hydrateAllDeferredEmailBodies({ sync: true })
        return
      }
    } catch {
      // Ignore detached or cross-document selection nodes
    }
  }
  const anchorEl =
    sel.anchorNode?.nodeType === Node.ELEMENT_NODE
      ? (sel.anchorNode as Element)
      : sel.anchorNode?.parentElement
  if (anchorEl?.closest?.('[data-reading-pane="true"], [data-triage-view="true"]')) {
    hydrateAllDeferredEmailBodies({ sync: true })
  }
}

function attachGlobalHydrationListeners(): void {
  if (globalListenersAttached || typeof window === 'undefined') return
  globalListenersAttached = true
  window.addEventListener('beforeprint', handleBeforePrint)
  window.addEventListener('keydown', handleGlobalKeyDown, true)
  document.addEventListener('copy', handleGlobalCopy, true)
}

function detachGlobalHydrationListeners(): void {
  if (!globalListenersAttached || typeof window === 'undefined') return
  globalListenersAttached = false
  window.removeEventListener('beforeprint', handleBeforePrint)
  window.removeEventListener('keydown', handleGlobalKeyDown, true)
  document.removeEventListener('copy', handleGlobalCopy, true)
}

export function registerDeferredEmailBody(entry: {
  element: HTMLElement
  scopeKey?: string
  hydrate: () => void
}): () => void {
  const id = nextEntryId++
  pendingEntries.set(id, { id, ...entry })
  attachGlobalHydrationListeners()
  ensureIdleHydrationScheduled()

  return () => {
    pendingEntries.delete(id)
    if (pendingEntries.size === 0) {
      cancelIdleScheduling()
      detachGlobalHydrationListeners()
    }
  }
}

/**
 * Immediately hydrates all registered deferred off-screen email bodies (or those matching `scopeKey`).
 * Used on Print (`beforeprint`), Find (`Ctrl+F`), Select/Copy-all inside a reader, and tests.
 */
export function hydrateAllDeferredEmailBodies(options?: { scopeKey?: string; sync?: boolean }): number {
  const scopeKey = options?.scopeKey
  const matching: InternalDeferredEntry[] = []
  for (const [id, entry] of pendingEntries) {
    if (scopeKey !== undefined && entry.scopeKey !== scopeKey) continue
    matching.push(entry)
    pendingEntries.delete(id)
  }

  if (pendingEntries.size === 0) {
    cancelIdleScheduling()
    detachGlobalHydrationListeners()
  }

  if (matching.length === 0) return 0

  const runHydrations = () => {
    for (let i = 0; i < matching.length; i++) {
      matching[i].hydrate()
    }
  }

  if (options?.sync) {
    try {
      flushSync(runHydrations)
    } catch {
      runHydrations()
    }
  } else {
    runHydrations()
  }

  return matching.length
}

export function getPendingDeferredEmailBodyCount(): number {
  return pendingEntries.size
}

/**
 * Captures the pre-hydration height of an above-viewport placeholder so its scroll container can
 * compensate `scrollTop` by the exact height delta once the hydrated body renders.
 */
export function beginScrollAnchorMeasurement(
  scrollContainer: HTMLElement | null,
  placeholderEl: HTMLElement | null
): ScrollAnchorToken | null {
  if (!scrollContainer || !placeholderEl || scrollContainer.scrollTop <= 0) return null
  const elRect = placeholderEl.getBoundingClientRect()
  const containerRect = scrollContainer.getBoundingClientRect()
  if (elRect.top >= containerRect.top) return null

  let batch = scrollAnchorBatches.get(scrollContainer)
  if (!batch) {
    batch = { pendingCount: 0, totalDelta: 0 }
    scrollAnchorBatches.set(scrollContainer, batch)
  }
  batch.pendingCount += 1

  return {
    scrollContainer,
    prevHeight: elRect.height,
    completed: false
  }
}

/**
 * Finishes a scroll-anchor measurement after a deferred message renders its real content
 * (synchronously inside `useLayoutEffect` before paint).
 */
export function finishScrollAnchorMeasurement(
  token: ScrollAnchorToken | null,
  hydratedEl: HTMLElement | null
): void {
  if (!token || token.completed) return
  token.completed = true

  const batch = scrollAnchorBatches.get(token.scrollContainer)
  if (!batch) return

  if (hydratedEl) {
    const nextHeight = hydratedEl.getBoundingClientRect().height
    batch.totalDelta += nextHeight - token.prevHeight
  }

  batch.pendingCount -= 1
  if (batch.pendingCount <= 0) {
    scrollAnchorBatches.delete(token.scrollContainer)
    if (Math.abs(batch.totalDelta) > 0.5) {
      token.scrollContainer.scrollTop = Math.max(0, token.scrollContainer.scrollTop + batch.totalDelta)
    }
  }
}
