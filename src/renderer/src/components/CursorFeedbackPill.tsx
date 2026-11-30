import React, { useEffect, useRef, useState } from 'react'
import { Check } from 'lucide-react'

const EVENT_NAME = 'everybox:cursor-pill'

interface CursorPillDetail {
  x: number
  y: number
  label: string
}

export function showCursorPill(
  e: Pick<React.MouseEvent<HTMLElement>, 'clientX' | 'clientY' | 'currentTarget'>,
  label = 'Copied'
): void {
  let x = e.clientX
  let y = e.clientY
  if ((!x && !y) && e.currentTarget) {
    const rect = e.currentTarget.getBoundingClientRect()
    x = rect.left + rect.width / 2
    y = rect.top
  }
  window.dispatchEvent(new CustomEvent<CursorPillDetail>(EVENT_NAME, { detail: { x, y, label } }))
}

export const CursorFeedbackPill: React.FC = () => {
  const [pill, setPill] = useState<(CursorPillDetail & { id: number; fading: boolean }) | null>(null)
  const fadeTimerRef = useRef<number | null>(null)
  const hideTimerRef = useRef<number | null>(null)
  const seqRef = useRef(0)

  useEffect(() => {
    const onShow = (ev: Event) => {
      const detail = (ev as CustomEvent<CursorPillDetail>).detail
      if (!detail) return
      if (fadeTimerRef.current !== null) window.clearTimeout(fadeTimerRef.current)
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current)

      const id = ++seqRef.current
      const clampedX = Math.max(48, Math.min(window.innerWidth - 48, detail.x))
      const clampedY = Math.max(36, detail.y - 14)

      setPill({ id, x: clampedX, y: clampedY, label: detail.label || 'Copied', fading: false })
      fadeTimerRef.current = window.setTimeout(() => {
        setPill((prev) => (prev && prev.id === id ? { ...prev, fading: true } : prev))
      }, 850)
      hideTimerRef.current = window.setTimeout(() => {
        setPill((prev) => (prev && prev.id === id ? null : prev))
      }, 1150)
    }

    window.addEventListener(EVENT_NAME, onShow)
    return () => {
      window.removeEventListener(EVENT_NAME, onShow)
      if (fadeTimerRef.current !== null) window.clearTimeout(fadeTimerRef.current)
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current)
    }
  }, [])

  if (!pill) return null

  return (
    <div
      key={pill.id}
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed z-[9999] flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11.5px] font-semibold shadow-lg backdrop-blur-md transition-all duration-300"
      style={{
        left: `${pill.x}px`,
        top: `${pill.y}px`,
        transform: pill.fading ? 'translate(-50%, -140%)' : 'translate(-50%, -100%)',
        opacity: pill.fading ? 0 : 1,
        background: 'color-mix(in srgb, var(--bg-elevated) 95%, transparent)',
        borderColor: 'var(--border-strong)',
        color: 'var(--text-primary)'
      }}
    >
      <Check size={12} style={{ color: 'var(--success)' }} strokeWidth={2.8} />
      <span>{pill.label}</span>
    </div>
  )
}
