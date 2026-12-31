import React, { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight, ExternalLink, Mail, Plus, RotateCcw, Trash2, Upload } from 'lucide-react'
import { AccountBadge, isCustomAccountIcon, resizeImageFileToIconDataUrl } from '../AccountIcon'
import { detectPresetByEmail, MAIL_PROVIDER_PRESETS, type MailProviderPreset } from '../../utils/mailPresets'
import { hasClassicOutlook } from '../../utils/platform'
import { CancelSignIn } from '../CancelSignIn'
import { GoogleReviewNote } from '../GoogleReviewNote'
import { PresetHint } from '../PresetHint'
import {
  extractPlainTextFromHtml,
  isAccountSignatureEnabled,
  plainTextToRichHtml,
  sanitizeRichHtml
} from '../../utils/composerHtml'
import type { Account, AppSettings, OutlookStoreInfo } from '../../../../shared/types'
import { ToggleSwitch } from './ToggleSwitch'
import type { ShowToastFn, UpdateAndSaveFn } from './types'

interface AccountsTabProps {
  draft: AppSettings
  setDraft: React.Dispatch<React.SetStateAction<AppSettings | null>>
  accounts: Account[]
  initialSection?: 'add' | 'gmail' | 'microsoft' | 'imap' | 'outlook' | null
  settingsOpen: boolean
  updateAndSave: UpdateAndSaveFn
  refreshAll: () => Promise<void>
  showToast: ShowToastFn
}

function renderSignatureInputToHtml(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (/<(?:p|div|br|strong|b|em|i|u|a|span|table|img|ul|ol|li|h[1-6]|hr)\b/i.test(trimmed)) {
    return sanitizeRichHtml(trimmed)
  }
  return plainTextToRichHtml(trimmed)
}

export const AccountsTab: React.FC<AccountsTabProps> = ({
  draft,
  setDraft,
  accounts,
  initialSection,
  settingsOpen,
  updateAndSave,
  refreshAll,
  showToast
}) => {
  // Gmail OAuth
  const [connectingGmail, setConnectingGmail] = useState(false)
  const [importingOAuthJson, setImportingOAuthJson] = useState(false)
  const [showOAuthFields, setShowOAuthFields] = useState(false)
  const hasOwnGoogleClient = Boolean(
    draft.googleOAuthClientId?.trim() && (draft.googleOAuthClientSecret?.trim() || draft.hasGoogleOAuthClientSecret)
  )
  const canSignInWithGoogle = hasOwnGoogleClient || Boolean(draft.hasBuiltInGoogleClient)
  const [showOAuthGuide, setShowOAuthGuide] = useState(!canSignInWithGoogle)
  const [gmailSetupHint, setGmailSetupHint] = useState<string | null>(null)

  // Microsoft sign-in
  const [connectingMicrosoft, setConnectingMicrosoft] = useState(false)
  const [microsoftError, setMicrosoftError] = useState<string | null>(null)
  const [showMicrosoftClientId, setShowMicrosoftClientId] = useState(Boolean(draft.microsoftOAuthClientId))

  const gmailSectionRef = useRef<HTMLDivElement>(null)
  const microsoftSectionRef = useRef<HTMLDivElement>(null)
  const outlookSectionRef = useRef<HTMLDivElement>(null)
  const imapSectionRef = useRef<HTMLDivElement>(null)

  // Add IMAP form
  const [showImapForm, setShowImapForm] = useState(initialSection === 'imap')
  const [selectedPresetId, setSelectedPresetId] = useState<string>('custom')
  const [showImapAdvanced, setShowImapAdvanced] = useState(false)
  const [imapName, setImapName] = useState('')
  const [imapEmail, setImapEmail] = useState('')
  const [imapPass, setImapPass] = useState('')
  const [imapHost, setImapHost] = useState('')
  const [imapPort, setImapPort] = useState(993)
  const [smtpHost, setSmtpHost] = useState('')
  const [smtpPort, setSmtpPort] = useState(465)
  const [caldavUrl, setCaldavUrl] = useState('')
  const [icsFeedUrl, setIcsFeedUrl] = useState('')
  const [addingImap, setAddingImap] = useState(false)
  const [imapError, setImapError] = useState<string | null>(null)

  // Classic Outlook Desktop local sync
  const [scanningOutlookStores, setScanningOutlookStores] = useState(false)
  const [outlookStores, setOutlookStores] = useState<OutlookStoreInfo[] | null>(null)
  const [outlookStoreError, setOutlookStoreError] = useState<string | null>(null)
  const [connectingOutlookEmail, setConnectingOutlookEmail] = useState<string | null>(null)

  // Contact autocomplete deep harvest
  const [contactCount, setContactCount] = useState<number | null>(null)
  const [harvestingContacts, setHarvestingContacts] = useState(false)
  const [pendingContactPrompt, setPendingContactPrompt] = useState<{ accountId?: string; email: string } | null>(null)

  // Per-account email signatures
  const [sigAccountId, setSigAccountId] = useState<string>('')
  const [sigInput, setSigInput] = useState<string>('')
  const [savingSig, setSavingSig] = useState(false)

  const selectedSigAccount = accounts.find((a) => a.id === sigAccountId) || accounts[0] || null

  useEffect(() => {
    if (!initialSection) return
    if (initialSection === 'imap') {
      setShowImapForm(true)
    }
    requestAnimationFrame(() => {
      if (initialSection === 'add') {
        gmailSectionRef.current?.scrollIntoView({ block: 'start' })
      } else if (initialSection === 'gmail') {
        gmailSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      } else if (initialSection === 'microsoft') {
        microsoftSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      } else if (initialSection === 'imap') {
        imapSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      } else if (initialSection === 'outlook') {
        outlookSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      }
    })
  }, [initialSection])

  useEffect(() => {
    if (!selectedSigAccount) {
      setSigInput('')
      return
    }
    if (sigAccountId !== selectedSigAccount.id) {
      setSigAccountId(selectedSigAccount.id)
    }
    const raw = selectedSigAccount.signatureHtml || ''
    if (!raw.trim()) {
      setSigInput('')
    } else if (/<(?:strong|b|em|i|u|a|span|table|img|ul|ol|h[1-6])\b/i.test(raw)) {
      setSigInput(sanitizeRichHtml(raw))
    } else {
      setSigInput(extractPlainTextFromHtml(raw))
    }
  }, [selectedSigAccount?.id, selectedSigAccount?.signatureHtml, settingsOpen, sigAccountId])

  useEffect(() => {
    void window.glassmail
      .getContactCount()
      .then((c) => setContactCount(c))
      .catch(() => {})
  }, [accounts.length])

  const runContactHarvest = async (accountId?: string, emailLabel?: string) => {
    setHarvestingContacts(true)
    try {
      const res = await window.glassmail.harvestContacts(accountId)
      setContactCount(res.totalContacts)
      setPendingContactPrompt(null)
      if (res.ok) {
        showToast(
          emailLabel
            ? `Imported ${res.imported} contacts from ${emailLabel} (${res.totalContacts} total)`
            : `Imported ${res.imported} past contacts across your accounts (${res.totalContacts} total)`
        )
      } else {
        const firstErr = res.byAccount.find((b) => b.error)?.error
        showToast(firstErr || 'Could not import contacts from this account')
      }
    } finally {
      setHarvestingContacts(false)
    }
  }

  const applyImapPreset = (preset: MailProviderPreset) => {
    setSelectedPresetId(preset.id)
    setShowImapForm(true)
    setImapError(null)
    setImapHost(preset.imapHost)
    setImapPort(preset.imapPort)
    setSmtpHost(preset.smtpHost)
    setSmtpPort(preset.smtpPort)
    if (preset.caldavUrl !== undefined) {
      setCaldavUrl(preset.caldavUrl)
    } else {
      setCaldavUrl('')
    }
    // A name the person typed stays; one filled in by another provider's button does not
    if (!imapName || MAIL_PROVIDER_PRESETS.some((p) => p.label === imapName)) {
      setImapName(preset.id === 'custom' ? '' : preset.label)
    }
  }

  const handleImportOAuthJson = async () => {
    if (importingOAuthJson) return
    setImportingOAuthJson(true)
    try {
      const res = await window.glassmail.importGoogleOAuthJson()
      if (res.cancelled) return
      if (res.ok && res.clientId) {
        setDraft((prev) =>
          prev
            ? {
                ...prev,
                googleOAuthClientId: res.clientId,
                googleOAuthClientSecret: '',
                hasGoogleOAuthClientSecret: true
              }
            : prev
        )
        setGmailSetupHint(null)
        setShowOAuthFields(false)
        setShowOAuthGuide(false)
        await refreshAll()
        showToast('Imported Google OAuth credentials — ready to sign in')
      } else {
        setGmailSetupHint(res.error || 'Could not import Google OAuth JSON')
      }
    } finally {
      setImportingOAuthJson(false)
    }
  }

  const openGmailImapFallback = () => {
    const gmailPreset = MAIL_PROVIDER_PRESETS.find((p) => p.id === 'gmail-imap')
    if (gmailPreset) {
      applyImapPreset(gmailPreset)
    } else {
      setShowImapForm(true)
    }
    requestAnimationFrame(() => {
      imapSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    })
  }

  const handleConnectGmail = async () => {
    if (!canSignInWithGoogle) {
      setShowOAuthGuide(true)
      setGmailSetupHint(
        'This build of EveryBox has no Google registration of its own. Import a free Google Desktop OAuth JSON file above, enter your credentials manually, or use Gmail IMAP & App Password for faster setup.'
      )
      return
    }
    setGmailSetupHint(null)
    const saved = await updateAndSave(draft)
    if (!saved) return
    setConnectingGmail(true)
    try {
      const res = await window.glassmail.connectGmail()
      if (res.ok) {
        showToast(`Connected ${res.email} (Gmail + Google Calendar)`)
        await refreshAll()
        if (res.email) {
          setPendingContactPrompt({ accountId: res.accountId, email: res.email })
        }
      } else {
        setGmailSetupHint(res.error || 'Gmail connection failed')
      }
    } finally {
      setConnectingGmail(false)
    }
  }

  const handleConnectMicrosoft = async () => {
    setMicrosoftError(null)
    setConnectingMicrosoft(true)
    try {
      if (!(await updateAndSave(draft))) return
      const res = await window.glassmail.connectMicrosoft()
      if (res.ok) {
        showToast(`Connected ${res.email} (mail, calendar and contacts)`)
        await refreshAll()
        if (res.email) setPendingContactPrompt({ accountId: res.accountId, email: res.email })
      } else {
        setMicrosoftError(res.error || 'Microsoft sign-in failed.')
        if (res.needsClientId) setShowMicrosoftClientId(true)
      }
    } finally {
      setConnectingMicrosoft(false)
    }
  }

  const handleAddImap = async (e: React.FormEvent) => {
    e.preventDefault()
    setAddingImap(true)
    setImapError(null)
    try {
      const res = await window.glassmail.addImapAccount({
        name: imapName || imapEmail.split('@')[0],
        email: imapEmail,
        password: imapPass,
        imapHost,
        imapPort,
        imapSecure: imapPort === 993,
        smtpHost: smtpHost || imapHost.replace(/^imap\./, 'smtp.'),
        smtpPort,
        smtpSecure: smtpPort === 465,
        caldavUrl: caldavUrl.trim() || undefined,
        icsFeedUrl: icsFeedUrl.trim() || undefined
      })
      if (res.ok) {
        const connectedEmail = imapEmail
        if (res.sendError) showToast(`${connectedEmail} receives mail, but sending does not work yet. ${res.sendError}`, undefined, 20_000)
        else showToast(`Connected ${connectedEmail}`)
        setImapName('')
        setImapEmail('')
        setImapPass('')
        setImapHost('')
        setSmtpHost('')
        setCaldavUrl('')
        setIcsFeedUrl('')
        setShowImapForm(false)
        setShowImapAdvanced(false)
        await refreshAll()
        if (connectedEmail) {
          setPendingContactPrompt({ accountId: res.accountId, email: connectedEmail })
        }
      } else {
        setImapError(res.error || 'Could not connect IMAP account')
      }
    } catch (err) {
      setImapError(err instanceof Error ? err.message : 'Could not connect IMAP account')
    } finally {
      setAddingImap(false)
    }
  }

  return (
    <div className="space-y-6">
      {/* Connected Accounts */}
      <div>
        <div className="mb-2 flex items-center justify-between">
          <h4 className="text-[13px] font-semibold">Connected Accounts</h4>
          {accounts.some((a) => a.isDemo) && (
            <button
              type="button"
              onClick={async () => {
                await window.glassmail.clearDemoAccounts()
                await refreshAll()
                showToast('Cleared sample demo accounts')
              }}
              className="text-[11.5px] font-medium hover:underline"
              style={{ color: 'var(--accent-text)' }}
            >
              Clear Demo Accounts
            </button>
          )}
        </div>
        <div className="space-y-2">
          {accounts.map((a) => (
            <div
              key={a.id}
              className="flex items-center justify-between rounded-xl border px-3.5 py-2.5"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
            >
              <div className="flex items-center gap-2.5">
                <AccountBadge icon={a.icon} color={a.color} size="md" />
                <div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[13px] font-semibold">
                    <span>{a.name}</span>
                    <span className="text-[11px] font-normal" style={{ color: 'var(--text-muted)' }}>
                      ({a.provider.toUpperCase()}
                      {a.isDemo ? ' · Demo' : ''})
                    </span>
                    {!a.isEnabled && (
                      <span
                        data-testid={`account-sync-paused-${a.id}`}
                        className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
                        style={{
                          background: 'var(--warning-soft, color-mix(in srgb, var(--warning) 18%, transparent))',
                          color: 'var(--warning-text, var(--warning))'
                        }}
                      >
                        Sync paused
                      </span>
                    )}
                  </div>
                  <div className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                    {a.email}
                  </div>
                  {a.syncError && (
                    <div
                      className="mt-0.5 max-w-[360px] truncate text-[11px]"
                      style={{ color: 'var(--danger)' }}
                      title={a.syncError}
                    >
                      Sync error: {a.syncError}
                    </div>
                  )}
                  {a.calendarSyncError && (
                    <div
                      className="mt-0.5 max-w-[360px] truncate text-[11px]"
                      style={{ color: 'var(--danger)' }}
                      title={a.calendarSyncError}
                    >
                      Calendar sync error: {a.calendarSyncError}
                    </div>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                {!a.isDemo && (
                  <button
                    type="button"
                    onClick={async () => {
                      const nextEnabled = !a.isEnabled
                      await window.glassmail.updateAccount({ ...a, isEnabled: nextEnabled })
                      await refreshAll()
                      showToast(
                        nextEnabled ? `Resumed syncing ${a.name}` : `Paused syncing ${a.name}`,
                        undefined,
                        2500
                      )
                    }}
                    className="rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                    style={{
                      borderColor: a.isEnabled ? 'var(--border-strong)' : 'var(--accent)',
                      background: a.isEnabled ? 'transparent' : 'var(--accent-soft)',
                      color: a.isEnabled ? 'var(--text-secondary)' : 'var(--accent-text)'
                    }}
                    title={a.isEnabled ? 'Pause background syncing for this account' : 'Resume syncing this account now'}
                  >
                    {a.isEnabled ? 'Pause' : 'Resume sync'}
                  </button>
                )}
                <label
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
                  title="Upload a custom logo or icon for this account"
                >
                  <Upload size={12} />
                  <span>{isCustomAccountIcon(a.icon) ? 'Change Logo' : 'Upload Logo'}</span>
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/svg+xml,image/x-icon,image/gif"
                    className="hidden"
                    onChange={async (e) => {
                      const file = e.target.files?.[0]
                      e.target.value = ''
                      if (!file) return
                      try {
                        const dataUrl = await resizeImageFileToIconDataUrl(file, 96)
                        await window.glassmail.updateAccount({ ...a, icon: dataUrl })
                        await refreshAll()
                        showToast(`Updated logo for ${a.name}`, undefined, 2500)
                      } catch (err) {
                        showToast(err instanceof Error ? err.message : 'Could not load image', undefined, 3500)
                      }
                    }}
                  />
                </label>
                {isCustomAccountIcon(a.icon) && (
                  <button
                    type="button"
                    onClick={async () => {
                      await window.glassmail.updateAccount({ ...a, icon: 'none' })
                      await refreshAll()
                      showToast(`Removed custom logo for ${a.name}`, undefined, 2500)
                    }}
                    className="rounded p-1.5 transition hover:bg-[var(--bg-hover)]"
                    style={{ color: 'var(--text-muted)' }}
                    title="Reset to default dot"
                  >
                    <RotateCcw size={13} />
                  </button>
                )}
                <button
                  type="button"
                  onClick={async () => {
                    const res = await window.glassmail.deleteAccount(a.id)
                    if (!res.ok) return
                    await refreshAll()
                    showToast(`Removed ${a.email}`)
                  }}
                  className="rounded p-1.5 hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--danger)' }}
                  title="Remove account"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Automatic prompt after connecting a new account */}
      {pendingContactPrompt && (
        <div
          className="flex items-center justify-between gap-3 rounded-xl border p-4"
          style={{
            background: 'color-mix(in srgb, var(--accent) 8%, var(--bg-elevated))',
            borderColor: 'var(--accent)'
          }}
        >
          <div className="min-w-0">
            <h4 className="text-[13px] font-semibold">
              Import past sent-to contacts from {pendingContactPrompt.email}?
            </h4>
            <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
              Scan your Sent history and contacts so recipient autocomplete resolves people you&apos;ve emailed before.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={harvestingContacts}
              onClick={() => void runContactHarvest(pendingContactPrompt.accountId, pendingContactPrompt.email)}
              className="rounded-lg px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
              style={{ background: 'var(--accent-btn)' }}
            >
              {harvestingContacts ? 'Importing…' : 'Import Contacts'}
            </button>
            <button
              type="button"
              disabled={harvestingContacts}
              onClick={() => setPendingContactPrompt(null)}
              className="rounded-lg border px-3 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
            >
              Skip
            </button>
          </div>
        </div>
      )}

      {/* Per-Account Email Signatures */}
      {selectedSigAccount && (
        <div
          data-testid="settings-signatures-section"
          className="rounded-xl border p-4"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="text-[13px] font-semibold">Email Signatures</h4>
              <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                Configure an optional signature per account for Composer and AI Draft replies.
              </p>
            </div>
            <div className="inline-flex items-center gap-2 text-[12px] font-medium">
              <ToggleSwitch
                checked={
                  typeof draft.signatureEnabledByAccount?.[selectedSigAccount.id] === 'boolean'
                    ? draft.signatureEnabledByAccount[selectedSigAccount.id]
                    : isAccountSignatureEnabled(selectedSigAccount, draft)
                }
                ariaLabel={`Enable signature for ${selectedSigAccount.name}`}
                testId="signature-enabled-toggle"
                onChange={(nextEnabled) => {
                  void updateAndSave({
                    ...draft,
                    signatureEnabledByAccount: {
                      ...(draft.signatureEnabledByAccount || {}),
                      [selectedSigAccount.id]: nextEnabled
                    }
                  })
                }}
              />
              <span>Enable signature</span>
            </div>
          </div>

          {accounts.length > 1 && (
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              {accounts.map((acc) => {
                const active = acc.id === selectedSigAccount.id
                return (
                  <button
                    key={acc.id}
                    type="button"
                    onClick={() => setSigAccountId(acc.id)}
                    className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                    style={{
                      borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
                      background: active ? 'var(--accent-soft)' : 'var(--bg-main)',
                      color: active ? 'var(--accent-text)' : 'var(--text-secondary)'
                    }}
                  >
                    <AccountBadge icon={acc.icon} color={acc.color} size="xs" />
                    <span>{acc.name}</span>
                  </button>
                )
              })}
            </div>
          )}

          <div className="mt-3">
            <label
              htmlFor="settings-signature-editor"
              className="mb-1 block text-[11.5px] font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              Signature for {selectedSigAccount.email} (supports multiple lines, **bold**, *italic*, links, or HTML)
            </label>
            <textarea
              id="settings-signature-editor"
              aria-label="Account signature"
              rows={4}
              value={sigInput}
              onChange={(e) => setSigInput(e.target.value)}
              placeholder={'Best regards,\nYour Name\nTitle · Company'}
              className="w-full rounded-lg border px-3 py-2 text-[12.5px] leading-relaxed outline-none focus:border-[var(--accent)]"
              style={{
                background: 'var(--bg-main)',
                borderColor: 'var(--border-strong)',
                color: 'var(--text-primary)'
              }}
            />
          </div>

          {renderSignatureInputToHtml(sigInput) && (
            <div className="mt-2.5">
              <div
                className="mb-1 text-[11px] font-medium uppercase tracking-wider"
                style={{ color: 'var(--text-muted)' }}
              >
                Preview
              </div>
              <div
                data-testid="settings-signature-preview"
                className="composer-editor rounded-lg border px-3 py-2 text-[12.5px]"
                style={{
                  background: 'var(--bg-main)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)'
                }}
                dangerouslySetInnerHTML={{ __html: renderSignatureInputToHtml(sigInput) }}
              />
            </div>
          )}

          <div className="mt-3 flex items-center justify-end gap-2">
            {sigInput.trim() && (
              <button
                type="button"
                disabled={savingSig}
                onClick={async () => {
                  setSavingSig(true)
                  try {
                    setSigInput('')
                    await window.glassmail.updateAccount({ ...selectedSigAccount, signatureHtml: '' })
                    await refreshAll()
                    showToast(`Cleared signature for ${selectedSigAccount.name}`, undefined, 2500)
                  } finally {
                    setSavingSig(false)
                  }
                }}
                className="rounded-lg border px-3 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
              >
                Clear
              </button>
            )}
            <button
              type="button"
              disabled={savingSig}
              onClick={async () => {
                setSavingSig(true)
                try {
                  const nextHtml = renderSignatureInputToHtml(sigInput)
                  await window.glassmail.updateAccount({
                    ...selectedSigAccount,
                    signatureHtml: nextHtml
                  })
                  if (
                    nextHtml &&
                    typeof draft.signatureEnabledByAccount?.[selectedSigAccount.id] !== 'boolean'
                  ) {
                    await updateAndSave({
                      ...draft,
                      signatureEnabledByAccount: {
                        ...(draft.signatureEnabledByAccount || {}),
                        [selectedSigAccount.id]: true
                      }
                    })
                  }
                  await refreshAll()
                  showToast(`Saved signature for ${selectedSigAccount.name}`, undefined, 2500)
                } finally {
                  setSavingSig(false)
                }
              }}
              className="rounded-lg px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
              style={{ background: 'var(--accent-btn)' }}
            >
              {savingSig ? 'Saving…' : 'Save Signature'}
            </button>
          </div>
        </div>
      )}

      {/* Recipient Autocomplete History (Deep Harvest for Existing Accounts) */}
      {accounts.some((a) => !a.isDemo) && (
        <div
          className="flex items-center justify-between gap-3 rounded-xl border px-4 py-3"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
        >
          <div className="min-w-0">
            <div className="text-[13px] font-semibold">Recipient Autocomplete History</div>
            <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
              {contactCount !== null
                ? `${contactCount.toLocaleString()} contacts indexed across your accounts.`
                : 'Indexes people you email automatically as you send and receive mail.'}{' '}
              Pull older Sent history &amp; Outlook Contacts anytime.
            </p>
          </div>
          <button
            type="button"
            disabled={harvestingContacts}
            onClick={() => void runContactHarvest()}
            className="shrink-0 rounded-lg border px-3.5 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
          >
            {harvestingContacts ? 'Importing…' : 'Import Past Contacts'}
          </button>
        </div>
      )}

      {/* Connect Gmail (OAuth2 - Free) */}
      <div ref={gmailSectionRef} className="space-y-2.5">
        <div
          className="space-y-4 rounded-xl border p-5"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <div
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border"
                style={{
                  background: 'var(--bg-main)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--accent)'
                }}
              >
                <Mail size={18} />
              </div>
              <div>
                <h4 className="text-[14px] font-semibold">Connect Gmail + Google Calendar</h4>
                <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  Two-way sync for messages, labels, and calendar events.{' '}
                  {canSignInWithGoogle
                    ? 'You sign in on Google’s own page, and EveryBox never sees your password.'
                    : 'This build signs in with your own free Google Desktop client credentials.'}
                </p>
              </div>
            </div>
            {hasOwnGoogleClient && (
              <button
                type="button"
                onClick={() => setShowOAuthFields((v) => !v)}
                className="shrink-0 text-[11.5px] hover:underline"
                style={{ color: 'var(--text-muted)' }}
              >
                {showOAuthFields ? 'Hide fields' : 'Edit credentials'}
              </button>
            )}
          </div>

          {/* Primary & Secondary Actions */}
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => void handleConnectGmail()}
              disabled={connectingGmail}
              className="inline-flex items-center gap-2 rounded-lg px-4 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
              style={{ background: 'var(--accent-btn)' }}
            >
              <Plus size={14} /> {connectingGmail ? 'Waiting for Google sign-in…' : 'Sign in with Google'}
            </button>
            {connectingGmail && <CancelSignIn />}
            <button
              type="button"
              onClick={() => void handleImportOAuthJson()}
              disabled={importingOAuthJson}
              className="inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-[12.5px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
              style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
            >
              <Upload size={14} /> {importingOAuthJson ? 'Importing…' : 'Import OAuth JSON'}
            </button>
            {hasOwnGoogleClient ? (
              <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium" style={{ color: 'var(--success)' }}>
                <Check size={13} /> OAuth ready
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setShowOAuthFields((v) => !v)}
                className="text-[11.5px] hover:underline"
                style={{ color: 'var(--text-muted)' }}
              >
                {showOAuthFields ? 'Hide manual fields' : 'Enter manually'}
              </button>
            )}
          </div>

          {draft.hasBuiltInGoogleClient && !hasOwnGoogleClient && <GoogleReviewNote />}

          {gmailSetupHint && (
            <div
              className="rounded-lg border px-3.5 py-2.5 text-[12px] leading-relaxed"
              style={{
                background: 'var(--bg-main)',
                borderColor: 'var(--accent)',
                color: 'var(--text-secondary)'
              }}
            >
              <p>{gmailSetupHint}</p>
              <button
                type="button"
                onClick={openGmailImapFallback}
                className="mt-1.5 text-[12px] font-semibold hover:underline"
                style={{ color: 'var(--accent-text)' }}
              >
                Use Gmail IMAP &amp; App Password instead →
              </button>
            </div>
          )}

          {/* Collapsible 3-Step Guide */}
          <div
            className="rounded-lg border p-3.5"
            style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
          >
            <button
              type="button"
              aria-expanded={showOAuthGuide}
              onClick={() => setShowOAuthGuide((v) => !v)}
              className="flex w-full items-center justify-between gap-2 text-left text-[12.5px] font-medium transition hover:opacity-90"
              style={{ color: 'var(--text-primary)' }}
            >
              <span>How to create free Google OAuth credentials (3 steps)</span>
              {showOAuthGuide ? (
                <ChevronDown size={15} style={{ color: 'var(--text-muted)' }} />
              ) : (
                <ChevronRight size={15} style={{ color: 'var(--text-muted)' }} />
              )}
            </button>

            {showOAuthGuide && (
              <div
                className="mt-3 space-y-2.5 border-t pt-3 text-[12px]"
                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
              >
                <div className="flex items-start gap-2.5">
                  <span
                    className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[10.5px] font-semibold"
                    style={{
                      background: 'var(--bg-elevated)',
                      borderColor: 'var(--border-strong)',
                      color: 'var(--text-primary)'
                    }}
                  >
                    1
                  </span>
                  <span>
                    Create a new project in Google Cloud Console and enable the <strong>Gmail API</strong> and{' '}
                    <strong>Google Calendar API</strong>.
                  </span>
                </div>
                <div className="flex items-start gap-2.5">
                  <span
                    className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[10.5px] font-semibold"
                    style={{
                      background: 'var(--bg-elevated)',
                      borderColor: 'var(--border-strong)',
                      color: 'var(--text-primary)'
                    }}
                  >
                    2
                  </span>
                  <span>
                    Configure the OAuth consent screen as <strong>External</strong> and add your email address as a
                    test user.
                  </span>
                </div>
                <div className="flex items-start gap-2.5">
                  <span
                    className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[10.5px] font-semibold"
                    style={{
                      background: 'var(--bg-elevated)',
                      borderColor: 'var(--border-strong)',
                      color: 'var(--text-primary)'
                    }}
                  >
                    3
                  </span>
                  <span>
                    Create a <strong>Desktop App</strong> OAuth Client ID, download the JSON file, and click{' '}
                    <strong>Import OAuth JSON</strong> above.
                  </span>
                </div>
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() =>
                      void window.glassmail.openExternal('https://console.cloud.google.com/apis/credentials')
                    }
                    className="inline-flex items-center gap-1.5 text-[12px] font-semibold hover:underline"
                    style={{ color: 'var(--accent-text)' }}
                  >
                    <span>Open Google Cloud Console</span>
                    <ExternalLink size={13} />
                  </button>
                </div>
              </div>
            )}
          </div>

          {showOAuthFields && (
            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <label className="flex flex-col gap-1">
                <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  Google OAuth Client ID
                </span>
                <input
                  placeholder="Enter Client ID"
                  value={draft.googleOAuthClientId || ''}
                  onChange={(e) => setDraft({ ...draft, googleOAuthClientId: e.target.value })}
                  onBlur={() => void updateAndSave(draft)}
                  className="rounded-lg border bg-transparent px-3 py-2 text-[12.5px] outline-none placeholder:text-[var(--text-muted)]"
                  style={{ borderColor: 'var(--border-strong)' }}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  Google OAuth Client Secret
                </span>
                <input
                  type="password"
                  placeholder={
                    draft.hasGoogleOAuthClientSecret
                      ? 'Stored securely (enter new secret to replace)'
                      : 'Enter Client Secret'
                  }
                  value={draft.googleOAuthClientSecret || ''}
                  onChange={(e) => setDraft({ ...draft, googleOAuthClientSecret: e.target.value })}
                  onBlur={() => void updateAndSave(draft)}
                  className="rounded-lg border bg-transparent px-3 py-2 text-[12.5px] outline-none placeholder:text-[var(--text-muted)]"
                  style={{ borderColor: 'var(--border-strong)' }}
                />
              </label>
            </div>
          )}
        </div>

        {/* Quiet Secondary Option: Gmail IMAP & App Password */}
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-2.5"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
        >
          <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
            Prefer faster setup? Connect Gmail via IMAP &amp; App Password
          </span>
          <button
            type="button"
            onClick={openGmailImapFallback}
            className="text-[12px] font-semibold hover:underline"
            style={{ color: 'var(--accent-text)' }}
          >
            Configure IMAP
          </button>
        </div>
      </div>

      {/* Connect Outlook.com or Microsoft 365 by signing in */}
      <div
        ref={microsoftSectionRef}
        className="space-y-3 rounded-xl border p-5"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div>
          <h4 className="text-[14px] font-semibold">Connect Outlook.com or Microsoft 365</h4>
          <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            Two-way sync for mail, folders and your calendar, for personal (Outlook, Hotmail, Live) and work or school
            accounts. You sign in on Microsoft&apos;s own page; EveryBox never sees your password. Some organizations ask
            their IT department to approve an app first.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => void handleConnectMicrosoft()}
            disabled={connectingMicrosoft}
            className="inline-flex items-center gap-2 rounded-lg px-4 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
            style={{ background: 'var(--accent-btn)' }}
          >
            <Plus size={14} /> {connectingMicrosoft ? 'Waiting for Microsoft sign-in…' : 'Sign in with Microsoft'}
          </button>
          {connectingMicrosoft && <CancelSignIn />}
          <button
            type="button"
            aria-expanded={showMicrosoftClientId}
            onClick={() => setShowMicrosoftClientId((v) => !v)}
            className="text-[11.5px] hover:underline"
            style={{ color: 'var(--text-muted)' }}
          >
            {showMicrosoftClientId ? 'Hide app registration' : 'Use your own app registration'}
          </button>
        </div>
        {microsoftError && (
          <div
            role="alert"
            className="rounded-lg border px-3 py-2 text-[12px]"
            style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
          >
            {microsoftError}
          </div>
        )}
        {showMicrosoftClientId && (
          <label className="flex max-w-md flex-col gap-1">
            <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              Microsoft Application (client) ID
            </span>
            <input
              placeholder="00000000-0000-0000-0000-000000000000"
              value={draft.microsoftOAuthClientId || ''}
              onChange={(e) => setDraft({ ...draft, microsoftOAuthClientId: e.target.value })}
              onBlur={() => void updateAndSave(draft)}
              className="rounded-lg border bg-transparent px-3 py-2 text-[12.5px] outline-none placeholder:text-[var(--text-muted)]"
              style={{ borderColor: 'var(--border-strong)' }}
            />
            <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              From an app registered in Microsoft Entra for personal and work accounts, with the desktop redirect address
              http://localhost. No client secret is needed.
            </span>
          </label>
        )}
      </div>

      {/* Connect Microsoft 365 / Exchange via Classic Outlook Desktop */}
      {hasClassicOutlook && (
        <div
          ref={outlookSectionRef}
          className="space-y-3 rounded-xl border p-4"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center justify-between gap-3">
            <div>
              <h4 className="text-[13.5px] font-semibold">Connect Classic Outlook on this PC</h4>
              <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                For Exchange and Microsoft 365 accounts already open in Classic Outlook, when your organization does not
                allow signing in to other apps.
              </p>
            </div>
            {outlookStores && (
              <button
                type="button"
                onClick={() => {
                  setOutlookStores(null)
                  setOutlookStoreError(null)
                }}
                className="shrink-0 text-[11.5px] hover:underline"
                style={{ color: 'var(--text-muted)' }}
              >
                Hide
              </button>
            )}
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={scanningOutlookStores}
              onClick={async () => {
                setScanningOutlookStores(true)
                setOutlookStoreError(null)
                try {
                  const res = await window.glassmail.listOutlookStores()
                  if (res.available) {
                    setOutlookStores(res.stores)
                    if (res.stores.length === 0) {
                      setOutlookStoreError('No mail accounts found in Classic Outlook Desktop.')
                    }
                  } else {
                    setOutlookStoreError(res.error || 'Could not detect Classic Outlook Desktop.')
                  }
                } finally {
                  setScanningOutlookStores(false)
                }
              }}
              className="inline-flex items-center gap-2 rounded-lg border px-4 py-2 text-[12.5px] font-semibold transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
              style={{ borderColor: 'var(--border-strong)', background: 'var(--bg-main)' }}
            >
              <Plus size={14} /> {scanningOutlookStores ? 'Scanning Classic Outlook…' : 'Scan Classic Outlook Accounts'}
            </button>
          </div>

          {outlookStoreError && (
            <div
              className="rounded-lg border px-3 py-2 text-[12px]"
              style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
            >
              {outlookStoreError}
            </div>
          )}

          {outlookStores && outlookStores.length > 0 && (
            <div className="space-y-2 pt-1">
              {outlookStores.map((st) => {
                const alreadyConnected = accounts.some(
                  (a) => !a.isDemo && a.email.toLowerCase() === st.email.toLowerCase()
                )
                const isConnecting = connectingOutlookEmail === st.email
                return (
                  <div
                    key={st.storeId}
                    className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5"
                    style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
                  >
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-semibold">
                        {st.email}{' '}
                        <span className="text-[11px] font-normal" style={{ color: 'var(--text-muted)' }}>
                          ({st.storeType})
                        </span>
                      </div>
                      <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                        {st.inboxCount} in Inbox · {st.unreadCount} unread
                        {st.calendarPath ? ' · Calendar detected' : ''}
                      </div>
                    </div>
                    {alreadyConnected ? (
                      <span
                        className="inline-flex shrink-0 items-center gap-1 text-[11.5px] font-medium"
                        style={{ color: 'var(--success)' }}
                      >
                        <Check size={13} /> Connected
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={Boolean(connectingOutlookEmail)}
                        onClick={async () => {
                          setConnectingOutlookEmail(st.email)
                          setOutlookStoreError(null)
                          try {
                            const domainLabel = st.email.split('@')[1]?.split('.')[0] || st.displayName
                            const friendlyName = domainLabel.charAt(0).toUpperCase() + domainLabel.slice(1)
                            const res = await window.glassmail.connectOutlookLocalAccount({
                              name: friendlyName,
                              email: st.email,
                              storeName: st.displayName,
                              calendarPath: st.calendarPath
                            })
                            if (res.ok) {
                              await refreshAll()
                              showToast(`Connected ${st.email} — syncing mail & calendar…`)
                              setPendingContactPrompt({ accountId: res.accountId, email: st.email })
                            } else {
                              setOutlookStoreError(res.error || 'Could not connect Outlook account')
                            }
                          } finally {
                            setConnectingOutlookEmail(null)
                          }
                        }}
                        className="shrink-0 rounded-lg px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                        style={{ background: 'var(--accent-btn)' }}
                      >
                        {isConnecting ? 'Connecting…' : 'Connect'}
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* Connect IMAP / SMTP Account with 1-Click Provider Presets */}
      <div
        ref={imapSectionRef}
        className="space-y-3 rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center justify-between gap-3">
          <div>
            <h4 className="text-[13.5px] font-semibold">Connect iCloud, Yahoo, Fastmail, Zoho &amp; IMAP</h4>
            <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
              Pick a provider below to pre-fill server settings, or enter any custom IMAP / SMTP server.
            </p>
          </div>
          {showImapForm && (
            <button
              type="button"
              onClick={() => {
                setShowImapForm(false)
                setShowImapAdvanced(false)
              }}
              className="shrink-0 text-[11.5px] hover:underline"
              style={{ color: 'var(--text-muted)' }}
            >
              Cancel
            </button>
          )}
        </div>

        {/* 1-Click Provider Preset Pills */}
        <div className="flex flex-wrap items-center gap-1.5">
          {MAIL_PROVIDER_PRESETS.map((preset) => {
            const active = showImapForm && selectedPresetId === preset.id
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => applyImapPreset(preset)}
                className="rounded-lg border px-2.5 py-1.5 text-[12px] font-medium transition hover:border-[var(--accent)] hover:bg-[var(--bg-hover)]"
                style={{
                  borderColor: active ? 'var(--accent)' : 'var(--border-strong)',
                  background: active ? 'var(--accent-soft)' : 'var(--bg-main)',
                  color: active ? 'var(--accent-text)' : 'var(--text-primary)'
                }}
              >
                {preset.label}
              </button>
            )
          })}
        </div>

        {showImapForm &&
          (() => {
            const activePreset = MAIL_PROVIDER_PRESETS.find((p) => p.id === selectedPresetId)
            return (
              <form onSubmit={(e) => void handleAddImap(e)} className="space-y-3 pt-1">
                <PresetHint preset={activePreset} />
                <div className="grid grid-cols-2 gap-2.5">
                  <input
                    placeholder="Display Name (e.g. iCloud Mail)"
                    value={imapName}
                    onChange={(e) => setImapName(e.target.value)}
                    className="rounded-lg border bg-transparent px-3 py-2 text-[12.5px] outline-none"
                    style={{ borderColor: 'var(--border-strong)' }}
                  />
                  <input
                    required
                    type="email"
                    placeholder="Email Address"
                    value={imapEmail}
                    onChange={(e) => {
                      const nextEmail = e.target.value
                      setImapEmail(nextEmail)
                      if (!imapHost || selectedPresetId === 'custom') {
                        const detected = detectPresetByEmail(nextEmail)
                        if (detected) {
                          setSelectedPresetId(detected.id)
                          setImapHost(detected.imapHost)
                          setImapPort(detected.imapPort)
                          setSmtpHost(detected.smtpHost)
                          setSmtpPort(detected.smtpPort)
                          if (detected.caldavUrl) setCaldavUrl(detected.caldavUrl)
                          if (!imapName) setImapName(detected.label)
                        }
                      }
                    }}
                    className="rounded-lg border bg-transparent px-3 py-2 text-[12.5px] outline-none"
                    style={{ borderColor: 'var(--border-strong)' }}
                  />
                  <input
                    required
                    type="password"
                    placeholder="Password / App Password"
                    value={imapPass}
                    onChange={(e) => setImapPass(e.target.value)}
                    className="rounded-lg border bg-transparent px-3 py-2 text-[12.5px] outline-none"
                    style={{ borderColor: 'var(--border-strong)' }}
                  />
                  <div className="flex gap-2">
                    <input
                      required
                      placeholder="IMAP Host (imap.example.com)"
                      value={imapHost}
                      onChange={(e) => setImapHost(e.target.value)}
                      className="flex-1 rounded-lg border bg-transparent px-3 py-2 text-[12.5px] outline-none"
                      style={{ borderColor: 'var(--border-strong)' }}
                    />
                    <input
                      type="number"
                      value={imapPort}
                      onChange={(e) => setImapPort(Number(e.target.value))}
                      className="w-20 rounded-lg border bg-transparent px-2 py-2 text-[12.5px] outline-none"
                      style={{ borderColor: 'var(--border-strong)' }}
                    />
                  </div>
                </div>

                <div>
                  <button
                    type="button"
                    onClick={() => setShowImapAdvanced((v) => !v)}
                    className="inline-flex items-center gap-1 text-[11.5px] font-medium hover:underline"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {showImapAdvanced ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    <span>Optional: SMTP, CalDAV &amp; ICS calendar sync</span>
                  </button>

                  {showImapAdvanced && (
                    <div className="mt-2.5 space-y-2.5">
                      <div className="grid grid-cols-2 gap-2.5">
                        <div className="flex gap-2">
                          <input
                            placeholder="SMTP Host (optional)"
                            value={smtpHost}
                            onChange={(e) => setSmtpHost(e.target.value)}
                            className="flex-1 rounded-lg border bg-transparent px-3 py-2 text-[12.5px] outline-none"
                            style={{ borderColor: 'var(--border-strong)' }}
                          />
                          <input
                            type="number"
                            value={smtpPort}
                            onChange={(e) => setSmtpPort(Number(e.target.value))}
                            className="w-20 rounded-lg border bg-transparent px-2 py-2 text-[12.5px] outline-none"
                            style={{ borderColor: 'var(--border-strong)' }}
                          />
                        </div>
                        <input
                          placeholder="CalDAV URL (optional two-way calendar)"
                          value={caldavUrl}
                          onChange={(e) => setCaldavUrl(e.target.value)}
                          className="rounded-lg border bg-transparent px-3 py-2 text-[12.5px] outline-none"
                          style={{ borderColor: 'var(--border-strong)' }}
                        />
                      </div>
                      <input
                        placeholder="Read-only ICS Calendar Feed URL (optional)"
                        value={icsFeedUrl}
                        onChange={(e) => setIcsFeedUrl(e.target.value)}
                        className="w-full rounded-lg border bg-transparent px-3 py-2 text-[12.5px] outline-none"
                        style={{ borderColor: 'var(--border-strong)' }}
                      />
                    </div>
                  )}
                </div>

                {imapError && (
                  <div
                    role="alert"
                    className="rounded-lg border px-3 py-2 text-[12px]"
                    style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                  >
                    {imapError}
                  </div>
                )}

                <div className="flex items-center gap-2.5 pt-0.5">
                  <button
                    type="submit"
                    disabled={addingImap}
                    className="inline-flex items-center gap-2 rounded-lg px-4 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                    style={{ background: 'var(--accent-btn)' }}
                  >
                    {addingImap
                      ? 'Testing & Connecting…'
                      : `Connect ${activePreset && activePreset.id !== 'custom' ? activePreset.label : 'IMAP Account'}`}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowImapForm(false)
                      setShowImapAdvanced(false)
                    }}
                    className="rounded-lg px-3 py-2 text-[12.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )
          })()}
      </div>
    </div>
  )
}
