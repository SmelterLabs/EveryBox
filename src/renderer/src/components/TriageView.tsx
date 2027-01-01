import { regionLocale } from '../../../shared/region'
import React, { useEffect, useRef, useState } from 'react'
import { AlertTriangle, CalendarPlus, Check, CheckCircle2, RefreshCw, Sparkles } from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import { EmailHtmlBody } from './EmailHtmlBody'
import { arrangeConversation, shouldExpandQuotedByDefault } from '../utils/messageFolder'
import { plainTextToSafeHtml } from '../utils/sanitizeHtml'
import { deleteActionFor } from '../utils/gmailDelete'
import { AIDraftCard, buildAIDraftSendPayload, draftedFor } from './AIDraftCard'
import { AISetupCard, isAIUnconfigured } from './AISetupCard'
import { TriageSkeleton } from './Skeletons'
import { buildReplyComposerState } from '../utils/replyHelper'
import { formatSnoozeLabel, getTomorrowMorningTime } from '../utils/snoozeTime'
import {
  formatComboForDisplay,
  getEffectiveShortcut,
  hasBlockingOverlay,
  isEditableKeyboardTarget,
  matchesShortcutAction
} from '../utils/shortcuts'
import type { EmailAddress, ThreadAIBundle, ThreadDetail, ThreadPreDraft } from '../../../shared/types'

const BUNDLE_LABELS: Record<ThreadAIBundle, string> = {
  action: 'Action',
  waiting: 'Waiting',
  fyi: 'FYI',
  finance: 'Finance',
  shipping: 'Shipping',
  newsletter: 'Newsletter',
  promo: 'Promo',
  cold_outreach: 'Outreach',
  security: 'Security'
}

function formatImplicitEventTime(startIso: string, endIso?: string): string {
  const start = new Date(startIso)
  if (Number.isNaN(start.getTime())) return startIso
  const datePart = start.toLocaleString(regionLocale(), {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
  if (endIso) {
    const end = new Date(endIso)
    if (!Number.isNaN(end.getTime())) {
      const sameDay = start.toDateString() === end.toDateString()
      const endPart = sameDay
        ? end.toLocaleTimeString(regionLocale(), { hour: 'numeric', minute: '2-digit' })
        : end.toLocaleString(regionLocale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
      return `${datePart} – ${endPart}`
    }
  }
  return datePart
}

// The sender chooses the name, so the address is always shown with it
const SenderLabel: React.FC<{ from: EmailAddress; nameClass?: string }> = ({ from, nameClass }) => (
  <span className="min-w-0 break-words">
    <bdi className={nameClass}>{from.name || from.email}</bdi>
    {from.name && from.name !== from.email && (
      <span style={{ color: 'var(--text-muted)' }}>
        {' '}
        &lt;<bdi>{from.email}</bdi>&gt;
      </span>
    )}
  </span>
)

export const TriageView: React.FC = () => {
  const {
    settings,
    settingsOpen,
    accounts,
    composer,
    confirmDialog,
    commandPaletteOpen,
    shortcutHelpOpen,
    moveToPopover,
    threads,
    counts,
    isSyncing,
    preDrafts,
    threadAiMeta,
    voiceProfiles,
    archiveThreads,
    trashThreads,
    deleteThreadsPermanently,
    snoozeThreads,
    toggleStarThread,
    toggleReadThread,
    openComposer,
    queueSendWithUndo,
    setActiveView,
    reclassifyThread,
    dismissPreDraft,
    createCalendarEventFromImplicit,
    saveSettings,
    showToast,
    refreshAll
  } = useAppStore()

  const [index, setIndex] = useState(0)
  const [detail, setDetail] = useState<ThreadDetail | null>(null)
  const [totalInitial] = useState(() => Math.max(1, threads.length))
  const [draftingThreadId, setDraftingThreadId] = useState<string | null>(null)
  const [localPreDraft, setLocalPreDraft] = useState<ThreadPreDraft | null>(null)
  const [editablePreDraftBody, setEditablePreDraftBody] = useState('')
  const [selectedVoiceId, setSelectedVoiceId] = useState<string | undefined>(undefined)
  const [reclassifying, setReclassifying] = useState(false)
  const [addingImplicitEvent, setAddingImplicitEvent] = useState(false)
  const [addedImplicitThreadIds, setAddedImplicitThreadIds] = useState<Record<string, boolean>>({})
  const [showAiSetupCard, setShowAiSetupCard] = useState(false)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)

  const aiUnconfigured = isAIUnconfigured(settings?.ai)

  const clampedIndex = threads.length > 0 ? Math.min(index, threads.length - 1) : 0

  useEffect(() => {
    setIndex((cur) => {
      const next = Math.min(cur, Math.max(0, threads.length - 1))
      return next === cur ? cur : next
    })
  }, [threads.length])

  const currentSummary = threads[clampedIndex]
  const aiMeta = currentSummary ? threadAiMeta[currentSummary.id] : undefined
  const loadingDraft = Boolean(detail) && draftingThreadId === detail?.id

  const activePreDraft =
    localPreDraft && localPreDraft.threadId === detail?.id && localPreDraft.status !== 'dismissed'
      ? localPreDraft
      : preDrafts.find((p) => p.threadId === detail?.id && p.status !== 'dismissed') || null
  const draftMessage = detail ? draftedFor(detail, loadingDraft ? null : activePreDraft) : undefined

  useEffect(() => {
    setEditablePreDraftBody(activePreDraft?.body || '')
  }, [activePreDraft?.threadId, activePreDraft?.body])

  useEffect(() => {
    setLocalPreDraft(null)
    setReclassifying(false)
    setAddingImplicitEvent(false)
    setShowAiSetupCard(false)
    if (!currentSummary) {
      setDetail(null)
      return
    }
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0
    }
    let cancelled = false
    void window.glassmail.getThread(currentSummary.id).then((res) => {
      if (!cancelled) setDetail(res)
    })
    return () => {
      cancelled = true
    }
  }, [currentSummary?.id])

  const generateAIDraft = async (voiceProfileId?: string) => {
    if (!detail) return
    if (aiUnconfigured) {
      setShowAiSetupCard(true)
      return
    }
    const threadId = detail.id
    setDraftingThreadId(threadId)
    try {
      const res = await window.glassmail.generatePreDraft({
        threadId,
        accountId: detail.accountId,
        voiceProfileId: voiceProfileId ?? selectedVoiceId
      })
      if (res.ok && res.preDraft) {
        setLocalPreDraft(res.preDraft)
        await refreshAll()
      } else {
        showToast(res.error || 'Could not generate AI draft', undefined, 4000)
      }
    } finally {
      setDraftingThreadId((cur) => (cur === threadId ? null : cur))
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        hasBlockingOverlay({
          composerOpen: composer.open,
          composerMinimized: composer.minimized,
          confirmDialog,
          commandPaletteOpen,
          shortcutHelpOpen,
          settingsOpen,
          moveToPopoverOpen: moveToPopover?.open
        })
      ) {
        return
      }
      if (isEditableKeyboardTarget(e.target)) {
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setActiveView('mail')
        return
      }
      if (!currentSummary) return

      const overrides = settings?.shortcuts
      const match = (id: Parameters<typeof matchesShortcutAction>[1]) =>
        matchesShortcutAction(e, id, overrides)

      if (match('permanentDelete')) {
        e.preventDefault()
        void deleteThreadsPermanently([currentSummary.id])
      } else if (match('delete')) {
        e.preventDefault()
        void trashThreads([currentSummary.id])
      } else if (match('archive')) {
        e.preventDefault()
        void archiveThreads([currentSummary.id])
      } else if (match('snooze')) {
        e.preventDefault()
        const until = getTomorrowMorningTime()
        void snoozeThreads([currentSummary.id], until, formatSnoozeLabel(until))
      } else if (match('star')) {
        e.preventDefault()
        void toggleStarThread(currentSummary.id, currentSummary.isStarred)
      } else if (match('toggleRead')) {
        e.preventDefault()
        void toggleReadThread(currentSummary.id, currentSummary.isRead)
      } else if (matchesShortcutAction(e, 'nextThread', overrides, { includeAliases: false })) {
        e.preventDefault()
        setIndex((i) => Math.min(Math.max(0, threads.length - 1), i + 1))
      } else if (matchesShortcutAction(e, 'prevThread', overrides, { includeAliases: false })) {
        e.preventDefault()
        setIndex((i) => Math.max(0, i - 1))
      } else if (match('reply') || match('replyAll') || match('forward')) {
        e.preventDefault()
        const mode: 'reply' | 'replyAll' | 'forward' = match('replyAll')
          ? 'replyAll'
          : match('forward')
            ? 'forward'
            : 'reply'
        if (detail) {
          openComposer(
            buildReplyComposerState(detail, mode, undefined, {
              outlookPrefixes: settings?.uiTheme === 'outlook-classic'
            })
          )
        } else {
          openComposer({
            mode,
            accountId: currentSummary.accountId,
            to: mode === 'forward' ? '' : currentSummary.latestFrom.email,
            subject:
              mode === 'forward'
                ? /^fwd?:/i.test(currentSummary.subject)
                  ? currentSummary.subject
                  : `Fwd: ${currentSummary.subject}`
                : /^re:/i.test(currentSummary.subject)
                  ? currentSummary.subject
                  : `Re: ${currentSummary.subject}`,
            replyToThreadId: currentSummary.id
          })
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    currentSummary,
    detail,
    threads.length,
    composer.open,
    composer.minimized,
    confirmDialog,
    commandPaletteOpen,
    shortcutHelpOpen,
    settingsOpen,
    moveToPopover?.open,
    settings?.shortcuts,
    settings?.uiTheme,
    archiveThreads,
    trashThreads,
    deleteThreadsPermanently,
    snoozeThreads,
    toggleStarThread,
    toggleReadThread,
    openComposer,
    setActiveView
  ])

  const left = Math.max(0, threads.length - clampedIndex)
  const progressPct = Math.min(100, Math.round(((totalInitial - left) / totalInitial) * 100))
  const isLoadingThreads =
    threads.length === 0 && (settings === null || isSyncing || (counts.inbox || 0) > 0)
  const isLoadingDetail = Boolean(currentSummary && (!detail || detail.id !== currentSummary.id))
  const archiveKey = formatComboForDisplay(getEffectiveShortcut('archive', settings?.shortcuts))
  const deleteKey = formatComboForDisplay(getEffectiveShortcut('delete', settings?.shortcuts))
  const snoozeKey = formatComboForDisplay(getEffectiveShortcut('snooze', settings?.shortcuts))
  const replyKey = formatComboForDisplay(getEffectiveShortcut('reply', settings?.shortcuts))
  const nextKey = formatComboForDisplay(getEffectiveShortcut('nextThread', settings?.shortcuts))

  return (
    <div
      data-triage-view="true"
      className="relative flex h-full flex-1 flex-col overflow-hidden"
      style={{ background: 'var(--bg-main)' }}
    >
      {/* Top Triage Header */}
      <div
        className="flex items-center justify-between border-b px-6 py-3"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div>
          <div className="text-[13.5px] font-semibold">Triage</div>
          <div className="text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
            {left} left
          </div>
        </div>
        <button
          onClick={() => setActiveView('mail')}
          className="rounded-lg px-3 py-1 text-[12px] font-medium hover:bg-[var(--bg-hover)]"
          style={{ color: 'var(--text-secondary)' }}
        >
          Exit triage
        </button>
      </div>

      {/* Focused Single Conversation */}
      <div ref={scrollContainerRef} className="flex-1 overflow-y-auto px-8 pb-24 pt-8">
        {isLoadingThreads ? (
          <TriageSkeleton />
        ) : !currentSummary ? (
          <div className="mx-auto mt-20 max-w-md text-center">
            <CheckCircle2 size={42} className="mx-auto" style={{ color: 'var(--success)' }} />
            <h2 className="mt-4 text-[20px] font-semibold">Inbox zero!</h2>
            <p className="mt-1 text-[13.5px]" style={{ color: 'var(--text-secondary)' }}>
              You triaged every conversation in view.
            </p>
            <button
              onClick={() => setActiveView('mail')}
              className="mt-5 rounded-xl px-5 py-2 text-[13.5px] font-semibold text-white transition hover:opacity-90"
              style={{ background: 'var(--accent-btn)' }}
            >
              Back to Inbox
            </button>
          </div>
        ) : isLoadingDetail || !detail ? (
          <TriageSkeleton />
        ) : (
          <div className="mx-auto max-w-[740px]">
            <h1 className="text-[20px] font-semibold leading-snug tracking-tight">{detail.subject}</h1>
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
              <SenderLabel from={detail.latestFrom} />
              <span>·</span>
              <span className="tabular-nums">
                {detail.messageCount} message{detail.messageCount === 1 ? '' : 's'}
              </span>
              <span className="inline-flex items-center gap-1" style={{ color: 'var(--accent-text)' }}>
                <Sparkles size={12} /> {detail.accountEmail}
              </span>
              {!aiUnconfigured && !(loadingDraft || activePreDraft) && (
                <button
                  type="button"
                  onClick={() => void generateAIDraft()}
                  className="ml-auto inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition hover:opacity-85"
                  style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                >
                  <Sparkles size={12} /> Draft reply
                </button>
              )}
            </div>

            {detail.scamWarning && (
              <div
                className="mt-3.5 flex items-start gap-2.5 rounded-xl border p-3 text-[12px]"
                style={{
                  background: 'var(--danger-soft, color-mix(in srgb, var(--danger) 12%, transparent))',
                  borderColor: 'var(--danger-border, var(--danger))',
                  color: 'var(--text-primary)'
                }}
              >
                <AlertTriangle size={16} className="mt-0.5 shrink-0" style={{ color: 'var(--danger)' }} />
                <span>{detail.scamWarning}</span>
              </div>
            )}

            {/* Persisted AI Triage Signals (Urgency, Bundle & Reason) */}
            {aiMeta && (
              <div
                className="mt-3.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5"
                style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  {aiMeta.urgency >= 2 && (
                    <span
                      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold"
                      style={{
                        background:
                          aiMeta.urgency >= 3
                            ? 'var(--danger-soft, color-mix(in srgb, var(--danger) 14%, transparent))'
                            : 'var(--warning-soft, color-mix(in srgb, var(--warning, #f5b841) 16%, transparent))',
                        color:
                          aiMeta.urgency >= 3
                            ? 'var(--danger)'
                            : 'var(--warning-text, var(--warning, #e5a424))'
                      }}
                    >
                      <span
                        className="h-1.5 w-1.5 rounded-full"
                        style={{
                          background: aiMeta.urgency >= 3 ? 'var(--danger)' : 'var(--warning, #e5a424)'
                        }}
                      />
                      {aiMeta.urgency >= 3 ? 'Urgent' : 'Priority'}
                    </span>
                  )}
                  <span
                    className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                    style={{ background: 'var(--bg-main)', color: 'var(--text-secondary)' }}
                  >
                    {BUNDLE_LABELS[aiMeta.bundle] || aiMeta.bundle}
                  </span>
                  {aiMeta.needsReply && (
                    <span
                      className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                      style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                    >
                      Needs reply
                    </span>
                  )}
                  {aiMeta.aiReason && (
                    <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                      {aiMeta.aiReason}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  disabled={reclassifying}
                  onClick={async () => {
                    setReclassifying(true)
                    try {
                      const updated = await reclassifyThread(detail.id)
                      if (updated) {
                        showToast(`Re-classified as "${updated.bundle}"`, undefined, 2500)
                      }
                    } finally {
                      setReclassifying(false)
                    }
                  }}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  style={{ color: 'var(--text-muted)' }}
                  title="Re-classify thread with Fast Sorter"
                >
                  <RefreshCw size={11} className={reclassifying ? 'animate-spin' : ''} />
                  <span>Re-classify</span>
                </button>
              </div>
            )}

            {/* Cached 1-Line Summary Gist or AI Setup Card */}
            {(showAiSetupCard || aiMeta?.summary?.unconfigured) && aiUnconfigured && (
              <div className="mt-3">
                <AISetupCard
                  compact
                  onConfigured={() => {
                    setShowAiSetupCard(false)
                  }}
                />
              </div>
            )}
            {aiMeta?.summary?.gist && !aiMeta.summary.unconfigured && (
              <div
                className="mt-3 flex items-start gap-2 rounded-xl border px-3.5 py-2.5 text-[12px]"
                style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
              >
                <Sparkles size={13} className="mt-0.5 shrink-0" style={{ color: 'var(--accent-text)' }} />
                <span className="leading-relaxed" style={{ color: 'var(--text-primary)' }}>
                  {aiMeta.summary.gist}
                </span>
              </div>
            )}

            {/* 1-Click Implicit Calendar Event Banner */}
            {aiMeta?.implicitEvent && (
              <div
                className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border p-3.5"
                style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
                    style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                  >
                    <CalendarPlus size={17} />
                  </div>
                  <div className="min-w-0">
                    <div
                      className="text-[11px] font-semibold uppercase tracking-wide"
                      style={{ color: 'var(--accent-text)' }}
                    >
                      Meeting detected
                    </div>
                    <div className="truncate text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {aiMeta.implicitEvent.title}
                    </div>
                    <div className="truncate text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                      {formatImplicitEventTime(aiMeta.implicitEvent.startIso, aiMeta.implicitEvent.endIso)}
                      {aiMeta.implicitEvent.location ? ` · ${aiMeta.implicitEvent.location}` : ''}
                    </div>
                  </div>
                </div>
                {addedImplicitThreadIds[detail.id] ? (
                  <span
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-semibold"
                    style={{
                      background: 'var(--success-soft, color-mix(in srgb, var(--success) 14%, transparent))',
                      color: 'var(--success)'
                    }}
                  >
                    <Check size={13} /> Added to Calendar
                  </span>
                ) : (
                  <button
                    type="button"
                    disabled={addingImplicitEvent}
                    onClick={async () => {
                      if (!aiMeta.implicitEvent) return
                      setAddingImplicitEvent(true)
                      try {
                        const res = await createCalendarEventFromImplicit(
                          detail.accountId,
                          aiMeta.implicitEvent,
                          detail.id
                        )
                        if (res.ok) {
                          setAddedImplicitThreadIds((prev) => ({ ...prev, [detail.id]: true }))
                        }
                      } finally {
                        setAddingImplicitEvent(false)
                      }
                    }}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                    style={{ background: 'var(--accent-btn)' }}
                  >
                    <CalendarPlus size={13} />
                    {addingImplicitEvent ? 'Adding…' : 'Add to Calendar'}
                  </button>
                )}
              </div>
            )}

            {/* Inline Ghost Draft (review / send / dismiss without leaving Triage) */}
            {(loadingDraft || activePreDraft) && (
              <AIDraftCard
                thread={detail}
                latestMsg={draftMessage}
                settings={settings}
                preDraft={activePreDraft}
                loading={loadingDraft}
                body={editablePreDraftBody}
                onBodyChange={setEditablePreDraftBody}
                voiceProfiles={voiceProfiles}
                selectedVoiceId={selectedVoiceId}
                onSelectVoice={(voiceId) => {
                  setSelectedVoiceId(voiceId)
                  void generateAIDraft(voiceId)
                }}
                onDismiss={async () => {
                  setLocalPreDraft(null)
                  await dismissPreDraft(detail.id)
                }}
                onSend={async () => {
                  if (!activePreDraft || !editablePreDraftBody.trim()) return
                  const account = accounts.find((a) => a.id === detail.accountId)
                  const { payload, composerFallback } = buildAIDraftSendPayload({
                    thread: detail,
                    latestMsg: draftMessage,
                    bodyText: editablePreDraftBody,
                    fallbackSubject: activePreDraft.subject,
                    account,
                    settings
                  })
                  if (!payload) {
                    openComposer(composerFallback)
                    return
                  }
                  setLocalPreDraft(null)
                  await window.glassmail.deletePreDraft(detail.id)
                  await refreshAll()
                  queueSendWithUndo(payload, composerFallback, settings?.undoSendSeconds ?? 5)
                }}
                onOpenInComposer={async () => {
                  if (!activePreDraft) return
                  openComposer(
                    buildAIDraftSendPayload({
                      thread: detail,
                      latestMsg: draftMessage,
                      bodyText: editablePreDraftBody,
                      fallbackSubject: activePreDraft.subject,
                      settings
                    }).composerFallback
                  )
                  setLocalPreDraft(null)
                  await window.glassmail.deletePreDraft(detail.id)
                  await refreshAll()
                }}
                onRegenerate={() => void generateAIDraft()}
                onToggleAlwaysAutoDraft={async () => {
                  if (!draftMessage?.from.email || !settings) return
                  const sender = draftMessage.from.email.toLowerCase()
                  const alwaysList = settings.autopilot?.preDraftAlwaysSenders || []
                  const isAlways = alwaysList.some((s) => s.toLowerCase() === sender)
                  const prevSettings = settings
                  const nextAlways = isAlways
                    ? alwaysList.filter((s) => s.toLowerCase() !== sender)
                    : Array.from(new Set([...alwaysList, sender]))
                  const nextExcluded = (settings.autopilot?.preDraftExcludedSenders || []).filter(
                    (s) => s.toLowerCase() !== sender
                  )
                  await saveSettings({
                    ...settings,
                    autopilot: {
                      ...settings.autopilot,
                      autoPreDraftPeople: Boolean(settings.autopilot?.autoPreDraftPeople),
                      preDraftDisabledAccountIds: settings.autopilot?.preDraftDisabledAccountIds || [],
                      preDraftAlwaysSenders: nextAlways,
                      preDraftExcludedSenders: isAlways
                        ? settings.autopilot?.preDraftExcludedSenders || []
                        : nextExcluded,
                      waitingDismissedThreadIds: settings.autopilot?.waitingDismissedThreadIds || [],
                      autoClean2FAHours: settings.autopilot?.autoClean2FAHours ?? null
                    }
                  })
                  await refreshAll()
                  showToast(
                    isAlways
                      ? `Removed ${sender} from Always auto-draft`
                      : `Will always auto-draft replies for ${sender}`,
                    async () => {
                      await saveSettings(prevSettings)
                      await refreshAll()
                    }
                  )
                }}
                onExcludeSender={async () => {
                  if (!draftMessage?.from.email || !settings) return
                  const sender = draftMessage.from.email.toLowerCase()
                  const alwaysList = settings.autopilot?.preDraftAlwaysSenders || []
                  const prevList = settings.autopilot?.preDraftExcludedSenders || []
                  const nextList = Array.from(new Set([...prevList, sender]))
                  const nextAlways = alwaysList.filter((s) => s.toLowerCase() !== sender)
                  const prevSettings = settings
                  await saveSettings({
                    ...settings,
                    autopilot: {
                      ...settings.autopilot,
                      autoPreDraftPeople: Boolean(settings.autopilot?.autoPreDraftPeople),
                      preDraftDisabledAccountIds: settings.autopilot?.preDraftDisabledAccountIds || [],
                      preDraftAlwaysSenders: nextAlways,
                      preDraftExcludedSenders: nextList,
                      waitingDismissedThreadIds: settings.autopilot?.waitingDismissedThreadIds || [],
                      autoClean2FAHours: settings.autopilot?.autoClean2FAHours ?? null
                    }
                  })
                  setLocalPreDraft(null)
                  await dismissPreDraft(detail.id)
                  const purged = await window.glassmail.deletePreDraftsBySender(sender)
                  await refreshAll()
                  const extra = purged.removed > 0 ? ` (cleared ${purged.removed + 1} drafts)` : ''
                  showToast(`Won't pre-draft replies for ${sender}${extra}`, async () => {
                    await saveSettings(prevSettings)
                    await refreshAll()
                  })
                }}
              />
            )}

            <div className="mt-6 space-y-6">
              {(() => {
                const conversation = arrangeConversation(detail.messages, false)
                return detail.messages.map((m, idx) => (
                <div key={m.id} className="border-t pt-5 first:border-t-0" style={{ borderColor: 'var(--border-subtle)' }}>
                  <div className="flex items-center justify-between text-[12px]">
                    <SenderLabel from={m.from} nameClass="font-semibold" />
                    <span className="ml-3 shrink-0 tabular-nums" style={{ color: 'var(--text-muted)' }}>{new Date(m.date).toLocaleString(regionLocale())}</span>
                  </div>
                  <EmailHtmlBody
                    html={m.bodyHtml || plainTextToSafeHtml(m.bodyText)}
                    message={m}
                    className="mt-3"
                    deferOffscreen={idx > 0}
                    scrollRootRef={scrollContainerRef}
                    hydrationScopeKey={detail.id}
                    expandQuotesByDefault={shouldExpandQuotedByDefault(conversation, m)}
                  />
                </div>
                ))
              })()}
            </div>
          </div>
        )}
      </div>

      {/* Bottom Glassmail Triage Pill Bar */}
      <div className="pointer-events-none absolute inset-x-0 bottom-6 flex justify-center">
        <div
          className="pointer-events-auto flex items-center gap-4 rounded-2xl border px-4 py-2.5 shadow-2xl"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
        >
          <div className="flex items-center gap-2.5">
            <div
              data-triage-progress-track="true"
              className="h-1.5 w-20 overflow-hidden rounded-full"
              style={{ background: 'var(--border-strong)' }}
            >
              <div className="h-full rounded-full transition-all" style={{ width: `${progressPct}%`, background: 'var(--accent)' }} />
            </div>
            <span className="text-[12px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
              {left} left
            </span>
          </div>

          <div className="h-4 w-px" style={{ background: 'var(--border-strong)' }} />

          <div className="flex items-center gap-3 text-[12px]">
            <button
              onClick={() => currentSummary && void archiveThreads([currentSummary.id])}
              className="flex items-center gap-1.5 hover:opacity-80"
            >
              <kbd className="rounded border px-1.5 py-0.5 text-[11px]" style={{ borderColor: 'var(--border-strong)' }}>
                {archiveKey}
              </kbd>
              Archive
            </button>
            <button
              onClick={() => currentSummary && void trashThreads([currentSummary.id])}
              className="flex items-center gap-1.5 hover:opacity-80"
            >
              <kbd className="rounded border px-1.5 py-0.5 text-[11px]" style={{ borderColor: 'var(--border-strong)' }}>
                {deleteKey}
              </kbd>
              {currentSummary && deleteActionFor([currentSummary], accounts) === 'trash' ? 'Move to Trash' : 'Delete'}
            </button>
            <button
              onClick={() => {
                if (!currentSummary) return
                const until = getTomorrowMorningTime()
                void snoozeThreads([currentSummary.id], until, formatSnoozeLabel(until))
              }}
              className="flex items-center gap-1.5 hover:opacity-80"
            >
              <kbd className="rounded border px-1.5 py-0.5 text-[11px]" style={{ borderColor: 'var(--border-strong)' }}>
                {snoozeKey}
              </kbd>
              Tomorrow
            </button>
            <button
              onClick={() => {
                if (detail) {
                  openComposer(buildReplyComposerState(detail, 'reply'))
                } else if (currentSummary) {
                  openComposer({
                    mode: 'reply',
                    accountId: currentSummary.accountId,
                    to: currentSummary.latestFrom.email,
                    subject: /^re:/i.test(currentSummary.subject)
                      ? currentSummary.subject
                      : `Re: ${currentSummary.subject}`,
                    replyToThreadId: currentSummary.id
                  })
                }
              }}
              className="flex items-center gap-1.5 hover:opacity-80"
            >
              <kbd className="rounded border px-1.5 py-0.5 text-[11px]" style={{ borderColor: 'var(--border-strong)' }}>
                {replyKey}
              </kbd>
              Reply
            </button>
            <button
              onClick={() => setIndex((i) => Math.min(Math.max(0, threads.length - 1), i + 1))}
              className="flex items-center gap-1.5 hover:opacity-80"
            >
              <kbd className="rounded border px-1.5 py-0.5 text-[11px]" style={{ borderColor: 'var(--border-strong)' }}>
                {nextKey}
              </kbd>
              Skip
            </button>
          </div>

          <button
            onClick={() => setActiveView('mail')}
            className="ml-2 rounded-lg px-3 py-1 text-[12px] font-semibold"
            style={{ background: 'var(--bg-hover)' }}
          >
            Done <span className="ml-1 opacity-60">esc</span>
          </button>
        </div>
      </div>
    </div>
  )
}
