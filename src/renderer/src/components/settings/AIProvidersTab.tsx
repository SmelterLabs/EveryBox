import React, { useState } from 'react'
import { AlertCircle, Check, Key, RefreshCw, Shield, Sparkles } from 'lucide-react'
import type {
  AIProviderType,
  AppSettings,
  BackgroundAIProviderType,
  DecisionAISettings,
  DecisionProvider,
  DecisionProviderTestResult,
  LocalAIStatus
} from '../../../../shared/types'
import { ToggleSwitch } from './ToggleSwitch'
import { formatModelLabel, type ShowToastFn, type UpdateAndSaveFn } from './types'

export type AISubTabId = 'engine' | 'autopilot' | 'voice-privacy'

interface AIProvidersTabProps {
  draft: AppSettings
  setDraft: React.Dispatch<React.SetStateAction<AppSettings | null>>
  localAI: LocalAIStatus | null
  scanningAI: boolean
  runLocalAIDetection: (overrides?: {
    localOpenAiUrl?: string
    ollamaUrl?: string
    lmStudioUrl?: string
    forceRefresh?: boolean
    force?: boolean
  }) => Promise<void>
  updateAndSave: UpdateAndSaveFn
  showToast: ShowToastFn
}

const SUB_TABS: { id: AISubTabId; label: string }[] = [
  { id: 'engine', label: 'Engine' },
  { id: 'autopilot', label: 'Autopilot & Sorter' },
  { id: 'voice-privacy', label: 'Voice & Privacy' }
]

const BG_PROVIDER_LABELS: Record<BackgroundAIProviderType, string> = {
  'local-openai': 'Local OpenAI-compatible Server',
  ollama: 'Ollama (Local)',
  lmstudio: 'LM Studio (Local)',
  'claude-cli': 'Claude CLI (Subscription)',
  anthropic: 'Anthropic API',
  gemini: 'Google Gemini API',
  openai: 'OpenAI API',
  grok: 'Grok (xAI API)'
}

const BG_OPTIONS: { id: BackgroundAIProviderType; label: string }[] = [
  { id: 'local-openai', label: BG_PROVIDER_LABELS['local-openai'] },
  { id: 'ollama', label: BG_PROVIDER_LABELS.ollama },
  { id: 'lmstudio', label: BG_PROVIDER_LABELS.lmstudio },
  { id: 'claude-cli', label: BG_PROVIDER_LABELS['claude-cli'] },
  { id: 'anthropic', label: BG_PROVIDER_LABELS.anthropic },
  { id: 'gemini', label: BG_PROVIDER_LABELS.gemini },
  { id: 'openai', label: BG_PROVIDER_LABELS.openai },
  { id: 'grok', label: BG_PROVIDER_LABELS.grok }
]

const RESPONSE_LANGUAGE_OPTIONS = [
  { value: 'auto', label: 'Auto (match email language)' },
  { value: 'English', label: 'English' },
  { value: 'Spanish', label: 'Spanish' },
  { value: 'French', label: 'French' },
  { value: 'German', label: 'German' },
  { value: 'Portuguese', label: 'Portuguese' },
  { value: 'Italian', label: 'Italian' },
  { value: 'Japanese', label: 'Japanese' },
  { value: 'Korean', label: 'Korean' },
  { value: 'Chinese (Simplified)', label: 'Chinese (Simplified)' }
]

export const AIProvidersTab: React.FC<AIProvidersTabProps> = ({
  draft,
  setDraft,
  localAI,
  scanningAI,
  runLocalAIDetection,
  updateAndSave,
  showToast
}) => {
  const [subTab, setSubTab] = useState<AISubTabId>('engine')
  const [showCustomUrls, setShowCustomUrls] = useState(false)
  const [apiKeyInput, setApiKeyInput] = useState('')

  // Fast Sorter (Decision AI)
  const [decisionApiKeyInput, setDecisionApiKeyInput] = useState('')
  const [savingDecisionKey, setSavingDecisionKey] = useState(false)
  const [testingDecision, setTestingDecision] = useState(false)
  const [decisionTestResult, setDecisionTestResult] = useState<DecisionProviderTestResult | null>(null)

  const gpuLabel = localAI?.gpuName ? ` · ${localAI.gpuName}` : ''
  const localProviders: {
    id: AIProviderType
    name: string
    available: boolean
    statusBadge: string
    statusTone: 'ok' | 'warn' | 'off'
    subtitle: string
  }[] = [
    {
      id: 'local-openai',
      name: `${localAI?.localServerName || 'Local Server (llama.cpp)'}${gpuLabel}`,
      available: Boolean(localAI?.localServerRunning),
      statusBadge: !localAI
        ? 'Scanning…'
        : localAI.localServerRunning
          ? `Running · ${localAI.localServerModels.length} model${localAI.localServerModels.length === 1 ? '' : 's'}`
          : 'Not running',
      statusTone: localAI?.localServerRunning ? 'ok' : 'off',
      subtitle: !localAI
        ? 'Scanning local OpenAI-compatible ports (llama.cpp / vLLM)…'
        : localAI.localServerRunning
          ? `Local ($0, 100% private) · Detected at ${localAI.localServerUrlUsed}`
          : 'No local OpenAI-compatible server (llama.cpp / vLLM) detected on this PC.'
    },
    {
      id: 'ollama',
      name: `Ollama${gpuLabel}`,
      available: Boolean(localAI?.ollamaRunning),
      statusBadge: !localAI
        ? 'Scanning…'
        : localAI.ollamaRunning
          ? `Running · ${localAI.ollamaModels.length} model${localAI.ollamaModels.length === 1 ? '' : 's'}`
          : localAI.ollamaInstalled
            ? 'Installed · Not running'
            : 'Not installed',
      statusTone: localAI?.ollamaRunning ? 'ok' : localAI?.ollamaInstalled ? 'warn' : 'off',
      subtitle: !localAI
        ? 'Checking local Ollama server…'
        : localAI.ollamaRunning
          ? `Local ($0, 100% private) · Detected at ${localAI.ollamaUrlUsed}`
          : localAI.ollamaInstalled
            ? `Ollama is installed, but not running at ${localAI.ollamaUrlUsed}. Start Ollama and click Refresh.`
            : 'You can run local models privately ($0) with Ollama, but it is not installed on this PC.'
    },
    {
      id: 'lmstudio',
      name: `LM Studio${gpuLabel}`,
      available: Boolean(localAI?.lmStudioRunning),
      statusBadge: !localAI
        ? 'Scanning…'
        : localAI.lmStudioRunning
          ? `Running · ${localAI.lmStudioModels.length} model${localAI.lmStudioModels.length === 1 ? '' : 's'}`
          : localAI.lmStudioInstalled
            ? 'Installed · Server off'
            : 'Not installed',
      statusTone: localAI?.lmStudioRunning ? 'ok' : localAI?.lmStudioInstalled ? 'warn' : 'off',
      subtitle: !localAI
        ? 'Checking local LM Studio server…'
        : localAI.lmStudioRunning
          ? `Local ($0, 100% private) · Detected at ${localAI.lmStudioUrlUsed}`
          : localAI.lmStudioInstalled
            ? `LM Studio is installed, but its Local Server is not running at ${localAI.lmStudioUrlUsed}.`
            : 'You can run local models privately ($0) with LM Studio, but it is not installed on this PC.'
    },
    {
      id: 'claude-cli',
      name: 'Claude CLI',
      available: Boolean(localAI?.claudeCliAvailable),
      statusBadge: !localAI ? 'Scanning…' : localAI.claudeCliAvailable ? 'Available' : 'Not installed',
      statusTone: localAI?.claudeCliAvailable ? 'ok' : 'off',
      subtitle: localAI?.claudeCliAvailable
        ? 'Detected on this PC · Uses your existing Claude subscription ($0 extra API)'
        : 'Not installed on this PC. Uses your existing Claude subscription when installed.'
    },
    {
      id: 'codex-cli',
      name: 'Codex CLI',
      available: Boolean(localAI?.codexCliAvailable),
      statusBadge: !localAI ? 'Scanning…' : localAI.codexCliAvailable ? 'Available' : 'Not installed',
      statusTone: localAI?.codexCliAvailable ? 'ok' : 'off',
      subtitle: localAI?.codexCliAvailable
        ? 'Detected on this PC · Uses your existing Codex subscription ($0 extra API)'
        : 'Not installed on this PC. Uses your existing Codex subscription when installed.'
    },
    {
      id: 'antigravity-cli',
      name: 'Antigravity CLI (Gemini)',
      available: Boolean(localAI?.antigravityCliAvailable),
      statusBadge: !localAI
        ? 'Scanning…'
        : localAI.antigravityCliAvailable
          ? `Available · ${localAI.antigravityCliModels.length} models`
          : 'Not installed',
      statusTone: localAI?.antigravityCliAvailable ? 'ok' : 'off',
      subtitle: localAI?.antigravityCliAvailable
        ? 'Detected on this PC · Uses your Antigravity / Gemini CLI ($0 extra API)'
        : 'Not installed on this PC. Install the Antigravity CLI (agy) to use Gemini & Antigravity models.'
    }
  ]

  const cloudProviders: {
    id: 'anthropic' | 'gemini' | 'openai' | 'grok'
    name: string
    keySaved: boolean
  }[] = [
    { id: 'anthropic', name: 'Anthropic API', keySaved: Boolean(localAI?.apiKeysConfigured.anthropic) },
    { id: 'gemini', name: 'Google Gemini API', keySaved: Boolean(localAI?.apiKeysConfigured.gemini) },
    { id: 'openai', name: 'OpenAI API', keySaved: Boolean(localAI?.apiKeysConfigured.openai) },
    { id: 'grok', name: 'Grok (xAI API)', keySaved: Boolean(localAI?.apiKeysConfigured.grok) }
  ]

  const activeLocalEntry = localProviders.find((p) => p.id === draft.ai.provider)
  const activeProviderUnavailable = Boolean(localAI && activeLocalEntry && !activeLocalEntry.available)

  const bgProvider = draft.ai.backgroundProvider || ''
  // The local server that was found, for when the person chooses it. A saved address stays.
  const discoveredServer = (): Partial<AppSettings['ai']> => {
    const ids = localAI?.localServerModels.map((m) => m.id) || []
    if (!localAI || ids.length === 0) return {}
    return {
      localOpenAiModel: ids.find((id) => id === draft.ai.localOpenAiModel) || ids[0],
      localOpenAiUrl: draft.ai.localOpenAiUrl || localAI.localServerUrlUsed
    }
  }
  const mainIsAgentCli = draft.ai.provider === 'codex-cli' || draft.ai.provider === 'antigravity-cli'

  const decision: DecisionAISettings = draft.ai.decision || {
    enabled: false,
    provider: 'auto',
    autoDraftMinConfidence: 0.8
  }

  const updateDecision = (patch: Partial<DecisionAISettings>) => {
    setDecisionTestResult(null)
    void updateAndSave({
      ...draft,
      ai: {
        ...draft.ai,
        decision: {
          ...decision,
          ...patch
        }
      }
    })
  }

  const decisionKeyMeta: {
    keyProvider: 'jev' | 'openrouter' | 'gemini' | 'openai'
    label: string
    configured: boolean
  } | null =
    decision.provider === 'jev'
      ? {
          keyProvider: 'jev',
          label: 'Jev (TypeSafe AI) API Key',
          configured: Boolean(localAI?.apiKeysConfigured.jev)
        }
      : decision.provider === 'openrouter-jev'
        ? {
            keyProvider: 'openrouter',
            label: 'OpenRouter API Key',
            configured: Boolean(localAI?.apiKeysConfigured.openrouter)
          }
        : decision.provider === 'gemini-decisions'
          ? {
              keyProvider: 'gemini',
              label: 'Google Gemini API Key',
              configured: Boolean(localAI?.apiKeysConfigured.gemini)
            }
          : decision.provider === 'openai-decisions'
            ? {
                keyProvider: 'openai',
                label: 'OpenAI API Key',
                configured: Boolean(localAI?.apiKeysConfigured.openai)
              }
            : null

  const confidencePct = Math.round((decision.autoDraftMinConfidence ?? 0.8) * 100)

  const getInteractiveRoutingSummary = (): string => {
    const main = draft.ai.provider
    if (main === 'unconfigured') return 'No AI engine selected. Core mail and calendar stay 100% local.'
    if (main === 'local-openai' || main === 'ollama' || main === 'lmstudio') {
      return 'Interactive summaries, drafts, and Assistant run locally on this PC ($0, zero cloud egress).'
    }
    if (main === 'claude-cli') {
      return 'Interactive requests run through your local Claude CLI subscription with tools disabled.'
    }
    if (main === 'codex-cli' || main === 'antigravity-cli') {
      return 'Interactive requests run through your local subscription CLI with command, file, web, and app tools switched off.'
    }
    const cloudNames: Record<'anthropic' | 'gemini' | 'openai' | 'grok', string> = {
      anthropic: 'Anthropic',
      gemini: 'Google (Gemini)',
      openai: 'OpenAI',
      grok: 'xAI (Grok)'
    }
    return `Interactive requests are sent directly to ${cloudNames[main]} using your own encrypted API key.`
  }

  const getDecisionRoutingSummary = (): string => {
    const p = decision.provider || 'auto'
    if (p === 'off') return 'Background triage is off. No mail is sent anywhere for it.'
    if (p === 'jev') return 'Each new email is sent to Jev (TypeSafe AI) servers for triage.'
    if (p === 'openrouter-jev') return 'Each new email is sent to OpenRouter servers for triage.'
    if (p === 'gemini-decisions') return 'Each new email is sent to Google (Gemini) servers for triage.'
    if (p === 'openai-decisions') return 'Each new email is sent to OpenAI servers for triage.'
    const main = draft.ai.provider
    const bg = draft.ai.backgroundProvider
    if (main === 'unconfigured') {
      return 'Background triage is paused until an AI provider is configured in Engine.'
    }
    if (main === 'codex-cli' || main === 'antigravity-cli') {
      if (bg) {
        if (bg === 'local-openai' || bg === 'ollama' || bg === 'lmstudio') {
          return 'New email is triaged by your configured local background provider and stays on this computer.'
        }
        if (bg === 'claude-cli') {
          return 'New email is triaged by your configured Claude CLI background provider.'
        }
        return `New email is triaged by your configured background provider (${{ anthropic: 'Anthropic', gemini: 'Google (Gemini)', openai: 'OpenAI', grok: 'xAI (Grok)' }[bg]}).`
      }
      return 'Background triage does not run while an agent CLI is the main AI provider unless you pick a Background Provider in Engine.'
    }
    if (main === 'claude-cli') {
      return 'New email is triaged by Claude CLI (tools disabled) using your subscription.'
    }
    if (main === 'local-openai' || main === 'ollama' || main === 'lmstudio') {
      return 'New email is triaged by your main AI provider, the local server set in Engine, and stays on this computer.'
    }
    return `New email is triaged by your main AI provider and sent to ${{ anthropic: 'Anthropic', gemini: 'Google (Gemini)', openai: 'OpenAI', grok: 'xAI (Grok)' }[main]} servers. A saved key never switches triage to another cloud service by itself.`
  }

  const autopilot = draft.autopilot || {
    autoPreDraftPeople: true,
    autoClean2FAHours: null
  }

  return (
    <div className="space-y-5">
      {/* Segmented Sub-Tab Control */}
      <div
        role="tablist"
        aria-label="AI Providers sections"
        className="inline-flex w-full rounded-xl border p-1"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        {SUB_TABS.map((t) => {
          const active = subTab === t.id
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`ai-subtab-${t.id}`}
              onClick={() => setSubTab(t.id)}
              className="flex-1 rounded-lg px-3 py-1.5 text-[12.5px] font-semibold transition"
              style={{
                background: active ? 'var(--bg-main)' : 'transparent',
                color: active ? 'var(--accent-text)' : 'var(--text-secondary)',
                boxShadow: active ? '0 1px 2px rgba(0, 0, 0, 0.12)' : undefined
              }}
            >
              {t.label}
            </button>
          )
        })}
      </div>

      {/* SUB-TAB 1: ENGINE */}
      {subTab === 'engine' && (
        <div className="space-y-5" role="tabpanel" aria-label="Engine">
          {/* Discovery header */}
          <div className="flex items-center justify-between">
            <div>
              <div className="text-[13px] font-semibold">AI Providers on This PC</div>
              <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                {localAI?.gpuName
                  ? `Detected GPU: ${localAI.gpuName} · Only available local engines can be selected.`
                  : 'Only engines detected on this PC can be selected.'}
              </div>
            </div>
            <button
              type="button"
              onClick={() =>
                void runLocalAIDetection({
                  localOpenAiUrl: draft.ai.localOpenAiUrl,
                  ollamaUrl: draft.ai.ollamaUrl,
                  lmStudioUrl: draft.ai.lmStudioUrl,
                  forceRefresh: true
                })
              }
              disabled={scanningAI}
              className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
              style={{ borderColor: 'var(--border-strong)' }}
            >
              <RefreshCw size={13} className={scanningAI ? 'animate-spin' : ''} />
              {scanningAI ? 'Scanning…' : 'Refresh'}
            </button>
          </div>

          {/* Calm notice when AI is not configured yet */}
          {draft.ai.provider === 'unconfigured' && (
            <div
              className="flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-[12px]"
              style={{
                background: 'var(--bg-elevated)',
                borderColor: 'var(--border-strong)',
                color: 'var(--text-secondary)'
              }}
            >
              <Sparkles size={15} className="mt-0.5 shrink-0" style={{ color: 'var(--accent)' }} />
              <div>
                <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                  Private AI is not set up yet.
                </span>{' '}
                Select a running local engine or enter an API key below. Core mail and calendar workflows stay 100%
                functional without AI.
              </div>
            </div>
          )}

          {/* Warning if previously saved provider is currently unavailable */}
          {activeProviderUnavailable && activeLocalEntry && (
            <div
              data-testid="ai-provider-unavailable-warning"
              className="flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-[12px]"
              style={{
                background: 'var(--bg-elevated)',
                borderColor: 'var(--warning)',
                color: 'var(--text-secondary)'
              }}
            >
              <AlertCircle size={15} className="mt-0.5 shrink-0" style={{ color: 'var(--warning)' }} />
              <div>
                <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {activeLocalEntry.name} isn&apos;t currently available.
                </span>{' '}
                {activeLocalEntry.subtitle} Or pick an available provider below.
              </div>
            </div>
          )}

          {/* Local & Subscription Providers ($0) */}
          <div className="space-y-2">
            <div className="text-[11.5px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
              Local &amp; Subscription ($0 extra API cost)
            </div>
            <div className="space-y-1.5">
              {localProviders.map((p) => {
                const selected = draft.ai.provider === p.id
                const disabled = !p.available
                return (
                  <button
                    key={p.id}
                    type="button"
                    disabled={disabled}
                    onClick={() => {
                      if (disabled) return
                      const nextAi = { ...draft.ai, ...(p.id === 'local-openai' && discoveredServer()), provider: p.id }
                      if (p.id === 'ollama' && localAI && localAI.ollamaModels.length > 0) {
                        const ids = localAI.ollamaModels.map((m) => m.id)
                        if (!nextAi.ollamaModel || !ids.includes(nextAi.ollamaModel)) {
                          nextAi.ollamaModel = ids[0]
                        }
                      }
                      if (p.id === 'lmstudio' && localAI && localAI.lmStudioModels.length > 0) {
                        const ids = localAI.lmStudioModels.map((m) => m.id)
                        if (!nextAi.lmStudioModel || !ids.includes(nextAi.lmStudioModel)) {
                          nextAi.lmStudioModel = ids[0]
                        }
                      }
                      void updateAndSave({ ...draft, ai: nextAi })
                    }}
                    className="flex w-full items-start justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-left transition disabled:cursor-not-allowed disabled:opacity-55"
                    style={{
                      borderColor:
                        selected && !disabled
                          ? 'var(--accent)'
                          : selected && disabled
                            ? 'var(--warning)'
                            : 'var(--border-subtle)',
                      background: selected && !disabled ? 'var(--accent-soft)' : 'var(--bg-elevated)'
                    }}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-[13px] font-semibold">
                        <span>{p.name}</span>
                        {selected && !disabled && <Check size={13} style={{ color: 'var(--accent-text)' }} />}
                      </div>
                      <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                        {p.subtitle}
                      </div>
                    </div>
                    <span
                      className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium"
                      style={{
                        background:
                          p.statusTone === 'ok'
                            ? 'var(--success-soft, color-mix(in srgb, var(--success) 15%, transparent))'
                            : p.statusTone === 'warn'
                              ? 'var(--warning-soft, color-mix(in srgb, var(--warning) 16%, transparent))'
                              : 'var(--bg-hover)',
                        color:
                          p.statusTone === 'ok'
                            ? 'var(--success)'
                            : p.statusTone === 'warn'
                              ? 'var(--warning-text, var(--warning))'
                              : 'var(--text-muted)'
                      }}
                    >
                      {p.statusBadge}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Discovered Local Server (llama.cpp / OpenAI-compatible) Model Picker */}
          {draft.ai.provider === 'local-openai' && localAI?.localServerRunning && (
            <div
              className="space-y-2.5 rounded-xl border p-4"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
            >
              <div className="flex items-center justify-between">
                <label className="text-[12.5px] font-semibold">
                  {localAI.localServerName || 'Local Server'} Model (Discovered)
                </label>
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {localAI.localServerModels.length} available at {localAI.localServerUrlUsed}
                </span>
              </div>
              {!draft.ai.localOpenAiUrl && localAI.localServerModels.length > 0 && (
                <button
                  type="button"
                  onClick={() => void updateAndSave({ ...draft, ai: { ...draft.ai, ...discoveredServer() } })}
                  className="rounded-lg px-3 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90"
                  style={{ background: 'var(--accent-btn)' }}
                >
                  Use this server
                </button>
              )}
              {localAI.localServerModels.length > 0 ? (
                <select
                  value={
                    localAI.localServerModels.some((m) => m.id === draft.ai.localOpenAiModel)
                      ? draft.ai.localOpenAiModel
                      : localAI.localServerModels[0].id
                  }
                  onChange={(e) =>
                    void updateAndSave({
                      ...draft,
                      ai: {
                        ...draft.ai,
                        localOpenAiModel: e.target.value,
                        localOpenAiUrl: draft.ai.localOpenAiUrl || localAI.localServerUrlUsed
                      }
                    })
                  }
                  className="w-full rounded-lg border px-3 py-2 text-[13px] outline-none"
                  style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
                >
                  {localAI.localServerModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {formatModelLabel(m)}
                    </option>
                  ))}
                </select>
              ) : (
                <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  Server is running, but no models were reported. Click Refresh after loading a model.
                </div>
              )}
            </div>
          )}

          {/* Discovered Ollama Model Picker */}
          {draft.ai.provider === 'ollama' && localAI?.ollamaRunning && (
            <div
              className="space-y-2.5 rounded-xl border p-4"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
            >
              <div className="flex items-center justify-between">
                <label className="text-[12.5px] font-semibold">Ollama Model (Discovered)</label>
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {localAI.ollamaModels.length} installed at {localAI.ollamaUrlUsed}
                </span>
              </div>
              {localAI.ollamaModels.length > 0 ? (
                <select
                  value={
                    localAI.ollamaModels.some((m) => m.id === draft.ai.ollamaModel)
                      ? draft.ai.ollamaModel
                      : localAI.ollamaModels[0].id
                  }
                  onChange={(e) =>
                    void updateAndSave({
                      ...draft,
                      ai: { ...draft.ai, ollamaModel: e.target.value }
                    })
                  }
                  className="w-full rounded-lg border px-3 py-2 text-[13px] outline-none"
                  style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
                >
                  {localAI.ollamaModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {formatModelLabel(m)}
                    </option>
                  ))}
                </select>
              ) : (
                <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  Ollama is running, but no models were found. Pull a model in Ollama, then click Refresh.
                </div>
              )}
            </div>
          )}

          {/* Discovered LM Studio Model Picker */}
          {draft.ai.provider === 'lmstudio' && localAI?.lmStudioRunning && (
            <div
              className="space-y-2.5 rounded-xl border p-4"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
            >
              <div className="flex items-center justify-between">
                <label className="text-[12.5px] font-semibold">LM Studio Model (Discovered)</label>
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {localAI.lmStudioModels.length} loaded at {localAI.lmStudioUrlUsed}
                </span>
              </div>
              {localAI.lmStudioModels.length > 0 ? (
                <select
                  value={
                    localAI.lmStudioModels.some((m) => m.id === draft.ai.lmStudioModel)
                      ? draft.ai.lmStudioModel
                      : localAI.lmStudioModels[0].id
                  }
                  onChange={(e) =>
                    void updateAndSave({
                      ...draft,
                      ai: { ...draft.ai, lmStudioModel: e.target.value }
                    })
                  }
                  className="w-full rounded-lg border px-3 py-2 text-[13px] outline-none"
                  style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
                >
                  {localAI.lmStudioModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {formatModelLabel(m)}
                    </option>
                  ))}
                </select>
              ) : (
                <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  LM Studio server is running, but no model is loaded. Load a model in LM Studio, then click Refresh.
                </div>
              )}
            </div>
          )}

          {/* Claude CLI Model Picker */}
          {draft.ai.provider === 'claude-cli' && localAI?.claudeCliAvailable && (
            <div
              className="space-y-2 rounded-xl border p-4"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
            >
              <div className="flex items-center justify-between">
                <label className="text-[12.5px] font-semibold">Claude CLI Model</label>
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  Defaults to Sonnet for fast, high-quota email work
                </span>
              </div>
              <select
                value={draft.ai.claudeCliModel || 'sonnet'}
                onChange={(e) =>
                  void updateAndSave({
                    ...draft,
                    ai: { ...draft.ai, claudeCliModel: e.target.value }
                  })
                }
                className="w-full rounded-lg border px-3 py-2 text-[13px] outline-none"
                style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
              >
                <option value="sonnet">
                  Sonnet{localAI.claudeCliTierVersions?.sonnet ? ` ${localAI.claudeCliTierVersions.sonnet}` : ''} —
                  Recommended (auto-updates to latest Sonnet)
                </option>
                <option value="haiku">
                  Haiku{localAI.claudeCliTierVersions?.haiku ? ` ${localAI.claudeCliTierVersions.haiku}` : ''} —
                  Fastest &amp; lightest (auto-updates to latest Haiku)
                </option>
                <option value="opus">
                  Opus{localAI.claudeCliTierVersions?.opus ? ` ${localAI.claudeCliTierVersions.opus}` : ''} — Deepest
                  reasoning (auto-updates to latest Opus)
                </option>
                <option value="default">CLI Default (uses your local Claude CLI setting)</option>
              </select>
            </div>
          )}

          {/* Codex CLI Model Picker */}
          {draft.ai.provider === 'codex-cli' && localAI?.codexCliAvailable && (
            <div
              className="space-y-2 rounded-xl border p-4"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
            >
              <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                EveryBox runs this tool with its command, file, web and app tools switched off, so it can only write
                text. If it reaches for a tool anyway, EveryBox stops it and discards the answer. It runs when you ask
                for something (a summary, a draft, the AI Assistant), not on mail that just arrives.
              </p>
              <div className="flex items-center justify-between">
                <label className="text-[12.5px] font-semibold">Codex CLI Model (Discovered)</label>
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {localAI.codexCliModels.length > 0
                    ? `${localAI.codexCliModels.length} live models from Codex CLI`
                    : 'Auto-tracks Codex CLI default'}
                </span>
              </div>
              <select
                value={draft.ai.codexCliModel || 'default'}
                onChange={(e) =>
                  void updateAndSave({
                    ...draft,
                    ai: { ...draft.ai, codexCliModel: e.target.value }
                  })
                }
                className="w-full rounded-lg border px-3 py-2 text-[13px] outline-none"
                style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
              >
                <option value="default">CLI Default (auto-updates with Codex CLI)</option>
                {localAI.codexCliModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Antigravity CLI Model Picker */}
          {draft.ai.provider === 'antigravity-cli' && localAI?.antigravityCliAvailable && (
            <div
              className="space-y-2 rounded-xl border p-4"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
            >
              <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                EveryBox runs this tool with its command, file, web and app tools switched off, so it can only write
                text. If it reaches for a tool anyway, EveryBox stops it and discards the answer. It runs when you ask
                for something (a summary, a draft, the AI Assistant), not on mail that just arrives.
              </p>
              <div className="flex items-center justify-between">
                <label className="text-[12.5px] font-semibold">Antigravity / Gemini Model (Discovered)</label>
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {localAI.antigravityCliModels.length > 0
                    ? `${localAI.antigravityCliModels.length} live models from agy CLI`
                    : 'Auto-tracks Antigravity CLI default'}
                </span>
              </div>
              <select
                value={draft.ai.antigravityCliModel || 'default'}
                onChange={(e) =>
                  void updateAndSave({
                    ...draft,
                    ai: { ...draft.ai, antigravityCliModel: e.target.value }
                  })
                }
                className="w-full rounded-lg border px-3 py-2 text-[13px] outline-none"
                style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
              >
                <option value="default">CLI Default (auto-updates with Antigravity CLI)</option>
                {localAI.antigravityCliModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Optional custom server URLs */}
          <div>
            <button
              type="button"
              onClick={() => setShowCustomUrls((v) => !v)}
              className="text-[11.5px] font-medium hover:underline"
              style={{ color: 'var(--text-muted)' }}
            >
              {showCustomUrls
                ? 'Hide custom local server URLs'
                : 'Using a custom port or remote Ollama / LM Studio / llama.cpp server?'}
            </button>
            {showCustomUrls && (
              <div
                className="mt-2 grid grid-cols-2 gap-3 rounded-xl border p-3.5"
                style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
              >
                <div className="col-span-2">
                  <label className="mb-1 block text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                    Local OpenAI / llama.cpp URL (e.g. http://127.0.0.1:8080)
                  </label>
                  <input
                    value={draft.ai.localOpenAiUrl || ''}
                    placeholder="http://127.0.0.1:8080"
                    onChange={(e) => setDraft({ ...draft, ai: { ...draft.ai, localOpenAiUrl: e.target.value } })}
                    onBlur={() => {
                      void updateAndSave(draft).then((saved) => {
                        if (!saved) return
                        void runLocalAIDetection({
                          localOpenAiUrl: draft.ai.localOpenAiUrl,
                          ollamaUrl: draft.ai.ollamaUrl,
                          lmStudioUrl: draft.ai.lmStudioUrl,
                          forceRefresh: true
                        })
                      })
                    }}
                    className="w-full rounded-lg border bg-transparent px-3 py-1.5 text-[12.5px] outline-none"
                    style={{ borderColor: 'var(--border-strong)' }}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                    Ollama URL (default: http://localhost:11434)
                  </label>
                  <input
                    value={draft.ai.ollamaUrl}
                    onChange={(e) => setDraft({ ...draft, ai: { ...draft.ai, ollamaUrl: e.target.value } })}
                    onBlur={() => {
                      void updateAndSave(draft).then((saved) => {
                        if (!saved) return
                        void runLocalAIDetection({
                          localOpenAiUrl: draft.ai.localOpenAiUrl,
                          ollamaUrl: draft.ai.ollamaUrl,
                          lmStudioUrl: draft.ai.lmStudioUrl,
                          forceRefresh: true
                        })
                      })
                    }}
                    className="w-full rounded-lg border bg-transparent px-3 py-1.5 text-[12.5px] outline-none"
                    style={{ borderColor: 'var(--border-strong)' }}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                    LM Studio URL (default: http://localhost:1234)
                  </label>
                  <input
                    value={draft.ai.lmStudioUrl}
                    onChange={(e) => setDraft({ ...draft, ai: { ...draft.ai, lmStudioUrl: e.target.value } })}
                    onBlur={() => {
                      void updateAndSave(draft).then((saved) => {
                        if (!saved) return
                        void runLocalAIDetection({
                          localOpenAiUrl: draft.ai.localOpenAiUrl,
                          ollamaUrl: draft.ai.ollamaUrl,
                          lmStudioUrl: draft.ai.lmStudioUrl,
                          forceRefresh: true
                        })
                      })
                    }}
                    className="w-full rounded-lg border bg-transparent px-3 py-1.5 text-[12.5px] outline-none"
                    style={{ borderColor: 'var(--border-strong)' }}
                  />
                </div>
              </div>
            )}
          </div>

          {/* Cloud API Providers (Optional) */}
          <div className="space-y-2">
            <div className="text-[11.5px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
              Cloud API Keys (Optional)
            </div>
            <div className="grid grid-cols-2 gap-2">
              {cloudProviders.map((c) => {
                const selected = draft.ai.provider === c.id
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() =>
                      void updateAndSave({
                        ...draft,
                        ai: { ...draft.ai, provider: c.id }
                      })
                    }
                    className="flex flex-col items-start gap-1 rounded-xl border px-3 py-2.5 text-left transition hover:bg-[var(--bg-hover)]"
                    style={{
                      borderColor: selected ? 'var(--accent)' : 'var(--border-subtle)',
                      background: selected ? 'var(--accent-soft)' : 'var(--bg-elevated)'
                    }}
                  >
                    <div className="flex w-full items-center justify-between text-[12.5px] font-semibold">
                      <span>{c.name}</span>
                      {selected && <Check size={13} style={{ color: 'var(--accent-text)' }} />}
                    </div>
                    <span
                      className="text-[11px]"
                      style={{ color: c.keySaved ? 'var(--success)' : 'var(--text-muted)' }}
                    >
                      {c.keySaved ? 'API key saved' : 'Requires API key'}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>

          {['anthropic', 'gemini', 'openai', 'grok'].includes(draft.ai.provider) &&
            (() => {
              const cloudKey = draft.ai.provider as 'anthropic' | 'gemini' | 'openai' | 'grok'
              const discoveredCloud = localAI?.cloudModels?.[cloudKey] || []
              const currentCloudModel =
                cloudKey === 'anthropic'
                  ? draft.ai.anthropicModel
                  : cloudKey === 'gemini'
                    ? draft.ai.geminiModel
                    : cloudKey === 'grok'
                      ? draft.ai.grokModel || 'grok-3-mini'
                      : draft.ai.openaiModel
              return (
                <div className="space-y-3">
                  <div className="space-y-2">
                    <label className="block text-[12px]" style={{ color: 'var(--text-muted)' }}>
                      API Key (stored encrypted on this computer)
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="password"
                        placeholder={`Paste ${draft.ai.provider} API key…`}
                        value={apiKeyInput}
                        onChange={(e) => setApiKeyInput(e.target.value)}
                        className="flex-1 rounded-lg border bg-transparent px-3 py-2 text-[13px] outline-none"
                        style={{ borderColor: 'var(--border-strong)' }}
                      />
                      <button
                        type="button"
                        onClick={async () => {
                          if (!apiKeyInput.trim()) return
                          const res = await window.glassmail.setSecret(`ai_key:${draft.ai.provider}`, apiKeyInput.trim())
                          if (!res.ok) {
                            showToast(res.error || 'The key could not be saved.', undefined, 10_000)
                            return
                          }
                          setApiKeyInput('')
                          showToast(`Saved ${draft.ai.provider} key securely`)
                          void runLocalAIDetection({
                            localOpenAiUrl: draft.ai.localOpenAiUrl,
                            ollamaUrl: draft.ai.ollamaUrl,
                            lmStudioUrl: draft.ai.lmStudioUrl,
                            forceRefresh: true
                          })
                        }}
                        className="inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-[12.5px] font-semibold text-white"
                        style={{ background: 'var(--accent-btn)' }}
                      >
                        <Key size={13} /> Save Key
                      </button>
                    </div>
                  </div>

                  {discoveredCloud.length > 0 && (
                    <div
                      className="space-y-2 rounded-xl border p-4"
                      style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
                    >
                      <div className="flex items-center justify-between">
                        <label className="text-[12.5px] font-semibold capitalize">
                          {cloudKey} Model (Live from API)
                        </label>
                        <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          {discoveredCloud.length} models available
                        </span>
                      </div>
                      <select
                        value={
                          discoveredCloud.some((m) => m.id === currentCloudModel)
                            ? currentCloudModel
                            : discoveredCloud[0].id
                        }
                        onChange={(e) => {
                          const val = e.target.value
                          const patch =
                            cloudKey === 'anthropic'
                              ? { anthropicModel: val }
                              : cloudKey === 'gemini'
                                ? { geminiModel: val }
                                : cloudKey === 'grok'
                                  ? { grokModel: val }
                                  : { openaiModel: val }
                          void updateAndSave({ ...draft, ai: { ...draft.ai, ...patch } })
                        }}
                        className="w-full rounded-lg border px-3 py-2 text-[13px] outline-none"
                        style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
                      >
                        {discoveredCloud.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              )
            })()}

          {/* Background / Failover AI Provider Card */}
          <div
            className="space-y-3 rounded-xl border p-4"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
          >
            <div>
              <div className="flex items-center gap-2">
                <Shield size={14} style={{ color: 'var(--accent-text)' }} />
                <h4 className="text-[13.5px] font-semibold">Background &amp; Failover AI Provider</h4>
              </div>
              <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                Optional non-agent provider used for unattended triage, semantic rules, and pre-drafts when your main
                provider is an agent CLI or hits transient outages. Interactive summaries and drafts keep using your
                main provider.
              </p>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="background-ai-provider-select"
                className="block text-[12px] font-medium"
                style={{ color: 'var(--text-secondary)' }}
              >
                Background Provider (Opt-in)
              </label>
              <select
                id="background-ai-provider-select"
                value={bgProvider}
                onChange={(e) => {
                  const val = e.target.value as BackgroundAIProviderType | ''
                  void updateAndSave({
                    ...draft,
                    ai: {
                      ...draft.ai,
                      ...(val === 'local-openai' && discoveredServer()),
                      backgroundProvider: val || undefined
                    }
                  })
                }}
                className="w-full rounded-lg border px-3 py-2 text-[12.5px] outline-none"
                style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
              >
                <option value="">None (use main provider only)</option>
                {BG_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <p className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
              {!bgProvider
                ? mainIsAgentCli
                  ? 'Codex CLI and Antigravity CLI never run unattended on incoming mail. Pick a local or cloud provider above to enable background triage, AI rules, and pre-drafts.'
                  : 'No background failover is set. Saved API keys for other cloud services are never used automatically without your explicit choice here.'
                : bgProvider === 'local-openai' || bgProvider === 'ollama' || bgProvider === 'lmstudio'
                  ? `Background workflows route to ${BG_PROVIDER_LABELS[bgProvider]} and stay on this computer.`
                  : bgProvider === 'claude-cli'
                    ? 'Background workflows route to Claude CLI (tools disabled) using your subscription.'
                    : `Background workflows explicitly fail over to ${BG_PROVIDER_LABELS[bgProvider]}. Make sure its API key is saved above.`}
            </p>
          </div>
        </div>
      )}

      {/* SUB-TAB 2: AUTOPILOT & SORTER */}
      {subTab === 'autopilot' && (
        <div className="space-y-5" role="tabpanel" aria-label="Autopilot & Sorter">
          {/* Fast Sorter (Decision AI) Card */}
          <div
            className="space-y-4 rounded-xl border p-4"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <Sparkles size={14} style={{ color: 'var(--accent-text)' }} />
                  <h4 className="text-[13.5px] font-semibold">Fast Sorter (Decision AI)</h4>
                </div>
                <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  Optional fast classifier that tags urgency, detects meeting invites, and gates auto-drafts as mail
                  arrives.
                </p>
              </div>
              <div className="mt-0.5">
                <ToggleSwitch
                  checked={decision.enabled}
                  ariaLabel="Enable Fast Sorter (Decision AI)"
                  testId="fast-sorter-enabled-toggle"
                  onChange={(next) => updateDecision({ enabled: next })}
                />
              </div>
            </div>

            {decision.enabled && (
              <div className="space-y-3.5 border-t pt-3.5" style={{ borderColor: 'var(--border-subtle)' }}>
                {/* Provider Selector */}
                <div className="space-y-1.5">
                  <label
                    htmlFor="decision-provider-select"
                    className="block text-[12px] font-medium"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    Decision Provider
                  </label>
                  <select
                    id="decision-provider-select"
                    value={decision.provider || 'auto'}
                    onChange={(e) => {
                      setDecisionApiKeyInput('')
                      updateDecision({ provider: e.target.value as DecisionProvider })
                    }}
                    className="w-full rounded-lg border px-3 py-2 text-[12.5px] outline-none"
                    style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
                  >
                    <option value="auto">Auto (main AI provider)</option>
                    <option value="jev">Jev (TypeSafe AI)</option>
                    <option value="gemini-decisions">Gemini Decisions</option>
                    <option value="openai-decisions">OpenAI Decisions</option>
                    <option value="openrouter-jev">OpenRouter (Jev)</option>
                    <option value="local-fast">Local Fast Model</option>
                    <option value="off">Off</option>
                  </select>
                </div>

                {/* Where mail goes for the current choice */}
                <p className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                  {getDecisionRoutingSummary()}
                </p>

                {/* Privacy note for Gemini Decisions */}
                {decision.provider === 'gemini-decisions' && (
                  <div
                    data-testid="gemini-decisions-privacy-note"
                    className="flex items-start gap-2 rounded-lg border px-3 py-2 text-[11.5px]"
                    style={{
                      background: 'var(--bg-main)',
                      borderColor: 'color-mix(in srgb, var(--warning) 45%, var(--border-subtle))',
                      color: 'var(--text-secondary)'
                    }}
                  >
                    <AlertCircle size={14} className="mt-0.5 shrink-0" style={{ color: 'var(--warning)' }} />
                    <span>
                      Google AI Studio&apos;s free tier may log inputs to improve Google products. Use a paid Gemini
                      API billing tier to disable training on your email content.
                    </span>
                  </div>
                )}

                {/* Contextual API Key Input */}
                {decisionKeyMeta && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                        {decisionKeyMeta.label}
                      </label>
                      {decisionKeyMeta.configured && (
                        <span
                          className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                          style={{
                            background: 'var(--success-soft, color-mix(in srgb, var(--success) 15%, transparent))',
                            color: 'var(--success)'
                          }}
                        >
                          <Check size={11} /> Configured
                        </span>
                      )}
                    </div>
                    <div className="flex gap-2">
                      <input
                        type="password"
                        placeholder={
                          decisionKeyMeta.configured
                            ? 'Key saved — paste to replace…'
                            : `Paste ${decisionKeyMeta.label}…`
                        }
                        value={decisionApiKeyInput}
                        onChange={(e) => setDecisionApiKeyInput(e.target.value)}
                        className="flex-1 rounded-lg border px-3 py-1.5 text-[12.5px] outline-none"
                        style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
                      />
                      <button
                        type="button"
                        disabled={savingDecisionKey || !decisionApiKeyInput.trim()}
                        onClick={async () => {
                          const trimmed = decisionApiKeyInput.trim()
                          if (!trimmed) return
                          setSavingDecisionKey(true)
                          try {
                            const res = await window.glassmail.saveDecisionApiKey(decisionKeyMeta.keyProvider, trimmed)
                            if (!res.ok) {
                              showToast(res.error || 'The key could not be saved.', undefined, 10_000)
                              return
                            }
                            setDecisionApiKeyInput('')
                            setDecisionTestResult(null)
                            showToast(`Saved ${decisionKeyMeta.label} securely`)
                            await runLocalAIDetection({
                              localOpenAiUrl: draft.ai.localOpenAiUrl,
                              ollamaUrl: draft.ai.ollamaUrl,
                              lmStudioUrl: draft.ai.lmStudioUrl,
                              forceRefresh: true
                            })
                          } finally {
                            setSavingDecisionKey(false)
                          }
                        }}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                        style={{ background: 'var(--accent-btn)' }}
                      >
                        <Key size={12.5} /> {savingDecisionKey ? 'Saving…' : 'Save Key'}
                      </button>
                    </div>
                  </div>
                )}

                {/* Optional Model Override & Auto-Draft Confidence */}
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label
                      htmlFor="decision-model-override"
                      className="block text-[11.5px] font-medium"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      Model override (optional)
                    </label>
                    <input
                      id="decision-model-override"
                      value={decision.model || ''}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          ai: {
                            ...draft.ai,
                            decision: { ...decision, model: e.target.value }
                          }
                        })
                      }
                      onBlur={() => updateDecision({ model: (decision.model || '').trim() || undefined })}
                      placeholder="Default for provider"
                      className="w-full rounded-lg border px-2.5 py-1.5 text-[12px] outline-none"
                      style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
                    />
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11.5px]">
                      <label
                        htmlFor="decision-confidence-range"
                        className="font-medium"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        Auto-draft confidence
                      </label>
                      <span className="font-semibold tabular-nums" style={{ color: 'var(--accent-text)' }}>
                        {confidencePct}%
                      </span>
                    </div>
                    <input
                      id="decision-confidence-range"
                      type="range"
                      min={50}
                      max={95}
                      step={5}
                      value={confidencePct}
                      onChange={(e) => updateDecision({ autoDraftMinConfidence: Number(e.target.value) / 100 })}
                      className="mt-1.5 w-full accent-[var(--accent)]"
                    />
                  </div>
                </div>

                {/* Test Fast Sorter */}
                <div className="flex flex-wrap items-center gap-3 pt-0.5">
                  <button
                    type="button"
                    disabled={testingDecision || decision.provider === 'off'}
                    onClick={async () => {
                      setTestingDecision(true)
                      setDecisionTestResult(null)
                      try {
                        const res = await window.glassmail.testDecisionProvider(decision)
                        setDecisionTestResult(res)
                      } catch (err) {
                        setDecisionTestResult({
                          ok: false,
                          latencyMs: 0,
                          detail: err instanceof Error ? err.message : 'Connection test failed',
                          modelLabel: decision.provider
                        })
                      } finally {
                        setTestingDecision(false)
                      }
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border px-3.5 py-1.5 text-[12px] font-semibold transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
                  >
                    <RefreshCw size={12.5} className={testingDecision ? 'animate-spin' : ''} />
                    {testingDecision ? 'Testing Fast Sorter…' : 'Test Fast Sorter'}
                  </button>

                  {decisionTestResult && (
                    <span
                      className="inline-flex min-w-0 items-center gap-1.5 text-[12px] font-medium"
                      style={{ color: decisionTestResult.ok ? 'var(--success)' : 'var(--danger)' }}
                    >
                      {decisionTestResult.ok ? (
                        <>
                          <Check size={13} className="shrink-0" />
                          <span className="truncate">
                            {decisionTestResult.latencyMs}ms — {decisionTestResult.detail}
                          </span>
                        </>
                      ) : (
                        <>
                          <AlertCircle size={13} className="shrink-0" />
                          <span className="truncate">{decisionTestResult.detail}</span>
                        </>
                      )}
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Autopilot Background Behaviors */}
          <div
            className="space-y-4 rounded-xl border p-4"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <div className="text-[13px] font-semibold">Auto pre-draft replies for People</div>
                <div className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  Quietly prepare voice-matched draft replies for important personal messages so you can review and send
                  in one click.
                </div>
              </div>
              <ToggleSwitch
                checked={autopilot.autoPreDraftPeople !== false}
                ariaLabel="Auto pre-draft replies for People"
                testId="autopilot-predraft-toggle"
                onChange={(next) =>
                  void updateAndSave({
                    ...draft,
                    autopilot: {
                      ...autopilot,
                      autoPreDraftPeople: next
                    }
                  })
                }
              />
            </div>

            <div className="border-t pt-3.5" style={{ borderColor: 'var(--border-subtle)' }}>
              <label
                htmlFor="autopilot-2fa-cleanup-select"
                className="mb-1 block text-[12.5px] font-semibold"
              >
                Auto-clean expired 2FA &amp; sign-in codes
              </label>
              <p className="mb-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                Automatically archive old one-time verification code emails after they expire.
              </p>
              <select
                id="autopilot-2fa-cleanup-select"
                value={autopilot.autoClean2FAHours === null ? 'off' : String(autopilot.autoClean2FAHours)}
                onChange={(e) => {
                  const raw = e.target.value
                  void updateAndSave({
                    ...draft,
                    autopilot: {
                      ...autopilot,
                      autoClean2FAHours: raw === 'off' ? null : Number(raw)
                    }
                  })
                }}
                className="w-56 rounded-lg border px-3 py-1.5 text-[12.5px] outline-none"
                style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
              >
                <option value="off">Off (keep verification emails)</option>
                <option value="12">After 12 hours</option>
                <option value="24">After 24 hours</option>
                <option value="48">After 48 hours</option>
              </select>
            </div>
          </div>
        </div>
      )}

      {/* SUB-TAB 3: VOICE & PRIVACY */}
      {subTab === 'voice-privacy' && (
        <div className="space-y-5" role="tabpanel" aria-label="Voice & Privacy">
          {/* AI Response Language */}
          <div
            className="space-y-2.5 rounded-xl border p-4"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
          >
            <div>
              <label htmlFor="ai-response-language-select" className="block text-[13px] font-semibold">
                AI Draft &amp; Summary Language
              </label>
              <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                Choose whether AI drafts and summaries mirror each thread&apos;s language automatically or always reply
                in a specific language.
              </p>
            </div>
            <select
              id="ai-response-language-select"
              value={draft.ai.responseLanguage || 'auto'}
              onChange={(e) =>
                void updateAndSave({
                  ...draft,
                  ai: { ...draft.ai, responseLanguage: e.target.value }
                })
              }
              className="w-64 max-w-full rounded-lg border px-3 py-2 text-[12.5px] outline-none"
              style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
            >
              {RESPONSE_LANGUAGE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          {/* Data Routing & Privacy Guarantees */}
          <div
            className="space-y-3 rounded-xl border p-4"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
          >
            <div className="flex items-center gap-2">
              <Shield size={14} style={{ color: 'var(--accent-text)' }} />
              <h4 className="text-[13.5px] font-semibold">Where Your Mail Data Goes</h4>
            </div>
            <div className="space-y-2.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
              <div
                className="rounded-lg border px-3 py-2.5"
                style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
              >
                <div className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                  Interactive AI (Summaries, Drafts, Assistant)
                </div>
                <p className="mt-1">{getInteractiveRoutingSummary()}</p>
              </div>
              <div
                className="rounded-lg border px-3 py-2.5"
                style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
              >
                <div className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                  Background Triage &amp; Fast Sorter
                </div>
                <p className="mt-1">{getDecisionRoutingSummary()}</p>
              </div>
              <div
                className="rounded-lg border px-3 py-2.5"
                style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
              >
                <div className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                  Tool Isolation &amp; Secret Storage
                </div>
                <p className="mt-1">
                  Subscription CLIs (Claude CLI, Codex CLI, Antigravity CLI) are invoked with shell, file, web, and app
                  tools switched off. All cloud API keys are encrypted locally using OS-level credential protection and
                  are never synced to an external server.
                </p>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
