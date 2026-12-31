import React from 'react'
import { Loader2 } from 'lucide-react'
import type { Account, AccountSyncProgress } from '../../../shared/types'

export interface ArrivingAccountInfo {
  account: Account
  progress?: AccountSyncProgress
}

/**
 * Returns visible real accounts that are still performing their initial sync (never finished a sync yet).
 */
export function getArrivingAccounts(
  accounts: Account[],
  activeAccountIds: string[],
  syncProgress: Record<string, AccountSyncProgress>
): ArrivingAccountInfo[] {
  const scoped =
    activeAccountIds.length > 0 ? accounts.filter((a) => activeAccountIds.includes(a.id)) : accounts
  const arriving: ArrivingAccountInfo[] = []
  for (const account of scoped) {
    if (account.isDemo || !account.isEnabled) continue
    if (account.lastSyncAt) continue
    const progress = syncProgress[account.id]
    if (account.syncStatus === 'syncing' || (progress && !progress.done)) {
      arriving.push({ account, progress })
    }
  }
  return arriving
}

export function formatArrivingSummary(info: ArrivingAccountInfo): string {
  const count = info.progress?.messagesArrived ?? 0
  if (count > 0) {
    return `Loading mail for ${info.account.email} — ${count.toLocaleString()} message${count === 1 ? '' : 's'} so far…`
  }
  return `Connecting to ${info.account.email} and checking for recent mail…`
}

/**
 * Shown in place of an empty mailbox message while a newly connected account's first sync is still arriving.
 */
export const MailArrivingEmptyState: React.FC<{ arriving: ArrivingAccountInfo[] }> = ({ arriving }) => {
  if (arriving.length === 0) return null
  return (
    <div
      data-testid="mail-arriving-state"
      role="status"
      aria-live="polite"
      className="mx-auto mt-10 max-w-[340px] rounded-xl border px-5 py-4 text-center"
      style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
    >
      <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-full" style={{ background: 'var(--accent-soft)' }}>
        <Loader2 size={18} className="animate-spin" style={{ color: 'var(--accent)' }} />
      </div>
      <p className="mt-3 text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
        Your mail is arriving
      </p>
      <div className="mt-1.5 space-y-1">
        {arriving.map((info) => (
          <p
            key={info.account.id}
            className="text-[12px] leading-relaxed tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            {formatArrivingSummary(info)}
          </p>
        ))}
      </div>
    </div>
  )
}

/**
 * Compact inline banner shown at the top of a message list while messages are streaming in on an initial sync.
 */
export const MailArrivingBanner: React.FC<{ arriving: ArrivingAccountInfo[] }> = ({ arriving }) => {
  if (arriving.length === 0) return null
  const primary = arriving[0]
  return (
    <div
      data-testid="mail-arriving-banner"
      role="status"
      aria-live="polite"
      className="flex shrink-0 items-center gap-2 border-b px-3 py-2 text-[12px] tabular-nums"
      style={{
        background: 'var(--accent-soft)',
        borderColor: 'var(--border-subtle)',
        color: 'var(--text-primary)'
      }}
    >
      <Loader2 size={13} className="shrink-0 animate-spin" style={{ color: 'var(--accent)' }} />
      <span className="truncate">{formatArrivingSummary(primary)}</span>
    </div>
  )
}
