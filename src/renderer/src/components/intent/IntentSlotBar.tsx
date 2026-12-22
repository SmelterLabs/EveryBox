import { regionLocale } from '../../../../shared/region'
import React, { useMemo, useState } from 'react'
import { Search, Sparkles, X } from 'lucide-react'
import {
  buildIntentSlotCatalog,
  formatIntentOutcomeLabel,
  matchIntentThreads,
  type IntentActionOption,
  type IntentBarMode,
  type IntentFilterOption,
  type IntentFolderOption,
  type IntentPillColor,
  type IntentSlotKind,
  type IntentTargetOption
} from '../../../../shared/intent-slots'
import type { Folder, ThreadSummary } from '../../../../shared/types'

export interface IntentSlotSelection {
  target: IntentTargetOption
  filter: IntentFilterOption | null
  action: IntentActionOption
  folder: IntentFolderOption | null
  matchedThreads: ThreadSummary[]
}

interface IntentSlotBarProps {
  mode: IntentBarMode
  threads: ThreadSummary[]
  folders: Folder[]
  busy?: boolean
  compact?: boolean
  onExecute: (selection: IntentSlotSelection) => void | Promise<void>
}

interface HoverPreviewState {
  slot: IntentSlotKind
  target?: IntentTargetOption
  filter?: IntentFilterOption
  action?: IntentActionOption
  folder?: IntentFolderOption
}

const PILL_STYLES: Record<IntentPillColor, { bg: string; border: string; text: string }> = {
  blue: {
    bg: 'rgba(59, 130, 246, 0.16)',
    border: 'rgba(96, 165, 250, 0.45)',
    text: 'var(--accent-text)'
  },
  green: {
    bg: 'rgba(45, 212, 191, 0.15)',
    border: 'rgba(45, 212, 191, 0.45)',
    text: 'var(--success)'
  },
  purple: {
    bg: 'rgba(168, 85, 247, 0.16)',
    border: 'rgba(192, 132, 252, 0.45)',
    text: '#c084fc'
  },
  amber: {
    bg: 'rgba(245, 158, 11, 0.15)',
    border: 'rgba(251, 191, 36, 0.45)',
    text: '#f59e0b'
  }
}

function formatPreviewDate(ms: number): string {
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  const now = new Date()
  if (d.getFullYear() === now.getFullYear()) {
    return d.toLocaleDateString(regionLocale(), { month: 'short', day: 'numeric' })
  }
  return d.toLocaleDateString(regionLocale(), { month: 'short', day: 'numeric', year: 'numeric' })
}

export const IntentSlotBar: React.FC<IntentSlotBarProps> = ({
  mode,
  threads,
  folders,
  busy = false,
  compact = false,
  onExecute
}) => {
  const [activeSlot, setActiveSlot] = useState<IntentSlotKind>('target')
  const [filterText, setFilterText] = useState('')
  const [target, setTarget] = useState<IntentTargetOption | null>(null)
  const [filter, setFilter] = useState<IntentFilterOption | null>(null)
  const [action, setAction] = useState<IntentActionOption | null>(null)
  const [folder, setFolder] = useState<IntentFolderOption | null>(null)
  const [hover, setHover] = useState<HoverPreviewState | null>(null)

  const catalog = useMemo(
    () =>
      buildIntentSlotCatalog({
        threads,
        folders,
        mode,
        allowMoveToFolder: true
      }),
    [threads, folders, mode]
  )

  const inboxThreads = useMemo(() => threads.filter((t) => t.folderRole === 'inbox'), [threads])

  // Committed matches (used for execution & count badge)
  const committedMatches = useMemo(
    () => matchIntentThreads(inboxThreads, target, filter),
    [inboxThreads, target, filter]
  )

  // Effective preview state (includes hovered pill WITHOUT re-rendering the pill buttons!)
  const effTarget = hover?.slot === 'target' ? (hover.target ?? null) : target
  const effFilter =
    hover?.slot === 'filter'
      ? hover.filter?.kind === 'none'
        ? null
        : (hover.filter ?? null)
      : filter
  const effAction = hover?.slot === 'action' ? (hover.action ?? null) : action
  const effFolder = hover?.slot === 'folder' ? (hover.folder ?? null) : folder

  const previewMatches = useMemo(
    () => matchIntentThreads(inboxThreads, effTarget, effFilter),
    [inboxThreads, effTarget, effFilter]
  )
  const previewMatchIds = useMemo(() => new Set(previewMatches.map((t) => t.id)), [previewMatches])

  const showFolderSlot = Boolean(action?.needsFolder)
  const isReady = Boolean(
    target && action && (!showFolderSlot || folder) && (mode === 'rule' || committedMatches.length > 0)
  )

  const handleReset = () => {
    setActiveSlot('target')
    setFilterText('')
    setTarget(null)
    setFilter(null)
    setAction(null)
    setFolder(null)
    setHover(null)
  }

  const pickTarget = (opt: IntentTargetOption) => {
    setTarget(opt)
    setHover(null)
    setFilterText('')
    setActiveSlot(action ? (action.needsFolder && !folder ? 'folder' : 'action') : 'action')
  }

  const pickFilter = (opt: IntentFilterOption) => {
    setFilter(opt.kind === 'none' ? null : opt)
    setHover(null)
    setFilterText('')
    setActiveSlot(action ? (action.needsFolder && !folder ? 'folder' : 'action') : 'action')
  }

  const pickAction = (opt: IntentActionOption) => {
    setAction(opt)
    if (!opt.needsFolder) setFolder(null)
    setHover(null)
    setFilterText('')
    if (opt.needsFolder) setActiveSlot('folder')
  }

  const pickFolder = (opt: IntentFolderOption) => {
    setFolder(opt)
    setHover(null)
    setFilterText('')
  }

  const handleRun = async () => {
    if (!isReady || !target || !action || busy) return
    await onExecute({
      target,
      filter,
      action,
      folder,
      matchedThreads: committedMatches
    })
    handleReset()
  }

  const q = filterText.trim().toLowerCase()

  const trayTitle =
    activeSlot === 'target'
      ? 'Step 1 · Pick who or what to match (hover to preview live)'
      : activeSlot === 'filter'
        ? 'Optional · Narrow down matches'
        : activeSlot === 'action'
          ? 'Step 2 · Pick what EveryBox should do (hover to preview outcome)'
          : 'Step 3 · Pick destination folder'

  const filteredTargets = useMemo(
    () =>
      catalog.targets.filter(
        (t) =>
          !q ||
          t.label.toLowerCase().includes(q) ||
          (t.sublabel && t.sublabel.toLowerCase().includes(q)) ||
          t.value.toLowerCase().includes(q)
      ),
    [catalog.targets, q]
  )

  const filteredFilters = useMemo(
    () => catalog.filters.filter((f) => !q || f.label.toLowerCase().includes(q)),
    [catalog.filters, q]
  )

  const filteredActions = useMemo(
    () => catalog.actions.filter((a) => !q || a.label.toLowerCase().includes(q)),
    [catalog.actions, q]
  )

  const filteredFolders = useMemo(
    () => catalog.folders.filter((f) => !q || f.label.toLowerCase().includes(q)),
    [catalog.folders, q]
  )

  const visiblePreviewRows = useMemo(() => {
    const limit = compact ? 5 : 6
    if (!effTarget && !effFilter) return inboxThreads.slice(0, limit)
    const matchedFirst = [
      ...previewMatches,
      ...inboxThreads.filter((t) => !previewMatchIds.has(t.id))
    ]
    return matchedFirst.slice(0, limit)
  }, [inboxThreads, previewMatches, previewMatchIds, effTarget, effFilter, compact])

  const hasSelection = Boolean(effTarget || effFilter)
  const outcomeLabel = formatIntentOutcomeLabel(effAction, effFolder)

  const renderSlotButton = (
    slot: IntentSlotKind,
    label: string | null,
    placeholder: string,
    color: IntentPillColor | null,
    onClear: () => void
  ) => {
    const isActive = activeSlot === slot
    const palette = color ? PILL_STYLES[color] : null
    return (
      <button
        type="button"
        onClick={() => {
          setActiveSlot(slot)
          setHover(null)
          setFilterText('')
        }}
        className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12.5px] font-semibold transition"
        style={{
          border: label
            ? `1.5px solid ${palette?.border}`
            : `1.5px dashed ${isActive ? 'var(--accent)' : 'var(--border-strong)'}`,
          background: label
            ? palette?.bg
            : isActive
              ? 'var(--accent-soft)'
              : 'var(--bg-elevated)',
          color: label
            ? palette?.text
            : isActive
              ? 'var(--accent-text)'
              : 'var(--text-secondary)',
          boxShadow: isActive ? '0 0 0 2px var(--accent-soft)' : undefined
        }}
      >
        <span>{label || placeholder}</span>
        {label && (
          <span
            role="button"
            tabIndex={-1}
            aria-label={`Clear ${slot}`}
            onClick={(e) => {
              e.stopPropagation()
              onClear()
            }}
            className="ml-0.5 rounded-full p-0.5 opacity-70 hover:opacity-100"
          >
            <X size={11} />
          </span>
        )}
      </button>
    )
  }

  return (
    <div
      className="rounded-xl border p-3.5"
      style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
    >
      {/* Top Floating Pill Tray */}
      <div
        className="mb-2.5 rounded-xl border p-2.5"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold" style={{ color: 'var(--text-secondary)' }}>
            <Sparkles size={12} style={{ color: 'var(--accent)' }} />
            {trayTitle}
          </span>
          <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            Click a pill or press ↵
          </span>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {activeSlot === 'target' &&
            (filteredTargets.length === 0 ? (
              <span className="py-1 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                No matching Inbox senders or categories
              </span>
            ) : (
              filteredTargets.map((opt) => {
                const pal = PILL_STYLES[opt.color]
                const count = matchIntentThreads(inboxThreads, opt, filter).length
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onMouseEnter={() => setHover({ slot: 'target', target: opt })}
                    onMouseLeave={() => setHover((prev) => (prev?.target?.id === opt.id ? null : prev))}
                    onClick={() => pickTarget(opt)}
                    className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-semibold transition hover:-translate-y-0.5"
                    style={{ background: pal.bg, borderColor: pal.border, color: pal.text }}
                    title={opt.sublabel || opt.label}
                  >
                    <span>{opt.label}</span>
                    <span
                      className="rounded-full px-1.5 py-0.2 text-[10px] font-bold tabular-nums"
                      style={{ background: 'rgba(0,0,0,0.16)' }}
                    >
                      {count}
                    </span>
                  </button>
                )
              })
            ))}

          {activeSlot === 'filter' &&
            filteredFilters.map((opt) => {
              const pal = PILL_STYLES[opt.color]
              const count =
                target && opt.kind !== 'none'
                  ? matchIntentThreads(inboxThreads, target, opt).length
                  : null
              return (
                <button
                  key={opt.id}
                  type="button"
                  onMouseEnter={() => setHover({ slot: 'filter', filter: opt })}
                  onMouseLeave={() => setHover((prev) => (prev?.filter?.id === opt.id ? null : prev))}
                  onClick={() => pickFilter(opt)}
                  className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-semibold transition hover:-translate-y-0.5"
                  style={{ background: pal.bg, borderColor: pal.border, color: pal.text }}
                >
                  <span>{opt.label}</span>
                  {count !== null && (
                    <span
                      className="rounded-full px-1.5 py-0.2 text-[10px] font-bold tabular-nums"
                      style={{ background: 'rgba(0,0,0,0.16)' }}
                    >
                      {count}
                    </span>
                  )}
                </button>
              )
            })}

          {activeSlot === 'action' &&
            filteredActions.map((opt) => {
              const pal = PILL_STYLES[opt.color]
              return (
                <button
                  key={opt.id}
                  type="button"
                  onMouseEnter={() => setHover({ slot: 'action', action: opt })}
                  onMouseLeave={() => setHover((prev) => (prev?.action?.id === opt.id ? null : prev))}
                  onClick={() => pickAction(opt)}
                  className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-semibold transition hover:-translate-y-0.5"
                  style={{ background: pal.bg, borderColor: pal.border, color: pal.text }}
                >
                  <span>{opt.label}</span>
                </button>
              )
            })}

          {activeSlot === 'folder' &&
            (filteredFolders.length === 0 ? (
              <span className="py-1 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                No custom folders found
              </span>
            ) : (
              filteredFolders.map((opt) => {
                const pal = PILL_STYLES[opt.color]
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onMouseEnter={() => setHover({ slot: 'folder', folder: opt })}
                    onMouseLeave={() => setHover((prev) => (prev?.folder?.id === opt.id ? null : prev))}
                    onClick={() => pickFolder(opt)}
                    className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-semibold transition hover:-translate-y-0.5"
                    style={{ background: pal.bg, borderColor: pal.border, color: pal.text }}
                  >
                    <span>{opt.label}</span>
                  </button>
                )
              })
            ))}
        </div>
      </div>

      {/* Generic Live Search Box directly above the Take Action / Rule sentence */}
      <div
        className="mb-2.5 flex items-center gap-2 rounded-xl border px-3 py-2 transition focus-within:border-[var(--accent)]"
        style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
      >
        <Search size={14} className="shrink-0" style={{ color: 'var(--text-muted)' }} />
        <input
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              if (activeSlot === 'target' && filteredTargets[0]) pickTarget(filteredTargets[0])
              else if (activeSlot === 'filter' && filteredFilters[0]) pickFilter(filteredFilters[0])
              else if (activeSlot === 'action' && filteredActions[0]) pickAction(filteredActions[0])
              else if (activeSlot === 'folder' && filteredFolders[0]) pickFolder(filteredFolders[0])
              else if (isReady) void handleRun()
            } else if (e.key === 'Escape' && filterText) {
              e.stopPropagation()
              setFilterText('')
            }
          }}
          placeholder={
            activeSlot === 'target'
              ? 'Type a sender, domain, or category — pills above update live…'
              : activeSlot === 'filter'
                ? 'Type a filter (unread, attachment)…'
                : activeSlot === 'action'
                  ? 'Type an action (archive, move, mark read, star)…'
                  : 'Type a folder name…'
          }
          className="flex-1 bg-transparent text-[13px] outline-none placeholder:text-[var(--text-muted)]"
          style={{ color: 'var(--text-primary)' }}
        />
        {filterText && (
          <button
            type="button"
            onClick={() => setFilterText('')}
            className="rounded-md p-0.5 transition hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
            aria-label="Clear search"
          >
            <X size={13} />
          </button>
        )}
      </div>

      {/* Middle Magnetic Sentence Bar */}
      <div
        className="flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2.5 text-[13px] font-medium"
        style={{ background: 'var(--bg-list)', borderColor: 'var(--border-strong)' }}
      >
        <span style={{ color: 'var(--text-secondary)' }}>
          {mode === 'rule' ? 'Whenever email matches' : 'Take action on'}
        </span>

        {renderSlotButton('target', target?.label ?? null, '+ sender / domain', target?.color ?? null, () => {
          setTarget(null)
          setActiveSlot('target')
        })}

        {renderSlotButton('filter', filter?.label ?? null, '+ filter (optional)', filter?.color ?? null, () => {
          setFilter(null)
          setActiveSlot('filter')
        })}

        <span style={{ color: 'var(--text-muted)' }}>→</span>

        {renderSlotButton('action', action?.label ?? null, '+ action', action?.color ?? null, () => {
          setAction(null)
          setFolder(null)
          setActiveSlot('action')
        })}

        {showFolderSlot &&
          renderSlotButton('folder', folder?.label ?? null, '+ folder', folder?.color ?? null, () => {
            setFolder(null)
            setActiveSlot('folder')
          })}

        <div className="ml-auto flex items-center gap-1.5">
          {(target || filter || action || folder) && (
            <button
              type="button"
              onClick={handleReset}
              className="rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
            >
              Reset
            </button>
          )}
          <button
            type="button"
            disabled={!isReady || busy}
            onClick={() => void handleRun()}
            className="rounded-lg px-3 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
            style={{ background: 'var(--accent-btn)' }}
          >
            {busy
              ? 'Working…'
              : mode === 'rule'
                ? `Save Rule (${committedMatches.length})`
                : `${action?.label || 'Run'} (${committedMatches.length})`}
          </button>
        </div>
      </div>

      {/* Bottom Live Auto-Resolving Inbox Preview */}
      <div className="mt-3">
        <div className="mb-1.5 flex items-center justify-between text-[11.5px]">
          <span style={{ color: 'var(--text-muted)' }}>
            Live Inbox Preview (local SQLite · zero AI calls)
          </span>
          <span className="font-semibold" style={{ color: hasSelection ? 'var(--success)' : 'var(--text-muted)' }}>
            {!hasSelection
              ? `${inboxThreads.length} Inbox thread${inboxThreads.length === 1 ? '' : 's'}`
              : effAction
                ? `${hover ? 'Preview: ' : ''}${previewMatches.length} thread${previewMatches.length === 1 ? '' : 's'} → ${outcomeLabel}`
                : `${hover ? 'Preview: ' : ''}${previewMatches.length} of ${inboxThreads.length} match`}
          </span>
        </div>

        {visiblePreviewRows.length === 0 ? (
          <div
            className="rounded-lg border px-3 py-3 text-center text-[12px]"
            style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
          >
            No Inbox threads loaded yet.
          </div>
        ) : (
          <div className="space-y-1">
            {visiblePreviewRows.map((t) => {
              const isMatch = previewMatchIds.has(t.id)
              const willAct = isMatch && Boolean(effAction)
              const dimmed = hasSelection && !isMatch
              return (
                <div
                  key={t.id}
                  className="flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[12px] transition"
                  style={{
                    background: willAct
                      ? PILL_STYLES.green.bg
                      : isMatch
                        ? PILL_STYLES.blue.bg
                        : 'var(--bg-elevated)',
                    borderColor: willAct
                      ? PILL_STYLES.green.border
                      : isMatch
                        ? PILL_STYLES.blue.border
                        : 'var(--border-subtle)',
                    opacity: dimmed ? 0.35 : 1
                  }}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{
                        background: t.isRead ? 'transparent' : 'var(--accent)',
                        border: t.isRead ? '1px solid var(--border-strong)' : undefined
                      }}
                    />
                    <span className="shrink-0 font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {t.latestFrom.name || t.latestFrom.email}
                    </span>
                    <span className="truncate" style={{ color: 'var(--text-secondary)' }}>
                      {t.subject || '(No subject)'}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                      {formatPreviewDate(t.lastMessageAt)}
                    </span>
                    <span
                      className="rounded-full px-2 py-0.5 text-[10.5px] font-semibold"
                      style={{
                        background: willAct ? 'var(--success)' : 'var(--bg-main)',
                        color: willAct ? '#06211e' : 'var(--text-muted)'
                      }}
                    >
                      {willAct ? outcomeLabel : 'Inbox'}
                    </span>
                  </div>
                </div>
              )
            })}
            {previewMatches.length > visiblePreviewRows.length && (
              <div className="pt-0.5 text-right text-[11px]" style={{ color: 'var(--text-muted)' }}>
                +{previewMatches.length - visiblePreviewRows.length} more matching thread
                {previewMatches.length - visiblePreviewRows.length === 1 ? '' : 's'}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
