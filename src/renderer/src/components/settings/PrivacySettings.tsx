import React from 'react'
import { AlertCircle, Shield, Trash2, X } from 'lucide-react'
import type { Account, PrivacySettings } from '../../../../shared/types'
import { stripHiddenCharacters } from '../../../../../packages/shared/src/classifier'

export interface PrivacySettingsSectionProps {
  privacy: PrivacySettings
  accounts: Pick<Account, 'id' | 'provider' | 'name' | 'email'>[]
  onChange: (next: PrivacySettings) => void
}

export const PrivacySettingsSection: React.FC<PrivacySettingsSectionProps> = ({
  privacy,
  accounts,
  onChange
}) => {
  const hasOutlookLocal = accounts.some((a) => a.provider === 'outlook-local')
  const trustedSenders = Array.isArray(privacy.trustedImageSenders)
    ? privacy.trustedImageSenders.map((s) => s.trim()).filter(Boolean)
    : []

  const handleRemoveSender = (target: string) => {
    const targetLower = target.trim().toLowerCase()
    const nextSenders = trustedSenders.filter((entry) => entry.toLowerCase() !== targetLower)
    onChange({
      ...privacy,
      trustedImageSenders: nextSenders
    })
  }

  const handleRevokeAllSenders = () => {
    onChange({
      ...privacy,
      trustedImageSenders: []
    })
  }

  return (
    <div className="space-y-4">
      <label
        className="flex cursor-pointer items-center justify-between gap-4 rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div>
          <div className="text-[13px] font-semibold">Strip tracking pixels</div>
          <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
            Removes invisible 1×1 open-tracking images before rendering emails.
          </div>
        </div>
        <input
          type="checkbox"
          checked={privacy.stripTrackingPixels}
          onChange={(e) =>
            onChange({
              ...privacy,
              stripTrackingPixels: e.target.checked
            })
          }
          className="h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent)]"
        />
      </label>

      <label
        className="flex cursor-pointer items-center justify-between gap-4 rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div>
          <div className="text-[13px] font-semibold">Block remote images</div>
          <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
            Images and styling from the web stay hidden by default, so senders cannot tell when you open a message.
            Choose Load images on a message, or Always load from its sender.
          </div>
        </div>
        <input
          type="checkbox"
          checked={privacy.blockRemoteImages}
          onChange={(e) =>
            onChange({
              ...privacy,
              blockRemoteImages: e.target.checked
            })
          }
          className="h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent)]"
        />
      </label>

      {hasOutlookLocal && (
        <div
          role="note"
          data-testid="outlook-local-privacy-note"
          className="flex items-start gap-2.5 rounded-xl border p-3.5 text-[12px] leading-relaxed"
          style={{
            background: 'var(--bg-elevated)',
            borderColor: 'var(--border-strong)',
            color: 'var(--text-secondary)'
          }}
        >
          <AlertCircle size={15} className="mt-0.5 shrink-0" style={{ color: 'var(--accent-text)' }} />
          <div>
            <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
              Classic Outlook sender verification note:{' '}
            </span>
            Classic Outlook COM cannot expose <code className="font-mono text-[11.5px]">Authentication-Results</code>{' '}
            sender verification headers, so trusted-sender auto-load on Classic Outlook accounts relies on the{' '}
            <code className="font-mono text-[11.5px]">From:</code> address (and never auto-loads in Junk or Trash).
          </div>
        </div>
      )}

      <div
        className="rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <Shield size={14} className="shrink-0" style={{ color: 'var(--accent-text)' }} />
              <h3 className="text-[13px] font-semibold">Trusted Image Senders</h3>
              <span
                className="rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums"
                style={{ background: 'var(--bg-main)', color: 'var(--text-muted)' }}
              >
                {trustedSenders.length}
              </span>
            </div>
            <p className="mt-1 text-[12px]" style={{ color: 'var(--text-muted)' }}>
              Senders you allowed via &ldquo;Always load from&rdquo; will load remote images automatically when verified
              outside Junk and Trash. Remove any sender below to block their remote images again.
            </p>
          </div>
          {trustedSenders.length > 1 && (
            <button
              type="button"
              onClick={handleRevokeAllSenders}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border-strong)', color: 'var(--danger)' }}
            >
              <Trash2 size={12} />
              <span>Revoke all</span>
            </button>
          )}
        </div>

        {trustedSenders.length === 0 ? (
          <div
            data-testid="trusted-senders-empty"
            className="mt-3 rounded-lg border px-3 py-2.5 text-[12px]"
            style={{
              background: 'var(--bg-main)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-muted)'
            }}
          >
            No trusted image senders yet. Click &ldquo;Always load from…&rdquo; on a message to trust a verified sender.
          </div>
        ) : (
          <ul
            data-testid="trusted-senders-list"
            className="mt-3 divide-y overflow-hidden rounded-lg border"
            style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
          >
            {trustedSenders.map((sender) => {
              const displaySender = stripHiddenCharacters(sender)
              return (
                <li
                  key={sender.toLowerCase()}
                  className="flex items-center justify-between gap-3 px-3 py-2 text-[12.5px]"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <span className="min-w-0 truncate font-mono text-[12px]" style={{ color: 'var(--text-primary)' }}>
                    <bdi>{displaySender}</bdi>
                  </span>
                  <button
                    type="button"
                    onClick={() => handleRemoveSender(sender)}
                    aria-label={`Remove ${displaySender} from trusted image senders`}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
                  >
                    <X size={12} />
                    <span>Remove</span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}
