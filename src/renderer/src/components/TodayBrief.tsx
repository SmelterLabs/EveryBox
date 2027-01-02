import { calendarLocale, regionLocale } from '../../../shared/region'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { Archive, Ban, Calendar, Copy, Inbox, MailOpen, RefreshCw, Sparkles, Video, X } from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import { showCursorPill } from './CursorFeedbackPill'
import { usePaneZoom } from '../hooks/usePaneZoom'
import { modKeyPrefix } from '../utils/platform'
import { ContextMenu, type ContextMenuState } from './ContextMenu'
import { AccountBadge } from './AccountIcon'
import { EmptyAccountsWelcome } from './EmptyAccountsWelcome'
import { formatArrivingSummary, getArrivingAccounts } from './MailArrivingNotice'
import { TodayBriefSkeleton, TodayWaitingSkeleton } from './Skeletons'
import {
  AgentCliStatusBanner,
  isAgentCliWithoutBackground,
  isAIUnconfigured
} from './AISetupCard'
import type { MeetingPrepSummary, WaitingOnYouItem } from '../../../shared/types'
import { meetingLinkHost, mergeDuplicateEvents, type RichCalendarEvent } from './calendar/eventUtils'
import { normalizeAnchorHttpHref } from '../utils/linkify'

export const TodayBrief: React.FC = React.memo(function TodayBrief() {
  const {
    settings,
    accounts,
    activeAccountIds,
    accountSyncProgress,
    activeMailbox,
    counts,
    threads,
    todayEvents,
    pendingDeletedCalendarEventIds,
    switchingMailbox,
    setActiveView,
    openCalendarEvent,
    setAssistantOpen,
    setActiveMailbox,
    selectThread,
    requestDraftReply,
    archiveThreads,
    setReadThreads,
    saveSettings,
    refreshAll,
    showToast
  } = useAppStore(
    useShallow((s) => ({
      settings: s.settings,
      accounts: s.accounts,
      activeAccountIds: s.activeAccountIds,
      accountSyncProgress: s.accountSyncProgress,
      activeMailbox: s.activeMailbox,
      counts: s.counts,
      threads: s.threads,
      todayEvents: s.todayEvents,
      pendingDeletedCalendarEventIds: s.pendingDeletedCalendarEventIds,
      switchingMailbox: s.switchingMailbox,
      setActiveView: s.setActiveView,
      openCalendarEvent: s.openCalendarEvent,
      setAssistantOpen: s.setAssistantOpen,
      setActiveMailbox: s.setActiveMailbox,
      selectThread: s.selectThread,
      requestDraftReply: s.requestDraftReply,
      archiveThreads: s.archiveThreads,
      setReadThreads: s.setReadThreads,
      saveSettings: s.saveSettings,
      refreshAll: s.refreshAll,
      showToast: s.showToast
    }))
  )

  const readerWidthMode = settings?.readerWidth || 'comfortable'
  const briefMaxWidth =
    readerWidthMode === 'narrow' ? '600px' : readerWidthMode === 'wide' ? 'none' : '820px'
  const { ref: zoomRef, zoom, zoomBadge } = usePaneZoom<HTMLDivElement>('reader')

  const [waitingItems, setWaitingItems] = useState<WaitingOnYouItem[]>([])
  const [loadingWaiting, setLoadingWaiting] = useState(true)
  const [aiCheckingWaiting, setAiCheckingWaiting] = useState(false)
  const [prepSummaries, setPrepSummaries] = useState<Record<string, MeetingPrepSummary>>({})
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const lastWaitingRequestKeyRef = useRef<string | null>(null)

  const activeAccountIdsKey = activeAccountIds.join(',')
  const inboxUnreadCount = counts.inbox ?? 0
  const peopleCount = counts.people ?? 0

  const mergedTodayEvents = useMemo(() => {
    const visibleRawEvents =
      pendingDeletedCalendarEventIds.length === 0
        ? todayEvents
        : todayEvents.filter((ev) => !pendingDeletedCalendarEventIds.includes(ev.id))
    const accountPriority = new Map(accounts.map((a, idx) => [a.id, idx]))
    return mergeDuplicateEvents(visibleRawEvents as RichCalendarEvent[], accountPriority)
  }, [todayEvents, pendingDeletedCalendarEventIds, accounts])

  const displayedTodayEventIds = useMemo(
    () => mergedTodayEvents.slice(0, 5).map((item) => item.primary.id),
    [mergedTodayEvents]
  )
  const upcomingEventIdsKey = displayedTodayEventIds.join(',')
  useEffect(() => {
    if (switchingMailbox) return
    if (displayedTodayEventIds.length === 0 || typeof window.glassmail?.getMeetingPrepSummaries !== 'function') {
      setPrepSummaries({})
      return
    }
    let cancelled = false
    const filterIds = activeAccountIds.length > 0 ? activeAccountIds : undefined
    void window.glassmail
      .getMeetingPrepSummaries(displayedTodayEventIds, filterIds)
      .then((res) => {
        if (!cancelled && res && typeof res === 'object') setPrepSummaries(res)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [switchingMailbox, upcomingEventIdsKey, activeAccountIdsKey, inboxUnreadCount, peopleCount, threads.length])

  const hour = new Date().getHours()
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening'
  const dateLabel = new Date()
    .toLocaleDateString(calendarLocale(), { weekday: 'long', day: 'numeric', month: 'long' })
    .toUpperCase()

  const aiUnconfigured = isAIUnconfigured(settings?.ai)
  const canRunWaitingAI =
    !aiUnconfigured && !isAgentCliWithoutBackground(settings?.ai)

  const excludedSendersCount = settings?.autopilot?.preDraftExcludedSenders?.length ?? 0
  const dismissedWaitingCount = settings?.autopilot?.waitingDismissedThreadIds?.length ?? 0
  const waitingRequestKey = `${accounts.length}|${activeAccountIdsKey}|${inboxUnreadCount}|${canRunWaitingAI ? 1 : 0}|${excludedSendersCount}|${dismissedWaitingCount}`

  // Tier 1 instant load + Tier 2 cached AI verification (skipped when AI is off, CLI-only,
  // during transient mailbox switches, or when the effective scope/counts key is unchanged)
  useEffect(() => {
    if (switchingMailbox) return
    if (accounts.length === 0) {
      lastWaitingRequestKeyRef.current = null
      setLoadingWaiting(false)
      return
    }
    if (lastWaitingRequestKeyRef.current === waitingRequestKey) {
      return
    }
    lastWaitingRequestKeyRef.current = waitingRequestKey
    let cancelled = false
    setLoadingWaiting(true)
    const filterIds = activeAccountIds.length > 0 ? activeAccountIds : undefined
    void (async () => {
      try {
        const rawFast = await window.glassmail.getWaitingOnYou(filterIds, false)
        const fast = Array.isArray(rawFast) ? rawFast : []
        if (!cancelled) {
          setWaitingItems(fast)
          setLoadingWaiting(false)
        }
        if (canRunWaitingAI && fast.length > 0 && fast.some((x) => !x.aiVerified)) {
          if (!cancelled) setAiCheckingWaiting(true)
          try {
            const rawVerified = await window.glassmail.getWaitingOnYou(filterIds, true)
            if (!cancelled && Array.isArray(rawVerified)) setWaitingItems(rawVerified)
          } finally {
            if (!cancelled) setAiCheckingWaiting(false)
          }
        }
      } catch {
        if (!cancelled) {
          lastWaitingRequestKeyRef.current = null
          setLoadingWaiting(false)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [switchingMailbox, accounts.length, waitingRequestKey, canRunWaitingAI])

  const dismissWaitingThread = async (threadId: string) => {
    if (!settings) return
    const prevSettings = settings
    const prevIds = settings.autopilot?.waitingDismissedThreadIds || []
    const nextIds = Array.from(new Set([...prevIds, threadId])).slice(-200)
    setWaitingItems((prev) => prev.filter((x) => x.thread.id !== threadId))
    await saveSettings({
      ...settings,
      autopilot: {
        ...settings.autopilot,
        autoPreDraftPeople: Boolean(settings.autopilot?.autoPreDraftPeople),
        preDraftDisabledAccountIds: settings.autopilot?.preDraftDisabledAccountIds || [],
        preDraftAlwaysSenders: settings.autopilot?.preDraftAlwaysSenders || [],
        preDraftExcludedSenders: settings.autopilot?.preDraftExcludedSenders || [],
        waitingDismissedThreadIds: nextIds,
        autoClean2FAHours: settings.autopilot?.autoClean2FAHours ?? null
      }
    })
    showToast('Removed from "Waiting on you"', async () => {
      await saveSettings(prevSettings)
      await refreshAll()
    })
  }

  const muteWaitingSender = async (email: string) => {
    if (!settings || !email) return
    const lower = email.toLowerCase()
    const prevSettings = settings
    const prevList = settings.autopilot?.preDraftExcludedSenders || []
    const nextList = Array.from(new Set([...prevList, lower]))
    const nextAlways = (settings.autopilot?.preDraftAlwaysSenders || []).filter((s) => s.toLowerCase() !== lower)
    setWaitingItems((prev) => prev.filter((x) => (x.thread.latestFrom.email || '').toLowerCase() !== lower))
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
    showToast(`Won't show ${email} in "Waiting on you" or pre-drafts`, async () => {
      await saveSettings(prevSettings)
      await refreshAll()
    })
  }

  const signInThreads = threads.filter((t) => t.signInCode).slice(0, 2)
  const firstAccountName = accounts.find((a) => !a.isDemo)?.name?.trim().split(/\s+/)[0]
  const headingGreeting = firstAccountName ? `${greeting}, ${firstAccountName}` : greeting

  const focusedAccounts =
    activeAccountIds.length > 0 ? accounts.filter((a) => activeAccountIds.includes(a.id)) : []

  if (settings === null && accounts.length === 0) {
    return <TodayBriefSkeleton maxWidth={briefMaxWidth} />
  }

  if (accounts.length === 0) {
    return <EmptyAccountsWelcome />
  }

  return (
    <div
      ref={zoomRef}
      className={`relative flex h-full flex-1 flex-col overflow-y-auto py-10 ${readerWidthMode === 'wide' ? 'px-8' : 'px-12'}`}
    >
      {zoomBadge}
      <div className="mx-auto w-full" style={{ maxWidth: briefMaxWidth, zoom }}>
        <div className="flex flex-wrap items-center gap-2">
          <div className="text-[11px] font-semibold tracking-wider" style={{ color: 'var(--text-muted)' }}>
            {dateLabel}
          </div>
          {focusedAccounts.map((acc) => (
            <span
              key={acc.id}
              className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium"
              style={{ background: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}
            >
              <span className="h-2 w-2 rounded-full" style={{ background: acc.color }} />
              {acc.name}
            </span>
          ))}
        </div>
        <h1 className="mt-1.5 text-[28px] font-semibold tracking-tight">{headingGreeting}</h1>
        {(() => {
          const arrivingAccounts = getArrivingAccounts(accounts, activeAccountIds, accountSyncProgress)
          if (arrivingAccounts.length > 0 && threads.length === 0 && (counts.inbox || 0) === 0) {
            return (
              <p
                data-testid="today-brief-arriving"
                role="status"
                aria-live="polite"
                className="mt-1.5 text-[13.5px] tabular-nums"
                style={{ color: 'var(--text-secondary)' }}
              >
                {formatArrivingSummary(arrivingAccounts[0])}
              </p>
            )
          }
          return (
            <p className="mt-1.5 text-[13.5px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
              {counts.people || 0} conversation{counts.people === 1 ? '' : 's'} from people need you, and{' '}
              {counts.updates || 0} update{counts.updates === 1 ? '' : 's'} are unread.
            </p>
          )
        })()}

        {/* Primary Action Buttons (Exact Glassmail brief-dark layout) */}
        <div className="mt-5 flex flex-wrap items-center gap-2.5">
          <button
            onClick={() => setActiveView('triage')}
            className="inline-flex items-center gap-2 rounded-full px-5 py-2 text-[13.5px] font-semibold text-white transition hover:opacity-90"
            style={{ background: 'var(--accent-btn)' }}
          >
            <Inbox size={14} />
            Start triage
          </button>
          <button
            onClick={() => setAssistantOpen(true)}
            className="inline-flex items-center gap-2 rounded-full border px-4 py-2 text-[13.5px] font-medium transition hover:bg-[var(--bg-hover)]"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
          >
            <Sparkles size={14} style={{ color: 'var(--accent)' }} />
            Ask about my mail
          </button>
          <button
            onClick={() => setActiveView('calendar')}
            className="inline-flex items-center gap-2 rounded-full border px-4 py-2 text-[13.5px] font-medium transition hover:bg-[var(--bg-hover)]"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
          >
            <Calendar size={14} />
            Combined calendar
          </button>
        </div>

        {/* Agent CLI without background provider one-line status banner */}
        <AgentCliStatusBanner ai={settings?.ai} className="mt-4" />

        {/* Recent Sign-In Codes */}
        {signInThreads.length > 0 && (
          <div className="mt-7">
            <div className="mb-2 text-[12px] font-medium" style={{ color: 'var(--text-muted)' }}>
              Recent sign-in codes
            </div>
            <div className="flex flex-wrap gap-2">
              {signInThreads.map((t) => (
                <button
                  key={t.id}
                  onClick={async (e) => {
                    await window.glassmail.copyText(t.signInCode!.replace(/\s+/g, ''))
                    showCursorPill(e, 'Copied')
                  }}
                  className="inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)]"
                  style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
                  title={`Code from ${t.latestFrom.email}`}
                >
                  <span style={{ color: 'var(--text-secondary)' }}>{t.latestFrom.name || t.latestFrom.email}</span>
                  <span className="font-mono font-semibold" style={{ color: 'var(--accent-text)' }}>
                    {t.signInCode}
                  </span>
                  <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    from {t.latestFrom.email.split('@').pop()}
                  </span>
                  <Copy size={12} style={{ color: 'var(--text-muted)' }} />
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Today's Combined Calendar Schedule */}
        <div className="mt-8">
          <div className="mb-2.5 flex items-center justify-between">
            <span className="text-[12px] font-medium" style={{ color: 'var(--text-muted)' }}>
              Today & upcoming schedule ({mergedTodayEvents.length})
            </span>
            <button
              onClick={() => setActiveView('calendar')}
              className="text-[12px] font-medium hover:underline"
              style={{ color: 'var(--accent-text)' }}
            >
              Open calendar
            </button>
          </div>
          {mergedTodayEvents.length === 0 ? (
            <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
              Your schedule is clear for the next 48 hours.
            </p>
          ) : (
            <div className="space-y-1.5">
              {mergedTodayEvents.slice(0, 5).map((item) => {
                const ev = item.primary
                const meetingUrl = ev.meetingUrl && normalizeAnchorHttpHref(ev.meetingUrl)
                return (
                <div
                  key={ev.id}
                  onClick={() => openCalendarEvent(ev.id, ev.startAt)}
                  className="flex cursor-pointer items-center justify-between rounded-xl border px-3.5 py-2.5 transition hover:bg-[var(--bg-hover)]"
                  style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="h-7 w-1 shrink-0 rounded-full" style={{ background: ev.accountColor }} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[13.5px] font-medium">{ev.title}</span>
                        {item.occurrences.length > 1 && (
                          <span
                            className="inline-flex shrink-0 items-center gap-1"
                            title={item.occurrences.map((o) => o.calendarName || o.email).join(' · ')}
                          >
                            {item.occurrences.map((occ) => (
                              <span
                                key={occ.eventId}
                                className="h-1.5 w-1.5 rounded-full"
                                style={{ background: occ.color }}
                              />
                            ))}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                        {(() => {
                          const start = new Date(ev.startAt)
                          const nowDate = new Date()
                          const tomorrow = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1)
                          let dayPrefix = ''
                          if (start.toDateString() === tomorrow.toDateString()) {
                            dayPrefix = 'Tomorrow · '
                          } else if (start.toDateString() !== nowDate.toDateString()) {
                            dayPrefix = `${start.toLocaleDateString(regionLocale(), { weekday: 'short', month: 'short', day: 'numeric' })} · `
                          }
                          const timeRange = ev.allDay
                            ? 'All day'
                            : `${start.toLocaleTimeString(regionLocale(), { hour: 'numeric', minute: '2-digit' })} – ${new Date(ev.endAt).toLocaleTimeString(regionLocale(), { hour: 'numeric', minute: '2-digit' })}`
                          return `${dayPrefix}${timeRange}${ev.location ? ` · ${ev.location}` : ''}`
                        })()}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {(() => {
                      const prep = prepSummaries[ev.id]
                      if (!prep || prep.threadCount === 0) return null
                      return (
                        <span
                          data-testid="today-meeting-prep-pill"
                          className="hidden rounded-full px-2 py-0.5 text-[10.5px] font-medium tabular-nums sm:inline-flex"
                          style={{
                            background: prep.waitingOnYouCount > 0 ? 'var(--warning-soft)' : 'var(--bg-main)',
                            color: prep.waitingOnYouCount > 0 ? 'var(--warning)' : 'var(--text-secondary)'
                          }}
                          title={`Meeting prep: ${prep.summaryLine}`}
                        >
                          {prep.waitingOnYouCount > 0
                            ? `${prep.waitingOnYouCount} awaiting reply`
                            : `${prep.threadCount} thread${prep.threadCount === 1 ? '' : 's'}`}
                        </span>
                      )
                    })()}
                    {meetingUrl && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          void window.glassmail.openExternal(meetingUrl)
                        }}
                        title={`Opens ${meetingLinkHost(meetingUrl)}`}
                        className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium"
                        style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                      >
                        <Video size={11} /> Join
                      </button>
                    )}
                  </div>
                </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Waiting on you */}
        <div className="mt-8">
          <div className="mb-2.5 flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 text-[12px] font-medium" style={{ color: 'var(--text-muted)' }}>
              <span>Waiting on you ({waitingItems.length})</span>
              {aiCheckingWaiting && (
                <RefreshCw size={11} className="animate-spin" style={{ color: 'var(--accent)' }} />
              )}
            </span>
          </div>
          {loadingWaiting && waitingItems.length === 0 ? (
            <TodayWaitingSkeleton count={2} />
          ) : waitingItems.length === 0 ? (
            <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
              Nobody is waiting on a reply right now.
            </p>
          ) : (
            <div className="space-y-1">
              {waitingItems.map(({ thread: t, reason, aiVerified }) => (
                <div
                  key={t.id}
                  onClick={() => void selectThread(t.id)}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    const senderEmail = t.latestFrom.email
                    const senderName = t.latestFrom.name || senderEmail
                    setContextMenu({
                      x: e.clientX,
                      y: e.clientY,
                      items: [
                        {
                          label: 'Not waiting on me',
                          icon: <X size={13} />,
                          onClick: () => void dismissWaitingThread(t.id)
                        },
                        ...(senderEmail
                          ? [
                              {
                                label: `Never show ${senderName} here`,
                                icon: <Ban size={13} />,
                                onClick: () => void muteWaitingSender(senderEmail)
                              }
                            ]
                          : []),
                        { type: 'separator' as const },
                        ...(!aiUnconfigured
                          ? [
                              {
                                label: 'Draft reply with AI',
                                icon: <Sparkles size={13} />,
                                onClick: () => void requestDraftReply(t.id)
                              }
                            ]
                          : []),
                        {
                          label: 'Mark as read',
                          icon: <MailOpen size={13} />,
                          onClick: () => void setReadThreads([t.id], true)
                        },
                        {
                          label: 'Archive',
                          icon: <Archive size={13} />,
                          onClick: () => void archiveThreads([t.id])
                        }
                      ]
                    })
                  }}
                  className="group flex w-full cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-left transition hover:bg-[var(--bg-hover)]"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <AccountBadge icon={t.accountIcon} color={t.accountColor} size="xs" />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-[13.5px] font-medium">
                          {t.latestFrom.name || t.latestFrom.email}
                        </span>
                        {reason && (
                          <span
                            className="inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium"
                            style={{
                              background: aiVerified ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                              color: aiVerified ? 'var(--accent-text)' : 'var(--text-secondary)'
                            }}
                          >
                            {aiVerified && <Sparkles size={10} />}
                            {reason}
                          </span>
                        )}
                      </div>
                      <div className="truncate text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                        {t.subject}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="text-[11px] tabular-nums group-hover:hidden" style={{ color: 'var(--text-muted)' }}>
                      {new Date(t.lastMessageAt).toLocaleTimeString(regionLocale(), { hour: 'numeric', minute: '2-digit' })}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation()
                        void dismissWaitingThread(t.id)
                      }}
                      className="hidden rounded-lg p-1.5 transition hover:bg-[var(--bg-selected)] group-hover:inline-flex"
                      style={{ color: 'var(--text-muted)' }}
                      title="Not waiting on me (dismiss)"
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Waiting on others */}
        {counts.waiting ? (
          <div className="mt-7 flex items-center justify-between">
            <span className="text-[12px] font-medium" style={{ color: 'var(--text-muted)' }}>
              You&apos;re waiting on {counts.waiting} thread{counts.waiting === 1 ? '' : 's'}
            </span>
            <button
              onClick={() => void setActiveMailbox(activeMailbox === 'waiting' ? 'inbox' : 'waiting')}
              className="text-[12px] font-medium hover:underline"
              style={{ color: 'var(--accent-text)' }}
            >
              {activeMailbox === 'waiting' ? 'Back to Inbox' : 'See all'}
            </button>
          </div>
        ) : null}

        <div className="mt-10 flex items-center gap-4 text-[11px]" style={{ color: 'var(--text-muted)' }}>
          <span>
            <kbd className="rounded border px-1.5 py-0.5 text-[11px]" style={{ borderColor: 'var(--border-strong)' }}>
              J
            </kbd>{' '}
            <kbd className="rounded border px-1.5 py-0.5 text-[11px]" style={{ borderColor: 'var(--border-strong)' }}>
              K
            </kbd>{' '}
            Move
          </span>
          <span>
            <kbd className="rounded border px-1.5 py-0.5 text-[11px]" style={{ borderColor: 'var(--border-strong)' }}>
              C
            </kbd>{' '}
            Compose
          </span>
          <span>
            <kbd className="rounded border px-1.5 py-0.5 text-[11px]" style={{ borderColor: 'var(--border-strong)' }}>
              {modKeyPrefix}K
            </kbd>{' '}
            Commands
          </span>
        </div>
      </div>
      <ContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />
    </div>
  )
})
