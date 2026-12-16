import React from 'react'
import type { AppSettings } from '../../../../shared/types'
import { ToggleSwitch } from './ToggleSwitch'
import type { UpdateAndSaveFn } from './types'

interface PrivacyTabProps {
  draft: AppSettings
  updateAndSave: UpdateAndSaveFn
}

export const PrivacyTab: React.FC<PrivacyTabProps> = ({ draft, updateAndSave }) => {
  return (
    <div className="space-y-4">
      <div
        className="flex items-center justify-between gap-4 rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div>
          <div className="text-[13px] font-semibold">Strip tracking pixels</div>
          <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
            Removes invisible 1×1 open-tracking images before rendering emails.
          </div>
        </div>
        <ToggleSwitch
          checked={draft.privacy.stripTrackingPixels}
          ariaLabel="Strip tracking pixels"
          testId="privacy-strip-tracking-toggle"
          onChange={(next) =>
            void updateAndSave({
              ...draft,
              privacy: { ...draft.privacy, stripTrackingPixels: next }
            })
          }
        />
      </div>

      <div
        className="flex items-center justify-between gap-4 rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div>
          <div className="text-[13px] font-semibold">Block remote images</div>
          <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
            Images and styling from the web stay hidden, so senders cannot tell when you open a message. Choose Load
            images on a message, or Always load from its sender.
          </div>
        </div>
        <ToggleSwitch
          checked={draft.privacy.blockRemoteImages}
          ariaLabel="Block remote images"
          testId="privacy-block-remote-images-toggle"
          onChange={(next) =>
            void updateAndSave({
              ...draft,
              privacy: { ...draft.privacy, blockRemoteImages: next }
            })
          }
        />
      </div>
    </div>
  )
}
