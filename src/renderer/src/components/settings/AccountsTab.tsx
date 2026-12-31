import React, { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight, ExternalLink, Pencil, RotateCcw, Trash2, Upload, X } from 'lucide-react'
import { AccountBadge, isCustomAccountIcon, resizeImageFileToIconDataUrl } from '../AccountIcon'
import { AddAccountForm } from '../AddAccountForm'
import { ConfirmModal } from '../ConfirmModal'
import { EditAccountForm, useAccountEditGuard, type AccountEditSession } from '../EditAccountForm'
import { AccountCheckList } from '../MailServerFields'
import { useAddAccountDraft } from '../../store/addAccountDraft'
import {
  extractPlainTextFromHtml,
  isAccountSignatureEnabled,
  plainTextToRichHtml,
  sanitizeRichHtml
} from '../../utils/composerHtml'
import type { Account, AccountCheckResult, AppSettings } from '../../../../shared/types'
import { ToggleSwitch } from './ToggleSwitch'
import type { ShowToastFn, UpdateAndSaveFn } from './types'

interface AccountsTabProps {
  draft: AppSettings
  setDraft: React.Dispatch<React.SetStateAction<AppSettings | null>>
  accounts: Account[]
  initialSection?: 'add' | 'gmail' | 'microsoft' | 'imap' | 'outlook' | 'developer' | null
  initialEditAccountId?: string | null
  settingsOpen: boolean
  guardEditExit?: (proceed: () => void) => void
  onEditSessionChange?: (session: AccountEditSession | null) => void
  onClearInitialEditAccountId?: () => void
  updateAndSave: UpdateAndSaveFn
  refreshAll: () => Promise<void>
  showToast: ShowToastFn
}

function formatProviderLabel(provider: Account['provider']): string {
  if (provider === 'gmail') return 'Google'
  if (provider === 'microsoft') return 'Microsoft'
  if (provider === 'outlook-local') return 'Classic Outlook'
  if (provider === 'imap') return 'Mail server (IMAP)'
  return provider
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
  initialEditAccountId,
  settingsOpen,
  guardEditExit,
  onEditSessionChange,
  onClearInitialEditAccountId,
  updateAndSave,
  refreshAll,
  showToast
}) => {
  const localGuard = useAccountEditGuard()
  const guardExit = guardEditExit ?? localGuard.guardExit
  const handleSessionChange = onEditSessionChange ?? localGuard.setSession

  const [editingAccountId, setEditingAccountId] = useState<string | null>(initialEditAccountId ?? null)
  const [lastEditResult, setLastEditResult] = useState<{
    email: string
    checks: AccountCheckResult[]
  } | null>(null)
  // Developer self-setup disclosure (always closed by default unless explicitly requested)
  const [showSelfSetup, setShowSelfSetup] = useState(initialSection === 'developer')
  const [importingOAuthJson, setImportingOAuthJson] = useState(false)
  const [oauthImportError, setOauthImportError] = useState<string | null>(null)
  const hasOwnGoogleClient = Boolean(
    draft.googleOAuthClientId?.trim() && (draft.googleOAuthClientSecret?.trim() || draft.hasGoogleOAuthClientSecret)
  )

  const addAccountRef = useRef<HTMLDivElement>(null)
  const editAccountRef = useRef<HTMLDivElement>(null)
  const lastEditResultRef = useRef<HTMLDivElement>(null)
  const selfSetupRef = useRef<HTMLDivElement>(null)
  const appliedInitialEditIdRef = useRef<string | null>(initialEditAccountId ?? null)
  const prevAccountsRef = useRef<Account[]>(accounts)

  // Contact autocomplete deep harvest
  const [contactCount, setContactCount] = useState<number | null>(null)
  const [harvestingContacts, setHarvestingContacts] = useState(false)
  const [pendingContactPrompt, setPendingContactPrompt] = useState<{ accountId?: string; email: string } | null>(null)

  // Per-account email signatures
  const [sigAccountId, setSigAccountId] = useState<string>('')
  const [sigInput, setSigInput] = useState<string>('')
  const [savingSig, setSavingSig] = useState(false)

  const selectedSigAccount = accounts.find((a) => a.id === sigAccountId) || accounts[0] || null
  const editingAccount = editingAccountId ? accounts.find((a) => a.id === editingAccountId && !a.isDemo) || null : null

  const clearRemovedAccountUi = (removed: { id?: string; email?: string }) => {
    const removedEmail = removed.email?.trim().toLowerCase()
    const conn = useAddAccountDraft.getState().connectionResult
    if (
      conn &&
      ((removed.id && conn.accountId === removed.id) ||
        (removedEmail && conn.email.trim().toLowerCase() === removedEmail))
    ) {
      useAddAccountDraft.getState().clearConnectionResult()
    }
    setPendingContactPrompt((prev) => {
      if (!prev) return prev
      if (
        (removed.id && prev.accountId === removed.id) ||
        (removedEmail && prev.email.trim().toLowerCase() === removedEmail)
      ) {
        return null
      }
      return prev
    })
    setLastEditResult((prev) => {
      if (!prev) return prev
      if (removedEmail && prev.email.trim().toLowerCase() === removedEmail) {
        return null
      }
      return prev
    })
    if (removed.id && editingAccountId === removed.id) {
      setEditingAccountId(null)
      onClearInitialEditAccountId?.()
    }
  }

  useEffect(() => {
    const prev = prevAccountsRef.current
    prevAccountsRef.current = accounts
    const currentIds = new Set(accounts.map((a) => a.id))
    for (const oldAcc of prev) {
      if (!oldAcc.isDemo && !currentIds.has(oldAcc.id)) {
        clearRemovedAccountUi(oldAcc)
      }
    }
  }, [accounts])

  const openEditorNow = (accountId: string) => {
    setLastEditResult(null)
    useAddAccountDraft.getState().clearConnectionResult()
    setEditingAccountId(accountId)
    requestAnimationFrame(() => {
      const el = editAccountRef.current
      if (!el) return
      const scrollParent = el.closest('.overflow-y-auto') as HTMLElement | null
      if (scrollParent && scrollParent.scrollTop > 0) {
        scrollParent.scrollTop = 0
      }
      el.scrollIntoView?.({ block: 'start' })
    })
  }

  const closeEditorNow = () => {
    setEditingAccountId(null)
    onClearInitialEditAccountId?.()
  }

  const openAccountEditor = (accountId: string, onOpened?: () => void) => {
    if (editingAccountId === accountId) {
      onOpened?.()
      useAddAccountDraft.getState().clearConnectionResult()
      requestAnimationFrame(() => {
        const el = editAccountRef.current
        if (!el) return
        const scrollParent = el.closest('.overflow-y-auto') as HTMLElement | null
        if (scrollParent && scrollParent.scrollTop > 0) {
          scrollParent.scrollTop = 0
        }
        el.scrollIntoView?.({ block: 'start' })
        el.querySelector<HTMLInputElement>('input[aria-label="Display name"]')?.focus({ preventScroll: true })
      })
      return
    }
    guardExit(() => {
      onOpened?.()
      openEditorNow(accountId)
    })
  }

  useEffect(() => {
    if (!lastEditResult) return
    requestAnimationFrame(() => {
      lastEditResultRef.current?.scrollIntoView?.({ block: 'start' })
    })
  }, [lastEditResult])

  useEffect(() => {
    if (!initialEditAccountId) {
      appliedInitialEditIdRef.current = null
      return
    }
    if (appliedInitialEditIdRef.current === initialEditAccountId) return
    appliedInitialEditIdRef.current = initialEditAccountId
    if (editingAccountId && editingAccountId !== initialEditAccountId) {
      guardExit(() => openEditorNow(initialEditAccountId))
    } else {
      openEditorNow(initialEditAccountId)
    }
  }, [initialEditAccountId, editingAccountId, guardExit])

  const openSelfSetupSection = () => {
    setShowSelfSetup(true)
    requestAnimationFrame(() => {
      selfSetupRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    })
  }

  useEffect(() => {
    if (!initialSection) return
    if (initialSection === 'developer') {
      setShowSelfSetup(true)
      requestAnimationFrame(() => {
        selfSetupRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      })
      return
    }
    if (initialSection === 'add') {
      useAddAccountDraft.getState().clearConnectionResult()
    }
    requestAnimationFrame(() => {
      addAccountRef.current?.scrollIntoView({ block: 'start' })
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

  const handleImportOAuthJson = async () => {
    if (importingOAuthJson) return
    setImportingOAuthJson(true)
    setOauthImportError(null)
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
        await refreshAll()
        showToast('Imported Google OAuth credentials — ready to sign in')
      } else {
        setOauthImportError(res.error || 'Could not import Google OAuth JSON')
      }
    } finally {
      setImportingOAuthJson(false)
    }
  }

  return (
    <div className="space-y-6">
      {/* Inline Edit Account Panel when editing a connected account */}
      {editingAccount && (
        <div ref={editAccountRef}>
          <EditAccountForm
            key={editingAccount.id}
            account={editingAccount}
            settings={draft}
            onBeforeOAuth={() => updateAndSave(draft)}
            onClose={closeEditorNow}
            onRequestClose={() => guardExit(closeEditorNow)}
            onSessionChange={handleSessionChange}
            onSaved={(info) => {
              if (info.checks && info.checks.length > 0) {
                setLastEditResult({ email: info.email, checks: info.checks })
              }
            }}
            refreshAll={refreshAll}
            showToast={showToast}
          />
        </div>
      )}

      {/* Confirmation checks shown right after saving an account edit */}
      {!editingAccount && lastEditResult && (
        <div
          ref={lastEditResultRef}
          data-testid="edit-account-saved-checks"
          role="status"
          aria-live="polite"
          className="rounded-xl border px-4 py-3"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              Updated settings for {lastEditResult.email}
            </span>
            <button
              type="button"
              onClick={() => setLastEditResult(null)}
              aria-label="Dismiss status"
              className="rounded p-1 transition hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-muted)' }}
            >
              <X size={13} />
            </button>
          </div>
          <AccountCheckList checks={lastEditResult.checks} />
        </div>
      )}

      {/* Add an account — always first */}
      <div
        ref={addAccountRef}
        data-testid="settings-add-account-section"
        className="rounded-xl border p-5"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="mb-3">
          <h4 className="text-[14px] font-semibold">Add an account</h4>
          <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            Enter your email address and EveryBox will pick the right way to sign in.
          </p>
        </div>
        <AddAccountForm
          context="settings"
          accounts={accounts}
          settings={draft}
          initialSection={initialSection === 'developer' ? null : initialSection}
          onBeforeOAuth={() => updateAndSave(draft)}
          onOpenSelfSetup={openSelfSetupSection}
          onEditExistingAccount={openAccountEditor}
          onConnected={(info) => {
            if (info.email) {
              setPendingContactPrompt({ accountId: info.accountId, email: info.email })
            }
          }}
          refreshAll={refreshAll}
          showToast={showToast}
        />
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
              Add people you have emailed before from {pendingContactPrompt.email}?
            </h4>
            <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
              Look through your Sent mail and contacts so EveryBox can suggest addresses as you type.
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

      {/* Connected Accounts */}
      {accounts.length > 0 && (
        <div>
          <div className="mb-2 flex items-center justify-between">
            <h4 className="text-[13px] font-semibold">Connected Accounts</h4>
            {accounts.some((a) => a.isDemo) && (
              <button
                type="button"
                onClick={async () => {
                  await window.glassmail.clearDemoAccounts()
                  await refreshAll()
                  showToast('Cleared sample mail')
                }}
                className="text-[11.5px] font-medium hover:underline"
                style={{ color: 'var(--accent-text)' }}
              >
                Clear sample mail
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
                        ({formatProviderLabel(a.provider)}
                        {a.isDemo ? ' · Sample' : ''})
                      </span>
                      {!a.isEnabled && (
                        <span
                          data-testid={`account-sync-paused-${a.id}`}
                          className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
                          style={{
                            background: 'var(--warning-soft)',
                            color: 'var(--warning)'
                          }}
                        >
                          Sync paused
                        </span>
                      )}
                    </div>
                    <div className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                      {a.email}
                    </div>
                    {!a.isDemo && a.provider === 'imap' && !a.caldavUrl && !a.icsFeedUrl && (
                      <div className="mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        Calendar kept on this computer
                      </div>
                    )}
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
                      onClick={() => openAccountEditor(a.id)}
                      aria-label={`Edit ${a.email}`}
                      className="inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                      style={{
                        borderColor: editingAccountId === a.id ? 'var(--accent)' : 'var(--border-strong)',
                        background: editingAccountId === a.id ? 'var(--accent-soft)' : 'transparent',
                        color: editingAccountId === a.id ? 'var(--accent-text)' : 'var(--text-primary)'
                      }}
                      title="Edit server, password or account settings"
                    >
                      <Pencil size={11} />
                      Edit
                    </button>
                  )}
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
                      clearRemovedAccountUi(a)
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
      )}

      {/* Per-Account Email Signatures — after adding an account */}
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

      {/* Closed developer section: own Google & Microsoft sign-in credentials */}
      <div
        ref={selfSetupRef}
        data-testid="settings-self-setup-section"
        className="rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <button
          type="button"
          aria-expanded={showSelfSetup}
          onClick={() => setShowSelfSetup((v) => !v)}
          className="flex w-full items-center justify-between gap-2 text-left transition hover:opacity-90"
        >
          <div>
            <div className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              Set this up myself
            </div>
            <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
              For people using their own Google or Microsoft app registration
            </div>
          </div>
          {showSelfSetup ? (
            <ChevronDown size={15} style={{ color: 'var(--text-muted)' }} />
          ) : (
            <ChevronRight size={15} style={{ color: 'var(--text-muted)' }} />
          )}
        </button>

        {showSelfSetup && (
          <div
            className="mt-4 space-y-5 border-t pt-4"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            {/* Own Google OAuth credentials */}
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h5 className="text-[13px] font-semibold">Own Google credentials</h5>
                  <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                    Import a Google Desktop OAuth JSON file or enter your Client ID and Client Secret below.
                  </p>
                </div>
                {hasOwnGoogleClient && (
                  <span
                    className="inline-flex items-center gap-1.5 text-[11.5px] font-medium"
                    style={{ color: 'var(--success)' }}
                  >
                    <Check size={13} /> OAuth ready
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => void handleImportOAuthJson()}
                  disabled={importingOAuthJson}
                  className="inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  style={{ borderColor: 'var(--border-strong)', background: 'var(--bg-main)', color: 'var(--text-primary)' }}
                >
                  <Upload size={13} /> {importingOAuthJson ? 'Importing…' : 'Import OAuth JSON'}
                </button>
              </div>

              {oauthImportError && (
                <div
                  role="alert"
                  className="rounded-lg border px-3 py-2 text-[12px]"
                  style={{
                    background: 'var(--danger-soft)',
                    borderColor: 'var(--danger)',
                    color: 'var(--danger)'
                  }}
                >
                  {oauthImportError}
                </div>
              )}

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    Google OAuth Client ID
                  </span>
                  <input
                    placeholder="Enter Client ID"
                    value={draft.googleOAuthClientId || ''}
                    onChange={(e) => setDraft({ ...draft, googleOAuthClientId: e.target.value })}
                    onBlur={() => void updateAndSave(draft)}
                    className="rounded-lg border px-3 py-2 text-[12.5px] outline-none placeholder:text-[var(--text-muted)] focus:border-[var(--accent)]"
                    style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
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
                    className="rounded-lg border px-3 py-2 text-[12.5px] outline-none placeholder:text-[var(--text-muted)] focus:border-[var(--accent)]"
                    style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
                  />
                </label>
              </div>

              {/* 3-Step Google Cloud Console Guide */}
              <div
                className="space-y-2 rounded-lg border p-3.5 text-[12px]"
                style={{
                  background: 'var(--bg-main)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-secondary)'
                }}
              >
                <div className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                  How to create free Google OAuth credentials (3 steps)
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
            </div>

            {/* Own Microsoft app registration */}
            <div className="space-y-2 border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
              <div>
                <h5 className="text-[13px] font-semibold">Own Microsoft app registration</h5>
                <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  From an app registered in Microsoft Entra for personal and work accounts, with the desktop redirect
                  address http://localhost. No client secret is needed.
                </p>
              </div>
              <label className="flex max-w-md flex-col gap-1">
                <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  Microsoft Application (client) ID
                </span>
                <input
                  placeholder="00000000-0000-0000-0000-000000000000"
                  value={draft.microsoftOAuthClientId || ''}
                  onChange={(e) => setDraft({ ...draft, microsoftOAuthClientId: e.target.value })}
                  onBlur={() => void updateAndSave(draft)}
                  className="rounded-lg border px-3 py-2 text-[12.5px] outline-none placeholder:text-[var(--text-muted)] focus:border-[var(--accent)]"
                  style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
                />
              </label>
            </div>
          </div>
        )}
      </div>

      {!guardEditExit && (
        <ConfirmModal dialog={localGuard.confirmDialog} onClose={localGuard.closeConfirmDialog} />
      )}
    </div>
  )
}
