import { regionLocale } from '../../../shared/region'
import React, { useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  Archive,
  ArrowUp,
  Calendar,
  CalendarPlus,
  Check,
  Clock,
  FolderInput,
  MailOpen,
  RefreshCw,
  Reply,
  Settings,
  Sparkles,
  Star,
  Trash2,
  X,
  Zap
} from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import { usePaneZoom } from '../hooks/usePaneZoom'
import { stripHiddenCharacters } from '../../../../packages/shared/src/classifier'
import {
  AISetupCard,
  AgentCliStatusBanner,
  CloudFailoverBadge,
  isRendererAIUnconfigured
} from './AISetupCard'
import type {
  AssistantHistoryTurn,
  AssistantProposedAction,
  AssistantResponse,
  AutopilotAction,
  AutopilotCondition
} from '../../../shared/types'

export function extractStreamingSummaryPreview(accumulated: string): string {
  const trimmed = accumulated.trimStart()
  if (!trimmed) return ''
  if (!trimmed.startsWith('{') && !trimmed.startsWith('```')) {
    return trimmed
  }
  const match = trimmed.match(/"summary"\s*:\s*"((?:\\.|[^"\\])*)/)
  if (!match) return ''
  return match[1]
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '')
    .replace(/\\t/g, '  ')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
}

function formatRuleConditionPills(c: AutopilotCondition): string[] {
  const pills: string[] = []
  if (c.fromContains) pills.push(`From ${c.fromContains}`)
  if (c.subjectContains) pills.push(`Subject contains "${c.subjectContains}"`)
  if (c.bodyContains) pills.push(`Body contains "${c.bodyContains}"`)
  if (c.category) pills.push(`Category: ${c.category}`)
  if (c.hasSignInCode) pills.push('Has 2FA code')
  if (c.olderThanHours) pills.push(`Older than ${c.olderThanHours}h`)
  if (c.aiPrompt) pills.push(`AI check: "${c.aiPrompt}"`)
  return pills
}

function formatRuleActionLabel(a: AutopilotAction): string {
  if (a.type === 'trash') return 'Move to Trash'
  if (a.type === 'archive') return 'Archive'
  if (a.type === 'markRead') return 'Mark read'
  if (a.type === 'star') return 'Star'
  if (a.type === 'moveToFolder') return `Move to ${a.folderName || 'Folder'}`
  if (a.type === 'notify') return 'Notify'
  if (a.type === 'preDraft') return 'Pre-draft reply'
  return a.type
}

interface Turn {
  id: string
  question: string
  response: AssistantResponse
}

// The notes of a proposed event, as shown on its card and as saved: without characters nobody can see
function eventNotes(description?: string): string {
  return (description || '').split(/\r?\n/).map(stripHiddenCharacters).join('\n').trim()
}

function formatCardDate(ms: number): string {
  const d = new Date(ms)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString(regionLocale(), { hour: 'numeric', minute: '2-digit' })
  }
  return d.toLocaleString(regionLocale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

export const StreamingAssistantPreview: React.FC<{
  requestId: string | null
}> = React.memo(({ requestId }) => {
  const [preview, setPreview] = useState('')
  const bufferRef = useRef('')
  const hasPaintedRef = useRef(false)
  const rafIdRef = useRef<number | null>(null)

  useEffect(() => {
    bufferRef.current = ''
    hasPaintedRef.current = false
    setPreview('')
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current)
      rafIdRef.current = null
    }
    if (!requestId) return

    const flushNow = () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current)
        rafIdRef.current = null
      }
      setPreview(extractStreamingSummaryPreview(bufferRef.current))
    }

    const scheduleRender = () => {
      if (!hasPaintedRef.current) {
        const next = extractStreamingSummaryPreview(bufferRef.current)
        if (next) {
          hasPaintedRef.current = true
          setPreview(next)
        }
        return
      }
      if (rafIdRef.current !== null) return
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null
        setPreview(extractStreamingSummaryPreview(bufferRef.current))
      })
    }

    const unsubscribe = window.glassmail?.onAIStream?.((ev) => {
      if (ev.kind !== 'assistant' || ev.requestId !== requestId) return
      if (ev.error) {
        if (rafIdRef.current !== null) {
          cancelAnimationFrame(rafIdRef.current)
          rafIdRef.current = null
        }
        bufferRef.current = ''
        hasPaintedRef.current = false
        setPreview('')
        return
      }
      if (ev.delta) {
        bufferRef.current += ev.delta
        scheduleRender()
      } else if (ev.accumulated && !ev.done) {
        bufferRef.current = ev.accumulated
        scheduleRender()
      }
      if (ev.done) {
        flushNow()
      }
    })

    return () => {
      if (typeof unsubscribe === 'function') unsubscribe()
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current)
        rafIdRef.current = null
      }
    }
  }, [requestId])

  return (
    <div className="flex items-start gap-3 text-[13px]" style={{ color: 'var(--text-secondary)' }}>
      <Sparkles size={16} className="mt-0.5 shrink-0 animate-pulse" style={{ color: 'var(--accent)' }} />
      <div className="min-w-0 flex-1">
        {preview ? (
          <p
            data-testid="assistant-streaming-preview"
            className="whitespace-pre-wrap text-[14px] leading-relaxed"
            style={{ color: 'var(--text-primary)' }}
          >
            {preview}
            <span
              className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse align-middle rounded-sm"
              style={{ background: 'var(--accent)' }}
              aria-hidden="true"
            />
          </p>
        ) : (
          <span>Thinking through your inbox and calendar…</span>
        )}
      </div>
    </div>
  )
})

export const AssistantView: React.FC<{ width?: number }> = ({ width = 390 }) => {
  const {
    settings,
    accounts,
    activeAccountIds,
    activeMailbox,
    assistantDraftPrompt,
    assistantDraftAskedAbout,
    clearAssistantDraftPrompt,
    selectThread,
    setActiveView,
    setAssistantOpen,
    openSettings,
    openComposer,
    openCalendarCreate,
    requestDraftReply,
    archiveThreads,
    trashThreads,
    moveThreadsToFolder,
    setReadThreads,
    setStarredThreads,
    refreshAll,
    showToast
  } = useAppStore()
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [activeStreamRequestId, setActiveStreamRequestId] = useState<string | null>(null)
  const [turns, setTurns] = useState<Turn[]>([])
  const [completedActions, setCompletedActions] = useState<Record<string, string>>({})
  const [busyActionId, setBusyActionId] = useState<string | null>(null)
  const activeRequestIdRef = useRef<string | null>(null)
  const { ref: zoomRef, zoom, zoomBadge } = usePaneZoom<HTMLDivElement>('assistant')
  const aiUnconfigured = isRendererAIUnconfigured(settings?.ai)

  const trashThreadsSafelyWithUndo = async (threadIds: string[]) => {
    if (!threadIds.length) return
    // Always move to Trash with an undoable toast, never permanently delete even if Trash is the open mailbox
    if (activeMailbox !== 'trash') {
      await trashThreads(threadIds)
      return
    }
    await window.glassmail.moveThreads(threadIds, 'trash', 'Trash')
    await refreshAll()
    showToast(
      threadIds.length === 1 ? 'Moved email to Trash' : `Moved ${threadIds.length} emails to Trash`,
      async () => {
        await window.glassmail.moveThreads(threadIds, 'inbox', 'Inbox', true)
        await refreshAll()
      },
      5000
    )
  }

  const executeProposedAction = async (
    action: AssistantProposedAction,
    opts?: { alsoApplyExisting?: boolean }
  ) => {
    if (busyActionId) return
    setBusyActionId(action.id)
    try {
      if (action.type === 'create_calendar_event') {
        const targetAccountId =
          action.event.accountId || activeAccountIds[0] || accounts[0]?.id || ''
        if (!targetAccountId) {
          showToast('Connect an account first to add calendar events.', undefined, 3500)
          return
        }
        const res = await window.glassmail.createCalendarEvent({
          accountId: targetAccountId,
          title: action.event.title,
          startAt: action.event.startAt,
          endAt: action.event.endAt,
          allDay: action.event.allDay,
          location: action.event.location,
          description: eventNotes(action.event.description) || undefined,
          attendees: action.event.attendees
        })
        if (res.ok) {
          await refreshAll()
          setCompletedActions((prev) => ({ ...prev, [action.id]: 'Added to Calendar' }))
          showToast(`Added "${action.event.title}" to calendar`, undefined, 3500)
        } else {
          showToast(res.error || 'Could not add calendar event', undefined, 4000)
        }
        return
      }

      if (action.type === 'find_free_slots') {
        return
      }

      if (action.type === 'draft_reply') {
        if (action.draftBody) {
          const subject = action.subject.startsWith('Re:') ? action.subject : `Re: ${action.subject}`
          openComposer({
            mode: 'reply',
            accountId: action.accountId,
            to: action.to,
            subject,
            body: action.draftBody,
            replyToThreadId: action.threadId
          })
          setCompletedActions((prev) => ({ ...prev, [action.id]: 'Opened in Composer' }))
        } else {
          setActiveView('mail')
          await requestDraftReply(action.threadId)
          setCompletedActions((prev) => ({ ...prev, [action.id]: 'Drafting reply' }))
        }
        return
      }

      // Acts on exactly the threads the card lists
      const shownIds = action.preview.map((p) => p.threadId)
      if (action.type === 'create_rule') {
        await window.glassmail.saveAutopilotRule({
          ...action.rule,
          id: '',
          runCount: 0,
          lastRunAt: null,
          createdAt: Date.now()
        })
        const applyIds = opts?.alsoApplyExisting ? shownIds : []
        if (applyIds.length > 0) {
          const primaryAct = action.rule.actions[0]
          if (primaryAct?.type === 'trash') {
            await trashThreadsSafelyWithUndo(applyIds)
          } else if (primaryAct?.type === 'archive') {
            await archiveThreads(applyIds)
          } else if (primaryAct?.type === 'moveToFolder' && primaryAct.folderName) {
            await moveThreadsToFolder(applyIds, 'custom', primaryAct.folderName)
          } else if (primaryAct?.type === 'markRead') {
            await setReadThreads(applyIds, true)
          } else if (primaryAct?.type === 'star') {
            await setStarredThreads(applyIds, true)
          }
        }
        await refreshAll()
        const statusText =
          applyIds.length > 0
            ? `Rule enabled & applied to ${applyIds.length} email${applyIds.length === 1 ? '' : 's'}`
            : 'Rule enabled in Autopilot'
        setCompletedActions((prev) => ({ ...prev, [action.id]: statusText }))
        if (applyIds.length === 0) {
          showToast(`Enabled rule: ${action.rule.name}`, undefined, 3500)
        }
      } else if (action.type === 'trash_threads') {
        await trashThreadsSafelyWithUndo(shownIds)
        setCompletedActions((prev) => ({
          ...prev,
          [action.id]: `Moved ${shownIds.length} to Trash`
        }))
      } else if (action.type === 'archive_threads') {
        await archiveThreads(shownIds)
        setCompletedActions((prev) => ({
          ...prev,
          [action.id]: `Archived ${shownIds.length}`
        }))
      } else if (action.type === 'move_threads') {
        await moveThreadsToFolder(shownIds, 'custom', action.folderName)
        setCompletedActions((prev) => ({
          ...prev,
          [action.id]: `Moved ${shownIds.length} to ${action.folderName}`
        }))
      } else if (action.type === 'mark_read') {
        await setReadThreads(shownIds, true)
        setCompletedActions((prev) => ({
          ...prev,
          [action.id]: `Marked ${shownIds.length} as read`
        }))
      } else if (action.type === 'mark_unread') {
        await setReadThreads(shownIds, false)
        setCompletedActions((prev) => ({
          ...prev,
          [action.id]: `Marked ${shownIds.length} as unread`
        }))
      } else if (action.type === 'star_threads') {
        await setStarredThreads(shownIds, true)
        setCompletedActions((prev) => ({
          ...prev,
          [action.id]: `Starred ${shownIds.length}`
        }))
      }
    } finally {
      setBusyActionId(null)
    }
  }

  const buildHistoryFromTurns = (sourceTurns: Turn[]): AssistantHistoryTurn[] =>
    sourceTurns
      .filter((t) => t.response.ok && !t.response.unconfigured)
      .slice(-6)
      .map((t) => {
        const threadIds = new Set<string>()
        for (const c of t.response.cards || []) {
          if (c.threadId) threadIds.add(c.threadId)
        }
        for (const a of t.response.actions || []) {
          if ('preview' in a && Array.isArray(a.preview)) {
            for (const p of a.preview) {
              if (p.threadId) threadIds.add(p.threadId)
            }
          }
        }
        return {
          question: t.question,
          answer: t.response.summary,
          referencedThreadIds: threadIds.size > 0 ? [...threadIds].slice(0, 20) : undefined
        }
      })

  const ask = async (
    q: string,
    askedAbout?: { subject: string; text: string },
    opts?: { replaceTurnIndex?: number }
  ) => {
    const clean = q.trim()
    if (!clean || loading) return
    setInput('')
    const baseTurns =
      opts?.replaceTurnIndex !== undefined
        ? turns.filter((_, i) => i !== opts.replaceTurnIndex)
        : turns
    if (opts?.replaceTurnIndex !== undefined) {
      setTurns(baseTurns)
    }
    const history = buildHistoryFromTurns(baseTurns)
    const requestId = `assistant-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    activeRequestIdRef.current = requestId
    setActiveStreamRequestId(requestId)
    setLoading(true)
    try {
      const filterIds = activeAccountIds.length > 0 ? activeAccountIds : undefined
      const response = await window.glassmail.askAssistant(
        clean,
        filterIds,
        askedAbout,
        history.length > 0 ? history : undefined,
        requestId
      )
      setTurns((prev) => [...prev, { id: requestId, question: clean, response }])
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Something went wrong while asking AI.'
      setTurns((prev) => [
        ...prev,
        {
          id: requestId,
          question: clean,
          response: {
            ok: false,
            error: message,
            retryable: true,
            summary: '',
            counts: { needsYou: 0, worthALook: 0, updates: 0 },
            dateRange: '',
            cards: [],
            followUps: [],
            providerLabel: 'AI Error'
          }
        }
      ])
    } finally {
      if (activeRequestIdRef.current === requestId) {
        activeRequestIdRef.current = null
      }
      setActiveStreamRequestId((cur) => (cur === requestId ? null : cur))
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!assistantDraftPrompt) return
    const prompt = assistantDraftPrompt
    const askedAbout = assistantDraftAskedAbout ?? undefined
    clearAssistantDraftPrompt()
    void ask(prompt, askedAbout)
  }, [assistantDraftPrompt])

  const openThread = async (threadId: string) => {
    setActiveView('mail')
    await selectThread(threadId)
  }

  return (
    <aside
      ref={zoomRef}
      className="relative flex h-full shrink-0 flex-col overflow-hidden border-l"
      style={{ width, background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
    >
      {zoomBadge}
      <div className="flex min-h-0 flex-1 flex-col" style={{ zoom }}>
      {/* Header */}
      <div
        className="flex items-center justify-between gap-2 border-b px-4 py-3"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles size={15} className="shrink-0" style={{ color: 'var(--accent)' }} />
          <div className="min-w-0">
            <h2 className="truncate text-[14px] font-semibold leading-tight">AI Assistant</h2>
            <p className="truncate text-[11px]" style={{ color: 'var(--text-muted)' }}>
              {activeAccountIds.length > 0
                ? `Focused on ${activeAccountIds.length} selected account${activeAccountIds.length === 1 ? '' : 's'}`
                : 'Searching across all accounts & calendar'}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {turns.length > 0 && (
            <button
              onClick={() => {
                setTurns([])
                setCompletedActions({})
                activeRequestIdRef.current = null
                setActiveStreamRequestId(null)
              }}
              className="rounded-lg px-2 py-1 text-[11.5px] transition hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-secondary)' }}
            >
              New chat
            </button>
          )}
          <button
            type="button"
            onClick={() => setAssistantOpen(false)}
            className="rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
            title="Close AI Assistant"
          >
            <X size={16} />
          </button>
        </div>
      </div>

      {/* Conversation Area */}
      <div className="flex-1 overflow-y-auto px-4 py-4">
        <AgentCliStatusBanner ai={settings?.ai} className="mb-3" />
        <div className="space-y-6">
          {turns.length === 0 && !loading && (
            aiUnconfigured ? (
              <div className="flex flex-1 flex-col items-center justify-center pt-10">
                <AISetupCard />
              </div>
            ) : (
            <div className="pt-12 text-center">
              <div
                className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl text-white"
                style={{ background: 'var(--accent-btn)' }}
              >
                <Sparkles size={20} />
              </div>
              <h1 className="mt-4 text-[22px] font-semibold">Ask anything about your mail</h1>
              <p className="mt-1 text-[13.5px]" style={{ color: 'var(--text-secondary)' }}>
                Ask about your mail, create Autopilot rules, or clean up your inbox in one click.
              </p>
              <div className="mt-6 flex flex-wrap justify-center gap-2">
                {[
                  'What needs me today?',
                  "Who hasn't replied to me?",
                  'What deadlines are coming up this week?',
                  'Which newsletters or updates can I archive?'
                ].map((prompt) => (
                  <button
                    key={prompt}
                    onClick={() => void ask(prompt)}
                    className="rounded-full border px-4 py-2 text-[12.5px] transition hover:bg-[var(--bg-hover)]"
                    style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
            )
          )}

          {turns.map((turn, idx) => {
            const { response } = turn
            const needsYou = response.cards.filter((c) => c.bucket === 'needs_you')
            const worthALook = response.cards.filter((c) => c.bucket === 'worth_a_look')
            const updates = response.cards.filter((c) => c.bucket === 'updates')

            return (
              <div key={turn.id} className="space-y-4">
                {/* User bubble */}
                <div className="flex justify-end">
                  <div
                    className="rounded-2xl px-4 py-2 text-[13.5px]"
                    style={{ background: 'var(--bg-elevated)', color: 'var(--text-primary)' }}
                  >
                    {turn.question}
                  </div>
                </div>

                {/* Assistant response */}
                <div className="flex items-start gap-3">
                  <div
                    className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-white"
                    style={{ background: 'var(--accent-btn)' }}
                  >
                    <Sparkles size={14} />
                  </div>
                  <div className="min-w-0 flex-1 space-y-4">
                    {response.unconfigured ? (
                      <AISetupCard
                        compact
                        onConfigured={() => {
                          void ask(turn.question, undefined, { replaceTurnIndex: idx })
                        }}
                      />
                    ) : response.ok === false ? (
                      <div
                        data-testid="assistant-error-card"
                        className="rounded-xl border p-3.5"
                        style={{
                          background: 'var(--bg-elevated)',
                          borderColor: 'color-mix(in srgb, var(--danger) 35%, var(--border-strong))'
                        }}
                      >
                        <div className="flex items-start gap-2.5">
                          <AlertTriangle
                            size={15}
                            className="mt-0.5 shrink-0"
                            style={{ color: 'var(--danger)' }}
                            aria-hidden="true"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                              AI request failed
                            </div>
                            <p className="mt-0.5 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                              {response.error || 'Could not complete your request.'}
                            </p>
                          </div>
                        </div>
                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          {response.retryable !== false && (
                            <button
                              type="button"
                              onClick={() => void ask(turn.question, undefined, { replaceTurnIndex: idx })}
                              className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90"
                              style={{ background: 'var(--accent-btn)' }}
                            >
                              <RefreshCw size={12} aria-hidden="true" />
                              <span>Retry</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => openSettings('ai')}
                            className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
                            style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                          >
                            <Settings size={12} aria-hidden="true" />
                            <span>Open AI Settings</span>
                          </button>
                        </div>
                      </div>
                    ) : (
                      <p className="text-[14.5px] font-medium leading-relaxed">{response.summary}</p>
                    )}

                    {/* Proposed 1-click Autopilot Rule & Mail Action Cards */}
                    {response.actions && response.actions.length > 0 && (
                      <div className="space-y-2.5">
                        {response.actions.map((action) => {
                          const doneText = completedActions[action.id]
                          const isBusy = busyActionId === action.id

                          if (action.type === 'create_rule') {
                            const condPills = formatRuleConditionPills(action.rule.conditions)
                            const actPills = action.rule.actions.map(formatRuleActionLabel)
                            const existingCount = action.preview.length
                            const primaryVerb =
                              action.rule.actions[0]?.type === 'trash'
                                ? 'Trash'
                                : action.rule.actions[0]?.type === 'archive'
                                  ? 'Archive'
                                  : action.rule.actions[0]?.type === 'moveToFolder'
                                    ? 'Move'
                                    : 'Apply to'

                            return (
                              <div
                                key={action.id}
                                className="rounded-xl border p-3.5"
                                style={{
                                  background: 'var(--bg-elevated)',
                                  borderColor: 'color-mix(in srgb, var(--accent) 45%, var(--border-subtle))'
                                }}
                              >
                                <div className="flex items-start gap-2">
                                  <Zap
                                    size={14}
                                    fill="#f5b841"
                                    className="mt-0.5 shrink-0"
                                    style={{ color: '#e5a424' }}
                                  />
                                  <div className="min-w-0 flex-1">
                                    <div className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                                      {`New Autopilot rule: ${actPills.join(', ')}${
                                        existingCount > 0
                                          ? ` · ${existingCount} matching thread${existingCount === 1 ? '' : 's'} in Inbox now`
                                          : ''
                                      }`}
                                    </div>
                                    <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                                      {action.rule.name}
                                      {action.description ? ` — ${action.description}` : ''}
                                    </p>
                                    <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                                      {condPills.map((p) => (
                                        <span
                                          key={p}
                                          className="rounded-md px-2 py-0.5 font-medium"
                                          style={{ background: 'var(--bg-main)', color: 'var(--text-secondary)' }}
                                        >
                                          {p}
                                        </span>
                                      ))}
                                      <span style={{ color: 'var(--text-muted)' }}>→</span>
                                      {actPills.map((p) => (
                                        <span
                                          key={p}
                                          className="rounded-md px-2 py-0.5 font-semibold"
                                          style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                                        >
                                          {p}
                                        </span>
                                      ))}
                                    </div>
                                    {existingCount > 0 && (
                                      <div className="mt-2 max-h-40 overflow-y-auto">
                                        {action.preview.map((p) => (
                                          <div key={p.threadId} className="truncate text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                                            {p.from} · {p.subject || '(no subject)'}
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                </div>

                                <div className="mt-3 flex flex-wrap items-center gap-2">
                                  {doneText ? (
                                    <>
                                      <span
                                        className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] font-semibold"
                                        style={{
                                          background: 'color-mix(in srgb, var(--success) 16%, transparent)',
                                          color: 'var(--success)'
                                        }}
                                      >
                                        <Check size={13} />
                                        {doneText}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() => setActiveView('autopilot')}
                                        className="text-[11.5px] font-medium hover:underline"
                                        style={{ color: 'var(--accent-text)' }}
                                      >
                                        View in Autopilot
                                      </button>
                                    </>
                                  ) : existingCount > 0 ? (
                                    <>
                                      <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() =>
                                          void executeProposedAction(action, { alsoApplyExisting: true })
                                        }
                                        className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                                        style={{ background: 'var(--accent-btn)' }}
                                      >
                                        <Check size={13} />
                                        Enable Rule &amp; {primaryVerb} {existingCount} Now
                                      </button>
                                      <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() =>
                                          void executeProposedAction(action, { alsoApplyExisting: false })
                                        }
                                        className="rounded-lg border px-2.5 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                                        style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
                                      >
                                        Enable Rule Only
                                      </button>
                                    </>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() => void executeProposedAction(action)}
                                      className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                                      style={{ background: 'var(--accent-btn)' }}
                                    >
                                      <Check size={13} />
                                      Enable Autopilot Rule
                                    </button>
                                  )}
                                </div>
                              </div>
                            )
                          }

                          if (action.type === 'create_calendar_event') {
                            const ev = action.event
                            const startDate = new Date(ev.startAt)
                            const endDate = new Date(ev.endAt)
                            const timeLabel = ev.allDay
                              ? `${startDate.toLocaleDateString(regionLocale(), { weekday: 'short', month: 'short', day: 'numeric' })} · All day`
                              : `${startDate.toLocaleString(regionLocale(), { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} – ${endDate.toLocaleTimeString(regionLocale(), { hour: 'numeric', minute: '2-digit' })}`
                            return (
                              <div
                                key={action.id}
                                data-testid="assistant-calendar-event-card"
                                className="rounded-xl border p-3.5"
                                style={{
                                  background: 'var(--bg-elevated)',
                                  borderColor: 'color-mix(in srgb, var(--accent) 40%, var(--border-subtle))'
                                }}
                              >
                                <div className="flex items-start gap-2.5">
                                  <CalendarPlus
                                    size={15}
                                    className="mt-0.5 shrink-0"
                                    style={{ color: 'var(--accent-text)' }}
                                    aria-hidden="true"
                                  />
                                  <div className="min-w-0 flex-1">
                                    <div className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                                      {ev.title}
                                    </div>
                                    <div className="mt-0.5 text-[12px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                                      {timeLabel}
                                    </div>
                                    {ev.location && (
                                      <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                                        Location: {ev.location}
                                      </div>
                                    )}
                                    {ev.attendees && ev.attendees.length > 0 && (
                                      <div className="mt-1.5 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                                        Guests, who can see this event and its notes:
                                        {ev.attendees.map((guest, i) => (
                                          <div key={i} className="break-all">
                                            <bdi>{guest}</bdi>
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                    {eventNotes(ev.description) && (
                                      <div
                                        className="mt-2 whitespace-pre-wrap break-words rounded-lg border px-2.5 py-2 text-[12px] leading-relaxed"
                                        style={{
                                          background: 'var(--bg-main)',
                                          borderColor: 'var(--border-subtle)',
                                          color: 'var(--text-secondary)'
                                        }}
                                      >
                                        {eventNotes(ev.description)}
                                      </div>
                                    )}
                                  </div>
                                </div>
                                <div className="mt-3 flex flex-wrap items-center gap-2">
                                  {doneText ? (
                                    <span
                                      className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] font-semibold"
                                      style={{
                                        background: 'color-mix(in srgb, var(--success) 16%, transparent)',
                                        color: 'var(--success)'
                                      }}
                                    >
                                      <Check size={13} />
                                      {doneText}
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() => void executeProposedAction(action)}
                                      className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                                      style={{ background: 'var(--accent-btn)' }}
                                    >
                                      <CalendarPlus size={13} />
                                      Add to Calendar
                                    </button>
                                  )}
                                </div>
                              </div>
                            )
                          }

                          if (action.type === 'find_free_slots') {
                            return (
                              <div
                                key={action.id}
                                data-testid="assistant-free-slots-card"
                                className="rounded-xl border p-3.5"
                                style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
                              >
                                <div className="flex items-center gap-2 text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                                  <Calendar size={14} style={{ color: 'var(--accent-text)' }} aria-hidden="true" />
                                  <span>{action.label}</span>
                                </div>
                                {action.description && (
                                  <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                                    {action.description}
                                  </div>
                                )}
                                {action.slots.length > 0 ? (
                                  <div className="mt-2.5 space-y-1.5">
                                    {action.slots.map((slot, slotIdx) => (
                                      <div
                                        key={`${slot.startAt}-${slotIdx}`}
                                        className="flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[12px]"
                                        style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
                                      >
                                        <span className="tabular-nums" style={{ color: 'var(--text-primary)' }}>
                                          {slot.label}
                                        </span>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            const s = new Date(slot.startAt)
                                            const e = new Date(slot.endAt)
                                            const pad = (n: number) => String(n).padStart(2, '0')
                                            openCalendarCreate({
                                              dateStr: `${s.getFullYear()}-${pad(s.getMonth() + 1)}-${pad(s.getDate())}`,
                                              startTime: `${pad(s.getHours())}:${pad(s.getMinutes())}`,
                                              endTime: `${pad(e.getHours())}:${pad(e.getMinutes())}`
                                            })
                                          }}
                                          className="shrink-0 rounded-md px-2 py-0.5 text-[11px] font-semibold transition hover:opacity-90"
                                          style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                                        >
                                          Book
                                        </button>
                                      </div>
                                    ))}
                                  </div>
                                ) : (
                                  <p className="mt-2 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                                    No open {action.durationMinutes}-minute slots found in this range. Working days and hours are set in Settings › Appearance.
                                  </p>
                                )}
                              </div>
                            )
                          }

                          if (action.type === 'draft_reply') {
                            return (
                              <div
                                key={action.id}
                                data-testid="assistant-draft-reply-card"
                                className="rounded-xl border p-3.5"
                                style={{
                                  background: 'var(--bg-elevated)',
                                  borderColor: 'color-mix(in srgb, var(--accent) 40%, var(--border-subtle))'
                                }}
                              >
                                <div className="flex items-start gap-2.5">
                                  <Reply
                                    size={14}
                                    className="mt-0.5 shrink-0"
                                    style={{ color: 'var(--accent-text)' }}
                                    aria-hidden="true"
                                  />
                                  <div className="min-w-0 flex-1">
                                    <div className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                                      {action.label}
                                    </div>
                                    <div className="mt-0.5 truncate text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                                      To: {action.to} · {action.subject || '(no subject)'}
                                    </div>
                                    {action.draftBody && (
                                      <div
                                        className="mt-2 max-h-28 overflow-y-auto whitespace-pre-wrap rounded-lg border px-2.5 py-2 text-[12px] leading-relaxed"
                                        style={{
                                          background: 'var(--bg-main)',
                                          borderColor: 'var(--border-subtle)',
                                          color: 'var(--text-secondary)'
                                        }}
                                      >
                                        {action.draftBody}
                                      </div>
                                    )}
                                  </div>
                                </div>
                                <div className="mt-3 flex flex-wrap items-center gap-2">
                                  {doneText ? (
                                    <span
                                      className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] font-semibold"
                                      style={{
                                        background: 'color-mix(in srgb, var(--success) 16%, transparent)',
                                        color: 'var(--success)'
                                      }}
                                    >
                                      <Check size={13} />
                                      {doneText}
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() => void executeProposedAction(action)}
                                      className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                                      style={{ background: 'var(--accent-btn)' }}
                                    >
                                      <Reply size={12} />
                                      {action.draftBody ? 'Open Draft in Composer' : 'Draft Reply'}
                                    </button>
                                  )}
                                </div>
                              </div>
                            )
                          }

                          const ActionIcon =
                            action.type === 'trash_threads'
                              ? Trash2
                              : action.type === 'archive_threads'
                                ? Archive
                                : action.type === 'move_threads'
                                  ? FolderInput
                                  : action.type === 'star_threads'
                                    ? Star
                                    : MailOpen
                          const isDanger = action.type === 'trash_threads'

                          return (
                            <div
                              key={action.id}
                              className="flex items-center justify-between gap-3 rounded-xl border p-3"
                              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                                  {`${
                                    {
                                      trash_threads: 'Move to Trash',
                                      archive_threads: 'Archive',
                                      move_threads: 'Move',
                                      mark_read: 'Mark read',
                                      mark_unread: 'Mark unread',
                                      star_threads: 'Star'
                                    }[action.type]
                                  } ${action.preview.length} thread${action.preview.length === 1 ? '' : 's'}${
                                    action.type === 'move_threads' ? ` to ${action.folderName}` : ''
                                  }`}
                                </div>
                                <div className="max-h-40 overflow-y-auto">
                                  {action.preview.map((p) => (
                                    <div key={p.threadId} className="mt-0.5 truncate text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                                      {p.from} · {p.subject || '(no subject)'}
                                    </div>
                                  ))}
                                </div>
                                <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                                  {action.label}
                                  {action.description ? ` — ${action.description}` : ''}
                                </div>
                              </div>
                              {doneText ? (
                                <span
                                  className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] font-semibold"
                                  style={{
                                    background: 'color-mix(in srgb, var(--success) 16%, transparent)',
                                    color: 'var(--success)'
                                  }}
                                >
                                  <Check size={12} />
                                  {doneText}
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => void executeProposedAction(action)}
                                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-semibold transition hover:opacity-90 disabled:opacity-50"
                                  style={{
                                    background: isDanger ? 'var(--danger)' : 'var(--accent-btn)',
                                    color: '#fff'
                                  }}
                                >
                                  <ActionIcon size={12} />
                                  Run
                                </button>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}

                    {/* Count Pills */}
                    {response.ok !== false && !response.unconfigured && (
                      <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                        <span
                          className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5"
                          style={{ background: 'var(--bg-elevated)' }}
                        >
                          <span className="h-1.5 w-1.5 rounded-full bg-red-400" />
                          {response.counts.needsYou} need you
                        </span>
                        <span
                          className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5"
                          style={{ background: 'var(--bg-elevated)' }}
                        >
                          <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                          {response.counts.worthALook} worth a look
                        </span>
                        <span
                          className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5"
                          style={{ background: 'var(--bg-elevated)' }}
                        >
                          <span className="h-1.5 w-1.5 rounded-full bg-zinc-400" />
                          {response.counts.updates} updates
                        </span>
                        {response.dateRange && (
                          <span
                            className="rounded-full px-2.5 py-0.5"
                            style={{ background: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
                          >
                            {response.dateRange}
                          </span>
                        )}
                      </div>
                    )}

                    {/* Needs you cards */}
                    {needsYou.length > 0 && (
                      <div className="space-y-2">
                        <div className="text-[11.5px] font-medium" style={{ color: 'var(--text-muted)' }}>
                          Needs you · {needsYou.length}
                        </div>
                        {needsYou.map((c) => (
                          <div
                            key={c.threadId}
                            onClick={() => void openThread(c.threadId)}
                            className="cursor-pointer rounded-xl border border-l-2 p-3.5 transition hover:bg-[var(--bg-hover)]"
                            style={{
                              background: 'var(--bg-elevated)',
                              borderColor: 'var(--border-subtle)',
                              borderLeftColor: 'var(--accent)'
                            }}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <span className="text-[13px] font-semibold">{c.senderName}</span>
                                <span
                                  className="rounded px-1.5 py-0.5 text-[10.5px] font-semibold"
                                  style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                                >
                                  {c.badge}
                                </span>
                              </div>
                              <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                {formatCardDate(c.date)}
                              </span>
                            </div>
                            <div className="mt-0.5 text-[13px] font-medium">{c.subject}</div>
                            <div className="mt-1 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                              {c.reason}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Worth a look cards */}
                    {worthALook.length > 0 && (
                      <div className="space-y-2">
                        <div className="text-[11.5px] font-medium" style={{ color: 'var(--text-muted)' }}>
                          Worth a look · {worthALook.length}
                        </div>
                        {worthALook.map((c) => (
                          <div
                            key={c.threadId}
                            onClick={() => void openThread(c.threadId)}
                            className="cursor-pointer rounded-xl border border-l-2 p-3.5 transition hover:bg-[var(--bg-hover)]"
                            style={{
                              background: 'var(--bg-elevated)',
                              borderColor: 'var(--border-subtle)',
                              borderLeftColor: 'var(--success)'
                            }}
                          >
                            <div className="flex items-center justify-between">
                              <span className="text-[13px] font-semibold">{c.senderName}</span>
                              <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                {formatCardDate(c.date)}
                              </span>
                            </div>
                            <div className="mt-0.5 text-[13px] font-medium">{c.subject}</div>
                            <div className="mt-1 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                              {c.reason}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Updates bundle with 1-click Archive All */}
                    {updates.length > 0 && (() => {
                      const updatesKey = `updates-${turn.id}`
                      const updatesDoneText = completedActions[updatesKey]
                      const updatesBusy = busyActionId === updatesKey
                      return (
                        <div
                          className="flex items-center justify-between gap-3 rounded-xl border p-3.5"
                          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="text-[13px] font-semibold">
                              {updates.length} update{updates.length === 1 ? '' : 's'} &amp; newsletters
                            </div>
                            <div className="max-h-40 overflow-y-auto text-[12px]" style={{ color: 'var(--text-muted)' }}>
                              {updates.map((u) => (
                                <div key={u.threadId} className="truncate">
                                  {u.senderEmail} · {u.subject || '(no subject)'}
                                </div>
                              ))}
                            </div>
                          </div>
                          {updatesDoneText ? (
                            <span
                              data-testid="assistant-updates-archived-badge"
                              className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] font-semibold"
                              style={{
                                background: 'color-mix(in srgb, var(--success) 16%, transparent)',
                                color: 'var(--success)'
                              }}
                            >
                              <Check size={12} />
                              {updatesDoneText}
                            </span>
                          ) : (
                            <button
                              type="button"
                              disabled={updatesBusy}
                              onClick={async () => {
                                setBusyActionId(updatesKey)
                                try {
                                  await archiveThreads(updates.map((u) => u.threadId))
                                  setCompletedActions((prev) => ({
                                    ...prev,
                                    [updatesKey]: `Archived ${updates.length}`
                                  }))
                                } finally {
                                  setBusyActionId(null)
                                }
                              }}
                              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                              style={{ borderColor: 'var(--border-strong)' }}
                            >
                              <Archive size={13} /> Archive all {updates.length}
                            </button>
                          )}
                        </div>
                      )
                    })()}

                    {/* Follow-ups */}
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      {response.followUps.map((f) => (
                        <button
                          key={f}
                          onClick={() => void ask(f)}
                          className="inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] transition hover:bg-[var(--bg-hover)]"
                          style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
                        >
                          <Clock size={11} /> {f}
                        </button>
                      ))}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      <span>{response.providerLabel}</span>
                      {response.usedCloudFailover && <CloudFailoverBadge />}
                    </div>
                  </div>
                </div>
              </div>
            )
          })}

          {loading && <StreamingAssistantPreview requestId={activeStreamRequestId} />}
        </div>
      </div>

      {/* Bottom Input */}
      <div className="border-t px-8 py-4" style={{ borderColor: 'var(--border-subtle)' }}>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void ask(input)
          }}
          className="mx-auto flex max-w-[700px] items-center gap-2 rounded-2xl border px-4 py-2.5"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
        >
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ask anything about your mail or schedule…"
            className="flex-1 bg-transparent text-[13.5px] outline-none placeholder:text-[var(--text-muted)]"
          />
          <button
            type="submit"
            disabled={!input.trim() || loading}
            aria-label="Send message"
            className="flex h-7 w-7 items-center justify-center rounded-full text-white transition disabled:opacity-40"
            style={{ background: 'var(--accent-btn)' }}
          >
            <ArrowUp size={14} />
          </button>
        </form>
      </div>
      </div>
    </aside>
  )
}
