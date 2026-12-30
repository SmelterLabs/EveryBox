import React from 'react'
import { ExternalLink } from 'lucide-react'
import type { MailProviderPreset } from '../utils/mailPresets'

/** What a mail provider needs before its password works here, with a link to get it. */
export const PresetHint: React.FC<{ preset?: MailProviderPreset }> = ({ preset }) => {
  if (!preset?.hint) return null
  return (
    <div
      className="rounded-lg border px-3 py-2 text-[11.5px] leading-relaxed"
      style={{
        background: 'var(--bg-main)',
        borderColor: 'var(--border-subtle)',
        color: 'var(--text-secondary)'
      }}
    >
      <p>{preset.hint}</p>
      {preset.appPasswordUrl && (
        <button
          type="button"
          onClick={() => void window.glassmail.openExternal(preset.appPasswordUrl!)}
          className="mt-1 inline-flex items-center gap-1 font-semibold hover:underline"
          style={{ color: 'var(--accent-text)' }}
        >
          Create an App Password
          <ExternalLink size={12} />
        </button>
      )}
    </div>
  )
}
