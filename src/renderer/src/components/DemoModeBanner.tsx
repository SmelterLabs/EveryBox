import React, { useState } from 'react'
import { useAppStore } from '../store/useAppStore'

export const DemoModeBanner: React.FC = () => {
  const accounts = useAppStore((s) => s.accounts)
  const openSettings = useAppStore((s) => s.openSettings)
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
      showToast('Cleared sample demo accounts')
    } finally {
      setClearing(false)
    }
  }

  return (
    <div
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-1.5"
      style={{
        background: 'var(--bg-elevated)',
        borderColor: 'var(--border-subtle)'
      }}
      role="region"
      aria-label="Demo mode notice"
    >
      <div className="flex items-center gap-2 text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
        <span
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ background: 'var(--accent)' }}
          aria-hidden="true"
        />
        <span>Exploring sample demo accounts</span>
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => openSettings('accounts')}
          className="rounded-lg px-3 py-1 text-[12px] font-medium text-white transition hover:opacity-90"
          style={{ background: 'var(--accent-btn)' }}
        >
          Connect Account
        </button>
        <button
          type="button"
          disabled={clearing}
          onClick={() => void handleClearDemo()}
          className="rounded-lg border px-3 py-1 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
          style={{
            borderColor: 'var(--border-strong)',
            color: 'var(--text-secondary)'
          }}
        >
          {clearing ? 'Clearing…' : 'Clear Demo Data'}
        </button>
      </div>
    </div>
  )
}
