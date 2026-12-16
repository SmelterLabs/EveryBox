import React from 'react'
import { AlertTriangle, ArrowUpCircle, Loader2, RefreshCw, X } from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import type { AppUpdateStatus } from '../../../shared/types'

export function buildUpdateButtonTooltip(status: AppUpdateStatus): string {
  if (status.channel === 'main') {
    const count = status.commitsBehind
    const commitPart = `${count} commit${count === 1 ? '' : 's'} behind main`
    const shaPart = status.targetSha ? ` (${status.targetSha})` : ''
    return `Update available: ${status.runningVersionDisplay} → ${commitPart}${shaPart} — click to review`
  }
  const target = status.targetVersion || (status.latestVersion ? `v${status.latestVersion}` : 'new release')
  return `Update available: ${status.runningVersionDisplay} → ${target} — click to review`
}

/**
 * Bright, unmistakable, high-contrast clickable "Update available" button.
 * Per updater doctrine, renders ONLY when an update is available for the selected channel.
 */
export const UpdateAvailableButton: React.FC<{ compact?: boolean }> = ({ compact = false }) => {
  const { updateStatus, updateProgress, openUpdateDialog } = useAppStore()

  if (!updateStatus?.updateAvailable) return null
  if (updateProgress?.stage === 'restarting') return null

  const tooltip = buildUpdateButtonTooltip(updateStatus)

  return (
    <button
      type="button"
      data-testid="update-available-button"
      onClick={openUpdateDialog}
      title={tooltip}
      aria-label="Update available"
      className={`app-no-drag inline-flex shrink-0 items-center gap-1.5 rounded-full font-semibold text-white transition hover:brightness-110 active:scale-[0.98] ${
        compact ? 'px-2.5 py-0.5 text-[11px]' : 'px-3 py-1 text-[12px]'
      }`}
      style={{
        background: 'linear-gradient(135deg, #10b981, #059669)',
        boxShadow: '0 0 0 1px rgba(16, 185, 129, 0.7), 0 2px 12px rgba(16, 185, 129, 0.42)'
      }}
    >
      <ArrowUpCircle size={compact ? 12 : 14} className="shrink-0" />
      <span>Update available</span>
    </button>
  )
}

const ACTIVE_PROGRESS_STAGES = new Set(['downloading', 'pulling', 'building', 'restarting'])

/**
 * Slim top banner reserved strictly for active download/build/restart progress or update errors.
 * Never shown for routine update availability.
 */
export const UpdateProgressBanner: React.FC = () => {
  const { updateProgress, setUpdateProgress, applyUpdate } = useAppStore()

  if (!updateProgress) return null
  const isError = updateProgress.stage === 'error'
  const isActive = ACTIVE_PROGRESS_STAGES.has(updateProgress.stage)
  if (!isError && !isActive) return null

  const pct =
    typeof updateProgress.percent === 'number' && Number.isFinite(updateProgress.percent)
      ? Math.max(0, Math.min(100, Math.round(updateProgress.percent)))
      : undefined

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="update-progress-banner"
      className="flex shrink-0 items-center justify-between gap-3 border-b px-4 py-1.5 text-[12px]"
      style={
        isError
          ? {
              background: 'color-mix(in srgb, var(--danger) 14%, var(--bg-elevated))',
              borderColor: 'color-mix(in srgb, var(--danger) 40%, transparent)',
              color: 'var(--text-primary)'
            }
          : {
              background: 'color-mix(in srgb, #10b981 14%, var(--bg-elevated))',
              borderColor: 'color-mix(in srgb, #10b981 38%, transparent)',
              color: 'var(--text-primary)'
            }
      }
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {isError ? (
          <AlertTriangle size={14} className="shrink-0" style={{ color: 'var(--danger)' }} />
        ) : (
          <Loader2 size={14} className="shrink-0 animate-spin" style={{ color: '#10b981' }} />
        )}
        <span className="truncate font-medium">
          {updateProgress.error || updateProgress.message}
        </span>
        {pct !== undefined && !isError && (
          <div className="ml-2 flex items-center gap-2">
            <div className="h-1.5 w-28 overflow-hidden rounded-full bg-black/20">
              <div
                className="h-full rounded-full transition-all"
                style={{ width: `${pct}%`, background: '#10b981' }}
              />
            </div>
            <span className="text-[11px] font-semibold tabular-nums" style={{ color: 'var(--text-secondary)' }}>
              {pct}%
            </span>
          </div>
        )}
      </div>
      {isError && (
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => void applyUpdate({ channel: updateProgress.channel })}
            className="inline-flex items-center gap-1 rounded-md px-2.5 py-0.5 text-[11.5px] font-semibold text-white transition hover:opacity-90"
            style={{ background: 'var(--danger)' }}
          >
            <RefreshCw size={11} />
            <span>Retry</span>
          </button>
          <button
            type="button"
            onClick={() => setUpdateProgress(null)}
            aria-label="Dismiss update error"
            className="rounded-md p-1 transition hover:bg-black/10"
            style={{ color: 'var(--text-secondary)' }}
          >
            <X size={13} />
          </button>
        </div>
      )}
    </div>
  )
}
