import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import { ArrowLeft, Check, Loader2, Mail } from 'lucide-react'
import { CancelSignIn } from './CancelSignIn'
import type { ConfirmDialogState } from './ConfirmModal'
import { GoogleReviewNote } from './GoogleReviewNote'
import {
  ACCOUNT_ALERT_STYLE,
  ACCOUNT_INPUT_CLASS,
  ACCOUNT_INPUT_STYLE,
  AccountCheckList,
  MailServerAdvancedFields,
  MailServerHostFields,
  PasswordInput,
  type MailServerValues
} from './MailServerFields'
import type {
  Account,
  AccountCheckResult,
  AppSettings,
  EditAccountResult,
  OutlookFocusedMode
} from '../../../shared/types'

export interface AccountEditSession {
  accountId: string
  email: string
  isDirty: () => boolean
  isSaving: () => boolean
  save: () => Promise<boolean>
  focusForm: () => void
}

export interface AccountEditGuard {
  isEditing: boolean
  confirmDialog: ConfirmDialogState | null
  setSession: (session: AccountEditSession | null) => void
  guardExit: (proceed: () => void) => void
  closeConfirmDialog: () => void
}

export function useAccountEditGuard(): AccountEditGuard {
  const sessionRef = useRef<AccountEditSession | null>(null)
  const [isEditing, setIsEditing] = useState(false)
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null)

  const setSession = useCallback((session: AccountEditSession | null) => {
    sessionRef.current = session
    setIsEditing(session !== null)
  }, [])

  const closeConfirmDialog = useCallback(() => {
    setConfirmDialog(null)
    sessionRef.current?.focusForm()
  }, [])

  const guardExit = useCallback((proceed: () => void) => {
    const session = sessionRef.current
    if (!session || !session.isDirty()) {
      proceed()
      return
    }
    if (session.isSaving()) return

    setConfirmDialog({
      title: `Save your changes to ${session.email}?`,
      description: 'You made changes that have not been saved yet.',
      confirmLabel: 'Save',
      busyLabel: 'Checking & saving…',
      secondaryConfirmLabel: "Don't save",
      secondaryDanger: true,
      cancelLabel: 'Keep editing',
      onConfirm: async () => {
        const ok = await session.save()
        if (ok) {
          proceed()
        } else {
          session.focusForm()
        }
      },
      onSecondaryConfirm: () => {
        proceed()
      }
    })
  }, [])

  return {
    isEditing,
    confirmDialog,
    setSession,
    guardExit,
    closeConfirmDialog
  }
}

export interface EditAccountFormProps {
  account: Account
  settings: AppSettings | null
  onBeforeOAuth?: () => Promise<boolean>
  onClose: () => void
  onRequestClose?: () => void
  onSessionChange?: (session: AccountEditSession | null) => void
  onSaved?: (info: { accountId: string; email: string; checks?: AccountCheckResult[] }) => void
  refreshAll: () => Promise<void>
  showToast: (message: string, undo?: () => Promise<void>, durationMs?: number) => void
}

const OUTLOOK_FOCUSED_OPTIONS: { id: OutlookFocusedMode; label: string; desc: string }[] = [
  {
    id: 'focused-only',
    label: 'Focused only (hide "Other")',
    desc: 'Only show Focused emails in EveryBox — keeps "Other" mail safely in Outlook'
  },
  {
    id: 'other-to-updates',
    label: 'Send "Other" to Updates tab',
    desc: 'Keep Focused in People and route Other into Updates'
  },
  {
    id: 'all',
    label: 'Show all (Focused + Other)',
    desc: 'Sync every Inbox message normally'
  }
]

function buildInitialValues(account: Account): MailServerValues {
  return {
    name: account.name || '',
    imapHost: account.imapHost || '',
    imapPort: account.imapPort || 993,
    imapSecure: account.imapSecure !== false,
    smtpHost: account.smtpHost || '',
    smtpPort: account.smtpPort || 465,
    smtpSecure: account.smtpSecure !== false,
    smtpSeparateAuth: Boolean(account.smtpSeparateAuth),
    smtpUsername: account.smtpUsername || '',
    smtpPassword: '',
    caldavUrl: account.caldavUrl || '',
    caldavUsername: account.caldavUsername || '',
    caldavPassword: '',
    icsFeedUrl: account.icsFeedUrl || ''
  }
}

export function hasEditAccountChanges(
  account: Account,
  values: MailServerValues,
  password: string,
  outlookFocusedMode: OutlookFocusedMode
): boolean {
  if (values.name.trim() !== (account.name || '').trim()) return true
  if (account.provider === 'outlook-local') {
    return outlookFocusedMode !== (account.outlookFocusedMode || 'all')
  }
  if (account.provider !== 'imap') return false

  if (password.length > 0) return true
  if (values.imapHost.trim() !== (account.imapHost || '').trim()) return true
  if ((values.imapPort || 993) !== (account.imapPort || 993)) return true
  if (values.imapSecure !== (account.imapSecure !== false)) return true
  if (values.smtpHost.trim() !== (account.smtpHost || '').trim()) return true
  if ((values.smtpPort || 465) !== (account.smtpPort || 465)) return true
  if (values.smtpSecure !== (account.smtpSecure !== false)) return true
  if (values.smtpSeparateAuth !== Boolean(account.smtpSeparateAuth)) return true
  if (values.smtpSeparateAuth) {
    if (values.smtpUsername.trim() !== (account.smtpUsername || '').trim()) return true
    if (values.smtpPassword.length > 0) return true
  }
  if (values.caldavUrl.trim() !== (account.caldavUrl || '').trim()) return true
  if (values.caldavUsername.trim() !== (account.caldavUsername || '').trim()) return true
  if (values.caldavPassword.length > 0) return true
  if (values.icsFeedUrl.trim() !== (account.icsFeedUrl || '').trim()) return true
  return false
}

export const EditAccountForm: React.FC<EditAccountFormProps> = ({
  account,
  settings,
  onBeforeOAuth,
  onClose,
  onRequestClose,
  onSessionChange,
  onSaved,
  refreshAll,
  showToast
}) => {
  const idPrefix = useId()
  const formRef = useRef<HTMLFormElement>(null)
  const footerRef = useRef<HTMLDivElement>(null)
  const nameInputRef = useRef<HTMLInputElement>(null)
  const [values, setValues] = useState<MailServerValues>(() => buildInitialValues(account))
  const [password, setPassword] = useState('')
  const [outlookFocusedMode, setOutlookFocusedMode] = useState<OutlookFocusedMode>(
    account.outlookFocusedMode || 'all'
  )
  const [saving, setSaving] = useState(false)
  const [reconnecting, setReconnecting] = useState(false)
  const [errorResult, setErrorResult] = useState<EditAccountResult | null>(null)
  const [passwordResetKey, setPasswordResetKey] = useState(0)

  useEffect(() => {
    setValues(buildInitialValues(account))
    setPassword('')
    setOutlookFocusedMode(account.outlookFocusedMode || 'all')
    setErrorResult(null)
    setPasswordResetKey((k) => k + 1)
  }, [account.id])

  // Open at the top of the edit form with keyboard focus inside it
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      const formEl = formRef.current
      if (!formEl) return
      const scrollParent = formEl.closest('.overflow-y-auto') as HTMLElement | null
      if (scrollParent && scrollParent.scrollTop > 0) {
        scrollParent.scrollTop = 0
      }
      formEl.scrollIntoView?.({ block: 'start' })
      nameInputRef.current?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(raf)
  }, [account.id])

  const patchValues = (partial: Partial<MailServerValues>) => {
    setValues((prev) => ({ ...prev, ...partial }))
    if (errorResult) setErrorResult(null)
  }

  const hasOwnGoogleClient = Boolean(
    settings?.googleOAuthClientId?.trim() &&
      (settings?.googleOAuthClientSecret?.trim() || settings?.hasGoogleOAuthClientSecret)
  )
  const hasBuiltInGoogleClient = Boolean(settings?.hasBuiltInGoogleClient)

  const submitEdit = async (
    allowOutgoingOrCalendarFailure = false,
    opts?: { closeOnSuccess?: boolean }
  ): Promise<boolean> => {
    if (saving) return false

    const trimmedName = values.name.trim()
    if (!trimmedName) {
      setErrorResult({
        ok: false,
        failedPart: 'other',
        error: 'Enter a display name for this account.'
      })
      return false
    }
    if (account.provider === 'imap') {
      if (!values.imapHost.trim()) {
        setErrorResult({
          ok: false,
          failedPart: 'incoming',
          canSaveAnyway: false,
          error: 'Incoming server (IMAP): Enter the incoming server name.'
        })
        return false
      }
      if (!values.smtpHost.trim()) {
        setErrorResult({
          ok: false,
          failedPart: 'outgoing',
          canSaveAnyway: false,
          error: 'Outgoing server (SMTP): Enter the outgoing server name.'
        })
        return false
      }
    }

    setSaving(true)
    if (!allowOutgoingOrCalendarFailure) setErrorResult(null)
    try {
      const payload =
        account.provider === 'imap'
          ? {
              accountId: account.id,
              name: trimmedName,
              password: password || undefined,
              imapHost: values.imapHost.trim(),
              imapPort: values.imapPort || 993,
              imapSecure: values.imapSecure,
              smtpHost: values.smtpHost.trim(),
              smtpPort: values.smtpPort || 465,
              smtpSecure: values.smtpSecure,
              smtpSeparateAuth: values.smtpSeparateAuth,
              smtpUsername: values.smtpSeparateAuth ? values.smtpUsername.trim() : undefined,
              smtpPassword: values.smtpSeparateAuth && values.smtpPassword ? values.smtpPassword : undefined,
              caldavUrl: values.caldavUrl.trim(),
              caldavUsername: values.caldavUsername.trim(),
              caldavPassword: values.caldavPassword || undefined,
              icsFeedUrl: values.icsFeedUrl.trim(),
              allowOutgoingOrCalendarFailure
            }
          : account.provider === 'outlook-local'
            ? {
                accountId: account.id,
                name: trimmedName,
                outlookFocusedMode
              }
            : {
                accountId: account.id,
                name: trimmedName
              }

      const res = await window.glassmail.editAccount(payload)
      if (res.ok) {
        setPassword('')
        setValues((prev) => ({ ...prev, smtpPassword: '', caldavPassword: '' }))
        setPasswordResetKey((k) => k + 1)
        setErrorResult(null)
        await refreshAll()
        const calSummary = res.checks?.find((c) => c.part === 'calendar' && c.status === 'ok')?.summary
        showToast(
          allowOutgoingOrCalendarFailure
            ? `Saved settings for ${account.email} (some optional checks did not pass)`
            : calSummary
              ? `Saved settings for ${account.email} — ${calSummary}`
              : `Saved settings for ${account.email}`
        )
        onSaved?.({ accountId: account.id, email: account.email, checks: res.checks })
        if (opts?.closeOnSuccess !== false) {
          onClose()
        }
        return true
      } else {
        setErrorResult(res)
        return false
      }
    } catch (err) {
      setErrorResult({
        ok: false,
        failedPart: 'other',
        error: err instanceof Error ? err.message : 'Could not save account settings.'
      })
      return false
    } finally {
      setSaving(false)
    }
  }

  const latestRef = useRef({
    account,
    values,
    password,
    outlookFocusedMode,
    saving,
    submitEdit
  })
  latestRef.current = {
    account,
    values,
    password,
    outlookFocusedMode,
    saving,
    submitEdit
  }

  const focusForm = useCallback(() => {
    requestAnimationFrame(() => {
      formRef.current?.scrollIntoView?.({ block: 'nearest' })
      footerRef.current?.scrollIntoView?.({ block: 'nearest' })
    })
  }, [])

  useEffect(() => {
    if (!onSessionChange) return
    onSessionChange({
      accountId: account.id,
      email: account.email,
      isDirty: () => {
        const cur = latestRef.current
        return hasEditAccountChanges(cur.account, cur.values, cur.password, cur.outlookFocusedMode)
      },
      isSaving: () => latestRef.current.saving,
      save: () => latestRef.current.submitEdit(false, { closeOnSuccess: false }),
      focusForm
    })
    return () => {
      onSessionChange(null)
    }
  }, [account.id, account.email, onSessionChange, focusForm])

  useEffect(() => {
    if (!errorResult) return
    requestAnimationFrame(() => {
      footerRef.current?.scrollIntoView?.({ block: 'nearest' })
    })
  }, [errorResult])

  const handleRequestClose = onRequestClose ?? onClose

  const handleSignInAgain = async () => {
    if (reconnecting) return
    setErrorResult(null)
    if (onBeforeOAuth) {
      const ok = await onBeforeOAuth()
      if (!ok) return
    }
    setReconnecting(true)
    try {
      const res =
        account.provider === 'microsoft'
          ? await window.glassmail.connectMicrosoft(account.email)
          : await window.glassmail.connectGmail(account.email)
      if (res.ok) {
        await refreshAll()
        showToast(`Signed in again to ${res.email || account.email}`)
        onClose()
      } else {
        setErrorResult({
          ok: false,
          failedPart: 'other',
          error: res.error || 'Could not sign in again.'
        })
      }
    } catch (err) {
      setErrorResult({
        ok: false,
        failedPart: 'other',
        error: err instanceof Error ? err.message : 'Could not sign in again.'
      })
    } finally {
      setReconnecting(false)
    }
  }

  const nameId = `${idPrefix}-name`
  const emailId = `${idPrefix}-email`
  const passwordId = `${idPrefix}-password`

  return (
    <form
      ref={formRef}
      noValidate
      data-testid="edit-account-form"
      onSubmit={(e) => {
        e.preventDefault()
        void submitEdit(false)
      }}
      className="space-y-4 rounded-xl border px-5 pt-5 text-left"
      style={{ background: 'var(--bg-elevated)', borderColor: 'var(--accent)' }}
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <h4 className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            Edit account settings
          </h4>
          <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            Your mail, folders, drafts and rules stay right where they are when you update these settings.
          </p>
        </div>
        <button
          type="button"
          disabled={saving}
          onClick={handleRequestClose}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
          style={{ color: 'var(--text-secondary)' }}
        >
          <ArrowLeft size={13} />
          Back
        </button>
      </div>

      {/* Display name + read-only email address */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <label htmlFor={nameId} className="block text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
            Display name
          </label>
          <input
            ref={nameInputRef}
            id={nameId}
            type="text"
            required
            value={values.name}
            onChange={(e) => patchValues({ name: e.target.value })}
            aria-label="Display name"
            className={ACCOUNT_INPUT_CLASS}
            style={ACCOUNT_INPUT_STYLE}
          />
        </div>
        <div className="space-y-1">
          <label htmlFor={emailId} className="block text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
            Email address
          </label>
          <input
            id={emailId}
            type="email"
            readOnly
            value={account.email}
            aria-label="Email address"
            className={`${ACCOUNT_INPUT_CLASS} opacity-75`}
            style={ACCOUNT_INPUT_STYLE}
          />
        </div>
      </div>

      {/* Google or Microsoft account: Sign in again */}
      {(account.provider === 'gmail' || account.provider === 'microsoft') && (
        <div
          className="space-y-3 rounded-xl border p-4"
          style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
        >
          <p className="text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            {account.provider === 'gmail'
              ? 'If mail or calendar stopped updating, sign in again in your browser to refresh access with Google.'
              : 'If mail or calendar stopped updating, sign in again in your browser to refresh access with Microsoft.'}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={reconnecting}
              onClick={() => void handleSignInAgain()}
              className="inline-flex items-center gap-2 rounded-xl px-4 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
              style={{ background: 'var(--accent-btn)' }}
            >
              {reconnecting ? <Loader2 size={14} className="animate-spin" /> : <Mail size={14} />}
              {reconnecting ? 'Waiting for browser sign-in…' : 'Sign in again'}
            </button>
            {reconnecting && <CancelSignIn />}
          </div>
          {account.provider === 'gmail' && hasBuiltInGoogleClient && !hasOwnGoogleClient && <GoogleReviewNote />}
        </div>
      )}

      {/* Classic Outlook account: Focused Inbox mode */}
      {account.provider === 'outlook-local' && (
        <div className="space-y-2">
          <div className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
            Classic Outlook Focused Inbox filter
          </div>
          <div className="space-y-1.5">
            {OUTLOOK_FOCUSED_OPTIONS.map((opt) => {
              const active = outlookFocusedMode === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setOutlookFocusedMode(opt.id)}
                  className="flex w-full items-start justify-between gap-2 rounded-lg border px-3 py-2 text-left transition hover:bg-[var(--bg-hover)]"
                  style={{
                    borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
                    background: active ? 'var(--accent-soft)' : 'var(--bg-main)'
                  }}
                >
                  <div>
                    <div className="text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {opt.label}
                    </div>
                    <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {opt.desc}
                    </div>
                  </div>
                  {active && <Check size={13} className="mt-0.5 shrink-0" style={{ color: 'var(--accent)' }} />}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* Password (IMAP) account: shared fields */}
      {account.provider === 'imap' && (
        <div className="space-y-4">
          <div className="space-y-1">
            <label
              htmlFor={passwordId}
              className="block text-[12px] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              Password
            </label>
            <PasswordInput
              id={passwordId}
              value={password}
              onChange={(next) => {
                setPassword(next)
                if (errorResult) setErrorResult(null)
              }}
              placeholder="Leave empty to keep the current one"
              autoComplete="new-password"
              ariaLabel="Password"
              fieldLabel="password"
              resetKey={passwordResetKey}
            />
          </div>

          <MailServerHostFields
            idPrefix={idPrefix}
            imapHost={values.imapHost}
            smtpHost={values.smtpHost}
            onChange={patchValues}
            required
            showExplanations
          />

          <div
            className="rounded-xl border p-3.5"
            style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
          >
            <MailServerAdvancedFields
              idPrefix={idPrefix}
              values={values}
              onChange={patchValues}
              isEditMode
              hasSmtpPassword={Boolean(account.hasSmtpPassword)}
              hasCaldavPassword={Boolean(account.hasCaldavPassword)}
              passwordResetKey={passwordResetKey}
            />
          </div>
        </div>
      )}

      {/* Pinned action bar: keeps failed checks, Cancel, Save anyway, and Save changes visible together */}
      <div
        ref={footerRef}
        data-testid="edit-account-footer"
        className="sticky bottom-0 z-10 -mx-5 space-y-2.5 rounded-b-xl border-t px-5 py-3"
        style={{
          background: 'var(--bg-elevated)',
          borderColor: 'var(--border-subtle)',
          boxShadow: '0 -8px 20px -12px rgba(0, 0, 0, 0.28)'
        }}
      >
        {(errorResult?.error || (errorResult?.checks && errorResult.checks.length > 0)) && (
          <div
            role="alert"
            className="max-h-[min(280px,42vh)] space-y-2 overflow-y-auto rounded-lg border px-3 py-2.5 text-[12px]"
            style={ACCOUNT_ALERT_STYLE}
          >
            {errorResult.checks && errorResult.checks.length > 0 ? (
              <AccountCheckList checks={errorResult.checks} />
            ) : (
              <p className="font-medium">{errorResult.error}</p>
            )}
            {errorResult.canSaveAnyway && errorResult.saveAnywayWarning && (
              <p className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                {errorResult.saveAnywayWarning}
              </p>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            disabled={saving}
            onClick={handleRequestClose}
            className="rounded-lg border px-3.5 py-1.5 text-[12.5px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
          >
            Cancel
          </button>
          {errorResult?.canSaveAnyway && (
            <button
              type="button"
              disabled={saving}
              onClick={() => void submitEdit(true)}
              className="rounded-lg border px-3.5 py-1.5 text-[12.5px] font-semibold transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
              style={{
                borderColor: 'var(--warning)',
                background: 'var(--warning-soft)',
                color: 'var(--warning)'
              }}
            >
              Save anyway
            </button>
          )}
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-2 rounded-xl px-4 py-1.5 text-[12.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
            style={{ background: 'var(--accent-btn)' }}
          >
            {saving && <Loader2 size={13} className="animate-spin" />}
            {saving ? 'Checking & saving…' : 'Save changes'}
          </button>
        </div>
      </div>
    </form>
  )
}
