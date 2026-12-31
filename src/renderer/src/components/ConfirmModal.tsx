import React, { useEffect, useRef } from 'react'
import { AlertTriangle, X } from 'lucide-react'

export interface ConfirmDialogState {
  title: string
  description: string
  confirmLabel?: string
  busyLabel?: string
  cancelLabel?: string
  danger?: boolean
  onConfirm: () => void | Promise<void>
  secondaryConfirmLabel?: string
  secondaryDanger?: boolean
  onSecondaryConfirm?: () => void | Promise<void>
}

interface ConfirmModalProps {
  dialog: ConfirmDialogState | null
  onClose: () => void
}

function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return []
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  ).filter((el) => el.offsetParent !== null || el === document.activeElement)
}

export const ConfirmModal: React.FC<ConfirmModalProps> = ({ dialog, onClose }) => {
  const [busyAction, setBusyAction] = React.useState<'primary' | 'secondary' | null>(null)
  const busy = busyAction !== null
  const dialogRef = useRef<HTMLDivElement>(null)
  const primaryButtonRef = useRef<HTMLButtonElement>(null)
  const previouslyFocusedRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!dialog) return
    previouslyFocusedRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const raf = requestAnimationFrame(() => {
      primaryButtonRef.current?.focus()
    })
    return () => {
      cancelAnimationFrame(raf)
      const prev = previouslyFocusedRef.current
      if (prev && prev.isConnected && document.activeElement === document.body) {
        prev.focus()
      }
      previouslyFocusedRef.current = null
    }
  }, [dialog])

  useEffect(() => {
    if (!dialog) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault()
        e.stopPropagation()
        onClose()
        return
      }
      if (e.key === 'Tab') {
        const focusables = getFocusableElements(dialogRef.current)
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        const active = document.activeElement as HTMLElement | null
        if (e.shiftKey) {
          if (!active || active === first || !dialogRef.current?.contains(active)) {
            e.preventDefault()
            last.focus()
          }
        } else if (!active || active === last || !dialogRef.current?.contains(active)) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [dialog, busy, onClose])

  if (!dialog) return null

  const runAction = async (kind: 'primary' | 'secondary', fn: () => void | Promise<void>) => {
    setBusyAction(kind)
    try {
      await fn()
      onClose()
    } finally {
      setBusyAction(null)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
      onClick={(e) => {
        e.stopPropagation()
        if (!busy) onClose()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-modal-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[440px] overflow-hidden rounded-2xl border shadow-2xl"
        style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
      >
        <div className="flex items-start gap-3.5 px-5 pt-5 pb-4">
          <div
            className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl"
            style={{
              background: dialog.danger ? 'rgba(209, 52, 56, 0.14)' : 'var(--accent-soft)',
              color: dialog.danger ? 'var(--danger)' : 'var(--accent-text)'
            }}
          >
            <AlertTriangle size={18} />
          </div>
          <div className="min-w-0 flex-1">
            <h3 id="confirm-modal-title" className="text-[15px] font-semibold leading-snug">
              {dialog.title}
            </h3>
            <p className="mt-1.5 whitespace-pre-line text-[13px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
              {dialog.description}
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label="Close confirmation dialog"
            className="rounded-lg p-1 transition hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <X size={15} />
          </button>
        </div>

        <div
          className="flex flex-wrap items-center justify-end gap-2 border-t px-5 py-3.5"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-elevated)' }}
        >
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="rounded-lg border px-3.5 py-1.5 text-[12.5px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
          >
            {dialog.cancelLabel || 'Cancel'}
          </button>
          {dialog.secondaryConfirmLabel && dialog.onSecondaryConfirm && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction('secondary', dialog.onSecondaryConfirm!)}
              className="rounded-lg border px-3.5 py-1.5 text-[12.5px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
              style={{
                borderColor: dialog.secondaryDanger ? 'color-mix(in srgb, var(--danger) 45%, transparent)' : 'var(--border-strong)',
                color: dialog.secondaryDanger ? 'var(--danger)' : 'var(--text-primary)'
              }}
            >
              {busyAction === 'secondary' ? 'Working…' : dialog.secondaryConfirmLabel}
            </button>
          )}
          <button
            ref={primaryButtonRef}
            type="button"
            autoFocus
            disabled={busy}
            onClick={() => void runAction('primary', dialog.onConfirm)}
            className="rounded-lg px-4 py-1.5 text-[12.5px] font-semibold text-white transition hover:brightness-110 disabled:opacity-50"
            style={{ background: dialog.danger ? 'var(--danger)' : 'var(--accent-btn)' }}
          >
            {busyAction === 'primary' ? dialog.busyLabel || 'Working…' : dialog.confirmLabel || 'Confirm'}
          </button>
        </div>
      </div>
    </div>
  )
}
