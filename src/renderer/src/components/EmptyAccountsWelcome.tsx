import React, { useState } from 'react'
import { Building2, Mail, RotateCcw, Server } from 'lucide-react'
import { useAppStore } from '../store/useAppStore'

export const EmptyAccountsWelcome: React.FC = () => {
  const openSettings = useAppStore((s) => s.openSettings)
  const refreshAll = useAppStore((s) => s.refreshAll)
  const showToast = useAppStore((s) => s.showToast)
  const [restoring, setRestoring] = useState(false)

  const handleRestoreDemo = async () => {
    if (restoring) return
    setRestoring(true)
    try {
      await window.glassmail.restoreDemoAccounts()
      await refreshAll()
      showToast('Restored sample demo accounts')
    } finally {
      setRestoring(false)
    }
  }

  return (
    <div className="flex h-full flex-1 flex-col items-center justify-center overflow-y-auto px-8 py-12">
      <div
        className="w-full max-w-lg rounded-2xl border p-8 text-center"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div
          className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border"
          style={{
            background: 'var(--bg-main)',
            borderColor: 'var(--border-strong)',
            color: 'var(--accent)'
          }}
        >
          <Mail size={22} />
        </div>
        <h1 className="mt-4 text-[22px] font-semibold tracking-tight" style={{ color: 'var(--text-primary)' }}>
          Welcome to EveryBox
        </h1>
        <p className="mt-1.5 text-[13.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
          Connect your first email account to bring every inbox and calendar into one calm place.
        </p>

        <div className="mt-6 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          <button
            type="button"
            onClick={() => openSettings('accounts', 'gmail')}
            className="flex flex-col items-center gap-2 rounded-xl border px-4 py-3.5 text-center transition hover:opacity-90"
            style={{
              background: 'var(--accent-btn)',
              borderColor: 'transparent',
              color: '#ffffff'
            }}
          >
            <Mail size={18} />
            <span className="text-[12.5px] font-semibold">Connect Gmail</span>
          </button>

          <button
            type="button"
            onClick={() => openSettings('accounts', 'imap')}
            className="flex flex-col items-center gap-2 rounded-xl border px-4 py-3.5 text-center transition hover:bg-[var(--bg-hover)]"
            style={{
              background: 'var(--bg-main)',
              borderColor: 'var(--border-strong)',
              color: 'var(--text-primary)'
            }}
          >
            <Server size={18} style={{ color: 'var(--accent)' }} />
            <span className="text-[12.5px] font-semibold">Connect IMAP</span>
          </button>

          <button
            type="button"
            onClick={() => openSettings('accounts', 'outlook')}
            className="flex flex-col items-center gap-2 rounded-xl border px-4 py-3.5 text-center transition hover:bg-[var(--bg-hover)]"
            style={{
              background: 'var(--bg-main)',
              borderColor: 'var(--border-strong)',
              color: 'var(--text-primary)'
            }}
          >
            <Building2 size={18} style={{ color: 'var(--accent)' }} />
            <span className="text-[12.5px] font-semibold">Classic Outlook</span>
          </button>
        </div>

        <div className="mt-5 border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
          <button
            type="button"
            disabled={restoring}
            onClick={() => void handleRestoreDemo()}
            className="inline-flex items-center gap-1.5 text-[12.5px] font-medium transition hover:underline disabled:opacity-50"
            style={{ color: 'var(--text-secondary)' }}
          >
            <RotateCcw size={13} />
            {restoring ? 'Restoring demo data…' : 'Restore demo data'}
          </button>
        </div>
      </div>
    </div>
  )
}
