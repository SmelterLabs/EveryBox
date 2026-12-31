import React, { useEffect, useId, useState } from 'react'
import { ArrowLeft, Check, Loader2, Mail } from 'lucide-react'
import { CancelSignIn } from './CancelSignIn'
import { GoogleReviewNote } from './GoogleReviewNote'
import {
  ACCOUNT_ALERT_STYLE,
  ACCOUNT_INPUT_CLASS,
  ACCOUNT_INPUT_STYLE,
  AccountCheckList,
  MailServerAdvancedFields,
  MailServerHostFields,
  type MailServerValues
} from './MailServerFields'
import type {
  Account,
  AccountCheckResult,
  AppSettings,
  EditAccountResult,
  OutlookFocusedMode
} from '../../../shared/types'

export interface EditAccountFormProps {
  account: Account
  settings: AppSettings | null
  onBeforeOAuth?: () => Promise<boolean>
  onClose: () => void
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

export const EditAccountForm: React.FC<EditAccountFormProps> = ({
  account,
  settings,
  onBeforeOAuth,
  onClose,
  onSaved,
  refreshAll,
  showToast
}) => {
  const idPrefix = useId()
  const [values, setValues] = useState<MailServerValues>(() => buildInitialValues(account))
  const [password, setPassword] = useState('')
  const [outlookFocusedMode, setOutlookFocusedMode] = useState<OutlookFocusedMode>(
    account.outlookFocusedMode || 'all'
  )
  const [saving, setSaving] = useState(false)
  const [reconnecting, setReconnecting] = useState(false)
  const [errorResult, setErrorResult] = useState<EditAccountResult | null>(null)

  useEffect(() => {
    setValues(buildInitialValues(account))
    setPassword('')
    setOutlookFocusedMode(account.outlookFocusedMode || 'all')
    setErrorResult(null)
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

  const submitEdit = async (allowOutgoingOrCalendarFailure = false) => {
    if (saving) return
    setSaving(true)
    if (!allowOutgoingOrCalendarFailure) setErrorResult(null)
    try {
      const payload =
        account.provider === 'imap'
          ? {
              accountId: account.id,
              name: values.name.trim() || account.name,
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
                name: values.name.trim() || account.name,
                outlookFocusedMode
              }
            : {
                accountId: account.id,
                name: values.name.trim() || account.name
              }

      const res = await window.glassmail.editAccount(payload)
      if (res.ok) {
        setPassword('')
        setValues((prev) => ({ ...prev, smtpPassword: '', caldavPassword: '' }))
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
        onClose()
      } else {
        setErrorResult(res)
      }
    } catch (err) {
      setErrorResult({
        ok: false,
        failedPart: 'other',
        error: err instanceof Error ? err.message : 'Could not save account settings.'
      })
    } finally {
      setSaving(false)
    }
  }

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
      data-testid="edit-account-form"
      onSubmit={(e) => {
        e.preventDefault()
        void submitEdit(false)
      }}
      className="space-y-4 rounded-xl border p-5 text-left"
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
          onClick={onClose}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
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
            <input
              id={passwordId}
              type="password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value)
                if (errorResult) setErrorResult(null)
              }}
              placeholder="Leave empty to keep the current one"
              autoComplete="new-password"
              aria-label="Password"
              className={ACCOUNT_INPUT_CLASS}
              style={ACCOUNT_INPUT_STYLE}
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
            />
          </div>
        </div>
      )}

      {(errorResult?.error || (errorResult?.checks && errorResult.checks.length > 0)) && (
        <div role="alert" className="space-y-2 rounded-lg border px-3 py-2.5 text-[12px]" style={ACCOUNT_ALERT_STYLE}>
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

      <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }}>
        <button
          type="button"
          disabled={saving}
          onClick={onClose}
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
    </form>
  )
}
