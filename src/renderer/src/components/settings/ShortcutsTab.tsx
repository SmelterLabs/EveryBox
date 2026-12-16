import React, { useEffect, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { isMac } from '../../utils/platform'
import {
  SHORTCUT_DEFINITIONS,
  eventToCombo,
  formatComboForDisplay,
  getDefaultShortcut,
  getEffectiveShortcut
} from '../../utils/shortcuts'
import type { AppSettings, ShortcutActionId } from '../../../../shared/types'
import type { ShowToastFn, UpdateAndSaveFn } from './types'

interface ShortcutsTabProps {
  draft: AppSettings
  updateAndSave: UpdateAndSaveFn
  showToast: ShowToastFn
  onRecordingChange: (recording: boolean) => void
}

export const ShortcutsTab: React.FC<ShortcutsTabProps> = ({
  draft,
  updateAndSave,
  showToast,
  onRecordingChange
}) => {
  const [recordingShortcutId, setRecordingShortcutId] = useState<ShortcutActionId | null>(null)

  useEffect(() => {
    onRecordingChange(Boolean(recordingShortcutId))
    return () => onRecordingChange(false)
  }, [recordingShortcutId, onRecordingChange])

  useEffect(() => {
    if (!recordingShortcutId) return
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') {
        setRecordingShortcutId(null)
        return
      }
      const combo = eventToCombo(e)
      if (!combo) return
      const next: AppSettings = {
        ...draft,
        shortcuts: { ...(draft.shortcuts || {}), [recordingShortcutId]: combo }
      }
      setRecordingShortcutId(null)
      void updateAndSave(next)
      showToast(`Shortcut updated to ${formatComboForDisplay(combo)}`)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [recordingShortcutId, draft, updateAndSave, showToast])

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        <div>
          <div className="text-[13px] font-semibold">
            Keyboard Shortcuts ({isMac ? 'macOS' : 'Windows'} Defaults)
          </div>
          <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            Click any shortcut to rebind it. Press Esc to cancel while recording.
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            setRecordingShortcutId(null)
            void updateAndSave({ ...draft, shortcuts: {} })
            showToast('Reset all shortcuts to defaults')
          }}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
          style={{ borderColor: 'var(--border-strong)' }}
        >
          <RotateCcw size={12} />
          Reset Defaults
        </button>
      </div>

      {(['Mail Actions', 'Navigation', 'App & Search'] as const).map((category) => (
        <div key={category} className="space-y-1.5">
          <div
            className="text-[11.5px] font-semibold uppercase tracking-wide"
            style={{ color: 'var(--text-muted)' }}
          >
            {category}
          </div>
          <div
            className="divide-y rounded-xl border"
            style={{
              background: 'var(--bg-elevated)',
              borderColor: 'var(--border-subtle)'
            }}
          >
            {SHORTCUT_DEFINITIONS.filter((d) => d.category === category).map((def) => {
              const effective = getEffectiveShortcut(def.id, draft.shortcuts)
              const isDefault = effective === getDefaultShortcut(def.id)
              const isRecording = recordingShortcutId === def.id
              return (
                <div
                  key={def.id}
                  className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <span className="text-[12.5px] font-medium">{def.label}</span>
                  <div className="flex items-center gap-1.5">
                    {!isDefault && (
                      <button
                        type="button"
                        onClick={() => {
                          const nextShortcuts = { ...(draft.shortcuts || {}) }
                          delete nextShortcuts[def.id]
                          void updateAndSave({ ...draft, shortcuts: nextShortcuts })
                        }}
                        className="rounded p-1 transition hover:bg-[var(--bg-hover)]"
                        style={{ color: 'var(--text-muted)' }}
                        title="Reset to default"
                      >
                        <RotateCcw size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setRecordingShortcutId(isRecording ? null : def.id)}
                      className="min-w-[96px] rounded-lg border px-2.5 py-1 text-center font-mono text-[12px] font-semibold transition"
                      style={{
                        background: isRecording ? 'var(--accent-soft)' : 'var(--bg-main)',
                        borderColor: isRecording ? 'var(--accent)' : 'var(--border-strong)',
                        color: isRecording ? 'var(--accent-text)' : 'var(--text-primary)'
                      }}
                      title="Click to assign a new key or combo"
                    >
                      {isRecording ? 'Press keys…' : formatComboForDisplay(effective)}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}
