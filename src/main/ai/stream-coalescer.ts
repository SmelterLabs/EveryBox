import type { AIStreamEvent } from '../../shared/types'

export const AI_STREAM_COALESCE_INTERVAL_MS = 33

export interface AIStreamCoalescer {
  push: (delta: string) => void
  flush: () => void
  done: () => void
  error: (message: string) => void
  cancel: () => void
}

/**
 * Coalesces per-token AI stream deltas on a ~33ms (~30fps) window and emits only
 * the buffered delta chunk (never the O(N^2) accumulated string), always flushing
 * any buffered text before done, error, or cancel.
 */
export function createAIStreamCoalescer(opts: {
  requestId: string
  kind: AIStreamEvent['kind']
  emit: (payload: AIStreamEvent) => void
  intervalMs?: number
}): AIStreamCoalescer {
  const { requestId, kind, emit } = opts
  const intervalMs = opts.intervalMs ?? AI_STREAM_COALESCE_INTERVAL_MS
  let buffer = ''
  let timer: ReturnType<typeof setTimeout> | null = null
  let closed = false

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const flush = (): void => {
    clearTimer()
    if (!buffer) return
    const delta = buffer
    buffer = ''
    emit({ requestId, kind, delta })
  }

  return {
    push(delta: string): void {
      if (closed || !delta) return
      buffer += delta
      if (timer === null) {
        timer = setTimeout(flush, intervalMs)
      }
    },
    flush,
    done(): void {
      if (closed) return
      flush()
      closed = true
      emit({ requestId, kind, delta: '', done: true })
    },
    error(message: string): void {
      if (closed) return
      flush()
      closed = true
      emit({ requestId, kind, delta: '', error: message, done: true })
    },
    cancel(): void {
      if (closed) return
      flush()
      closed = true
    }
  }
}
