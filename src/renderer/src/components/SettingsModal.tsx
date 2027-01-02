import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  ArrowUpCircle,
  ChevronDown,
  ChevronRight,
  Keyboard,
  Layout,
  Mail,
  Palette,
  Plus,
  RefreshCw,
  Shield,
  Smartphone,
  Sparkles,
  Terminal,
  X
} from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import { useAddAccountDraft } from '../store/addAccountDraft'
import type { AppSettings, LocalAIStatus, UpdateChannel } from '../../../shared/types'
import { ConfirmModal } from './ConfirmModal'
import { useAccountEditGuard } from './EditAccountForm'
import { AccountsTab } from './settings/AccountsTab'
import { AIProvidersTab } from './settings/AIProvidersTab'
import { AppearanceTab } from './settings/AppearanceTab'
import { McpAgentsTab } from './settings/McpAgentsTab'
import { PhoneSyncTab } from './settings/PhoneSyncTab'
import { PrivacyTab } from './settings/PrivacyTab'
import { ShortcutsTab } from './settings/ShortcutsTab'
import { SnippetsTab } from './settings/SnippetsTab'
import { ThemesTab } from './settings/ThemesTab'
import { UpdatesTab } from './settings/UpdatesTab'
import type { CompanionStatus, SettingsTabId } from './settings/types'

export const SettingsModal: React.FC = () => {
  const settingsOpen = useAppStore((s) => s.settingsOpen)
  if (!settingsOpen) return null
  return <SettingsModalContent />
}

const SettingsModalContent: React.FC = () => {
  const {
    settingsOpen,
    settingsInitialTab,
    settingsInitialSection,
    settingsEditAccountId,
    confirmDialogOpen,
    closeSettings,
    settings,
    accounts,
    folders,
    snippets,
    saveSettings,
    setDefaultSendingAccount,
    refreshAll,
    showToast,
    appVersion,
    versionInfo,
    updateStatus,
    checkingForUpdates,
    checkForUpdates,
    openUpdateDialog
  } = useAppStore(
    useShallow((s) => ({
      settingsOpen: s.settingsOpen,
      settingsInitialTab: s.settingsInitialTab,
      settingsInitialSection: s.settingsInitialSection,
      settingsEditAccountId: s.settingsEditAccountId,
      confirmDialogOpen: Boolean(s.confirmDialog),
      closeSettings: s.closeSettings,
      settings: s.settings,
      accounts: s.accounts,
      folders: s.folders,
      snippets: s.snippets,
      saveSettings: s.saveSettings,
      setDefaultSendingAccount: s.setDefaultSendingAccount,
      refreshAll: s.refreshAll,
      showToast: s.showToast,
      appVersion: s.appVersion,
      versionInfo: s.versionInfo,
      updateStatus: s.updateStatus,
      checkingForUpdates: s.checkingForUpdates,
      checkForUpdates: s.checkForUpdates,
      openUpdateDialog: s.openUpdateDialog
    }))
  )

  const [tab, setTab] = useState<SettingsTabId>(settingsInitialTab)
  const [pendingEditAccountId, setPendingEditAccountId] = useState<string | null>(settingsEditAccountId)
  const [appearanceExpanded, setAppearanceExpanded] = useState(true)
  const [draft, setDraft] = useState<AppSettings | null>(() =>
    settings ? JSON.parse(JSON.stringify(settings)) : null
  )
  const [recordingShortcut, setRecordingShortcut] = useState(false)
  const editGuard = useAccountEditGuard()
  const isEditingAccount = tab === 'accounts' && editGuard.isEditing

  const requestCloseSettings = useCallback(() => {
    editGuard.guardExit(closeSettings)
  }, [editGuard.guardExit, closeSettings])

  const requestSwitchTab = useCallback(
    (nextTab: SettingsTabId, after?: () => void) => {
      if (nextTab === tab) {
        after?.()
        return
      }
      editGuard.guardExit(() => {
        if (tab === 'accounts') {
          useAddAccountDraft.getState().clearConnectionResult()
        }
        setPendingEditAccountId(null)
        setTab(nextTab)
        after?.()
      })
    },
    [editGuard.guardExit, tab]
  )

  // Desktop Companion Bridge status (shared by Phone Sync and Updates tabs)
  const [companionStatus, setCompanionStatus] = useState<CompanionStatus | null>(null)

  const refreshCompanionStatus = useCallback(async () => {
    try {
      const st = await window.glassmail.getCompanionStatus()
      setCompanionStatus(st)
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    void refreshCompanionStatus()
  }, [refreshCompanionStatus])

  // Local AI detection (lazy: only runs when the AI tab is active, or on explicit Refresh)
  const [localAI, setLocalAI] = useState<LocalAIStatus | null>(null)
  const [scanningAI, setScanningAI] = useState(false)
  const aiDetectedForSessionRef = useRef(false)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const settingsRef = useRef(settings)
  settingsRef.current = settings

  const runLocalAIDetection = useCallback(
    async (overrides?: {
      localOpenAiUrl?: string
      ollamaUrl?: string
      lmStudioUrl?: string
      forceRefresh?: boolean
      force?: boolean
    }) => {
      setScanningAI(true)
      try {
        const res = await window.glassmail.detectLocalAI(overrides)
        setLocalAI(res)
        if (!res) return
        // Auto-select first discovered model if saved model is empty or no longer present
        setDraft((prev) => {
          if (!prev) return prev
          let changed = false
          const nextAi = { ...prev.ai }
          // Any program on this PC can answer on these ports, and mail is sent to the address that is
          // saved. So an address found here is only offered; the person picks it in the provider list.
          if (res.localServerRunning && res.localServerModels.length > 0 && nextAi.localOpenAiUrl) {
            const ids = res.localServerModels.map((m) => m.id)
            if (!nextAi.localOpenAiModel || !ids.includes(nextAi.localOpenAiModel)) {
              nextAi.localOpenAiModel = ids[0]
              changed = true
            }
          }
          if (res.ollamaRunning && res.ollamaModels.length > 0) {
            const ids = res.ollamaModels.map((m) => m.id)
            if (!nextAi.ollamaModel || !ids.includes(nextAi.ollamaModel)) {
              nextAi.ollamaModel = ids[0]
              changed = true
            }
          }
          if (res.lmStudioRunning && res.lmStudioModels.length > 0) {
            const ids = res.lmStudioModels.map((m) => m.id)
            if (!nextAi.lmStudioModel || !ids.includes(nextAi.lmStudioModel)) {
              nextAi.lmStudioModel = ids[0]
              changed = true
            }
          }
          if (changed) {
            const next = { ...prev, ai: nextAi }
            void saveSettings(next)
            return next
          }
          return prev
        })
      } finally {
        setScanningAI(false)
      }
    },
    [saveSettings]
  )

  // MCP config
  const [mcpConfigJson, setMcpConfigJson] = useState('')

  const dialogRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (recordingShortcut || editGuard.confirmDialog || confirmDialogOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        requestCloseSettings()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [recordingShortcut, editGuard.confirmDialog, confirmDialogOpen, requestCloseSettings])

  useEffect(() => {
    setTab(settingsInitialTab)
  }, [settingsInitialTab])

  useEffect(() => {
    setPendingEditAccountId(settingsEditAccountId)
  }, [settingsEditAccountId])

  useEffect(() => {
    requestAnimationFrame(() => {
      if (dialogRef.current && !dialogRef.current.contains(document.activeElement)) {
        dialogRef.current.focus()
      }
    })
    void window.glassmail.getMcpConfig().then(setMcpConfigJson)
  }, [])

  // Only probe local AI when the AI Providers tab is actually opened
  useEffect(() => {
    if (tab !== 'ai' || aiDetectedForSessionRef.current) return
    aiDetectedForSessionRef.current = true
    const current = draftRef.current || settingsRef.current
    void runLocalAIDetection(
      current
        ? {
            localOpenAiUrl: current.ai.localOpenAiUrl,
            ollamaUrl: current.ai.ollamaUrl,
            lmStudioUrl: current.ai.lmStudioUrl
          }
        : undefined
    )
  }, [tab, runLocalAIDetection])

  useEffect(() => {
    if (settings) {
      setDraft(JSON.parse(JSON.stringify(settings)))
    }
  }, [settings])

  const updateAndSave = useCallback(
    async (next: AppSettings): Promise<boolean> => {
      setDraft(next)
      try {
        const res = (await saveSettings(next)) as boolean | { ok?: boolean } | void
        const ok =
          res === undefined ||
          res === true ||
          (typeof res === 'object' && res !== null && res.ok !== false)
        if (!ok) {
          const committed = useAppStore.getState().settings
          setDraft(committed ? JSON.parse(JSON.stringify(committed)) : null)
          return false
        }
        return true
      } catch {
        const committed = useAppStore.getState().settings
        setDraft(committed ? JSON.parse(JSON.stringify(committed)) : null)
        return false
      }
    },
    [saveSettings]
  )

  if (!settingsOpen || !draft) return null

  const tabs: { id: SettingsTabId; label: string; icon: React.ReactNode; hasSubmenu?: boolean }[] = [
    { id: 'accounts', label: 'Accounts', icon: <Mail size={14} className="shrink-0" /> },
    { id: 'phone', label: 'Phone Sync', icon: <Smartphone size={14} className="shrink-0" /> },
    { id: 'ai', label: 'AI Providers', icon: <Sparkles size={14} className="shrink-0" /> },
    { id: 'general', label: 'Appearance', icon: <Palette size={14} className="shrink-0" />, hasSubmenu: true },
    { id: 'shortcuts', label: 'Shortcut Keys', icon: <Keyboard size={14} className="shrink-0" /> },
    { id: 'privacy', label: 'Privacy', icon: <Shield size={14} className="shrink-0" /> },
    { id: 'snippets', label: 'Snippets', icon: <Plus size={14} className="shrink-0" /> },
    { id: 'mcp', label: 'MCP Agents', icon: <Terminal size={14} className="shrink-0" /> },
    { id: 'updates', label: 'Updates', icon: <ArrowUpCircle size={14} className="shrink-0" /> }
  ]

  const activeTabLabel =
    tab === 'themes'
      ? 'Appearance › Themes'
      : tab === 'updates'
        ? 'Updates & Version'
        : tabs.find((t) => t.id === tab)?.label || tab

  const runningVersionDisplay =
    versionInfo?.runningVersionDisplay ||
    updateStatus?.runningVersionDisplay ||
    (appVersion ? `EveryBox v${appVersion}` : 'EveryBox')

  const selectedUpdateChannel: UpdateChannel = draft.updateChannel === 'main' ? 'main' : 'stable'

  return (
    <>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-3 sm:p-6"
        onClick={requestCloseSettings}
      >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="flex h-[min(700px,88vh)] max-h-[calc(100vh-1.5rem)] w-full max-w-[920px] overflow-hidden rounded-2xl border shadow-2xl outline-none"
        style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
      >
        {/* Settings Sidebar */}
        <div
          className="w-40 shrink-0 overflow-y-auto border-r p-3 sm:w-52"
          style={{ background: 'var(--bg-sidebar)', borderColor: 'var(--border-subtle)' }}
        >
          <div className="mb-3 px-2.5 text-[13px] font-semibold">Settings</div>
          <div className="space-y-0.5">
            {tabs.map((t) => (
              <div key={t.id}>
                <button
                  type="button"
                  onClick={() => {
                    if (t.hasSubmenu) {
                      if (tab === 'general') {
                        setAppearanceExpanded((v) => !v)
                      } else {
                        requestSwitchTab(t.id, () => setAppearanceExpanded(true))
                      }
                    } else {
                      requestSwitchTab(t.id)
                    }
                  }}
                  className="flex w-full items-center justify-between gap-2 whitespace-nowrap rounded-lg px-2.5 py-2 text-left text-[12.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{
                    background: tab === t.id ? 'var(--bg-selected)' : undefined,
                    color: tab === t.id ? 'var(--accent-text)' : 'var(--text-secondary)'
                  }}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    {t.icon}
                    <span className="truncate">{t.label}</span>
                  </span>
                  {t.id === 'updates' && updateStatus?.updateAvailable && (
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{
                        background: 'var(--success)',
                        boxShadow: '0 0 6px color-mix(in srgb, var(--success) 70%, transparent)'
                      }}
                      title="Update available"
                    />
                  )}
                  {t.hasSubmenu && (
                    <span
                      onClick={(e) => {
                        e.stopPropagation()
                        setAppearanceExpanded((v) => !v)
                      }}
                      className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
                    >
                      {appearanceExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    </span>
                  )}
                </button>
                {t.hasSubmenu && appearanceExpanded && (
                  <div className="mt-0.5 space-y-0.5 pl-4">
                    <button
                      type="button"
                      onClick={() => requestSwitchTab('themes')}
                      className="flex w-full items-center gap-2 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-left text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
                      style={{
                        background: tab === 'themes' ? 'var(--bg-selected)' : undefined,
                        color: tab === 'themes' ? 'var(--accent-text)' : 'var(--text-secondary)'
                      }}
                    >
                      <Layout size={13} className="shrink-0" />
                      <span className="truncate">Themes</span>
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Settings Content */}
        <div className="flex flex-1 flex-col overflow-hidden">
          <div
            className="flex items-center justify-between border-b px-6 py-3.5"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <h2 className="text-[15px] font-semibold">{activeTabLabel}</h2>
            <button
              type="button"
              onClick={requestCloseSettings}
              aria-label="Close settings"
              className="rounded-lg p-1 hover:bg-[var(--bg-hover)]"
            >
              <X size={16} />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto px-6 pt-6">
            <div className="pb-6">
            {tab === 'accounts' && (
              <AccountsTab
                draft={draft}
                setDraft={setDraft}
                accounts={accounts}
                initialSection={settingsInitialSection}
                initialEditAccountId={pendingEditAccountId}
                settingsOpen={settingsOpen}
                guardEditExit={editGuard.guardExit}
                onEditSessionChange={editGuard.setSession}
                onClearInitialEditAccountId={() => setPendingEditAccountId(null)}
                updateAndSave={updateAndSave}
                refreshAll={refreshAll}
                showToast={showToast}
              />
            )}

            {tab === 'ai' && (
              <AIProvidersTab
                draft={draft}
                setDraft={setDraft}
                localAI={localAI}
                scanningAI={scanningAI}
                runLocalAIDetection={runLocalAIDetection}
                updateAndSave={updateAndSave}
                showToast={showToast}
              />
            )}

            {tab === 'themes' && (
              <ThemesTab draft={draft} updateAndSave={updateAndSave} showToast={showToast} />
            )}

            {tab === 'phone' && (
              <PhoneSyncTab
                companionStatus={companionStatus}
                setCompanionStatus={setCompanionStatus}
                refreshCompanionStatus={refreshCompanionStatus}
                showToast={showToast}
              />
            )}

            {tab === 'general' && (
              <AppearanceTab
                draft={draft}
                setDraft={setDraft}
                accounts={accounts}
                updateAndSave={updateAndSave}
                setDefaultSendingAccount={setDefaultSendingAccount}
                onOpenThemes={() => {
                  requestSwitchTab('themes', () => setAppearanceExpanded(true))
                }}
              />
            )}

            {tab === 'shortcuts' && (
              <ShortcutsTab
                draft={draft}
                updateAndSave={updateAndSave}
                showToast={showToast}
                onRecordingChange={setRecordingShortcut}
              />
            )}

            {tab === 'privacy' && (
              <PrivacyTab draft={draft} accounts={accounts} updateAndSave={updateAndSave} />
            )}

            {tab === 'snippets' && <SnippetsTab snippets={snippets} refreshAll={refreshAll} />}

            {tab === 'mcp' && (
              <McpAgentsTab
                draft={draft}
                accounts={accounts}
                folders={folders}
                mcpConfigJson={mcpConfigJson}
                updateAndSave={updateAndSave}
                showToast={showToast}
              />
            )}

            {tab === 'updates' && (
              <UpdatesTab
                draft={draft}
                runningVersionDisplay={runningVersionDisplay}
                selectedUpdateChannel={selectedUpdateChannel}
                versionInfo={versionInfo}
                updateStatus={updateStatus}
                checkingForUpdates={checkingForUpdates}
                companionStatus={companionStatus}
                updateAndSave={updateAndSave}
                checkForUpdates={checkForUpdates}
                openUpdateDialog={openUpdateDialog}
              />
            )}
            </div>
          </div>

          {/* Modal Footer */}
          <div
            className="flex shrink-0 items-center justify-between gap-3 border-t px-6 py-3"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2.5 text-[12px]">
              <span className="font-mono font-medium" style={{ color: 'var(--text-muted)' }}>
                {runningVersionDisplay}
              </span>
              <button
                type="button"
                disabled={checkingForUpdates}
                onClick={() => void checkForUpdates({ channel: selectedUpdateChannel, force: true })}
                className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-60"
                style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
              >
                <RefreshCw size={11} className={checkingForUpdates ? 'animate-spin' : ''} />
                <span>{checkingForUpdates ? 'Checking…' : 'Check for Updates'}</span>
              </button>
              {updateStatus?.updateAvailable ? (
                <button
                  type="button"
                  onClick={openUpdateDialog}
                  className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11.5px] font-semibold text-white transition hover:brightness-110"
                  style={{ background: 'var(--success)' }}
                >
                  <ArrowUpCircle size={12} />
                  <span>
                    Update available
                    {updateStatus.channel === 'main'
                      ? ` (${updateStatus.commitsBehind} behind)`
                      : updateStatus.targetVersion
                        ? ` (${updateStatus.targetVersion})`
                        : ''}
                  </span>
                </button>
              ) : updateStatus && !updateStatus.error && !checkingForUpdates ? (
                <span className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                  Up to date
                </span>
              ) : updateStatus?.error && !checkingForUpdates ? (
                <span className="truncate text-[11.5px]" style={{ color: 'var(--danger)' }} title={updateStatus.error}>
                  {updateStatus.error}
                </span>
              ) : null}
            </div>
            <button
              type="button"
              data-editing-account={isEditingAccount ? 'true' : undefined}
              onClick={requestCloseSettings}
              className={
                isEditingAccount
                  ? 'shrink-0 rounded-lg border px-4 py-1.5 text-[12.5px] font-medium transition hover:bg-[var(--bg-hover)]'
                  : 'shrink-0 rounded-lg px-4 py-1.5 text-[12.5px] font-semibold text-white transition hover:opacity-90'
              }
              style={
                isEditingAccount
                  ? {
                      borderColor: 'var(--border-strong)',
                      background: 'transparent',
                      color: 'var(--text-secondary)'
                    }
                  : { background: 'var(--accent-btn)' }
              }
            >
              Done
            </button>
          </div>
        </div>
      </div>
      </div>
      <ConfirmModal dialog={editGuard.confirmDialog} onClose={editGuard.closeConfirmDialog} />
    </>
  )
}
