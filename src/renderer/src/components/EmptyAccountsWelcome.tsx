import React, { useState } from 'react'
import { Calendar, Layers, RotateCcw, Settings, ShieldCheck } from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import { useAddAccountDraft } from '../store/addAccountDraft'
import { AddAccountForm } from './AddAccountForm'
import appIcon from '../assets/icon.png'

export const EmptyAccountsWelcome: React.FC = () => {
  const accounts = useAppStore((s) => s.accounts)
  const settings = useAppStore((s) => s.settings)
  const openSettings = useAppStore((s) => s.openSettings)
  const refreshAll = useAppStore((s) => s.refreshAll)
  const showToast = useAppStore((s) => s.showToast)
  const step = useAddAccountDraft((s) => s.step)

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
    <div className="flex h-full min-h-0 flex-1 flex-col items-center overflow-y-auto px-4 py-6 sm:px-8 sm:py-8">
      <div
        className="my-auto w-full max-w-[540px] rounded-2xl border p-5 sm:p-8"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        {/* Nordic Prism Brand Mark & Welcome Header */}
        <div className="text-center">
          <div
            className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border p-2 shadow-sm sm:h-14 sm:w-14"
            style={{
              background: 'var(--bg-main)',
              borderColor: 'var(--border-strong)'
            }}
          >
            <img
              src={appIcon}
              alt="EveryBox"
              draggable={false}
              className="h-full w-full object-contain"
            />
          </div>
          <h1
            className="mt-3 text-[19px] font-semibold tracking-tight sm:mt-4 sm:text-[20px]"
            style={{ color: 'var(--text-primary)' }}
          >
            Welcome to EveryBox
          </h1>
          <p className="mt-1 text-[13px] leading-relaxed sm:text-[13.5px]" style={{ color: 'var(--text-secondary)' }}>
            Every inbox and calendar in one calm desktop app. Connect your first account to get started.
          </p>
        </div>

        {/* Concise 3-Point Value Strip (shown on the first step) */}
        {step === 'email' && (
          <div className="mt-5 grid grid-cols-1 gap-2 sm:grid-cols-3">
            {[
              {
                icon: <Layers size={14} style={{ color: 'var(--accent)' }} />,
                title: 'Multi-account focus',
                desc: 'Blend or solo accounts in one click'
              },
              {
                icon: <Calendar size={14} style={{ color: 'var(--success)' }} />,
                title: 'Combined calendar',
                desc: 'Every schedule and invite in one view'
              },
              {
                icon: <ShieldCheck size={14} style={{ color: 'var(--accent-text)' }} />,
                title: 'Private AI, $0 extra',
                desc: 'Local models or your own API keys'
              }
            ].map((item) => (
              <div
                key={item.title}
                className="rounded-xl border px-3 py-2 text-left"
                style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
              >
                <div className="flex items-center gap-1.5">
                  {item.icon}
                  <span className="text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {item.title}
                  </span>
                </div>
                <p className="mt-0.5 text-[11px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                  {item.desc}
                </p>
              </div>
            ))}
          </div>
        )}

        {/* Shared Add-Account Flow */}
        <div
          className="mt-5 rounded-xl border p-4"
          style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
        >
          <AddAccountForm
            context="welcome"
            accounts={accounts}
            settings={settings}
            onOpenSelfSetup={() => openSettings('accounts', 'developer')}
            refreshAll={refreshAll}
            showToast={showToast}
          />
        </div>

        {/* Footer Actions */}
        <div
          className="mt-4 flex flex-wrap items-center justify-center gap-4 border-t pt-3.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <button
            type="button"
            disabled={restoring}
            onClick={() => void handleRestoreDemo()}
            className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
            style={{ color: 'var(--text-secondary)' }}
          >
            <RotateCcw size={13} />
            {restoring ? 'Restoring demo data…' : 'Restore demo data'}
          </button>
          <button
            type="button"
            onClick={() => openSettings('accounts')}
            className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <Settings size={13} />
            Open Settings
          </button>
        </div>
      </div>
    </div>
  )
}
