import React, { useEffect, useState } from 'react'
import {
  ArrowLeft,
  Building2,
  Calendar,
  Layers,
  Loader2,
  Mail,
  RotateCcw,
  Server,
  Settings,
  ShieldCheck,
  Upload
} from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import { detectPresetByEmail } from '../utils/mailPresets'
import { hasClassicOutlook } from '../utils/platform'
import { CancelSignIn } from './CancelSignIn'
import { GoogleReviewNote } from './GoogleReviewNote'
import { PresetHint } from './PresetHint'
import appIcon from '../assets/icon.png'
import type { OutlookStoreInfo } from '../../../shared/types'

type QuickProvider = 'gmail' | 'microsoft' | 'imap' | 'outlook'

export const EmptyAccountsWelcome: React.FC = () => {
  const openSettings = useAppStore((s) => s.openSettings)
  const refreshAll = useAppStore((s) => s.refreshAll)
  const showToast = useAppStore((s) => s.showToast)
  const hasBuiltInGoogleClient = useAppStore((s) => Boolean(s.settings?.hasBuiltInGoogleClient))

  const [selectedProvider, setSelectedProvider] = useState<QuickProvider | null>(null)
  const [restoring, setRestoring] = useState(false)

  // Gmail quick-connect state
  const [connectingGmail, setConnectingGmail] = useState(false)
  const [importingOAuth, setImportingOAuth] = useState(false)
  const [gmailError, setGmailError] = useState<string | null>(null)

  // Microsoft quick-connect state
  const [connectingMicrosoft, setConnectingMicrosoft] = useState(false)
  const [microsoftError, setMicrosoftError] = useState<string | null>(null)

  // IMAP quick-connect state
  const [imapEmail, setImapEmail] = useState('')
  const [imapPassword, setImapPassword] = useState('')
  const [imapName, setImapName] = useState('')
  const [imapHost, setImapHost] = useState('')
  const [imapPort, setImapPort] = useState(993)
  const [smtpHost, setSmtpHost] = useState('')
  const [smtpPort, setSmtpPort] = useState(465)
  const [connectingImap, setConnectingImap] = useState(false)
  const [imapError, setImapError] = useState<string | null>(null)

  // Classic Outlook quick-connect state
  const [scanningOutlook, setScanningOutlook] = useState(false)
  const [outlookStores, setOutlookStores] = useState<OutlookStoreInfo[] | null>(null)
  const [outlookError, setOutlookError] = useState<string | null>(null)
  const [connectingOutlookEmail, setConnectingOutlookEmail] = useState<string | null>(null)

  const detectedPreset = imapEmail.includes('@') ? detectPresetByEmail(imapEmail) : null

  useEffect(() => {
    if (selectedProvider !== 'outlook') return
    let cancelled = false
    setScanningOutlook(true)
    setOutlookError(null)
    void (async () => {
      try {
        const res = await window.glassmail.listOutlookStores()
        if (cancelled) return
        if (res.available) {
          setOutlookStores(res.stores || [])
        } else {
          setOutlookStores([])
          setOutlookError(
            res.error || 'Classic Outlook Desktop was not detected on this PC.'
          )
        }
      } catch (err) {
        if (!cancelled) {
          setOutlookStores([])
          setOutlookError(err instanceof Error ? err.message : 'Could not scan Classic Outlook stores.')
        }
      } finally {
        if (!cancelled) setScanningOutlook(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [selectedProvider])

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

  const handleConnectGmail = async () => {
    if (connectingGmail) return
    setConnectingGmail(true)
    setGmailError(null)
    try {
      const res = await window.glassmail.connectGmail()
      if (res.ok) {
        await refreshAll()
        showToast(res.email ? `Connected ${res.email}` : 'Connected Gmail account')
      } else {
        setGmailError(
          res.error || 'Google sign-in needs a Desktop OAuth JSON file or Gmail Settings setup.'
        )
      }
    } catch (err) {
      setGmailError(err instanceof Error ? err.message : 'Could not start Google sign-in.')
    } finally {
      setConnectingGmail(false)
    }
  }

  const handleConnectMicrosoft = async () => {
    setConnectingMicrosoft(true)
    setMicrosoftError(null)
    try {
      const res = await window.glassmail.connectMicrosoft()
      if (res.ok) {
        await refreshAll()
        showToast(`Connected ${res.email}`)
      } else if (res.needsClientId) {
        openSettings('accounts', 'microsoft')
      } else {
        setMicrosoftError(res.error || 'Microsoft sign-in failed.')
      }
    } finally {
      setConnectingMicrosoft(false)
    }
  }

  const handleImportGoogleOAuth = async () => {
    if (importingOAuth) return
    setImportingOAuth(true)
    setGmailError(null)
    try {
      const res = await window.glassmail.importGoogleOAuthJson()
      if (res.ok) {
        showToast('Imported Google OAuth credentials — signing in…')
        await handleConnectGmail()
      } else if (!res.cancelled) {
        setGmailError(res.error || 'Could not import Google OAuth JSON.')
      }
    } catch (err) {
      setGmailError(err instanceof Error ? err.message : 'Could not import Google OAuth JSON.')
    } finally {
      setImportingOAuth(false)
    }
  }

  const handleConnectImap = async (e: React.FormEvent) => {
    e.preventDefault()
    if (connectingImap) return
    const trimmedEmail = imapEmail.trim()
    const resolvedImapHost = (detectedPreset?.imapHost || imapHost).trim()
    const resolvedImapPort = detectedPreset?.imapPort || imapPort
    const resolvedSmtpHost = (detectedPreset?.smtpHost || smtpHost).trim()
    const resolvedSmtpPort = detectedPreset?.smtpPort || smtpPort
    if (!trimmedEmail || !imapPassword) {
      setImapError('Enter your email address and password or app password.')
      return
    }
    if (!resolvedImapHost || !resolvedSmtpHost) {
      setImapError('Enter your IMAP and SMTP server hosts to connect this custom domain.')
      return
    }
    setConnectingImap(true)
    setImapError(null)
    try {
      const derivedName = imapName.trim() || trimmedEmail.split('@')[0] || 'Mail'
      const res = await window.glassmail.addImapAccount({
        name: derivedName,
        email: trimmedEmail,
        password: imapPassword,
        imapHost: resolvedImapHost,
        imapPort: resolvedImapPort,
        imapSecure: resolvedImapPort === 993,
        smtpHost: resolvedSmtpHost,
        smtpPort: resolvedSmtpPort,
        smtpSecure: resolvedSmtpPort === 465,
        ...(detectedPreset?.caldavUrl ? { caldavUrl: detectedPreset.caldavUrl } : {})
      })
      if (res.ok) {
        await refreshAll()
        if (res.sendError) showToast(`${trimmedEmail} receives mail, but sending does not work yet. ${res.sendError}`, undefined, 20_000)
        else showToast(`Connected ${trimmedEmail}`)
      } else {
        setImapError(res.error || 'Could not connect this IMAP account.')
      }
    } catch (err) {
      setImapError(err instanceof Error ? err.message : 'Could not connect this IMAP account.')
    } finally {
      setConnectingImap(false)
    }
  }

  const handleConnectOutlookStore = async (store: OutlookStoreInfo) => {
    if (connectingOutlookEmail) return
    setConnectingOutlookEmail(store.email)
    setOutlookError(null)
    try {
      const res = await window.glassmail.connectOutlookLocalAccount({
        name: store.displayName || store.email,
        email: store.email,
        storeName: store.displayName,
        ...(store.calendarPath ? { calendarPath: store.calendarPath } : {})
      })
      if (res.ok) {
        await refreshAll()
        showToast(`Connected ${store.email}`)
      } else {
        setOutlookError(res.error || 'Could not connect Outlook mailbox.')
      }
    } catch (err) {
      setOutlookError(err instanceof Error ? err.message : 'Could not connect Outlook mailbox.')
    } finally {
      setConnectingOutlookEmail(null)
    }
  }

  return (
    <div className="flex h-full flex-1 flex-col items-center justify-center overflow-y-auto px-8 py-10">
      <div
        className="w-full max-w-[540px] rounded-2xl border p-8"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        {/* Nordic Prism Brand Mark & Welcome Header */}
        <div className="text-center">
          <div
            className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl border p-2 shadow-sm"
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
            className="mt-4 text-[20px] font-semibold tracking-tight"
            style={{ color: 'var(--text-primary)' }}
          >
            Welcome to EveryBox
          </h1>
          <p className="mt-1.5 text-[13.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            Every inbox and calendar in one calm desktop app. Connect your first account to get started.
          </p>
        </div>

        {/* Concise 3-Point Value Strip */}
        {!selectedProvider && (
          <div className="mt-6 grid grid-cols-1 gap-2 sm:grid-cols-3">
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
                className="rounded-xl border px-3 py-2.5 text-left"
                style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
              >
                <div className="flex items-center gap-1.5">
                  {item.icon}
                  <span className="text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {item.title}
                  </span>
                </div>
                <p className="mt-1 text-[11px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                  {item.desc}
                </p>
              </div>
            ))}
          </div>
        )}

        {/* Step 1: Provider Selection */}
        {!selectedProvider ? (
          <div className="mt-6 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => {
                setGmailError(null)
                setSelectedProvider('gmail')
              }}
              className="flex flex-col items-center gap-1.5 rounded-xl border px-4 py-3.5 text-center transition hover:opacity-90"
              style={{
                background: 'var(--accent-btn)',
                borderColor: 'transparent',
                color: '#ffffff'
              }}
            >
              <Mail size={18} />
              <span className="text-[12px] font-semibold">Connect Gmail</span>
              <span className="text-[11px] opacity-80">Google OAuth</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setMicrosoftError(null)
                setSelectedProvider('microsoft')
              }}
              className="flex flex-col items-center gap-1.5 rounded-xl border px-4 py-3.5 text-center transition hover:bg-[var(--bg-hover)]"
              style={{
                background: 'var(--bg-main)',
                borderColor: 'var(--border-strong)',
                color: 'var(--text-primary)'
              }}
            >
              <Mail size={18} style={{ color: 'var(--accent)' }} />
              <span className="text-[12px] font-semibold">Connect Microsoft</span>
              <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                Outlook.com, Microsoft 365
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setImapError(null)
                setSelectedProvider('imap')
              }}
              className="flex flex-col items-center gap-1.5 rounded-xl border px-4 py-3.5 text-center transition hover:bg-[var(--bg-hover)]"
              style={{
                background: 'var(--bg-main)',
                borderColor: 'var(--border-strong)',
                color: 'var(--text-primary)'
              }}
            >
              <Server size={18} style={{ color: 'var(--accent)' }} />
              <span className="text-[12px] font-semibold">Connect IMAP</span>
              <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                iCloud, Fastmail, Yahoo
              </span>
            </button>

            {hasClassicOutlook && (
              <button
                type="button"
                onClick={() => {
                  setOutlookError(null)
                  setSelectedProvider('outlook')
                }}
                className="flex flex-col items-center gap-1.5 rounded-xl border px-4 py-3.5 text-center transition hover:bg-[var(--bg-hover)]"
                style={{
                  background: 'var(--bg-main)',
                  borderColor: 'var(--border-strong)',
                  color: 'var(--text-primary)'
                }}
              >
                <Building2 size={18} style={{ color: 'var(--accent)' }} />
                <span className="text-[12px] font-semibold">Classic Outlook</span>
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  Local Windows sync
                </span>
              </button>
            )}
          </div>
        ) : (
          /* Step 2: Direct Provider Quick-Connect */
          <div
            className="mt-6 rounded-xl border p-4 text-left"
            style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
          >
            <div className="mb-3 flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setSelectedProvider(null)}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                <ArrowLeft size={13} />
                Back
              </button>
              <button
                type="button"
                onClick={() => openSettings('accounts', selectedProvider)}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--accent-text)' }}
              >
                <Settings size={11} />
                Full settings
              </button>
            </div>

            {selectedProvider === 'gmail' && (
              <div className="space-y-3">
                <div>
                  <h2 className="text-[15.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    Connect Gmail
                  </h2>
                  <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                    Sign in securely in your browser to sync Gmail and Google Calendar.
                  </p>
                </div>
                {gmailError && (
                  <div
                    role="alert"
                    className="rounded-lg border px-3 py-2 text-[12px]"
                    style={{
                      background: 'var(--danger-soft, color-mix(in srgb, var(--danger) 12%, transparent))',
                      borderColor: 'var(--danger-border, color-mix(in srgb, var(--danger) 35%, transparent))',
                      color: 'var(--danger)'
                    }}
                  >
                    {gmailError}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={connectingGmail}
                    onClick={() => void handleConnectGmail()}
                    className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl px-4 py-2 text-[13.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
                    style={{ background: 'var(--accent-btn)' }}
                  >
                    {connectingGmail ? <Loader2 size={14} className="animate-spin" /> : <Mail size={14} />}
                    {connectingGmail ? 'Signing in…' : 'Sign in with Google'}
                  </button>
                  {connectingGmail && <CancelSignIn />}
                  {!hasBuiltInGoogleClient && (
                    <button
                      type="button"
                      disabled={importingOAuth}
                      onClick={() => void handleImportGoogleOAuth()}
                      className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-60"
                      style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                    >
                      <Upload size={13} />
                      {importingOAuth ? 'Importing…' : 'Import OAuth JSON'}
                    </button>
                  )}
                </div>
                {hasBuiltInGoogleClient && <GoogleReviewNote />}
                <button
                  type="button"
                  onClick={() => setSelectedProvider('imap')}
                  className="text-[12px] font-semibold hover:underline"
                  style={{ color: 'var(--accent-text)' }}
                >
                  {hasBuiltInGoogleClient ? 'Use' : 'No OAuth file? Use'} a Google App Password instead →
                </button>
              </div>
            )}

            {selectedProvider === 'microsoft' && (
              <div className="space-y-3">
                <div>
                  <h2 className="text-[15.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    Connect Outlook.com or Microsoft 365
                  </h2>
                  <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                    Sign in on Microsoft&apos;s own page to sync mail and calendar. Works with personal, work and school
                    accounts.
                  </p>
                </div>
                {microsoftError && (
                  <div
                    role="alert"
                    className="rounded-lg border px-3 py-2 text-[12px]"
                    style={{
                      background: 'var(--danger-soft, color-mix(in srgb, var(--danger) 12%, transparent))',
                      borderColor: 'var(--danger-border, color-mix(in srgb, var(--danger) 35%, transparent))',
                      color: 'var(--danger)'
                    }}
                  >
                    {microsoftError}
                  </div>
                )}
                <button
                  type="button"
                  disabled={connectingMicrosoft}
                  onClick={() => void handleConnectMicrosoft()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2 text-[13.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
                  style={{ background: 'var(--accent-btn)' }}
                >
                  {connectingMicrosoft ? <Loader2 size={14} className="animate-spin" /> : <Mail size={14} />}
                  {connectingMicrosoft ? 'Waiting for Microsoft sign-in…' : 'Sign in with Microsoft'}
                </button>
                {connectingMicrosoft && <CancelSignIn />}
              </div>
            )}

            {selectedProvider === 'imap' && (
              <form onSubmit={(e) => void handleConnectImap(e)} className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h2 className="text-[15.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      Connect IMAP account
                    </h2>
                    <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                      Enter your email and password — common providers are auto-configured.
                    </p>
                  </div>
                  {detectedPreset && (
                    <span
                      className="shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold"
                      style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                    >
                      {detectedPreset.label}
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <input
                    type="email"
                    required
                    value={imapEmail}
                    onChange={(e) => setImapEmail(e.target.value)}
                    placeholder="you@example.com"
                    aria-label="Email address"
                    className="rounded-lg border px-3 py-2 text-[12px] outline-none"
                    style={{
                      background: 'var(--bg-elevated)',
                      borderColor: 'var(--border-strong)',
                      color: 'var(--text-primary)'
                    }}
                  />
                  <input
                    type="password"
                    required
                    value={imapPassword}
                    onChange={(e) => setImapPassword(e.target.value)}
                    placeholder="Password or App Password"
                    aria-label="Password or App Password"
                    className="rounded-lg border px-3 py-2 text-[12px] outline-none"
                    style={{
                      background: 'var(--bg-elevated)',
                      borderColor: 'var(--border-strong)',
                      color: 'var(--text-primary)'
                    }}
                  />
                </div>

                <PresetHint preset={detectedPreset ?? undefined} />

                {imapEmail.includes('@') && !detectedPreset && (
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      value={imapHost}
                      onChange={(e) => setImapHost(e.target.value)}
                      placeholder="IMAP host (imap.example.com)"
                      aria-label="IMAP host"
                      className="rounded-lg border px-3 py-1.5 text-[12px] outline-none"
                      style={{
                        background: 'var(--bg-elevated)',
                        borderColor: 'var(--border-strong)',
                        color: 'var(--text-primary)'
                      }}
                    />
                    <input
                      type="text"
                      value={smtpHost}
                      onChange={(e) => setSmtpHost(e.target.value)}
                      placeholder="SMTP host (smtp.example.com)"
                      aria-label="SMTP host"
                      className="rounded-lg border px-3 py-1.5 text-[12px] outline-none"
                      style={{
                        background: 'var(--bg-elevated)',
                        borderColor: 'var(--border-strong)',
                        color: 'var(--text-primary)'
                      }}
                    />
                    <input
                      type="number"
                      value={imapPort}
                      onChange={(e) => setImapPort(Number(e.target.value) || 993)}
                      placeholder="IMAP port"
                      aria-label="IMAP port"
                      className="rounded-lg border px-3 py-1.5 text-[12px] outline-none"
                      style={{
                        background: 'var(--bg-elevated)',
                        borderColor: 'var(--border-strong)',
                        color: 'var(--text-primary)'
                      }}
                    />
                    <input
                      type="number"
                      value={smtpPort}
                      onChange={(e) => setSmtpPort(Number(e.target.value) || 465)}
                      placeholder="SMTP port"
                      aria-label="SMTP port"
                      className="rounded-lg border px-3 py-1.5 text-[12px] outline-none"
                      style={{
                        background: 'var(--bg-elevated)',
                        borderColor: 'var(--border-strong)',
                        color: 'var(--text-primary)'
                      }}
                    />
                  </div>
                )}

                <input
                  type="text"
                  value={imapName}
                  onChange={(e) => setImapName(e.target.value)}
                  placeholder="Account label (optional, e.g. Work or Personal)"
                  aria-label="Account label"
                  className="w-full rounded-lg border px-3 py-1.5 text-[12px] outline-none"
                  style={{
                    background: 'var(--bg-elevated)',
                    borderColor: 'var(--border-strong)',
                    color: 'var(--text-primary)'
                  }}
                />

                {imapError && (
                  <div
                    role="alert"
                    className="rounded-lg border px-3 py-2 text-[12px]"
                    style={{
                      background: 'var(--danger-soft, color-mix(in srgb, var(--danger) 12%, transparent))',
                      borderColor: 'var(--danger-border, color-mix(in srgb, var(--danger) 35%, transparent))',
                      color: 'var(--danger)'
                    }}
                  >
                    {imapError}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={connectingImap}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2 text-[13.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
                  style={{ background: 'var(--accent-btn)' }}
                >
                  {connectingImap && <Loader2 size={14} className="animate-spin" />}
                  {connectingImap ? 'Connecting…' : 'Connect IMAP account'}
                </button>
              </form>
            )}

            {selectedProvider === 'outlook' && (
              <div className="space-y-3">
                <div>
                  <h2 className="text-[15.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    Connect Classic Outlook
                  </h2>
                  <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                    Sync mail and calendars directly from your local Windows Classic Outlook profile.
                  </p>
                </div>

                {scanningOutlook ? (
                  <div className="flex items-center gap-2 py-3 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                    <Loader2 size={14} className="animate-spin" style={{ color: 'var(--accent)' }} />
                    Scanning local Outlook profiles…
                  </div>
                ) : outlookStores && outlookStores.length > 0 ? (
                  <div className="space-y-2">
                    {outlookStores.map((store) => (
                      <div
                        key={store.storeId || store.email}
                        className="flex items-center justify-between gap-3 rounded-xl border px-3 py-2.5"
                        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
                      >
                        <div className="min-w-0">
                          <div className="truncate text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                            {store.displayName || store.email}
                          </div>
                          <div className="truncate text-[11px]" style={{ color: 'var(--text-muted)' }}>
                            {store.email}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={Boolean(connectingOutlookEmail)}
                          onClick={() => void handleConnectOutlookStore(store)}
                          className="shrink-0 rounded-xl px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
                          style={{ background: 'var(--accent-btn)' }}
                        >
                          {connectingOutlookEmail === store.email ? 'Connecting…' : 'Connect'}
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                    {outlookError || 'No local Classic Outlook mailboxes were found.'}
                  </p>
                )}

                {outlookError && outlookStores && outlookStores.length > 0 && (
                  <div
                    role="alert"
                    className="rounded-lg border px-3 py-2 text-[12px]"
                    style={{
                      background: 'var(--danger-soft, color-mix(in srgb, var(--danger) 12%, transparent))',
                      borderColor: 'var(--danger-border, color-mix(in srgb, var(--danger) 35%, transparent))',
                      color: 'var(--danger)'
                    }}
                  >
                    {outlookError}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Footer Actions */}
        <div
          className="mt-5 flex flex-wrap items-center justify-center gap-4 border-t pt-4"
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
