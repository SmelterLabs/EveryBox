import React, { useState } from 'react'
import { AlertTriangle, Cloud, Loader2, Settings, Sparkles } from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import type { AISettings } from '../../../shared/types'

export function isRendererAIUnconfigured(ai?: AISettings | null): boolean {
  if (!ai) return true
  if (ai.provider === 'unconfigured') return true
  if (ai.provider === 'local-openai' && !ai.localOpenAiUrl?.trim() && !ai.localOpenAiModel?.trim()) {
    return true
  }
  return false
}

export function isAgentCliWithoutBackground(ai?: AISettings | null): boolean {
  if (!ai) return false
  return (
    (ai.provider === 'codex-cli' || ai.provider === 'antigravity-cli') &&
    !ai.backgroundProvider
  )
}

export function getAgentCliDisplayName(ai?: AISettings | null): string {
  return ai?.provider === 'codex-cli' ? 'Codex CLI' : 'Antigravity CLI'
}

export const CloudFailoverBadge: React.FC<{ className?: string }> = ({ className = '' }) => (
  <span
    data-testid="cloud-failover-badge"
    title="Processed by your configured cloud fallback because local AI was unavailable."
    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${className}`}
    style={{
      background: 'var(--warning-soft, color-mix(in srgb, var(--warning, #f5b841) 12%, var(--bg-elevated)))',
      borderColor: 'var(--warning-border, color-mix(in srgb, var(--warning, #f5b841) 36%, var(--border-subtle)))',
      color: 'var(--text-secondary)'
    }}
  >
    <Cloud size={10} style={{ color: 'var(--warning, #e5a424)' }} aria-hidden="true" />
    <span>Cloud failover</span>
  </span>
)

export const AgentCliStatusBanner: React.FC<{ ai?: AISettings | null; className?: string }> = ({
  ai,
  className = ''
}) => {
  const openSettings = useAppStore((s) => s.openSettings)
  if (!isAgentCliWithoutBackground(ai)) return null
  const cliName = getAgentCliDisplayName(ai)
  return (
    <div
      role="status"
      data-testid="agent-cli-status-banner"
      className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-[12px] ${className}`}
      style={{
        background: 'var(--warning-soft, color-mix(in srgb, var(--warning, #f5b841) 10%, var(--bg-elevated)))',
        borderColor: 'var(--warning-border, color-mix(in srgb, var(--warning, #f5b841) 36%, var(--border-subtle)))',
        color: 'var(--text-secondary)'
      }}
    >
      <span className="inline-flex min-w-0 items-center gap-2">
        <AlertTriangle size={13} className="shrink-0" style={{ color: 'var(--warning, #e5a424)' }} aria-hidden="true" />
        <span className="truncate">
          {cliName} runs on demand only — background AI is paused until you pick a background provider.
        </span>
      </span>
      <button
        type="button"
        onClick={() => openSettings('ai')}
        className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-0.5 text-[12px] font-medium hover:underline"
        style={{ color: 'var(--accent-text)' }}
      >
        <Settings size={11} aria-hidden="true" />
        <span>Open AI Settings</span>
      </button>
    </div>
  )
}

interface AISetupCardProps {
  compact?: boolean
  onConfigured?: () => void
}

export const AISetupCard: React.FC<AISetupCardProps> = ({ compact = false, onConfigured }) => {
  const openSettings = useAppStore((s) => s.openSettings)
  const refreshAll = useAppStore((s) => s.refreshAll)
  const showToast = useAppStore((s) => s.showToast)
  const [detecting, setDetecting] = useState(false)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)

  const handleAutoDetect = async () => {
    if (detecting) return
    setDetecting(true)
    setStatusMessage(null)
    try {
      const res = await window.glassmail.autoDetectAndSelectAI()
      if (res.configured) {
        await refreshAll()
        showToast(`Connected ${res.providerLabel || 'local AI'}`)
        onConfigured?.()
      } else if (!res.declined) {
        setStatusMessage(
          'No running local AI server was found. Start Ollama or LM Studio, or configure an API key in AI Settings.'
        )
      }
    } catch {
      setStatusMessage('Could not scan for local AI right now. Open AI Settings to configure a provider.')
    } finally {
      setDetecting(false)
    }
  }

  if (compact) {
    return (
      <div
        className="rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
      >
        <div className="flex items-start gap-3">
          <div
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border"
            style={{
              background: 'var(--bg-main)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--accent)'
            }}
          >
            <Sparkles size={15} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              Private AI is not set up yet
            </div>
            <p className="mt-0.5 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
              EveryBox works with local models or your own API keys for private summarization and triage.
            </p>
            {statusMessage && (
              <p className="mt-2 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {statusMessage}
              </p>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={detecting}
                onClick={() => void handleAutoDetect()}
                className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
                style={{ background: 'var(--accent-btn)' }}
              >
                {detecting && <Loader2 size={12} className="animate-spin" />}
                {detecting ? 'Detecting…' : 'Auto-detect local AI'}
              </button>
              <button
                type="button"
                onClick={() => openSettings('ai')}
                className="rounded-lg border px-3 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
                style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
              >
                Open AI Settings
              </button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      className="mx-auto flex w-full max-w-xs flex-col items-center rounded-xl border p-6 text-center"
      style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
    >
      <div
        className="flex h-11 w-11 items-center justify-center rounded-full border"
        style={{
          background: 'var(--bg-main)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--accent)'
        }}
      >
        <Sparkles size={20} />
      </div>
      <h3 className="mt-4 text-[15.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
        Private AI is not set up yet
      </h3>
      <p className="mt-1.5 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
        EveryBox works with local models or your own API keys for private summarization and triage.
      </p>
      {statusMessage && (
        <p className="mt-2.5 text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
          {statusMessage}
        </p>
      )}
      <div className="mt-5 flex w-full flex-col gap-2">
        <button
          type="button"
          disabled={detecting}
          onClick={() => void handleAutoDetect()}
          className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
          style={{ background: 'var(--accent-btn)' }}
        >
          {detecting && <Loader2 size={13} className="animate-spin" />}
          {detecting ? 'Detecting local AI…' : 'Auto-detect local AI'}
        </button>
        <button
          type="button"
          onClick={() => openSettings('ai')}
          className="w-full rounded-lg border px-4 py-2 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
          style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
        >
          Open AI Settings
        </button>
      </div>
    </div>
  )
}
