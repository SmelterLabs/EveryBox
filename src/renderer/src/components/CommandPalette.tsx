import React, { useEffect, useRef, useState } from 'react'
import { Calendar, Inbox, Palette, PenSquare, RefreshCw, Search, Settings, Sparkles, Zap } from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import { modKeyPrefix } from '../utils/platform'
import { IntentSlotBar, type IntentSlotSelection } from './intent/IntentSlotBar'
import type { ThemeId } from '../../../shared/types'

export const CommandPalette: React.FC = () => {
  const {
    commandPaletteOpen,
    setCommandPaletteOpen,
    accounts,
    threads,
    folders,
    settings,
    setActiveView,
    setAssistantOpen,
    setActiveMailbox,
    selectAllAccounts,
    soloAccount,
    openComposer,
    openSettings,
    triggerSync,
    saveSettings,
    archiveThreads,
    moveThreadsToFolder,
    setReadThreads,
    setStarredThreads,
    showToast
  } = useAppStore()

  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [paletteTab, setPaletteTab] = useState<'commands' | 'smart'>('commands')
  const [runningSmart, setRunningSmart] = useState(false)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const smartEnabled = settings?.smartIntentBar !== false

  useEffect(() => {
    if (commandPaletteOpen) {
      setQuery('')
      setActiveIndex(0)
      if (!smartEnabled) setPaletteTab('commands')
    }
  }, [commandPaletteOpen, smartEnabled])

  const handleSmartAction = async (selection: IntentSlotSelection) => {
    const ids = selection.matchedThreads.map((t) => t.id)
    if (ids.length === 0 || runningSmart) return
    setRunningSmart(true)
    try {
      if (selection.action.type === 'archive') {
        await archiveThreads(ids)
      } else if (selection.action.type === 'moveToFolder' && selection.folder) {
        await moveThreadsToFolder(ids, 'custom', selection.folder.name, selection.folder.id)
      } else if (selection.action.type === 'markRead') {
        await setReadThreads(ids, true)
      } else if (selection.action.type === 'star') {
        await setStarredThreads(ids, true)
      } else {
        showToast(`Unsupported quick action: ${selection.action.label}`)
      }
      setCommandPaletteOpen(false)
    } finally {
      setRunningSmart(false)
    }
  }

  useEffect(() => {
    setActiveIndex(0)
  }, [query])

  useEffect(() => {
    if (!commandPaletteOpen) return
    itemRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, commandPaletteOpen])

  if (!commandPaletteOpen) return null

  const commands: { id: string; label: string; hint?: string; icon: React.ReactNode; run: () => void }[] = [
    { id: 'compose', label: 'New Message', hint: 'C', icon: <PenSquare size={14} />, run: () => openComposer({ mode: 'new' }) },
    { id: 'triage', label: 'Start Triage Mode', icon: <Zap size={14} />, run: () => setActiveView('triage') },
    { id: 'assistant', label: 'Open AI Assistant', icon: <Sparkles size={14} />, run: () => setAssistantOpen(true) },
    { id: 'autopilot', label: 'Open Autopilot (AI Rules & Voices)', icon: <Zap size={14} fill="#f5b841" style={{ color: '#e5a424' }} />, run: () => setActiveView('autopilot') },
    { id: 'calendar', label: 'Open Combined Calendar', icon: <Calendar size={14} />, run: () => setActiveView('calendar') },
    { id: 'inbox', label: 'Go to Inbox', icon: <Inbox size={14} />, run: () => void setActiveMailbox('inbox') },
    { id: 'all-acc', label: 'Show All Accounts', icon: <Inbox size={14} />, run: () => void selectAllAccounts() },
    ...accounts.map((a) => ({
      id: `solo-${a.id}`,
      label: `Focus Account: ${a.name} (${a.email})`,
      icon: <span className="h-2.5 w-2.5 rounded-full" style={{ background: a.color }} />,
      run: () => void soloAccount(a.id)
    })),
    { id: 'sync', label: 'Sync All Mail & Calendars', icon: <RefreshCw size={14} />, run: () => void triggerSync() },
    ...(['dark', 'black', 'graphite', 'light', 'paper'] as ThemeId[]).map((t) => ({
      id: `theme-${t}`,
      label: `Switch Theme: ${t.charAt(0).toUpperCase() + t.slice(1)}`,
      icon: <Palette size={14} />,
      run: () => settings && void saveSettings({ ...settings, theme: t })
    })),
    { id: 'settings', label: 'Open Settings', hint: `${modKeyPrefix},`, icon: <Settings size={14} />, run: () => openSettings('accounts') }
  ]

  const filtered = commands.filter((c) => c.label.toLowerCase().includes(query.toLowerCase()))
  const clampedIndex = filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : 0

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 px-3 pt-16 sm:px-4 sm:pt-24"
      onClick={() => setCommandPaletteOpen(false)}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`w-full overflow-hidden rounded-2xl border shadow-2xl transition-all ${
          smartEnabled && paletteTab === 'smart'
            ? 'max-w-[min(44rem,calc(100vw-1.5rem))]'
            : 'max-w-[min(32rem,calc(100vw-1.5rem))]'
        }`}
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
      >
        {smartEnabled && (
          <div
            className="flex items-center justify-between border-b px-3 py-2"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-main)' }}
          >
            <div className="inline-flex rounded-lg p-0.5" style={{ background: 'var(--bg-elevated)' }}>
              <button
                type="button"
                onClick={() => setPaletteTab('commands')}
                className="rounded-md px-2.5 py-1 text-[11.5px] font-semibold transition"
                style={{
                  background: paletteTab === 'commands' ? 'var(--accent-btn)' : 'transparent',
                  color: paletteTab === 'commands' ? '#ffffff' : 'var(--text-secondary)'
                }}
              >
                Commands
              </button>
              <button
                type="button"
                onClick={() => setPaletteTab('smart')}
                className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11.5px] font-semibold transition"
                style={{
                  background: paletteTab === 'smart' ? 'var(--accent-btn)' : 'transparent',
                  color: paletteTab === 'smart' ? '#ffffff' : 'var(--text-secondary)'
                }}
              >
                <Sparkles size={11} />
                Quick Actions
              </button>
            </div>
            <kbd className="rounded border px-1.5 py-0.5 text-[10.5px]" style={{ borderColor: 'var(--border-strong)', color: 'var(--text-muted)' }}>
              Esc
            </kbd>
          </div>
        )}

        {smartEnabled && paletteTab === 'smart' ? (
          <div className="p-3">
            <IntentSlotBar
              mode="action"
              threads={threads}
              folders={folders}
              busy={runningSmart}
              compact
              onExecute={handleSmartAction}
            />
          </div>
        ) : (
          <>
        <div className="flex items-center gap-2.5 border-b px-4 py-3" style={{ borderColor: 'var(--border-subtle)' }}>
          <Search size={15} style={{ color: 'var(--text-muted)' }} />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault()
                setCommandPaletteOpen(false)
              } else if (e.key === 'ArrowDown' && filtered.length > 0) {
                e.preventDefault()
                setActiveIndex((prev) => (prev + 1) % filtered.length)
              } else if (e.key === 'ArrowUp' && filtered.length > 0) {
                e.preventDefault()
                setActiveIndex((prev) => (prev - 1 + filtered.length) % filtered.length)
              } else if (e.key === 'Enter' && filtered[clampedIndex]) {
                e.preventDefault()
                filtered[clampedIndex].run()
                setCommandPaletteOpen(false)
              }
            }}
            placeholder="Type a command, account focus, or theme…"
            className="flex-1 bg-transparent text-[13.5px] outline-none"
          />
          <kbd className="rounded border px-1.5 py-0.5 text-[10.5px]" style={{ borderColor: 'var(--border-strong)', color: 'var(--text-muted)' }}>
            Esc
          </kbd>
        </div>

        <div className="max-h-80 overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <div className="px-3 py-6 text-center text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
              No matching commands
            </div>
          ) : (
            filtered.map((cmd, idx) => {
              const isActive = idx === clampedIndex
              return (
                <button
                  key={cmd.id}
                  ref={(el) => {
                    itemRefs.current[idx] = el
                  }}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => {
                    cmd.run()
                    setCommandPaletteOpen(false)
                  }}
                  className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-[13px] transition"
                  style={{
                    background: isActive ? 'var(--bg-selected)' : 'transparent',
                    color: isActive ? 'var(--text-primary)' : 'var(--text-secondary)'
                  }}
                >
                  <span className="flex items-center gap-2.5">
                    <span style={{ color: isActive ? 'var(--accent)' : 'var(--text-secondary)' }}>{cmd.icon}</span>
                    <span className={isActive ? 'font-medium' : undefined}>{cmd.label}</span>
                  </span>
                  {cmd.hint && (
                    <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {cmd.hint}
                    </span>
                  )}
                </button>
              )
            })
          )}
        </div>

        <div
          className="flex items-center justify-between border-t px-4 py-1.5 text-[11px]"
          style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
        >
          <span>↑↓ Navigate · ↵ Run</span>
          <span>Esc Close</span>
        </div>
          </>
        )}
      </div>
    </div>
  )
}
