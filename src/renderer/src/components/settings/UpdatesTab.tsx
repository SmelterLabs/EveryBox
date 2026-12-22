import { regionLocale } from '../../../../shared/region'
import React from 'react'
import { ArrowUpCircle, Check, GitBranch, RefreshCw, Server } from 'lucide-react'
import type { AppSettings, AppUpdateStatus, AppVersionInfo, UpdateChannel } from '../../../../shared/types'
import type { CompanionStatus, UpdateAndSaveFn } from './types'

interface UpdatesTabProps {
  draft: AppSettings
  runningVersionDisplay: string
  selectedUpdateChannel: UpdateChannel
  versionInfo: AppVersionInfo | null
  updateStatus: AppUpdateStatus | null
  checkingForUpdates: boolean
  companionStatus: CompanionStatus | null
  updateAndSave: UpdateAndSaveFn
  checkForUpdates: (opts?: { channel?: UpdateChannel; force?: boolean; silent?: boolean }) => Promise<AppUpdateStatus | null>
  openUpdateDialog: () => void
}

export const UpdatesTab: React.FC<UpdatesTabProps> = ({
  draft,
  runningVersionDisplay,
  selectedUpdateChannel,
  versionInfo,
  updateStatus,
  checkingForUpdates,
  companionStatus,
  updateAndSave,
  checkForUpdates,
  openUpdateDialog
}) => {
  return (
    <div className="space-y-5">
      {/* Running Version (separated from connected services) */}
      <div
        className="rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div
              className="text-[11px] font-semibold uppercase tracking-wider"
              style={{ color: 'var(--text-muted)' }}
            >
              EveryBox Desktop
            </div>
            <div
              data-testid="settings-running-version"
              className="mt-1 font-mono text-[15px] font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              {runningVersionDisplay}
            </div>
            <div className="mt-1 text-[12px]" style={{ color: 'var(--text-muted)' }}>
              {versionInfo?.isGitCheckout
                ? `Running from local git checkout${versionInfo.gitBranch ? ` (${versionInfo.gitBranch})` : ''}`
                : 'Installed desktop build'}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={checkingForUpdates}
              onClick={() => void checkForUpdates({ channel: selectedUpdateChannel, force: true })}
              className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-60"
              style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
            >
              <RefreshCw size={12} className={checkingForUpdates ? 'animate-spin' : ''} />
              <span>{checkingForUpdates ? 'Checking…' : 'Check for updates'}</span>
            </button>

            {updateStatus?.updateAvailable && (
              <button
                type="button"
                onClick={openUpdateDialog}
                className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-semibold text-white transition hover:brightness-110"
                style={{
                  background: 'var(--success)',
                  boxShadow: '0 2px 10px color-mix(in srgb, var(--success) 35%, transparent)'
                }}
              >
                <ArrowUpCircle size={13} />
                <span>Update available</span>
              </button>
            )}
          </div>
        </div>

        {/* Update Status Summary */}
        <div
          className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-[12px]"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div>
            {updateStatus?.error ? (
              <span style={{ color: 'var(--danger)' }}>{updateStatus.error}</span>
            ) : updateStatus?.updateAvailable ? (
              <span className="font-medium" style={{ color: 'var(--success)' }}>
                {updateStatus.channel === 'main' && updateStatus.restartRequired
                  ? `${updateStatus.commitsBehind} newer commit${updateStatus.commitsBehind === 1 ? ' is' : 's are'} already in your checkout. Restart to run ${updateStatus.commitsBehind === 1 ? 'it' : 'them'}.`
                  : updateStatus.channel === 'main'
                  ? `${updateStatus.commitsBehind} commit${updateStatus.commitsBehind === 1 ? '' : 's'} behind origin/main${updateStatus.targetSha ? ` (${updateStatus.targetSha})` : ''}`
                  : `New release ready: ${updateStatus.targetVersion || `v${updateStatus.latestVersion}`}`}
              </span>
            ) : updateStatus ? (
              <span style={{ color: 'var(--text-secondary)' }}>
                Up to date on the <span className="font-medium capitalize">{updateStatus.channel}</span> channel.
              </span>
            ) : (
              <span style={{ color: 'var(--text-muted)' }}>Not checked yet in this session.</span>
            )}
          </div>
          {updateStatus?.checkedAt && (
            <span className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
              Last checked{' '}
              {new Date(updateStatus.checkedAt).toLocaleTimeString(regionLocale(), { hour: 'numeric', minute: '2-digit' })}
            </span>
          )}
        </div>
      </div>

      {/* Update Channel Toggle */}
      <div>
        <h4 className="mb-1 text-[13px] font-semibold">Update Channel</h4>
        <p className="mb-3 text-[12px]" style={{ color: 'var(--text-muted)' }}>
          Choose whether EveryBox tracks tested Stable releases or bleeding-edge commits on Main.
        </p>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {(
            [
              {
                id: 'stable' as const,
                title: 'Stable',
                badge: 'Default',
                description:
                  'Tagged GitHub Releases with tested Windows installers. Recommended for everyday use.'
              },
              {
                id: 'main' as const,
                title: 'Main',
                badge: 'Bleeding-edge',
                description:
                  'Tracks the latest commits on main. Supports automatic pull, rebuild, and relaunch from a clean git checkout.'
              }
            ] as const
          ).map((option) => {
            const active = selectedUpdateChannel === option.id
            return (
              <button
                key={option.id}
                type="button"
                data-testid={`update-channel-${option.id}`}
                aria-pressed={active}
                onClick={() => {
                  if (active) return
                  void updateAndSave({ ...draft, updateChannel: option.id })
                  void checkForUpdates({ channel: option.id, force: true, silent: true })
                }}
                className="flex flex-col items-start rounded-xl border p-3.5 text-left transition hover:bg-[var(--bg-hover)]"
                style={{
                  background: active ? 'var(--bg-selected)' : 'var(--bg-elevated)',
                  borderColor: active ? 'var(--accent)' : 'var(--border-subtle)'
                }}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold">
                    {option.id === 'main' ? (
                      <GitBranch size={13} style={{ color: active ? 'var(--accent-text)' : 'var(--text-muted)' }} />
                    ) : (
                      <Check size={13} style={{ color: active ? 'var(--accent-text)' : 'var(--text-muted)' }} />
                    )}
                    <span>{option.title}</span>
                  </span>
                  <span
                    className="rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                    style={{
                      background: active ? 'var(--accent-soft)' : 'var(--bg-main)',
                      color: active ? 'var(--accent-text)' : 'var(--text-muted)'
                    }}
                  >
                    {option.badge}
                  </span>
                </div>
                <p className="mt-1.5 text-[12px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
                  {option.description}
                </p>
              </button>
            )
          })}
        </div>
      </div>

      {/* Connected Services (displayed separately from app version per doctrine) */}
      <div
        className="rounded-xl border p-3.5"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="mb-2 flex items-center gap-2 text-[12px] font-semibold">
          <Server size={13} style={{ color: 'var(--text-muted)' }} />
          <span>Connected Services</span>
        </div>
        <div className="flex items-center justify-between text-[12px]">
          <span style={{ color: 'var(--text-secondary)' }}>Mobile Companion Bridge</span>
          <span
            className="rounded-full px-2 py-0.5 text-[11px] font-medium"
            style={
              companionStatus?.running
                ? {
                    background: 'var(--success-soft, color-mix(in srgb, var(--success) 16%, transparent))',
                    color: 'var(--success)'
                  }
                : { background: 'var(--bg-main)', color: 'var(--text-muted)' }
            }
          >
            {companionStatus?.running ? `Running (port ${companionStatus.port})` : 'Off'}
          </span>
        </div>
      </div>
    </div>
  )
}
