import React, { useEffect } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpCircle,
  CheckCircle2,
  ExternalLink,
  GitBranch,
  Loader2,
  RefreshCw,
  Server,
  ShieldAlert,
  X
} from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import { isLinux } from '../utils/platform'

export const UpdateModal: React.FC = () => {
  const {
    updateDialogOpen,
    closeUpdateDialog,
    updateStatus,
    updateProgress,
    checkingForUpdates,
    checkForUpdates,
    applyingUpdate,
    applyUpdate,
    composer,
    isSyncing,
    counts
  } = useAppStore()

  useEffect(() => {
    if (!updateDialogOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && updateProgress?.stage !== 'restarting') {
        closeUpdateDialog()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [updateDialogOpen, updateProgress?.stage, closeUpdateDialog])

  if (!updateDialogOpen || !updateStatus) return null

  const isMain = updateStatus.channel === 'main'
  const isRestarting = updateProgress?.stage === 'restarting'
  const isError = updateProgress?.stage === 'error'

  const targetDisplay = isMain
    ? updateStatus.targetSha
      ? `main (${updateStatus.targetSha})`
      : 'main'
    : updateStatus.targetVersion || (updateStatus.latestVersion ? `v${updateStatus.latestVersion}` : 'Latest release')

  // 2. What happens next
  let nextStepsText: string
  if (updateStatus.applyMode === 'installer' && updateStatus.installerAssetName?.endsWith('.deb')) {
    nextStepsText =
      'EveryBox will download the update and check it. Linux then asks for your password to install it, and EveryBox restarts on the new version.'
  } else if (updateStatus.applyMode === 'installer') {
    nextStepsText =
      'EveryBox will download the Windows installer to a temporary folder, launch it, and close so the installer can complete the update.'
  } else if (updateStatus.applyMode === 'git-rebuild' && updateStatus.restartRequired) {
    nextStepsText =
      'The newer code is already in your local checkout. EveryBox will rebuild the desktop bundle and relaunch automatically.'
  } else if (updateStatus.applyMode === 'git-rebuild') {
    nextStepsText =
      'EveryBox will refresh origin/main, run git pull --ff-only, rebuild the desktop bundle, and relaunch automatically.'
  } else {
    nextStepsText = `EveryBox will open the GitHub Release page in your browser so you can download and install the latest build.${
      isLinux ? ' On Linux, choose the file that ends in .deb.' : ''
    }`
  }

  // 4. Active work that may be interrupted
  const hasUnsentDraft = Boolean(
    composer.open &&
      (composer.subject.trim() ||
        composer.body.trim() ||
        Boolean(composer.bodyHtml?.trim()) ||
        composer.to.trim() ||
        (composer.attachments?.length ?? 0) > 0)
  )
  const scheduledCount = counts.scheduled || 0
  const activeInterruptions: string[] = []
  if (hasUnsentDraft) {
    activeInterruptions.push('An unsent draft is open in the Composer — save or send it first if you do not want to pause it.')
  }
  if (isSyncing) {
    activeInterruptions.push('A background mail sync is currently running and will resume after EveryBox restarts.')
  }
  if (scheduledCount > 0) {
    activeInterruptions.push(
      `${scheduledCount} scheduled email${scheduledCount === 1 ? '' : 's'} queued — scheduled sends will continue once EveryBox reopens.`
    )
  }

  const confirmLabel =
    updateStatus.applyMode === 'installer'
      ? 'Download & Install'
      : updateStatus.applyMode === 'git-rebuild'
        ? 'Update & Restart'
        : 'Open Release Page'

  const pct =
    typeof updateProgress?.percent === 'number' && Number.isFinite(updateProgress.percent)
      ? Math.max(0, Math.min(100, Math.round(updateProgress.percent)))
      : undefined

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onClick={() => {
        if (!isRestarting) closeUpdateDialog()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Update EveryBox"
        data-testid="update-modal"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[520px] overflow-hidden rounded-2xl border shadow-2xl"
        style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between border-b px-5 py-3.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2.5">
            <span
              className="flex h-8 w-8 items-center justify-center rounded-xl text-white"
              style={{ background: 'linear-gradient(135deg, #10b981, #059669)' }}
            >
              <ArrowUpCircle size={17} />
            </span>
            <div>
              <h2 className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                Update EveryBox
              </h2>
              <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                Channel: <span className="font-medium capitalize">{updateStatus.channel}</span>
              </div>
            </div>
          </div>
          {!isRestarting && (
            <button
              type="button"
              onClick={closeUpdateDialog}
              aria-label="Close update dialog"
              className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-muted)' }}
            >
              <X size={15} />
            </button>
          )}
        </div>

        {/* Body — 4 Doctrine Disclosures */}
        <div className="space-y-3.5 px-5 py-4 text-[12.5px]">
          {/* 1. Current -> Target Version */}
          <div
            className="rounded-xl border p-3.5"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
          >
            <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
              Version transition
            </div>
            <div className="flex flex-wrap items-center gap-2 font-mono text-[12.5px] font-semibold">
              <span style={{ color: 'var(--text-secondary)' }}>{updateStatus.runningVersionDisplay}</span>
              <ArrowRight size={13} style={{ color: 'var(--text-muted)' }} />
              <span style={{ color: '#10b981' }}>{targetDisplay}</span>
            </div>

            {isMain && updateStatus.commitsBehind > 0 && (
              <div className="mt-1.5 flex items-center gap-1.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                <GitBranch size={12} style={{ color: '#10b981' }} />
                <span>
                  {updateStatus.commitsBehind} commit{updateStatus.commitsBehind === 1 ? '' : 's'} behind{' '}
                  <code>origin/main</code>
                </span>
              </div>
            )}

            {isMain && updateStatus.recentCommits && updateStatus.recentCommits.length > 0 && (
              <ul className="mt-2 space-y-1 border-t pt-2 text-[11.5px]" style={{ borderColor: 'var(--border-subtle)' }}>
                {updateStatus.recentCommits.slice(0, 4).map((c, idx) => (
                  <li key={`${c.sha}-${idx}`} className="flex items-baseline gap-2">
                    {c.sha && (
                      <code className="shrink-0 font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        {c.sha}
                      </code>
                    )}
                    <span className="truncate" style={{ color: 'var(--text-secondary)' }}>
                      {c.subject}
                    </span>
                  </li>
                ))}
              </ul>
            )}

            {!isMain && (updateStatus.releaseName || updateStatus.releaseUrl) && (
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t pt-2" style={{ borderColor: 'var(--border-subtle)' }}>
                {updateStatus.releaseName && (
                  <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                    {updateStatus.releaseName}
                  </span>
                )}
                {updateStatus.releaseUrl && (
                  <button
                    type="button"
                    onClick={() => void window.glassmail.openExternal(updateStatus.releaseUrl!)}
                    className="inline-flex items-center gap-1 text-[11.5px] font-medium hover:underline"
                    style={{ color: 'var(--accent-text)' }}
                  >
                    <span>View release notes</span>
                    <ExternalLink size={11} />
                  </button>
                )}
              </div>
            )}
          </div>

          {/* 2. What happens next */}
          <div
            className="rounded-xl border p-3.5"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
          >
            <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
              What happens next
            </div>
            <p className="leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
              {nextStepsText}
            </p>
            {updateStatus.applyBlockedReason && (
              <div
                className="mt-2.5 flex items-start gap-2 rounded-lg border px-3 py-2 text-[12px]"
                style={{
                  background: 'color-mix(in srgb, var(--danger) 10%, transparent)',
                  borderColor: 'color-mix(in srgb, var(--danger) 35%, transparent)',
                  color: 'var(--text-primary)'
                }}
              >
                <ShieldAlert size={14} className="mt-0.5 shrink-0" style={{ color: 'var(--danger)' }} />
                <span>{updateStatus.applyBlockedReason}</span>
              </div>
            )}
          </div>

          {/* 3. Connected services */}
          <div
            className="flex items-start gap-2.5 rounded-xl border p-3"
            style={{
              background: updateStatus.companionBridgeActive
                ? 'color-mix(in srgb, #f59e0b 10%, var(--bg-elevated))'
                : 'var(--bg-elevated)',
              borderColor: updateStatus.companionBridgeActive
                ? 'color-mix(in srgb, #f59e0b 38%, transparent)'
                : 'var(--border-subtle)'
            }}
          >
            <Server
              size={15}
              className="mt-0.5 shrink-0"
              style={{ color: updateStatus.companionBridgeActive ? '#f59e0b' : 'var(--text-muted)' }}
            />
            <div>
              <div className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                Connected services
              </div>
              <p className="mt-0.5 text-[12px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
                {updateStatus.companionBridgeActive
                  ? 'Mobile Companion Bridge is active and will restart with EveryBox. Paired phones will briefly pause syncing until EveryBox reopens.'
                  : 'No connected background services need to restart (Mobile Companion Bridge is off).'}
              </p>
            </div>
          </div>

          {/* 4. Active work that may be interrupted */}
          <div
            className="flex items-start gap-2.5 rounded-xl border p-3"
            style={{
              background:
                activeInterruptions.length > 0
                  ? 'color-mix(in srgb, #f59e0b 10%, var(--bg-elevated))'
                  : 'var(--bg-elevated)',
              borderColor:
                activeInterruptions.length > 0
                  ? 'color-mix(in srgb, #f59e0b 38%, transparent)'
                  : 'var(--border-subtle)'
            }}
          >
            {activeInterruptions.length > 0 ? (
              <AlertTriangle size={15} className="mt-0.5 shrink-0" style={{ color: '#f59e0b' }} />
            ) : (
              <CheckCircle2 size={15} className="mt-0.5 shrink-0" style={{ color: '#10b981' }} />
            )}
            <div className="min-w-0 flex-1">
              <div className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                Active work
              </div>
              {activeInterruptions.length > 0 ? (
                <ul className="mt-1 list-disc space-y-1 pl-4 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  {activeInterruptions.map((item, i) => (
                    <li key={i}>{item}</li>
                  ))}
                </ul>
              ) : (
                <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  No active unsent drafts or sync jobs will be interrupted.
                </p>
              )}
            </div>
          </div>

          {/* Live progress or error inside modal */}
          {(applyingUpdate || isError) && updateProgress && (
            <div
              className="rounded-xl border px-3.5 py-2.5 text-[12px]"
              style={
                isError
                  ? {
                      background: 'color-mix(in srgb, var(--danger) 12%, transparent)',
                      borderColor: 'color-mix(in srgb, var(--danger) 35%, transparent)',
                      color: 'var(--text-primary)'
                    }
                  : {
                      background: 'color-mix(in srgb, #10b981 12%, transparent)',
                      borderColor: 'color-mix(in srgb, #10b981 35%, transparent)',
                      color: 'var(--text-primary)'
                    }
              }
            >
              <div className="flex items-center gap-2">
                {isError ? (
                  <AlertTriangle size={14} style={{ color: 'var(--danger)' }} className="shrink-0" />
                ) : (
                  <Loader2 size={14} style={{ color: '#10b981' }} className="shrink-0 animate-spin" />
                )}
                <span className="font-medium">{updateProgress.error || updateProgress.message}</span>
                {pct !== undefined && !isError && (
                  <span className="ml-auto font-mono text-[11px]">{pct}%</span>
                )}
              </div>
              {pct !== undefined && !isError && (
                <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-black/20">
                  <div
                    className="h-full rounded-full transition-all"
                    style={{ width: `${pct}%`, background: '#10b981' }}
                  />
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className="flex items-center justify-end gap-2 border-t px-5 py-3"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <button
            type="button"
            disabled={isRestarting}
            onClick={closeUpdateDialog}
            className="rounded-lg border px-3.5 py-1.5 text-[12.5px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
          >
            Later
          </button>

          {updateStatus.applyMode === 'external' && updateStatus.releaseUrl ? (
            <button
              type="button"
              onClick={() => void window.glassmail.openExternal(updateStatus.releaseUrl!)}
              className="inline-flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-[12.5px] font-semibold text-white transition hover:opacity-90"
              style={{ background: 'var(--accent-btn)' }}
            >
              <ExternalLink size={13} />
              <span>View on GitHub</span>
            </button>
          ) : (
            <>
              {!updateStatus.canAutoApply && (
                <button
                  type="button"
                  disabled={checkingForUpdates || applyingUpdate}
                  onClick={() => void checkForUpdates({ channel: updateStatus.channel, force: true })}
                  className="inline-flex items-center gap-1.5 rounded-lg border px-3.5 py-1.5 text-[12.5px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                >
                  <RefreshCw size={13} className={checkingForUpdates ? 'animate-spin' : ''} />
                  <span>{checkingForUpdates ? 'Checking…' : 'Re-check'}</span>
                </button>
              )}
              <button
                type="button"
                disabled={!updateStatus.canAutoApply || applyingUpdate}
                onClick={() => void applyUpdate({ channel: updateStatus.channel })}
                className="inline-flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-[12.5px] font-semibold text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
                style={{
                  background: 'linear-gradient(135deg, #10b981, #059669)'
                }}
              >
                {applyingUpdate ? <Loader2 size={13} className="animate-spin" /> : <ArrowUpCircle size={13} />}
                <span>{applyingUpdate ? 'Updating…' : confirmLabel}</span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
