import React, { useEffect, useId, useRef, useState } from 'react'
import { ArrowLeft, Check, ChevronDown, ChevronRight, Loader2, Mail } from 'lucide-react'
import {
  classifyEmailAddress,
  getGmailImapPreset,
  MAIL_PROVIDER_PRESETS,
  type MailProviderPreset
} from '../utils/mailPresets'
import { hasClassicOutlook } from '../utils/platform'
import { useAddAccountDraft } from '../store/addAccountDraft'
import { CancelSignIn } from './CancelSignIn'
import { GoogleReviewNote } from './GoogleReviewNote'
import { PresetHint } from './PresetHint'
import {
  ACCOUNT_ALERT_STYLE,
  ACCOUNT_INPUT_CLASS,
  ACCOUNT_INPUT_STYLE,
  AccountCheckList,
  MailServerAdvancedFields,
  MailServerHostFields,
  PasswordInput
} from './MailServerFields'
import type { Account, AppSettings, OutlookStoreInfo } from '../../../shared/types'

export interface AddAccountFormProps {
  context: 'welcome' | 'settings'
  accounts: Account[]
  settings: AppSettings | null
  initialSection?: 'add' | 'gmail' | 'microsoft' | 'imap' | 'outlook' | null
  onBeforeOAuth?: () => Promise<boolean>
  onOpenSelfSetup?: () => void
  onEditExistingAccount?: (accountId: string, onOpened?: () => void) => void
  onConnected?: (info: { accountId?: string; email?: string }) => void
  refreshAll: () => Promise<void>
  showToast: (message: string, undo?: () => Promise<void>, durationMs?: number) => void
}

export const AddAccountForm: React.FC<AddAccountFormProps> = ({
  context,
  accounts,
  settings,
  initialSection,
  onBeforeOAuth,
  onOpenSelfSetup,
  onEditExistingAccount,
  onConnected,
  refreshAll,
  showToast
}) => {
  const idPrefix = useId()
  const draft = useAddAccountDraft()

  const [lookingUp, setLookingUp] = useState(false)
  const [emailError, setEmailError] = useState<string | null>(null)
  const [alreadyConnectedAccount, setAlreadyConnectedAccount] = useState<Account | null>(null)
  const [connectingGoogle, setConnectingGoogle] = useState(false)
  const [googleError, setGoogleError] = useState<string | null>(null)
  const [connectingMicrosoft, setConnectingMicrosoft] = useState(false)
  const [microsoftError, setMicrosoftError] = useState<string | null>(null)
  const [connectingImap, setConnectingImap] = useState(false)
  const [imapError, setImapError] = useState<string | null>(null)
  const [imapExistingAccount, setImapExistingAccount] = useState<Account | null>(null)

  const [scanningOutlook, setScanningOutlook] = useState(false)
  const [outlookStores, setOutlookStores] = useState<OutlookStoreInfo[] | null>(null)
  const [outlookError, setOutlookError] = useState<string | null>(null)
  const [connectingOutlookEmail, setConnectingOutlookEmail] = useState<string | null>(null)
  const [passwordResetKey, setPasswordResetKey] = useState(0)

  // Captured on step entry, never toggled while typing so fields never shift
  const [showEmailOnCredentialsStep, setShowEmailOnCredentialsStep] = useState(
    () => (draft.step === 'manual' || draft.step === 'password') && !draft.email.trim()
  )

  const lookupSeqRef = useRef(0)
  const emailInputRef = useRef<HTMLInputElement>(null)
  const passwordInputRef = useRef<HTMLInputElement>(null)
  const imapHostInputRef = useRef<HTMLInputElement>(null)
  const manualEmailInputRef = useRef<HTMLInputElement>(null)
  const oauthButtonRef = useRef<HTMLButtonElement>(null)
  const connectionResultRef = useRef<HTMLDivElement>(null)
  const skipNextStepFocusRef = useRef(false)
  const appliedSectionRef = useRef<string | null>(null)

  const hasOwnGoogleClient = Boolean(
    settings?.googleOAuthClientId?.trim() &&
      (settings?.googleOAuthClientSecret?.trim() || settings?.hasGoogleOAuthClientSecret)
  )
  const hasBuiltInGoogleClient = Boolean(settings?.hasBuiltInGoogleClient)
  const canSignInWithGoogle = hasOwnGoogleClient || hasBuiltInGoogleClient

  const activePreset: MailProviderPreset | undefined = draft.presetId
    ? MAIL_PROVIDER_PRESETS.find((p) => p.id === draft.presetId)
    : undefined

  const findConnectedAccount = (email: string): Account | undefined => {
    const normalized = email.trim().toLowerCase()
    if (!normalized) return undefined
    return accounts.find((a) => !a.isDemo && a.email.toLowerCase() === normalized)
  }

  // Honor explicit provider deep-links (e.g. Sidebar "Reconnect" for a specific provider)
  useEffect(() => {
    if (!initialSection || initialSection === 'add') {
      appliedSectionRef.current = null
      return
    }
    if (appliedSectionRef.current === initialSection) return
    appliedSectionRef.current = initialSection
    if (initialSection === 'gmail') {
      draft.setStep('google')
    } else if (initialSection === 'microsoft') {
      draft.setStep('microsoft')
    } else if (initialSection === 'outlook' && hasClassicOutlook) {
      draft.setStep('outlook')
    } else if (initialSection === 'imap') {
      setShowEmailOnCredentialsStep(true)
      draft.patch({ step: 'manual', source: draft.source ?? 'manual' })
    }
  }, [initialSection, draft])

  // Move focus cleanly when switching steps for keyboard-only users
  const prevStepRef = useRef(draft.step)
  useEffect(() => {
    if (prevStepRef.current === draft.step) return
    prevStepRef.current = draft.step
    if (skipNextStepFocusRef.current) {
      skipNextStepFocusRef.current = false
      return
    }
    requestAnimationFrame(() => {
      if (draft.step === 'email') {
        emailInputRef.current?.focus()
      } else if (draft.step === 'password') {
        if (showEmailOnCredentialsStep) manualEmailInputRef.current?.focus()
        else passwordInputRef.current?.focus()
      } else if (draft.step === 'manual') {
        if (showEmailOnCredentialsStep) manualEmailInputRef.current?.focus()
        else if (!draft.imapHost.trim()) imapHostInputRef.current?.focus()
        else passwordInputRef.current?.focus()
      } else if (draft.step === 'google' || draft.step === 'microsoft') {
        oauthButtonRef.current?.focus()
      }
    })
  }, [draft.step, draft.imapHost, showEmailOnCredentialsStep])

  // Scroll the post-connect check result into view and focus it so it is seen and announced
  const connectionResultKey = draft.connectionResult
    ? `${draft.connectionResult.accountId}|${draft.connectionResult.email}`
    : null
  useEffect(() => {
    if (!connectionResultKey) return
    const raf = requestAnimationFrame(() => {
      const el = connectionResultRef.current
      if (!el) return
      const scrollParent = el.closest('.overflow-y-auto') as HTMLElement | null
      if (scrollParent && scrollParent.scrollTop > 0) {
        scrollParent.scrollTop = 0
      }
      el.scrollIntoView?.({ block: 'start' })
      el.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(raf)
  }, [connectionResultKey])

  // Clear duplicate-account notices if that account is removed while this form is open
  useEffect(() => {
    if (alreadyConnectedAccount && !accounts.some((a) => !a.isDemo && a.id === alreadyConnectedAccount.id)) {
      setAlreadyConnectedAccount(null)
    }
    if (imapExistingAccount && !accounts.some((a) => !a.isDemo && a.id === imapExistingAccount.id)) {
      setImapExistingAccount(null)
      setImapError(null)
    }
  }, [accounts, alreadyConnectedAccount, imapExistingAccount])

  const openExistingAccountSettings = (targetId: string) => {
    const clearAddForm = () => {
      if (useAddAccountDraft.getState().step !== 'email') {
        skipNextStepFocusRef.current = true
      }
      setEmailError(null)
      setAlreadyConnectedAccount(null)
      setImapError(null)
      setImapExistingAccount(null)
      setOutlookError(null)
      draft.reset()
    }
    if (!onEditExistingAccount) {
      clearAddForm()
      return
    }
    onEditExistingAccount(targetId, clearAddForm)
  }

  // Scan Classic Outlook stores automatically when entering the Outlook step
  const scanOutlookStores = async () => {
    setScanningOutlook(true)
    setOutlookError(null)
    try {
      const res = await window.glassmail.listOutlookStores()
      if (res.available) {
        setOutlookStores(res.stores || [])
        if (!res.stores || res.stores.length === 0) {
          setOutlookError('No mail accounts were found in Classic Outlook on this computer.')
        }
      } else {
        setOutlookStores([])
        setOutlookError(
          res.error ||
            'Classic Outlook is not installed on this computer. The new Outlook app from Microsoft cannot be read this way; sign in with Microsoft instead.'
        )
      }
    } catch {
      setOutlookStores([])
      setOutlookError(
        'Could not connect to Classic Outlook on this computer. Make sure Classic Outlook is installed and open, or sign in with Microsoft instead.'
      )
    } finally {
      setScanningOutlook(false)
    }
  }

  useEffect(() => {
    if (draft.step !== 'outlook') return
    void scanOutlookStores()
  }, [draft.step])

  const goBackToEmail = () => {
    lookupSeqRef.current += 1
    setLookingUp(false)
    setEmailError(null)
    setAlreadyConnectedAccount(null)
    setGoogleError(null)
    setMicrosoftError(null)
    setImapError(null)
    setImapExistingAccount(null)
    setOutlookError(null)
    setPasswordResetKey((k) => k + 1)
    draft.setStep('email')
  }

  const applyPresetAndGoToPassword = (
    preset: MailProviderPreset,
    domain: string | null,
    source: 'preset' | 'google-app-password'
  ) => {
    const keepEdits = draft.presetId === preset.id && draft.resolvedDomain === domain && Boolean(draft.imapHost)
    setShowEmailOnCredentialsStep(!draft.email.trim())
    setImapError(null)
    setImapExistingAccount(null)
    if (keepEdits) {
      draft.patch({ step: 'password', source })
      return
    }
    draft.patch({
      step: 'password',
      source,
      presetId: preset.id,
      resolvedDomain: domain,
      imapHost: preset.imapHost,
      imapPort: preset.imapPort,
      imapSecure: preset.imapPort === 993,
      smtpHost: preset.smtpHost,
      smtpPort: preset.smtpPort,
      smtpSecure: preset.smtpPort === 465,
      caldavUrl: preset.caldavUrl ?? ''
    })
  }

  const handleEmailContinue = async (e: React.FormEvent) => {
    e.preventDefault()
    if (lookingUp) return
    const trimmed = draft.email.trim()
    const route = classifyEmailAddress(trimmed)
    if (!route) {
      setAlreadyConnectedAccount(null)
      setEmailError('Enter a valid email address, like name@example.com.')
      emailInputRef.current?.focus()
      return
    }
    setEmailError(null)
    setGoogleError(null)
    setMicrosoftError(null)
    setImapError(null)
    setImapExistingAccount(null)

    // Offer to open its settings right away if this address is already connected
    const existing = findConnectedAccount(trimmed)
    if (existing) {
      setAlreadyConnectedAccount(existing)
      return
    }
    setAlreadyConnectedAccount(null)

    if (route.kind === 'google') {
      const domainChanged = Boolean(draft.resolvedDomain && draft.resolvedDomain !== route.domain)
      draft.patch({
        step: 'google',
        email: trimmed,
        source: null,
        presetId: route.gmailImapPreset.id,
        resolvedDomain: route.domain,
        ...(domainChanged ? { password: '', smtpPassword: '', caldavPassword: '' } : {})
      })
      return
    }

    if (route.kind === 'microsoft') {
      const domainChanged = Boolean(draft.resolvedDomain && draft.resolvedDomain !== route.domain)
      draft.patch({
        step: 'microsoft',
        email: trimmed,
        source: null,
        presetId: null,
        resolvedDomain: route.domain,
        ...(domainChanged ? { password: '', smtpPassword: '', caldavPassword: '' } : {})
      })
      return
    }

    if (route.kind === 'preset') {
      const domainChanged = Boolean(draft.resolvedDomain && draft.resolvedDomain !== route.domain)
      draft.patch({
        email: trimmed,
        ...(domainChanged ? { password: '', smtpPassword: '', caldavPassword: '' } : {})
      })
      applyPresetAndGoToPassword(route.preset, route.domain, 'preset')
      return
    }

    // Unknown domain: if already resolved for this exact domain, keep everything typed and return to that screen
    if (draft.resolvedDomain === route.domain && (draft.source === 'manual' || draft.source === 'dns')) {
      setShowEmailOnCredentialsStep(false)
      draft.patch({ email: trimmed, step: 'manual' })
      return
    }

    const seq = ++lookupSeqRef.current
    setLookingUp(true)
    try {
      const result = window.glassmail.discoverMailAccount
        ? await window.glassmail.discoverMailAccount(trimmed)
        : ({ kind: 'manual', domain: route.domain } as const)
      if (seq !== lookupSeqRef.current) return

      const domain = result.domain || route.domain
      const domainChanged = Boolean(draft.resolvedDomain && draft.resolvedDomain !== domain)
      const clearedPasswords = domainChanged ? { password: '', smtpPassword: '', caldavPassword: '' } : {}
      if (result.kind === 'google') {
        const gmailPreset = getGmailImapPreset()
        draft.patch({
          step: 'google',
          email: trimmed,
          source: 'google-mx',
          presetId: gmailPreset.id,
          resolvedDomain: domain,
          ...clearedPasswords,
          ...(result.servers
            ? {
                imapHost: result.servers.imapHost || '',
                imapPort: result.servers.imapPort ?? 993,
                imapSecure: result.servers.imapSecure ?? true,
                smtpHost: result.servers.smtpHost || '',
                smtpPort: result.servers.smtpPort ?? 465,
                smtpSecure: result.servers.smtpSecure ?? true
              }
            : {})
        })
        return
      }

      if (result.kind === 'microsoft') {
        draft.patch({
          step: 'microsoft',
          email: trimmed,
          source: 'microsoft-mx',
          presetId: null,
          resolvedDomain: domain,
          ...clearedPasswords,
          ...(result.servers
            ? {
                imapHost: result.servers.imapHost || '',
                imapPort: result.servers.imapPort ?? 993,
                imapSecure: result.servers.imapSecure ?? true,
                smtpHost: result.servers.smtpHost || '',
                smtpPort: result.servers.smtpPort ?? 465,
                smtpSecure: result.servers.smtpSecure ?? true
              }
            : {})
        })
        return
      }

      setShowEmailOnCredentialsStep(false)
      if (result.kind === 'imap') {
        const s = result.servers
        const nextImapPort = s.imapPort ?? 993
        const nextSmtpPort = s.smtpPort ?? 465
        draft.patch({
          step: 'manual',
          email: trimmed,
          source: 'dns',
          presetId: null,
          resolvedDomain: domain,
          ...clearedPasswords,
          imapHost: s.imapHost || '',
          imapPort: nextImapPort,
          imapSecure: s.imapSecure ?? nextImapPort === 993,
          smtpHost: s.smtpHost || '',
          smtpPort: nextSmtpPort,
          smtpSecure: s.smtpSecure ?? nextSmtpPort === 465
        })
        return
      }

      draft.patch({
        step: 'manual',
        email: trimmed,
        source: 'manual',
        presetId: null,
        resolvedDomain: domain,
        ...clearedPasswords,
        ...(domainChanged
          ? {
              imapHost: '',
              imapPort: 993,
              imapSecure: true,
              smtpHost: '',
              smtpPort: 465,
              smtpSecure: true
            }
          : {})
      })
    } catch {
      if (seq !== lookupSeqRef.current) return
      setShowEmailOnCredentialsStep(false)
      draft.patch({
        step: 'manual',
        email: trimmed,
        source: 'manual',
        presetId: null,
        resolvedDomain: route.domain
      })
    } finally {
      if (seq === lookupSeqRef.current) setLookingUp(false)
    }
  }

  const handleConnectGoogle = async () => {
    if (connectingGoogle) return
    setGoogleError(null)
    if (onBeforeOAuth) {
      const saved = await onBeforeOAuth()
      if (!saved) return
    }
    setConnectingGoogle(true)
    try {
      const hint = draft.email.trim() || undefined
      const res = await window.glassmail.connectGmail(hint)
      if (res.ok) {
        draft.reset()
        await refreshAll()
        showToast(res.email ? `Connected ${res.email}` : 'Connected Google account')
        onConnected?.({ accountId: res.accountId, email: res.email })
      } else {
        setGoogleError(res.error || 'Could not sign in with Google.')
      }
    } catch (err) {
      setGoogleError(err instanceof Error ? err.message : 'Could not sign in with Google.')
    } finally {
      setConnectingGoogle(false)
    }
  }

  const handleConnectMicrosoft = async () => {
    if (connectingMicrosoft) return
    setMicrosoftError(null)
    if (onBeforeOAuth) {
      const saved = await onBeforeOAuth()
      if (!saved) return
    }
    setConnectingMicrosoft(true)
    try {
      const hint = draft.email.trim() || undefined
      const res = await window.glassmail.connectMicrosoft(hint)
      if (res.ok) {
        draft.reset()
        await refreshAll()
        showToast(res.email ? `Connected ${res.email}` : 'Connected Microsoft account')
        onConnected?.({ accountId: res.accountId, email: res.email })
      } else {
        setMicrosoftError(res.error || 'Could not sign in with Microsoft.')
        if (res.needsClientId) onOpenSelfSetup?.()
      }
    } catch (err) {
      setMicrosoftError(err instanceof Error ? err.message : 'Could not sign in with Microsoft.')
    } finally {
      setConnectingMicrosoft(false)
    }
  }

  const handleConnectOutlookStore = async (store: OutlookStoreInfo) => {
    if (connectingOutlookEmail) return
    setConnectingOutlookEmail(store.email)
    setOutlookError(null)
    try {
      const domainLabel = store.email.split('@')[1]?.split('.')[0] || store.displayName
      const friendlyName =
        context === 'settings' && domainLabel
          ? domainLabel.charAt(0).toUpperCase() + domainLabel.slice(1)
          : store.displayName || store.email
      const res = await window.glassmail.connectOutlookLocalAccount({
        name: friendlyName,
        email: store.email,
        storeName: store.displayName,
        ...(store.calendarPath ? { calendarPath: store.calendarPath } : {})
      })
      if (res.ok) {
        draft.reset()
        await refreshAll()
        showToast(`Connected ${store.email}`)
        onConnected?.({ accountId: res.accountId, email: store.email })
      } else {
        setOutlookError(
          res.error ||
            'Could not connect this Classic Outlook mailbox. Make sure Classic Outlook is open, or sign in with Microsoft instead.'
        )
      }
    } catch {
      setOutlookError(
        'Could not connect this Classic Outlook mailbox. Make sure Classic Outlook is open, or sign in with Microsoft instead.'
      )
    } finally {
      setConnectingOutlookEmail(null)
    }
  }

  const handleConnectImap = async (e: React.FormEvent) => {
    e.preventDefault()
    if (connectingImap) return
    const trimmedEmail = draft.email.trim()
    const resolvedImapHost = draft.imapHost.trim()
    const resolvedSmtpHost = draft.smtpHost.trim()
    setImapExistingAccount(null)
    if (!trimmedEmail || !draft.password) {
      setImapError('Enter your email address and password.')
      return
    }
    const existing = findConnectedAccount(trimmedEmail)
    if (existing) {
      setImapExistingAccount(existing)
      setImapError(`${existing.email} is already connected.`)
      return
    }
    if (!resolvedImapHost || !resolvedSmtpHost) {
      setImapError('Enter both the incoming server (IMAP) and outgoing server (SMTP) names.')
      return
    }

    setConnectingImap(true)
    setImapError(null)
    if (context === 'welcome') {
      draft.patch({ holdWelcome: true })
    }
    try {
      const derivedName =
        draft.name.trim() ||
        (activePreset && activePreset.id !== 'gmail-imap'
          ? activePreset.label
          : trimmedEmail.split('@')[0] || 'Mail')

      const payload: Record<string, unknown> = {
        name: derivedName,
        email: trimmedEmail,
        password: draft.password,
        imapHost: resolvedImapHost,
        imapPort: draft.imapPort || 993,
        imapSecure: draft.imapSecure,
        smtpHost: resolvedSmtpHost,
        smtpPort: draft.smtpPort || 465,
        smtpSecure: draft.smtpSecure
      }
      if (draft.smtpSeparateAuth) {
        payload.smtpSeparateAuth = true
        if (draft.smtpUsername.trim()) payload.smtpUsername = draft.smtpUsername.trim()
        if (draft.smtpPassword) payload.smtpPassword = draft.smtpPassword
      }
      if (draft.caldavUrl.trim()) {
        payload.caldavUrl = draft.caldavUrl.trim()
        if (draft.caldavUsername.trim()) payload.caldavUsername = draft.caldavUsername.trim()
        if (draft.caldavPassword) payload.caldavPassword = draft.caldavPassword
      }
      if (draft.icsFeedUrl.trim()) {
        payload.icsFeedUrl = draft.icsFeedUrl.trim()
      }

      const res = await window.glassmail.addImapAccount(payload)
      if (res.ok) {
        setPasswordResetKey((k) => k + 1)
        draft.reset()
        if (res.checks && res.checks.length > 0) {
          draft.patch({
            connectionResult: {
              accountId: res.accountId || '',
              email: trimmedEmail,
              checks: res.checks
            },
            holdWelcome: context === 'welcome'
          })
        }
        await refreshAll()
        if (res.sendError) {
          showToast(
            `${trimmedEmail} receives mail, but sending does not work yet. ${res.sendError}`,
            undefined,
            20_000
          )
        } else if (res.calendarError) {
          showToast(
            `${trimmedEmail} receives mail, but its calendar did not connect. ${res.calendarError}`,
            undefined,
            16_000
          )
        } else {
          showToast(`Connected ${trimmedEmail}`)
        }
        onConnected?.({ accountId: res.accountId, email: trimmedEmail })
      } else {
        if (context === 'welcome') draft.patch({ holdWelcome: false })
        setImapError(res.error || 'Could not connect this account.')
      }
    } catch (err) {
      if (context === 'welcome') draft.patch({ holdWelcome: false })
      setImapError(err instanceof Error ? err.message : 'Could not connect this account.')
    } finally {
      setConnectingImap(false)
    }
  }

  // ---- Post-connect check result card (receiving, sending, calendar) ----
  if (draft.connectionResult) {
    const result = draft.connectionResult
    const hasProblem = result.checks.some((c) => c.status === 'error' || c.status === 'warning')
    return (
      <div
        ref={connectionResultRef}
        data-testid="account-connection-result"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        tabIndex={-1}
        className="space-y-3.5 text-left outline-none"
      >
        <div>
          <h3 className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {hasProblem ? `Connected ${result.email} — check below` : `Connected ${result.email}`}
          </h3>
          <p className="mt-0.5 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            {hasProblem
              ? 'Your account is connected and mail is arriving. You can fix what did not connect right now.'
              : 'Your account is ready and EveryBox is fetching your mail.'}
          </p>
        </div>

        <div
          className="rounded-xl border px-3.5 py-3"
          style={{
            background: 'var(--bg-elevated)',
            borderColor: hasProblem ? 'var(--warning)' : 'var(--border-subtle)'
          }}
        >
          <AccountCheckList checks={result.checks} />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {hasProblem && result.accountId && onEditExistingAccount && (
            <button
              type="button"
              onClick={() => openExistingAccountSettings(result.accountId)}
              className="rounded-xl px-4 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90"
              style={{ background: 'var(--accent-btn)' }}
            >
              Edit account settings
            </button>
          )}
          {context === 'welcome' ? (
            <button
              type="button"
              onClick={() => draft.clearConnectionResult()}
              className={
                hasProblem
                  ? 'rounded-xl border px-4 py-2 text-[12.5px] font-medium transition hover:bg-[var(--bg-hover)]'
                  : 'inline-flex flex-1 items-center justify-center rounded-xl px-4 py-2 text-[13px] font-semibold text-white transition hover:opacity-90'
              }
              style={
                hasProblem
                  ? { borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }
                  : { background: 'var(--accent-btn)' }
              }
            >
              Open inbox
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                draft.clearConnectionResult()
                requestAnimationFrame(() => emailInputRef.current?.focus())
              }}
              className={
                hasProblem
                  ? 'rounded-xl border px-4 py-2 text-[12.5px] font-medium transition hover:bg-[var(--bg-hover)]'
                  : 'rounded-xl px-4 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90'
              }
              style={
                hasProblem
                  ? { borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }
                  : { background: 'var(--accent-btn)' }
              }
            >
              Add another account
            </button>
          )}
          {!hasProblem && result.accountId && onEditExistingAccount && (
            <button
              type="button"
              onClick={() => openExistingAccountSettings(result.accountId)}
              className="rounded-xl border px-3.5 py-2 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
            >
              Edit account settings
            </button>
          )}
        </div>
      </div>
    )
  }

  // ---- Step 1: Email address first + quiet direct choices ----
  if (draft.step === 'email') {
    const emailInputId = `${idPrefix}-email`
    return (
      <div data-testid="add-account-form" className="space-y-4 text-left">
        <form onSubmit={(e) => void handleEmailContinue(e)} noValidate className="space-y-2.5">
          <label
            htmlFor={emailInputId}
            className="block text-[14px] font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            What is your email address?
          </label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              ref={emailInputRef}
              id={emailInputId}
              type="email"
              value={draft.email}
              onChange={(e) => {
                draft.patch({ email: e.target.value })
                if (emailError) setEmailError(null)
                if (alreadyConnectedAccount) setAlreadyConnectedAccount(null)
              }}
              placeholder="name@example.com"
              autoComplete="email"
              aria-label="Email address"
              className={`${ACCOUNT_INPUT_CLASS} flex-1`}
              style={ACCOUNT_INPUT_STYLE}
            />
            <button
              type="submit"
              disabled={lookingUp}
              className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl px-5 py-2 text-[13px] font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
              style={{ background: 'var(--accent-btn)' }}
            >
              {lookingUp && <Loader2 size={14} className="animate-spin" />}
              {lookingUp ? 'Checking…' : 'Continue'}
            </button>
          </div>
          {emailError && (
            <div role="alert" className="rounded-lg border px-3 py-2 text-[12px]" style={ACCOUNT_ALERT_STYLE}>
              {emailError}
            </div>
          )}
          {alreadyConnectedAccount && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-[12px]"
              style={{
                background: 'var(--accent-soft)',
                borderColor: 'var(--accent)',
                color: 'var(--text-primary)'
              }}
            >
              <span>{alreadyConnectedAccount.email} is already connected.</span>
              {onEditExistingAccount && (
                <button
                  type="button"
                  onClick={() => openExistingAccountSettings(alreadyConnectedAccount.id)}
                  className="rounded-lg px-2.5 py-1 text-[11.5px] font-semibold text-white transition hover:opacity-90"
                  style={{ background: 'var(--accent-btn)' }}
                >
                  Open account settings
                </button>
              )}
            </div>
          )}
        </form>

        <div className="border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }}>
          <div className="mb-2 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            Or pick a provider directly
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setGoogleError(null)
                draft.patch({ step: 'google', source: null })
              }}
              className="rounded-lg border px-3 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
              style={{
                background: 'var(--bg-main)',
                borderColor: 'var(--border-strong)',
                color: 'var(--text-primary)'
              }}
            >
              Google
            </button>
            <button
              type="button"
              onClick={() => {
                setMicrosoftError(null)
                draft.patch({ step: 'microsoft', source: null })
              }}
              className="rounded-lg border px-3 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
              style={{
                background: 'var(--bg-main)',
                borderColor: 'var(--border-strong)',
                color: 'var(--text-primary)'
              }}
            >
              Microsoft
            </button>
            {hasClassicOutlook && (
              <button
                type="button"
                onClick={() => {
                  setOutlookError(null)
                  draft.setStep('outlook')
                }}
                className="rounded-lg border px-3 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
                style={{
                  background: 'var(--bg-main)',
                  borderColor: 'var(--border-strong)',
                  color: 'var(--text-primary)'
                }}
              >
                Classic Outlook
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setImapError(null)
                setImapExistingAccount(null)
                setShowEmailOnCredentialsStep(true)
                draft.patch({
                  step: 'manual',
                  source: draft.source === 'dns' ? 'dns' : 'manual',
                  presetId: null,
                  resolvedDomain: draft.source === 'dns' ? draft.resolvedDomain : null
                })
              }}
              className="rounded-lg border px-3 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
              style={{
                background: 'var(--bg-main)',
                borderColor: 'var(--border-strong)',
                color: 'var(--text-primary)'
              }}
            >
              Another provider
            </button>
          </div>
        </div>
      </div>
    )
  }

  // ---- Step 2a: Google sign-in ----
  if (draft.step === 'google') {
    const trimmedEmail = draft.email.trim()
    return (
      <div data-testid="add-account-form" className="space-y-3 text-left">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={goBackToEmail}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <ArrowLeft size={13} />
            Back
          </button>
          {trimmedEmail && (
            <span className="truncate text-[12px] font-medium" style={{ color: 'var(--text-muted)' }}>
              {trimmedEmail}
            </span>
          )}
        </div>

        <div>
          <h3 className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            Sign in with Google
          </h3>
          <p className="mt-0.5 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            {draft.source === 'google-mx' && draft.resolvedDomain
              ? `${draft.resolvedDomain} uses Google for mail. Sign in in your browser to connect your mail and calendar.`
              : 'Sign in in your browser to connect your Gmail and Google Calendar.'}
          </p>
        </div>

        {!canSignInWithGoogle && (
          <div
            className="rounded-lg border px-3 py-2 text-[12px] leading-relaxed"
            style={{
              background: 'var(--bg-main)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-secondary)'
            }}
          >
            <p>
              Browser sign-in with Google is not set up in this copy of EveryBox yet. You can sign in with an App
              Password below, or configure your own Google sign-in under Settings.
            </p>
            {onOpenSelfSetup && (
              <button
                type="button"
                onClick={onOpenSelfSetup}
                className="mt-1 text-[12px] font-semibold hover:underline"
                style={{ color: 'var(--accent-text)' }}
              >
                Set this up myself
              </button>
            )}
          </div>
        )}

        {googleError && (
          <div role="alert" className="rounded-lg border px-3 py-2 text-[12px]" style={ACCOUNT_ALERT_STYLE}>
            {googleError}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <button
            ref={oauthButtonRef}
            type="button"
            disabled={connectingGoogle}
            onClick={() => void handleConnectGoogle()}
            className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl px-4 py-2 text-[13px] font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
            style={{ background: 'var(--accent-btn)' }}
          >
            {connectingGoogle ? <Loader2 size={14} className="animate-spin" /> : <Mail size={14} />}
            {connectingGoogle ? 'Waiting for Google sign-in…' : 'Sign in with Google'}
          </button>
          {connectingGoogle && <CancelSignIn />}
        </div>

        {hasBuiltInGoogleClient && !hasOwnGoogleClient && <GoogleReviewNote />}

        <div className="pt-1">
          <button
            type="button"
            onClick={() =>
              applyPresetAndGoToPassword(
                getGmailImapPreset(),
                draft.resolvedDomain || 'gmail.com',
                'google-app-password'
              )
            }
            className="text-[12px] font-medium hover:underline"
            style={{ color: 'var(--accent-text)' }}
          >
            {draft.source === 'google-mx' ? 'Use a password instead' : 'Use a Google App Password instead'}
          </button>
        </div>
      </div>
    )
  }

  // ---- Step 2b: Microsoft sign-in ----
  if (draft.step === 'microsoft') {
    const trimmedEmail = draft.email.trim()
    return (
      <div data-testid="add-account-form" className="space-y-3 text-left">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={goBackToEmail}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <ArrowLeft size={13} />
            Back
          </button>
          {trimmedEmail && (
            <span className="truncate text-[12px] font-medium" style={{ color: 'var(--text-muted)' }}>
              {trimmedEmail}
            </span>
          )}
        </div>

        <div>
          <h3 className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            Sign in with Microsoft
          </h3>
          <p className="mt-0.5 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            {draft.source === 'microsoft-mx' && draft.resolvedDomain
              ? `${draft.resolvedDomain} uses Microsoft for mail. Sign in in your browser to connect your mail, folders and calendar.`
              : 'Sign in in your browser to connect your Outlook.com, Hotmail, Live or Microsoft 365 mail and calendar.'}
          </p>
        </div>

        {microsoftError && (
          <div role="alert" className="rounded-lg border px-3 py-2 text-[12px]" style={ACCOUNT_ALERT_STYLE}>
            {microsoftError}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <button
            ref={oauthButtonRef}
            type="button"
            disabled={connectingMicrosoft}
            onClick={() => void handleConnectMicrosoft()}
            className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl px-4 py-2 text-[13px] font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
            style={{ background: 'var(--accent-btn)' }}
          >
            {connectingMicrosoft ? <Loader2 size={14} className="animate-spin" /> : <Mail size={14} />}
            {connectingMicrosoft ? 'Waiting for Microsoft sign-in…' : 'Sign in with Microsoft'}
          </button>
          {connectingMicrosoft && <CancelSignIn />}
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1">
          <button
            type="button"
            onClick={() => {
              setImapError(null)
              setImapExistingAccount(null)
              setShowEmailOnCredentialsStep(!draft.email.trim())
              draft.patch({
                step: 'manual',
                source: draft.imapHost || draft.smtpHost ? 'dns' : 'manual',
                presetId: null
              })
            }}
            className="text-[12px] font-medium hover:underline"
            style={{ color: 'var(--accent-text)' }}
          >
            Use a password instead
          </button>
          {hasClassicOutlook && (
            <button
              type="button"
              onClick={() => {
                setOutlookError(null)
                draft.setStep('outlook')
              }}
              className="text-[12px] font-medium hover:underline"
              style={{ color: 'var(--text-secondary)' }}
            >
              Use Classic Outlook on this computer
            </button>
          )}
        </div>
      </div>
    )
  }

  // ---- Step 2c: Classic Outlook (Windows only) ----
  if (draft.step === 'outlook') {
    return (
      <div data-testid="add-account-form" className="space-y-3 text-left">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={goBackToEmail}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <ArrowLeft size={13} />
            Back
          </button>
          {!scanningOutlook && (
            <button
              type="button"
              onClick={() => void scanOutlookStores()}
              className="text-[12px] font-medium hover:underline"
              style={{ color: 'var(--accent-text)' }}
            >
              Scan again
            </button>
          )}
        </div>

        <div>
          <h3 className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            Classic Outlook
          </h3>
          <p className="mt-0.5 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            Connect a mailbox that is already open in Classic Outlook on this computer.
          </p>
        </div>

        {scanningOutlook ? (
          <div className="flex items-center gap-2 py-3 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            <Loader2 size={14} className="animate-spin" style={{ color: 'var(--accent)' }} />
            Looking for Classic Outlook accounts…
          </div>
        ) : outlookStores && outlookStores.length > 0 ? (
          <div className="space-y-2">
            {outlookStores.map((store) => {
              const existingAcc = findConnectedAccount(store.email)
              const isConnecting = connectingOutlookEmail === store.email
              return (
                <div
                  key={store.storeId || store.email}
                  className="flex items-center justify-between gap-3 rounded-xl border px-3 py-2.5"
                  style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
                >
                  <div className="min-w-0">
                    <div className="truncate text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {store.displayName || store.email}
                    </div>
                    <div className="truncate text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                      {store.email}
                      {typeof store.inboxCount === 'number' ? ` · ${store.inboxCount} in Inbox` : ''}
                    </div>
                  </div>
                  {existingAcc ? (
                    <div className="flex shrink-0 items-center gap-2">
                      <span
                        className="inline-flex items-center gap-1 text-[11.5px] font-medium"
                        style={{ color: 'var(--success)' }}
                      >
                        <Check size={13} /> Connected
                      </span>
                      {onEditExistingAccount && (
                        <button
                          type="button"
                          onClick={() => openExistingAccountSettings(existingAcc.id)}
                          className="rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                          style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
                        >
                          Open account settings
                        </button>
                      )}
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={Boolean(connectingOutlookEmail)}
                      onClick={() => void handleConnectOutlookStore(store)}
                      className="shrink-0 rounded-xl px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
                      style={{ background: 'var(--accent-btn)' }}
                    >
                      {isConnecting ? 'Connecting…' : 'Connect'}
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        ) : null}

        {outlookError && (
          <div role="alert" className="space-y-2.5 rounded-lg border px-3 py-2.5 text-[12px]" style={ACCOUNT_ALERT_STYLE}>
            <p className="leading-relaxed">{outlookError}</p>
            <div>
              <button
                type="button"
                onClick={() => {
                  setOutlookError(null)
                  draft.patch({ step: 'microsoft', source: null })
                }}
                className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90"
                style={{ background: 'var(--accent-btn)' }}
              >
                <Mail size={13} />
                Sign in with Microsoft instead
              </button>
            </div>
          </div>
        )}
      </div>
    )
  }

  // ---- Step 2d / 2e: Password (known preset / Gmail App Password) OR Manual / DNS-discovered servers ----
  const isManualStep = draft.step === 'manual'
  const isDnsDiscovered = isManualStep && draft.source === 'dns'
  const dnsFoundBoth = isDnsDiscovered && Boolean(draft.imapHost.trim() && draft.smtpHost.trim())
  const trimmedEmail = draft.email.trim()
  const manualEmailId = `${idPrefix}-manual-email`
  const passwordId = `${idPrefix}-password`

  return (
    <form
      data-testid="add-account-form"
      onSubmit={(e) => void handleConnectImap(e)}
      className="space-y-3 text-left"
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={goBackToEmail}
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
          style={{ color: 'var(--text-secondary)' }}
        >
          <ArrowLeft size={13} />
          Back
        </button>
      </div>

      {!showEmailOnCredentialsStep && trimmedEmail && (
        <div
          data-testid="add-account-email-summary"
          className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2"
          style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
        >
          <div className="min-w-0">
            <div className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
              Email address
            </div>
            <div
              className="truncate text-[13px] font-semibold"
              style={{ color: 'var(--text-primary)' }}
              title={trimmedEmail}
            >
              {trimmedEmail}
            </div>
          </div>
          <button
            type="button"
            onClick={goBackToEmail}
            className="shrink-0 rounded-md px-2 py-1 text-[12px] font-medium underline underline-offset-2 transition hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--accent-text)' }}
          >
            Change
          </button>
        </div>
      )}

      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {!isManualStep
              ? 'Enter your password'
              : isDnsDiscovered
                ? 'Check your mail servers'
                : draft.resolvedDomain
                  ? 'Enter your mail server names'
                  : 'Connect another provider'}
          </h3>
          <p className="mt-0.5 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            {!isManualStep
              ? `We already know the server settings for ${activePreset?.label || 'this provider'}.`
              : isDnsDiscovered
                ? dnsFoundBoth
                  ? `We found these mail servers for ${draft.resolvedDomain}. Check that they look right, then enter your password to connect.`
                  : `We found one mail server for ${draft.resolvedDomain}. Ask your mail provider for the missing server name, then enter your password.`
                : draft.resolvedDomain
                  ? `We could not find the settings for ${draft.resolvedDomain}. Your mail provider can give you two names:`
                  : 'Enter your email address, the two server names from your mail provider, and your password.'}
          </p>
        </div>
        {!isManualStep && activePreset && (
          <span
            className="shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
          >
            {activePreset.label}
          </span>
        )}
      </div>

      {!isManualStep && <PresetHint preset={activePreset} />}

      {showEmailOnCredentialsStep && (
        <div className="space-y-1">
          <label
            htmlFor={manualEmailId}
            className="block text-[12px] font-medium"
            style={{ color: 'var(--text-primary)' }}
          >
            Email address
          </label>
          <input
            ref={manualEmailInputRef}
            id={manualEmailId}
            type="email"
            required
            value={draft.email}
            onChange={(e) => {
              draft.patch({ email: e.target.value })
              if (imapExistingAccount) setImapExistingAccount(null)
            }}
            placeholder="name@example.com"
            autoComplete="email"
            aria-label="Email address"
            className={ACCOUNT_INPUT_CLASS}
            style={ACCOUNT_INPUT_STYLE}
          />
        </div>
      )}

      {isManualStep && (
        <MailServerHostFields
          idPrefix={idPrefix}
          imapHost={draft.imapHost}
          smtpHost={draft.smtpHost}
          onChange={(partial) => draft.patch(partial)}
          imapInputRef={imapHostInputRef}
          required
          showExplanations
        />
      )}

      <div className="space-y-1">
        <label htmlFor={passwordId} className="block text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
          {activePreset?.id === 'gmail-imap' ? 'App Password' : 'Password'}
        </label>
        <PasswordInput
          inputRef={passwordInputRef}
          id={passwordId}
          required
          value={draft.password}
          onChange={(next) => draft.patch({ password: next })}
          placeholder={activePreset?.id === 'gmail-imap' ? '16-letter App Password' : 'Password or App Password'}
          autoComplete="current-password"
          ariaLabel={activePreset?.id === 'gmail-imap' ? 'App Password' : 'Password'}
          fieldLabel={activePreset?.id === 'gmail-imap' ? 'App Password' : 'password'}
          resetKey={passwordResetKey}
        />
      </div>

      {/* Collapsible More settings (shared server/port/security/sending/calendar fields) */}
      <div
        className="rounded-xl border px-3 py-2.5"
        style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
      >
        <button
          type="button"
          aria-expanded={draft.moreSettingsOpen}
          onClick={() => draft.patch({ moreSettingsOpen: !draft.moreSettingsOpen })}
          className="flex w-full items-center justify-between gap-2 text-left text-[12px] font-medium transition hover:opacity-90"
          style={{ color: 'var(--text-secondary)' }}
        >
          <span>More settings</span>
          {draft.moreSettingsOpen ? (
            <ChevronDown size={14} style={{ color: 'var(--text-muted)' }} />
          ) : (
            <ChevronRight size={14} style={{ color: 'var(--text-muted)' }} />
          )}
        </button>

        {draft.moreSettingsOpen && (
          <div className="mt-3 border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }}>
            <MailServerAdvancedFields
              idPrefix={idPrefix}
              values={draft}
              onChange={(partial) => draft.patch(partial)}
              includeAccountName
              includeServerHosts={!isManualStep}
              passwordResetKey={passwordResetKey}
            />
          </div>
        )}
      </div>

      {imapError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-[12px]" style={ACCOUNT_ALERT_STYLE}>
          <span>{imapError}</span>
          {imapExistingAccount && onEditExistingAccount && (
            <button
              type="button"
              onClick={() => openExistingAccountSettings(imapExistingAccount.id)}
              className="rounded-lg px-2.5 py-1 text-[11.5px] font-semibold text-white transition hover:opacity-90"
              style={{ background: 'var(--accent-btn)' }}
            >
              Open account settings
            </button>
          )}
        </div>
      )}

      <button
        type="submit"
        disabled={connectingImap}
        className="inline-flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2 text-[13px] font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
        style={{ background: 'var(--accent-btn)' }}
      >
        {connectingImap && <Loader2 size={14} className="animate-spin" />}
        {connectingImap
          ? draft.caldavUrl.trim() || draft.icsFeedUrl.trim()
            ? 'Checking mail & calendar…'
            : 'Connecting…'
          : 'Connect'}
      </button>
    </form>
  )
}
