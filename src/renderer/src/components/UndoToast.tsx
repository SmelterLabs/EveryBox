import React from 'react'

export interface UndoToastData {
  id: number
  message: string
  undo?: () => Promise<void>
  actionLabel?: string
  durationMs: number
}

interface UndoToastProps {
  toast: UndoToastData
  onUndo: () => void
  shortcutLabel?: string
  positionClassName: string
  className?: string
  style?: React.CSSProperties
}

export const UndoToast: React.FC<UndoToastProps> = ({
  toast,
  onUndo,
  shortcutLabel,
  positionClassName,
  className = '',
  style
}) => {
  const hasUndo = Boolean(toast.undo)
  const durationCss = `${Math.max(0, toast.durationMs)}ms`

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="undo-toast"
      className={`undo-toast fixed ${positionClassName} z-50 flex items-center overflow-hidden border px-4 ${hasUndo ? 'pt-2.5 pb-3' : 'py-2.5'} ${className}`}
      style={{
        background: 'color-mix(in srgb, var(--bg-elevated) 92%, transparent)',
        borderColor: 'var(--border-strong)',
        color: 'var(--text-primary)',
        ...style
      }}
    >
      <span>{toast.message}</span>
      {hasUndo && (
        <>
          <button
            type="button"
            key={toast.id}
            onClick={onUndo}
            className="relative inline-flex items-center gap-1.5 rounded-lg border px-3.5 py-1 text-[13px] font-semibold transition hover:opacity-90"
            style={{
              background: 'var(--accent-soft)',
              color: 'var(--accent-text)',
              borderColor: 'color-mix(in srgb, var(--accent) 28%, transparent)'
            }}
            title={shortcutLabel ? `Undo (${shortcutLabel})` : 'Undo'}
          >
            <span>{toast.actionLabel || 'Undo'}</span>
            {!toast.actionLabel && shortcutLabel && (
              <span className="text-[10.5px] font-medium opacity-70">{shortcutLabel}</span>
            )}
          </button>
          <div data-testid="undo-toast-countdown" aria-hidden="true" className="undo-toast-track">
            <div
              key={toast.id}
              data-testid="undo-toast-countdown-bar"
              className="undo-toast-bar"
              style={
                {
                  '--undo-toast-duration': durationCss,
                  animationDuration: durationCss
                } as React.CSSProperties
              }
            />
          </div>
        </>
      )}
    </div>
  )
}
