import React, { useState } from 'react'
import { useAppStore } from '../store/useAppStore'

export const DemoModeBanner: React.FC = () => {
  const accounts = useAppStore((s) => s.accounts)
  const openSettings = useAppStore((s) => s.openSettings)
  const setActiveView = useAppStore((s) => s.setActiveView)
  const refreshAll = useAppStore((s) => s.refreshAll)
  const showToast = useAppStore((s) => s.showToast)
  const [clearing, setClearing] = useState(false)

  const hasDemo = accounts.some((a) => a.isDemo)
  if (!hasDemo) return null

  const handleClearDemo = async () => {
    if (clearing) return
    setClearing(true)
    try {
      await window.glassmail.clearDemoAccounts()
      await refreshAll()
      if (useAppStore.getState().accounts.length === 0) {
        setActiveView('mail')
      }
      showToast('Cleared sample mail')
    } finally {
      setClearing(false)
    }
  }

  return (
    <div
      className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b px-4 py-2"
      style={{
        background: 'var(--accent-soft)',
        borderColor: 'color-mix(in srgb, var(--accent) 26%, var(--border-subtle))'
      }}
      role="region"
      aria-label="Sample mail notice"
    >
      <div className="flex flex-wrap items-center gap-2.5 text-[12px]" style={{ color: 'var(--text-primary)' }}>
        <span
          className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold tracking-wide text-white"
          style={{ background: 'var(--accent-btn)' }}
        >
          Sample Mail
        </span>
        <span style={{ color: 'var(--text-secondary)' }}>
          You are looking at made-up sample mail. Nothing here is from a real account.
        </span>
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => openSettings('accounts', 'add')}
          className="rounded-xl px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90"
          style={{ background: 'var(--accent-btn)' }}
        >
          Connect your email
        </button>
        <button
          type="button"
          disabled={clearing}
          onClick={() => void handleClearDemo()}
          className="rounded-lg border px-3 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
          style={{
            background: 'var(--bg-main)',
            borderColor: 'var(--border-strong)',
            color: 'var(--text-secondary)'
          }}
        >
          {clearing ? 'Clearing…' : 'Clear sample mail'}
        </button>
      </div>
    </div>
  )
}
