import { regionLocale } from '../../../shared/region'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { plainTextToSafeHtml } from '../utils/sanitizeHtml'
import { deleteActionFor } from '../utils/gmailDelete'
import {
  formatLinkPreviewTitle,
  hasUrlUserInfo,
  normalizeAnchorHttpHref,
  trimTrailingUrlPunctuation
} from '../utils/linkify'
import {
  AlertTriangle,
  Archive,
  Bell,
  Calendar,
  CalendarPlus,
  CalendarX,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  FolderInput,
  CalendarClock,
  Forward,
  Home,
  Mail,
  MapPin,
  Paperclip,
  RefreshCw,
  Reply,
  ReplyAll,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  Star,
  Trash2,
  Users,
  Video
} from 'lucide-react'
import { registerInlineReplyDirtyCheck, useAppStore } from '../store/useAppStore'
import { usePaneZoom } from '../hooks/usePaneZoom'
import { EmailHtmlBody, type EmailBodyContextMenuInfo } from './EmailHtmlBody'
import { ContextMenu, type ContextMenuItem, type ContextMenuState } from './ContextMenu'
import { AccountBadge } from './AccountIcon'
import { AIDraftCard, buildAIDraftSendPayload, draftedFor } from './AIDraftCard'
import { AISetupCard, isRendererAIUnconfigured } from './AISetupCard'
import { AttachmentBar } from './AttachmentBar'
import { MessageFolderPill } from './MessageFolderPill'
import { isOpenDraft, latestMessageIndex } from '../utils/messageFolder'
import { ThreadReaderSkeleton } from './Skeletons'
import { buildReplyComposerState, messageToAnswer, replyRecipients } from '../utils/replyHelper'
import type {
  CalendarEvent,
  CalendarRsvpStatus,
  EmailAddress,
  Message,
  ThreadAISummary,
  ThreadPreDraft
} from '../../../shared/types'
import {
  deduplicateCalendarEventsById,
  findConflictingEvents,
  formatLocalDateInput,
  formatLocalTimeInput,
  formatTimeShort,
  meetingLinkHost,
  mergeConflictQueryWindows,
  mergeDuplicateEvents,
  normalizeEventTitleForMerge,
  type MergedCalendarEvent,
  type RichCalendarEvent
} from './calendar/eventUtils'
import {
  EventEditorModal,
  type EventEditorInitialValues,
  type EventEditorSubmitData
} from './calendar/EventEditorModal'
import { extractEventDraftFromSelection } from './calendar/selectionEventParser'
import { stripHiddenCharacters } from '../../../../packages/shared/src/classifier'
import { findOwnAnswerInThread, getInviteCardActions } from '../../../../packages/shared/src/invite-actions'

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

/** A time as the value of a `datetime-local` input, in this computer's own time zone. */
function toLocalInputValue(ms: number): string {
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export const ThreadReader: React.FC<{ isPopout?: boolean }> = React.memo(function ThreadReader({
  isPopout = false
}) {
  const {
    settings,
    accounts,
    selectedThreadId,
    selectedThread,
    storePreDraft,
    aiMeta,
    voiceProfiles,
    pendingSummarizeThreadId,
    pendingDraftThreadId,
    selectThread,
    runSearch,
    archiveThreads,
    trashThreads,
    deletePopoutThread,
    openMoveToPopover,
    moveToPopoverAnchorOpen,
    snoozeThreads,
    toggleStarThread,
    openComposer,
    queueSendWithUndo,
    askAssistantPrompt,
    clearPendingSummarize,
    clearPendingDraft,
    createReminder,
    openCalendarCreate,
    loadThreadAiMetaBatch,
    reclassifyThread,
    dismissPreDraft,
    createCalendarEventFromImplicit,
    confirmDialogOpen,
    openConfirm,
    saveSettings,
    openSettings,
    showToast,
    refreshAll,
    refreshTodayEvents
  } = useAppStore(
    useShallow((s) => ({
      settings: s.settings,
      accounts: s.accounts,
      selectedThreadId: s.selectedThreadId,
      selectedThread: s.selectedThread,
      storePreDraft: s.selectedThread
        ? s.preDrafts.find((p) => p.threadId === s.selectedThread!.id && p.status !== 'dismissed') || null
        : null,
      aiMeta: s.selectedThread ? s.threadAiMeta[s.selectedThread.id] : undefined,
      voiceProfiles: s.voiceProfiles,
      pendingSummarizeThreadId: s.pendingSummarizeThreadId,
      pendingDraftThreadId: s.pendingDraftThreadId,
      selectThread: s.selectThread,
      runSearch: s.runSearch,
      archiveThreads: s.archiveThreads,
      trashThreads: s.trashThreads,
      deletePopoutThread: s.deletePopoutThread,
      openMoveToPopover: s.openMoveToPopover,
      moveToPopoverAnchorOpen: Boolean(s.moveToPopover?.anchor),
      snoozeThreads: s.snoozeThreads,
      toggleStarThread: s.toggleStarThread,
      openComposer: s.openComposer,
      queueSendWithUndo: s.queueSendWithUndo,
      askAssistantPrompt: s.askAssistantPrompt,
      clearPendingSummarize: s.clearPendingSummarize,
      clearPendingDraft: s.clearPendingDraft,
      createReminder: s.createReminder,
      openCalendarCreate: s.openCalendarCreate,
      loadThreadAiMetaBatch: s.loadThreadAiMetaBatch,
      reclassifyThread: s.reclassifyThread,
      dismissPreDraft: s.dismissPreDraft,
      createCalendarEventFromImplicit: s.createCalendarEventFromImplicit,
      confirmDialogOpen: Boolean(s.confirmDialog),
      openConfirm: s.openConfirm,
      saveSettings: s.saveSettings,
      openSettings: s.openSettings,
      showToast: s.showToast,
      refreshAll: s.refreshAll,
      refreshTodayEvents: s.refreshTodayEvents
    }))
  )

  const readerWidthMode = settings?.readerWidth || 'comfortable'
  const readerMaxWidth =
    readerWidthMode === 'narrow' ? '640px' : readerWidthMode === 'wide' ? 'none' : '880px'
  // Keep incoming email HTML at native 1.0 scale across width modes so 600px newsletters
  // stay crisp without blurry horizontal overflow; manual zoom still works via usePaneZoom.
  const readerBodyScale = 1
  const { ref: zoomRef, zoom, zoomBadge } = usePaneZoom<HTMLDivElement>('reader')

  const [summary, setSummary] = useState<ThreadAISummary | null>(null)
  const [loadingSummary, setLoadingSummary] = useState(false)
  const [reclassifying, setReclassifying] = useState(false)
  const [addingImplicitEvent, setAddingImplicitEvent] = useState(false)
  const [addedImplicitThreadIds, setAddedImplicitThreadIds] = useState<Record<string, boolean>>({})
  // The thread a draft is being written for. Kept as an id so a draft finishing for one thread
  // cannot switch off the "Drafting reply…" card of the thread opened after it.
  const [draftingThreadId, setDraftingThreadId] = useState<string | null>(null)
  const [draftStreamRequestId, setDraftStreamRequestId] = useState<string | null>(null)
  const [draftError, setDraftError] = useState<{ message: string; retryable?: boolean } | null>(null)
  const [draftUnconfigured, setDraftUnconfigured] = useState(false)
  const [localPreDraft, setLocalPreDraft] = useState<ThreadPreDraft | null>(null)
  const [editablePreDraftBody, setEditablePreDraftBody] = useState('')
  const [selectedVoiceId, setSelectedVoiceId] = useState<string | undefined>(undefined)
  const [showSnoozeMenu, setShowSnoozeMenu] = useState(false)
  const [showRemindMenu, setShowRemindMenu] = useState(false)
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const [expandedMsgIds, setExpandedMsgIds] = useState<Record<string, boolean>>({})
  const [manuallyExpandedIds, setManuallyExpandedIds] = useState<Record<string, boolean>>({})
  // Cancelled-meeting cards: the message being removed from the calendar, and those already removed
  const [removingInviteId, setRemovingInviteId] = useState<string | null>(null)
  const [removedInviteIds, setRemovedInviteIds] = useState<Record<string, boolean>>({})
  const [rsvpBusyKey, setRsvpBusyKey] = useState<string | null>(null)
  // The small form under an invite card: proposing another time, or forwarding the invite
  const [inviteForm, setInviteForm] = useState<{ messageId: string; kind: 'propose' | 'forward' } | null>(null)
  const [proposeStart, setProposeStart] = useState('')
  const [proposeEnd, setProposeEnd] = useState('')
  const [inviteFormNote, setInviteFormNote] = useState('')
  const [forwardTo, setForwardTo] = useState('')
  const [inviteFormBusy, setInviteFormBusy] = useState(false)
  const [isScrolled, setIsScrolled] = useState(false)
  const [threadCalendarEvents, setThreadCalendarEvents] = useState<CalendarEvent[]>([])
  const [implicitEditorState, setImplicitEditorState] = useState<{
    threadId: string
    initialValues: EventEditorInitialValues
  } | null>(null)

  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const draftCardRef = useRef<HTMLDivElement | null>(null)
  const latestMsgRef = useRef<HTMLElement | null>(null)
  const initializedThreadIdRef = useRef<string | null>(null)
  const activeDraftRequestIdRef = useRef<string | null>(null)

  const effectiveSummary = summary || aiMeta?.summary || null
  const loadingDraft = Boolean(selectedThread) && draftingThreadId === selectedThread?.id

  const accountPriority = useMemo(() => new Map(accounts.map((a, idx) => [a.id, idx])), [accounts])
  const mergedThreadCalendarEvents = useMemo(
    () => mergeDuplicateEvents(threadCalendarEvents as RichCalendarEvent[], accountPriority),
    [threadCalendarEvents, accountPriority]
  )

  // Fetch cross-account calendar events around any .ics invites or implicit event in this thread
  useEffect(() => {
    if (!selectedThread) {
      setThreadCalendarEvents([])
      return
    }
    const windows: { startAt: number; endAt: number }[] = []
    for (const msg of selectedThread.messages) {
      const inv = msg.calendarInvite
      if (!inv || inv.allDay || inv.status === 'CANCELLED' || inv.method === 'CANCEL') continue
      const s = Date.parse(inv.startIso)
      if (!Number.isFinite(s)) continue
      const parsedEnd = Date.parse(inv.endIso)
      const e = Number.isFinite(parsedEnd) && parsedEnd > s ? parsedEnd : s + 60 * 60_000
      windows.push({ startAt: s, endAt: e })
    }
    if (aiMeta?.implicitEvent && !aiMeta.implicitEvent.addedEventId) {
      const s = Date.parse(aiMeta.implicitEvent.startIso)
      if (Number.isFinite(s)) {
        const parsedEnd = aiMeta.implicitEvent.endIso ? Date.parse(aiMeta.implicitEvent.endIso) : NaN
        const e = Number.isFinite(parsedEnd) && parsedEnd > s ? parsedEnd : s + 60 * 60_000
        windows.push({ startAt: s, endAt: e })
      }
    }
    const merged = mergeConflictQueryWindows(windows)
    if (merged.length === 0) {
      setThreadCalendarEvents([])
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const batches = await Promise.all(
          merged.map((w) => window.glassmail.listCalendarEvents(w.start, w.end))
        )
        if (!cancelled) setThreadCalendarEvents(deduplicateCalendarEventsById(batches))
      } catch {
        if (!cancelled) setThreadCalendarEvents([])
      }
    })()
    return () => {
      cancelled = true
    }
  }, [
    selectedThread?.id,
    selectedThread?.messages.length,
    aiMeta?.implicitEvent?.startIso,
    aiMeta?.implicitEvent?.endIso,
    aiMeta?.implicitEvent?.addedEventId
  ])

  const getConflictsForWindow = (
    startAt: number,
    endAt: number,
    opts?: { excludeEventId?: string; summary?: string }
  ): MergedCalendarEvent[] => {
    const raw = findConflictingEvents(
      {
        startAt,
        endAt,
        allDay: false,
        excludeEventIds: opts?.excludeEventId ? [opts.excludeEventId] : []
      },
      mergedThreadCalendarEvents
    )
    if (!opts?.summary) return raw
    const normSummary = normalizeEventTitleForMerge(opts.summary)
    return raw.filter((item) => {
      const sameTitle = normalizeEventTitleForMerge(item.primary.title) === normSummary
      const sameTime =
        Math.abs(item.primary.startAt - startAt) <= 5 * 60_000 &&
        Math.abs(item.primary.endAt - endAt) <= 5 * 60_000
      return !(sameTitle && sameTime)
    })
  }

  const renderConflictWarning = (conflicts: MergedCalendarEvent[], sourceAccountId: string) => {
    if (conflicts.length === 0) return null
    const first = conflicts[0]
    const isCrossAccount = conflicts.some((c) => {
      const accIds = c.occurrences.length > 0 ? c.occurrences.map((o) => o.accountId) : [c.primary.accountId]
      return accIds.some((id) => id !== sourceAccountId)
    })
    const firstAccount = accounts.find((a) => a.id === first.primary.accountId)
    const accountLabel = firstAccount?.name || first.primary.calendarName || first.primary.accountEmail
    return (
      <div
        className="mt-2 flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px]"
        style={{
          background: 'var(--warning-soft, color-mix(in srgb, var(--warning, #f5b841) 12%, transparent))',
          borderColor: 'var(--warning-border, color-mix(in srgb, var(--warning, #f5b841) 34%, transparent))',
          color: 'var(--text-primary)'
        }}
        role="status"
      >
        <AlertTriangle size={13} className="shrink-0" style={{ color: 'var(--warning, #e5a424)' }} />
        <span className="min-w-0 truncate">
          <span className="font-semibold">
            {isCrossAccount ? 'Cross-account conflict' : 'Schedule conflict'}:
          </span>{' '}
          {first.primary.title} ({formatTimeShort(first.primary.startAt)} – {formatTimeShort(first.primary.endAt)}
          {accountLabel ? ` · ${accountLabel}` : ''})
          {conflicts.length > 1 ? ` +${conflicts.length - 1} more` : ''}
        </span>
      </div>
    )
  }

  const activePreDraft =
    localPreDraft && localPreDraft.threadId === selectedThread?.id && localPreDraft.status !== 'dismissed'
      ? localPreDraft
      : storePreDraft

  useEffect(() => {
    setEditablePreDraftBody(activePreDraft?.body || '')
  }, [activePreDraft?.threadId, activePreDraft?.body])

  // Text typed into this reader and not sent: an edited AI draft, or a note on an invite form
  const inlineReplyDirtyRef = useRef(false)
  inlineReplyDirtyRef.current = Boolean(
    (activePreDraft && editablePreDraftBody.trim() && editablePreDraftBody !== activePreDraft.body) ||
      (inviteForm && (inviteFormNote.trim() || forwardTo.trim()))
  )
  useEffect(() => {
    if (!isPopout) return
    registerInlineReplyDirtyCheck(() => inlineReplyDirtyRef.current)
    return () => registerInlineReplyDirtyCheck(null)
  }, [isPopout])

  useEffect(() => {
    setSummary(null)
    setLoadingSummary(false)
    setReclassifying(false)
    setAddingImplicitEvent(false)
    setLocalPreDraft(null)
    setDraftStreamRequestId(null)
    setDraftError(null)
    setDraftUnconfigured(false)
    activeDraftRequestIdRef.current = null
    setShowSnoozeMenu(false)
    setShowRemindMenu(false)
    setContextMenu(null)
    setImplicitEditorState(null)
    setRsvpBusyKey(null)
    setIsScrolled(false)
    setManuallyExpandedIds({})
  }, [selectedThread?.id])

  const generateAIDraft = async (voiceProfileId?: string) => {
    if (!selectedThread) return
    setDraftError(null)
    setDraftStreamRequestId(null)
    if (isRendererAIUnconfigured(settings?.ai)) {
      setDraftUnconfigured(true)
      return
    }
    setDraftUnconfigured(false)
    const threadId = selectedThread.id
    const requestId = `draft-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    activeDraftRequestIdRef.current = requestId
    setDraftStreamRequestId(requestId)
    setDraftingThreadId(threadId)
    try {
      const res = await window.glassmail.generatePreDraft({
        threadId,
        accountId: selectedThread.accountId,
        voiceProfileId: voiceProfileId ?? selectedVoiceId,
        requestId
      })
      if (activeDraftRequestIdRef.current !== requestId) return
      if (res.unconfigured) {
        setDraftUnconfigured(true)
      } else if (res.ok && res.preDraft) {
        setLocalPreDraft(res.preDraft)
        await refreshAll()
      } else {
        setDraftError({
          message: res.error || 'Could not generate AI draft',
          retryable: res.retryable
        })
      }
    } catch (err) {
      if (activeDraftRequestIdRef.current !== requestId) return
      setDraftError({
        message: err instanceof Error ? err.message : 'Could not generate AI draft',
        retryable: true
      })
    } finally {
      if (activeDraftRequestIdRef.current === requestId) {
        activeDraftRequestIdRef.current = null
      }
      setDraftStreamRequestId((cur) => (cur === requestId ? null : cur))
      setDraftingThreadId((cur) => (cur === threadId ? null : cur))
    }
  }

  useEffect(() => {
    if (!selectedThread || pendingDraftThreadId !== selectedThread.id) return
    clearPendingDraft()
    void generateAIDraft()
  }, [selectedThread?.id, pendingDraftThreadId])

  // The draft card sits above the messages, and a long conversation opens scrolled down to its
  // newest message, so bring the card into view when a draft is asked for.
  useEffect(() => {
    if (loadingDraft) draftCardRef.current?.scrollIntoView({ block: 'nearest', behavior: 'auto' })
  }, [selectedThread?.id, loadingDraft])

  // Collapse older read messages by default and scroll directly to the latest message on thread open
  useEffect(() => {
    if (!selectedThread) {
      initializedThreadIdRef.current = null
      return
    }
    if (initializedThreadIdRef.current === selectedThread.id) return
    initializedThreadIdRef.current = selectedThread.id

    const msgs = selectedThread.messages
    const latestIdxForInit = latestMessageIndex(msgs)
    const nextExpanded: Record<string, boolean> = {}
    msgs.forEach((m, idx) => {
      const isLatest = idx === latestIdxForInit
      nextExpanded[m.id] = msgs.length <= 1 || isLatest || !m.isRead
    })
    setExpandedMsgIds(nextExpanded)

    let raf2: number | undefined
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (draftCardRef.current) {
          // A reply draft is waiting (or being written) above the messages: show that first
          draftCardRef.current.scrollIntoView?.({ block: 'nearest', behavior: 'auto' })
        } else if (msgs.length > 1 && latestMsgRef.current) {
          latestMsgRef.current.scrollIntoView?.({ block: 'start', behavior: 'auto' })
        } else if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = 0
        }
      })
    })
    return () => {
      cancelAnimationFrame(raf1)
      if (raf2 !== undefined) cancelAnimationFrame(raf2)
    }
  }, [selectedThread])

  useEffect(() => {
    if (!selectedThread || pendingSummarizeThreadId !== selectedThread.id) return
    clearPendingSummarize()
    const cached = aiMeta?.summary
    if (cached) {
      setSummary(cached)
      return
    }
    void (async () => {
      setLoadingSummary(true)
      try {
        const res = await window.glassmail.summarizeThread(selectedThread.id, false)
        setSummary(res)
      } finally {
        setLoadingSummary(false)
      }
    })()
  }, [selectedThread?.id, pendingSummarizeThreadId])

  if (selectedThreadId && (!selectedThread || selectedThread.id !== selectedThreadId)) {
    return <ThreadReaderSkeleton readerMaxWidth={readerMaxWidth} isPopout={isPopout} />
  }

  if (!selectedThread) return null

  const deleteAction = deleteActionFor([selectedThread], accounts)
  const deleteLabel = deleteAction === 'trash' ? 'Move to Trash' : 'Delete'
  const deleteOpenThread = () => (isPopout ? deletePopoutThread() : trashThreads([selectedThread.id]))

  const latestIdx = latestMessageIndex(selectedThread.messages)
  const latestMsg = messageToAnswer(selectedThread.messages)
  const draftMessage = draftedFor(selectedThread, loadingDraft ? null : activePreDraft)

  const handleSummarize = async (forceRefresh = false) => {
    if (!forceRefresh && aiMeta?.summary && !summary) {
      setSummary(aiMeta.summary)
      return
    }
    setLoadingSummary(true)
    try {
      const res = await window.glassmail.summarizeThread(selectedThread.id, forceRefresh)
      setSummary(res)
    } finally {
      setLoadingSummary(false)
    }
  }

  const handleReclassify = async () => {
    if (reclassifying) return
    setReclassifying(true)
    try {
      const updated = await reclassifyThread(selectedThread.id)
      if (updated) {
        showToast(`Re-classified as "${updated.bundle}"`, undefined, 2500)
      } else {
        showToast('Fast Sorter is unavailable or disabled', undefined, 3000)
      }
    } finally {
      setReclassifying(false)
    }
  }

  const handleReply = (mode: 'reply' | 'replyAll' | 'forward', targetMsg?: Message) => {
    openComposer(buildReplyComposerState(selectedThread, mode, targetMsg || latestMsg))
  }

  const latestDraftMsg = [...selectedThread.messages].reverse().find(isOpenDraft)

  const buildDraftComposerState = (m: Message) => ({
    mode: (selectedThread.messages.length > 1 ? 'reply' : 'new') as 'reply' | 'new',
    accountId: selectedThread.accountId,
    to: m.to.map((p) => p.email).filter(Boolean).join(', '),
    cc: m.cc.map((p) => p.email).filter(Boolean).join(', '),
    bcc: m.bcc.map((p) => p.email).filter(Boolean).join(', '),
    subject: m.subject || selectedThread.subject,
    body: m.bodyText || '',
    bodyHtml: m.bodyHtml || undefined,
    replyToThreadId: selectedThread.messages.length > 1 ? selectedThread.id : undefined,
    replyToMessageId: selectedThread.messages.length > 1 ? messageToAnswer(selectedThread.messages)?.messageIdHeader : undefined,
    draftThreadId: selectedThread.messages.length === 1 ? selectedThread.id : undefined,
    draftRemoteId: m.remoteId,
    attachments: m.attachments
      .filter((a) => !a.isInline)
      .map((a) => ({
        id: a.id,
        filename: a.filename,
        mimeType: a.mimeType,
        size: a.size,
        localPath: a.localPath,
        remoteMessageId: m.remoteId,
        remoteAttachmentId: a.remoteAttachmentId
      }))
  })

  const openDraftInComposer = (m: Message) => {
    openComposer(buildDraftComposerState(m))
  }

  const sendDraftDirectly = (m: Message) => {
    const to = m.to.map((p) => p.email.trim()).filter((e) => e.includes('@'))
    if (to.length === 0) {
      openDraftInComposer(m)
      showToast('Add a recipient before sending', undefined, 3000)
      return
    }
    const cc = m.cc.map((p) => p.email.trim()).filter((e) => e.includes('@'))
    const bcc = m.bcc.map((p) => p.email.trim()).filter((e) => e.includes('@'))
    const draftRestore = buildDraftComposerState(m)
    const payload = {
      accountId: selectedThread.accountId,
      to,
      cc,
      bcc,
      subject: m.subject || selectedThread.subject || '(No subject)',
      bodyHtml: m.bodyHtml || plainTextToSafeHtml(m.bodyText || ''),
      bodyText: m.bodyText || '',
      threadId: selectedThread.messages.length > 1 ? selectedThread.id : undefined,
      draftThreadId: selectedThread.messages.length === 1 ? selectedThread.id : undefined,
      draftRemoteId: m.remoteId,
      attachments: draftRestore.attachments
    }
    queueSendWithUndo(payload, draftRestore, settings?.undoSendSeconds ?? 5)
  }

  const allExpanded =
    selectedThread.messages.length > 1 && selectedThread.messages.every((m) => expandedMsgIds[m.id] !== false)

  const toggleExpandAll = () => {
    const latestIdxForToggle = latestMessageIndex(selectedThread.messages)
    const next: Record<string, boolean> = {}
    selectedThread.messages.forEach((m, idx) => {
      next[m.id] = allExpanded ? idx === latestIdxForToggle : true
    })
    setManuallyExpandedIds({})
    setExpandedMsgIds(next)
  }

  const handleSnoozeOption = (hours: number, label: string) => {
    setShowSnoozeMenu(false)
    void snoozeThreads([selectedThread.id], Date.now() + hours * 3600_000, label)
  }

  const openAddressMenu = (e: React.MouseEvent, addr: EmailAddress) => {
    if (!addr.email) return
    e.preventDefault()
    e.stopPropagation()
    const display = addr.name || addr.email
    const headerLabel =
      addr.name && addr.name.trim().toLowerCase() !== addr.email.trim().toLowerCase()
        ? `${addr.name} <${addr.email}>`
        : addr.email
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { type: 'header', label: headerLabel },
        {
          label: `Email ${display}`,
          icon: <Mail size={13} />,
          onClick: () =>
            openComposer({
              mode: 'new',
              accountId: selectedThread.accountId,
              to: addr.email
            })
        },
        {
          label: `Copy ${addr.email}`,
          icon: <Copy size={13} />,
          onClick: async () => {
            await window.glassmail.copyText(addr.email, 'Copied email address')
            showToast(`Copied ${addr.email}`, undefined, 2500)
          }
        },
        {
          label: `Find all emails from ${display}`,
          icon: <Search size={13} />,
          onClick: () => void runSearch(`from:${addr.email}`)
        }
      ]
    })
  }

  const handleBodyContextMenu = (info: EmailBodyContextMenuInfo) => {
    const items: ContextMenuItem[] = []

    if (info.linkUrl) {
      const isMailto = /^mailto:/i.test(info.linkUrl)
      const mailtoAddr = isMailto ? info.linkUrl.replace(/^mailto:/i, '').split('?')[0] : ''
      if (isMailto) {
        items.push(
          {
            label: `Email ${mailtoAddr}`,
            icon: <Mail size={13} />,
            onClick: () => openComposer({ mode: 'new', accountId: selectedThread.accountId, to: mailtoAddr })
          },
          {
            label: 'Copy email address',
            icon: <Copy size={13} />,
            onClick: async () => {
              await window.glassmail.copyText(mailtoAddr, 'Copied link')
              showToast(`Copied ${mailtoAddr}`, undefined, 2500)
            }
          }
        )
      } else {
        const previewTitle = formatLinkPreviewTitle(info.linkUrl)
        const safeHref = normalizeAnchorHttpHref(info.linkUrl)
        if (previewTitle) {
          items.push({ type: 'header', label: previewTitle })
        }
        if (safeHref) {
          items.push({
            label: 'Open link in browser',
            icon: <ExternalLink size={13} />,
            onClick: () => void window.glassmail.openExternal(safeHref)
          })
        }
        items.push({
          label: 'Copy link address',
          icon: <Copy size={13} />,
          onClick: async () => {
            await window.glassmail.copyText(info.linkUrl!, 'Copied link')
            showToast('Copied link address', undefined, 2500)
          }
        })
      }
    }

    if (info.selectedText) {
      if (items.length > 0) items.push({ type: 'separator' })
      const snippet = info.selectedText.length > 140 ? `${info.selectedText.slice(0, 140)}…` : info.selectedText
      items.push(
        {
          label: 'Copy',
          icon: <Copy size={13} />,
          shortcut: 'Ctrl+C',
          onClick: async () => {
            await window.glassmail.copyText(info.selectedText, 'Copied selection')
            showToast('Copied text', undefined, 2000)
          }
        },
        {
          label: 'Search in EveryBox',
          icon: <Search size={13} />,
          onClick: () => void runSearch(info.selectedText.slice(0, 120))
        },
        {
          label: 'Ask EveryBox AI about this…',
          icon: <Sparkles size={13} />,
          onClick: () =>
            askAssistantPrompt('Explain or summarize what I need to know about the text I selected in this email.', {
              subject: selectedThread.subject,
              text: snippet
            })
        },
        {
          label: 'Create calendar event from selection',
          icon: <CalendarPlus size={13} />,
          onClick: () => {
            const extracted = extractEventDraftFromSelection(
              info.selectedText,
              selectedThread.lastMessageAt || Date.now()
            )
            openCalendarCreate({
              accountId: selectedThread.accountId,
              title: selectedThread.subject || snippet.slice(0, 60),
              description: info.selectedText,
              dateStr: extracted.dateStr,
              startTime: extracted.startTime,
              endTime: extracted.endTime,
              ...(extracted.location ? { location: extracted.location } : {})
            })
          }
        }
      )
    }

    if (items.length === 0) {
      items.push(
        {
          label: 'Reply',
          icon: <Reply size={13} />,
          shortcut: 'R',
          onClick: () => handleReply('reply')
        },
        {
          label: 'Reply all',
          icon: <ReplyAll size={13} />,
          onClick: () => handleReply('replyAll')
        },
        {
          label: 'Forward',
          icon: <Forward size={13} />,
          onClick: () => handleReply('forward')
        },
        { type: 'separator' },
        {
          label: 'Summarize with AI',
          icon: <Sparkles size={13} />,
          onClick: () => void handleSummarize()
        },
        {
          label: 'Copy subject',
          icon: <Copy size={13} />,
          onClick: async () => {
            await window.glassmail.copyText(selectedThread.subject, 'Copied subject')
            showToast('Copied subject', undefined, 2500)
          }
        }
      )
    }

    setContextMenu({ x: info.x, y: info.y, items })
  }

  const actionPill =
    'group inline-flex h-8 items-center gap-2 rounded-full px-2.5 @[680px]:px-3.5 text-[12px] font-medium text-[var(--text-primary)] transition-colors duration-150 hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)] data-[open]:bg-[var(--accent-soft)] data-[open]:text-[var(--accent-text)]'
  const actionIcon =
    'shrink-0 text-[var(--text-secondary)] transition-colors duration-150 group-hover:text-current group-data-[open]:text-current'
  const roundAction =
    'inline-flex h-[40px] w-[40px] shrink-0 items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] transition-colors duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'

  return (
    <div
      ref={zoomRef}
      data-reading-pane="true"
      className="@container relative flex h-full flex-1 flex-col overflow-hidden"
      style={{ background: 'var(--bg-main)' }}
    >
      {zoomBadge}
      {/* Distilled Labeled Action Bar (stays single-row when narrow or AI Assistant is open) */}
      <div
        data-reader-toolbar="true"
        data-scrolled={isScrolled ? 'true' : 'false'}
        className="relative z-10 flex flex-nowrap items-center justify-between gap-3 border-b px-4 py-2.5 transition-[border-color,box-shadow] duration-150 @[680px]:px-5"
        style={{
          borderColor: isScrolled ? 'var(--border-strong)' : 'var(--border-subtle)',
          boxShadow: isScrolled ? '0 4px 12px -4px rgba(0, 0, 0, 0.14)' : 'none'
        }}
      >
        <div className="flex min-w-0 shrink-0 items-center gap-2">
          {!isPopout && (
            <>
              <button
                type="button"
                onClick={() => void selectThread(null)}
                className={roundAction}
                title="Back to Inbox Home (Today Brief)"
                aria-label="Back to Inbox Home"
              >
                <Home size={16} />
              </button>
            </>
          )}

          <div
            className="flex items-center gap-0.5 rounded-full border p-[3px]"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
          >
            <button
              type="button"
              onClick={() => void archiveThreads([selectedThread.id], isPopout ? { isPopout: true } : undefined)}
              className={actionPill}
              title="Archive (E)"
              aria-label="Archive"
            >
              <Archive size={16} className={actionIcon} />
              <span className="hidden @[680px]:inline">Archive</span>
            </button>

            <button
              type="button"
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect()
                setShowRemindMenu(false)
                setShowSnoozeMenu(false)
                openMoveToPopover([selectedThread.id], selectedThread.accountId, {
                  left: rect.left,
                  top: rect.bottom + 6
                })
              }}
              className={actionPill}
              data-open={moveToPopoverAnchorOpen ? '' : undefined}
              title="Move to folder (V)"
              aria-label="Move to folder"
              aria-haspopup="dialog"
              aria-expanded={moveToPopoverAnchorOpen}
            >
              <FolderInput size={16} className={actionIcon} />
              <span className="hidden @[680px]:inline">Move</span>
            </button>

            {deleteAction !== 'none' && (
              <button
                type="button"
                onClick={() => void deleteOpenThread()}
                className={`${actionPill} hover:!bg-[color-mix(in_srgb,var(--danger)_14%,transparent)] hover:!text-[var(--danger)]`}
                title={deleteLabel}
                aria-label={deleteLabel}
              >
                <Trash2 size={16} className={actionIcon} />
                <span className="hidden @[680px]:inline">{deleteLabel}</span>
              </button>
            )}

            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setShowRemindMenu((v) => !v)
                  setShowSnoozeMenu(false)
                }}
                className={actionPill}
                data-open={showRemindMenu ? '' : undefined}
                title="Set Reminder"
                aria-label="Set Reminder"
                aria-expanded={showRemindMenu}
              >
                <Bell size={16} className={actionIcon} />
                <span className="hidden @[680px]:inline">Remind</span>
              </button>
              {showRemindMenu && (
                <div
                  className="surface-pop absolute left-0 top-11 z-30 w-60 rounded-xl border p-1.5 shadow-xl"
                  style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
                >
                  {[
                    { label: 'In 10 minutes', dueAt: Date.now() + 10 * 60_000, noReply: false },
                    { label: 'In 30 minutes', dueAt: Date.now() + 30 * 60_000, noReply: false },
                    { label: 'In 1 hour', dueAt: Date.now() + 60 * 60_000, noReply: false },
                    {
                      label: 'Tomorrow morning',
                      dueAt: new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate() + 1, 9, 0, 0).getTime(),
                      noReply: false
                    },
                    {
                      label: 'Next week',
                      dueAt: new Date(
                        new Date().getFullYear(),
                        new Date().getMonth(),
                        new Date().getDate() + ((1 - new Date().getDay() + 7) % 7 || 7),
                        9,
                        0,
                        0
                      ).getTime(),
                      noReply: false
                    },
                    { label: 'In 2 days if no reply', dueAt: Date.now() + 48 * 3600_000, noReply: true }
                  ].map((opt) => (
                    <button
                      key={opt.label}
                      type="button"
                      onClick={() => {
                        setShowRemindMenu(false)
                        void createReminder({
                          accountId: selectedThread.accountId,
                          threadId: selectedThread.id,
                          threadSubject: selectedThread.subject,
                          threadSender: latestMsg?.from.name || latestMsg?.from.email,
                          title: opt.noReply ? `Follow up: ${selectedThread.subject}` : selectedThread.subject,
                          dueAt: opt.dueAt,
                          onlyIfNoReply: opt.noReply
                        })
                      }}
                      className="block w-full rounded-lg px-3 py-2 text-left text-[13px] transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setShowSnoozeMenu((v) => !v)
                  setShowRemindMenu(false)
                }}
                className={actionPill}
                data-open={showSnoozeMenu ? '' : undefined}
                title="Snooze (H)"
                aria-label="Snooze"
                aria-expanded={showSnoozeMenu}
              >
                <Clock size={16} className={actionIcon} />
                <span className="hidden @[680px]:inline">Snooze</span>
              </button>
              {showSnoozeMenu && (
                <div
                  className="surface-pop absolute left-0 top-11 z-30 w-56 rounded-xl border p-1.5 shadow-xl"
                  style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
                >
                  <button
                    type="button"
                    onClick={() => handleSnoozeOption(3, 'Later today')}
                    className="block w-full rounded-lg px-3 py-2 text-left text-[13px] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    Later today (+3h)
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSnoozeOption(24, 'Tomorrow')}
                    className="block w-full rounded-lg px-3 py-2 text-left text-[13px] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    Tomorrow morning
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSnoozeOption(24 * 3, 'In 3 days')}
                    className="block w-full rounded-lg px-3 py-2 text-left text-[13px] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    In 3 days
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSnoozeOption(24 * 7, 'Next week')}
                    className="block w-full rounded-lg px-3 py-2 text-left text-[13px] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    Next week
                  </button>
                </div>
              )}
            </div>

          </div>

          <button
            type="button"
            onClick={() => void toggleStarThread(selectedThread.id, selectedThread.isStarred)}
            className={roundAction}
            title={selectedThread.isStarred ? 'Unstar (S)' : 'Star (S)'}
            aria-label={selectedThread.isStarred ? 'Unstar conversation' : 'Star conversation'}
            aria-pressed={selectedThread.isStarred}
          >
            <Star
              size={16}
              fill={selectedThread.isStarred ? 'var(--star, #f5b841)' : 'none'}
              style={{ color: selectedThread.isStarred ? 'var(--star, #f5b841)' : 'var(--text-secondary)' }}
            />
          </button>
          {latestDraftMsg && (
            <div className="flex items-center gap-1.5">
              {latestDraftMsg.to.some((p) => p.email?.includes('@')) && (
                <button
                  type="button"
                  onClick={() => sendDraftDirectly(latestDraftMsg)}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[12px] font-semibold text-white transition hover:opacity-90"
                  style={{ background: 'var(--accent-btn)' }}
                  title="Send this draft now"
                >
                  <Send size={13} />
                  <span>Send Draft</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => openDraftInComposer(latestDraftMsg)}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
                style={{
                  borderColor: 'var(--border-strong)',
                  background: 'var(--bg-elevated)',
                  color: 'var(--text-primary)'
                }}
                title="Open draft in composer to edit before sending"
              >
                <span>Edit Draft</span>
              </button>
            </div>
          )}
        </div>

        <div className="flex min-w-0 items-center gap-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>
          {selectedThread.trackersBlocked > 0 && (
            <span className="hidden @[800px]:inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5" style={{ background: 'var(--bg-elevated)' }}>
              <ShieldCheck size={13} style={{ color: 'var(--success)' }} />
              {selectedThread.trackersBlocked} tracker{selectedThread.trackersBlocked === 1 ? '' : 's'} blocked
            </span>
          )}
          <span className="inline-flex min-w-0 items-center gap-1.5" title={selectedThread.accountEmail}>
            <AccountBadge icon={selectedThread.accountIcon} color={selectedThread.accountColor} size="xs" />
            <span className="hidden truncate @[800px]:inline">{selectedThread.accountEmail}</span>
          </span>
          {!isPopout && (
            <button
              type="button"
              onClick={() => void window.glassmail.openThreadWindow(selectedThread.id)}
              className="inline-flex items-center justify-center rounded-lg p-1.5 transition hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-secondary)' }}
              title="Open in new window"
              aria-label="Open in new window"
            >
              <ExternalLink size={14} />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Thread Content */}
      <div
        ref={scrollContainerRef}
        onScroll={(e) => setIsScrolled(e.currentTarget.scrollTop > 4)}
        className={`flex-1 overflow-y-auto py-6 ${readerWidthMode === 'wide' ? 'px-6' : 'px-8'}`}
      >
        <div className="mx-auto w-full" style={{ maxWidth: readerMaxWidth, zoom }}>
          {/* Subject & Participant Metadata */}
          <h1 className="text-[20px] font-semibold leading-snug tracking-tight">{selectedThread.subject}</h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
            <span>
              {selectedThread.participants
                // The reader's own address, next to the other person's name, reads as if it were theirs
                .filter((p, _i, all) => {
                  const own = (email: string): boolean => accounts.some((a) => a.email.toLowerCase() === email.toLowerCase())
                  return !own(p.email) || all.every((other) => own(other.email))
                })
                .map((p) => p.name || p.email)
                .filter((v, i, a) => a.indexOf(v) === i)
                .slice(0, 4)
                .join(', ')}
            </span>
            <span
              className="rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums"
              style={{ background: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
            >
              {selectedThread.messageCount} message{selectedThread.messageCount === 1 ? '' : 's'}
            </span>
          </div>

          {/* Quiet Secondary AI & Thread Utility Strip */}
          <div
            data-reader-utility-strip="true"
            className="mt-2.5 flex flex-wrap items-center gap-2"
          >
            <div
              className="inline-flex flex-wrap items-center gap-0.5 rounded-full border p-0.5"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
            >
              <button
                type="button"
                onClick={() => void handleSummarize(Boolean(effectiveSummary))}
                disabled={loadingSummary}
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                style={{ color: 'var(--accent-text)' }}
                title={effectiveSummary ? 'Refresh AI summary' : 'Summarize this thread'}
              >
                <Sparkles size={12} />
                {loadingSummary ? 'Summarizing…' : effectiveSummary ? 'Refresh Summary' : 'Summarize'}
              </button>
              <button
                type="button"
                onClick={() => void handleReclassify()}
                disabled={reclassifying}
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                style={{ color: 'var(--text-secondary)' }}
                title="Re-classify thread with Fast Sorter"
                aria-label="Re-classify thread"
              >
                <RefreshCw size={11} className={reclassifying ? 'animate-spin' : ''} />
                <span>{reclassifying ? 'Classifying…' : 'Re-classify'}</span>
              </button>
              {selectedThread.messages.length > 1 && (
                <button
                  type="button"
                  onClick={toggleExpandAll}
                  className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {allExpanded ? 'Collapse older' : `Expand all (${selectedThread.messages.length})`}
                </button>
              )}
            </div>
            {!(loadingDraft || activePreDraft) && (
              <button
                type="button"
                onClick={() => void generateAIDraft()}
                disabled={loadingDraft}
                className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-medium transition hover:opacity-85 disabled:opacity-50"
                style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
              >
                <Sparkles size={12} />
                Draft Reply with AI
              </button>
            )}
          </div>

          {/* AI Draft Ready Card (from hover button or Background Pre-Drafts) */}
          {draftUnconfigured ? (
            <div ref={draftCardRef} className="mt-4">
              <AISetupCard
                compact
                onConfigured={() => {
                  setDraftUnconfigured(false)
                  void generateAIDraft()
                }}
              />
            </div>
          ) : (loadingDraft || activePreDraft || draftError) && (
            <div ref={draftCardRef}>
            <AIDraftCard
              thread={selectedThread}
              latestMsg={draftMessage}
              settings={settings}
              preDraft={activePreDraft}
              loading={loadingDraft}
              streamRequestId={loadingDraft ? draftStreamRequestId : null}
              error={draftError}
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
                setDraftError(null)
                if (activePreDraft) {
                  await dismissPreDraft(selectedThread.id)
                }
              }}
              onOpenAISettings={() => openSettings('ai')}
              onSend={async () => {
                if (!activePreDraft || !editablePreDraftBody.trim()) return
                const account = accounts.find((a) => a.id === selectedThread.accountId)
                const { payload, composerFallback } = buildAIDraftSendPayload({
                  thread: selectedThread,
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
                await window.glassmail.deletePreDraft(selectedThread.id)
                await refreshAll()
                queueSendWithUndo(payload, composerFallback, settings?.undoSendSeconds ?? 5)
              }}
              onOpenInComposer={async () => {
                if (!activePreDraft) return
                openComposer(
                  buildAIDraftSendPayload({
                    thread: selectedThread,
                    latestMsg: draftMessage,
                    bodyText: editablePreDraftBody,
                    fallbackSubject: activePreDraft.subject,
                    settings
                  }).composerFallback
                )
                setLocalPreDraft(null)
                await window.glassmail.deletePreDraft(selectedThread.id)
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
                await window.glassmail.setSenderPreference(sender, 'no_autodraft', true)
                await window.glassmail.deletePreDraft(selectedThread.id)
                const purged = await window.glassmail.deletePreDraftsBySender(sender)
                await refreshAll()
                const extra = purged.removed > 0 ? ` (cleared ${purged.removed + 1} drafts)` : ''
                showToast(`Won't pre-draft replies for ${sender}${extra}`, async () => {
                  await saveSettings(prevSettings)
                  await refreshAll()
                })
              }}
            />
            </div>
          )}

          {/* Scam Warning Banner */}
          {selectedThread.scamWarning && (
            <div
              className="mt-4 flex items-start gap-2.5 rounded-xl border p-3 text-[12px]"
              style={{
                background: 'var(--danger-soft, color-mix(in srgb, var(--danger) 12%, transparent))',
                borderColor: 'var(--danger-border, var(--danger))',
                color: 'var(--text-primary)'
              }}
            >
              <AlertTriangle size={16} className="mt-0.5 shrink-0" style={{ color: 'var(--danger)' }} />
              <span>{selectedThread.scamWarning}</span>
            </div>
          )}

          {/* Implicit Calendar Event ("Meeting detected") Banner */}
          {aiMeta?.implicitEvent && (() => {
            const implicitEv = aiMeta.implicitEvent
            const isImplicitAdded = Boolean(implicitEv.addedEventId || addedImplicitThreadIds[selectedThread.id])
            const startMs = Date.parse(implicitEv.startIso)
            const parsedEndMs = implicitEv.endIso ? Date.parse(implicitEv.endIso) : NaN
            const endMs = Number.isFinite(parsedEndMs) && parsedEndMs > startMs ? parsedEndMs : startMs + 60 * 60_000
            const implicitConflicts =
              !isImplicitAdded && Number.isFinite(startMs)
                ? getConflictsForWindow(startMs, endMs, {
                    excludeEventId: implicitEv.addedEventId,
                    summary: implicitEv.title
                  })
                : []
            const openReviewModal = () => {
              const startDt = Number.isFinite(startMs) ? new Date(startMs) : new Date()
              const endDt = Number.isFinite(endMs) ? new Date(endMs) : new Date(startDt.getTime() + 60 * 60_000)
              const descriptionParts: string[] = []
              if (implicitEv.notes?.trim()) descriptionParts.push(implicitEv.notes.trim())
              if (selectedThread.subject) descriptionParts.push(`From email: ${selectedThread.subject}`)
              setImplicitEditorState({
                threadId: selectedThread.id,
                initialValues: {
                  title: implicitEv.title,
                  accountId: selectedThread.accountId || accounts[0]?.id || '',
                  allDay: false,
                  dateStr: formatLocalDateInput(startDt),
                  endDateStr: formatLocalDateInput(endDt),
                  startTime: formatLocalTimeInput(startDt),
                  endTime: formatLocalTimeInput(endDt),
                  attendees: [],
                  location: implicitEv.location || '',
                  description: descriptionParts.join('\n\n')
                }
              })
            }
            return (
              <div
                className="mt-4 rounded-xl border p-3.5"
                style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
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
                        {implicitEv.title}
                      </div>
                      <div className="truncate text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                        {formatImplicitEventTime(implicitEv.startIso, implicitEv.endIso)}
                        {implicitEv.location ? ` · ${implicitEv.location}` : ''}
                      </div>
                    </div>
                  </div>
                  {isImplicitAdded ? (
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
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={addingImplicitEvent}
                        onClick={openReviewModal}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                        style={{
                          background: 'var(--bg-main)',
                          borderColor: 'var(--border-strong)',
                          color: 'var(--text-primary)'
                        }}
                      >
                        Review &amp; Add
                      </button>
                      <button
                        type="button"
                        disabled={addingImplicitEvent}
                        onClick={async () => {
                          setAddingImplicitEvent(true)
                          try {
                            const res = await createCalendarEventFromImplicit(
                              selectedThread.accountId,
                              implicitEv,
                              selectedThread.id
                            )
                            if (res.ok) {
                              setAddedImplicitThreadIds((prev) => ({ ...prev, [selectedThread.id]: true }))
                              void loadThreadAiMetaBatch([selectedThread.id])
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
                    </div>
                  )}
                </div>
                {renderConflictWarning(implicitConflicts, selectedThread.accountId)}
              </div>
            )
          })()}

          {/* AI Thread Summary Card */}
          {effectiveSummary && (
            effectiveSummary.unconfigured ? (
              <div className="mt-4">
                <AISetupCard compact onConfigured={() => void handleSummarize(true)} />
              </div>
            ) : (
            <div
              className="mt-4 rounded-xl border p-4"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
            >
              <div className="flex items-center justify-between gap-2 text-[11px] font-medium" style={{ color: 'var(--accent-text)' }}>
                <span className="inline-flex items-center gap-1.5">
                  <Sparkles size={13} /> Thread Summary
                </span>
                <div className="flex items-center gap-2">
                  <span style={{ color: 'var(--text-muted)' }}>{effectiveSummary.providerLabel}</span>
                  <button
                    type="button"
                    disabled={loadingSummary}
                    onClick={() => void handleSummarize(true)}
                    className="inline-flex items-center gap-1 rounded-lg px-1.5 py-0.5 text-[11px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    style={{ color: 'var(--text-secondary)' }}
                    title="Regenerate thread summary"
                    aria-label="Refresh thread summary"
                  >
                    <RefreshCw size={11} className={loadingSummary ? 'animate-spin' : ''} />
                    <span>Refresh</span>
                  </button>
                </div>
              </div>
              <p className="mt-2 text-[13.5px] leading-relaxed">{effectiveSummary.gist}</p>
              {effectiveSummary.actionItems.length > 0 && (
                <ul className="mt-2.5 list-disc space-y-1 pl-5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  {effectiveSummary.actionItems.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              )}
              {effectiveSummary.keyDates.length > 0 && (
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {effectiveSummary.keyDates.map((d, idx) => (
                    <span
                      key={idx}
                      className="rounded-full px-2.5 py-0.5 text-[11px] font-medium"
                      style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                    >
                      {d}
                    </span>
                  ))}
                </div>
              )}
            </div>
            )
          )}

          {/* Messages */}
          <div className="mt-6 space-y-4">
            {selectedThread.messages.map((m, idx) => {
              const isLatest = idx === latestIdx
              const isMulti = selectedThread.messages.length > 1
              const isExpanded = expandedMsgIds[m.id] ?? (isLatest || !isMulti)

              if (!isExpanded) {
                return (
                  <article
                    key={m.id}
                    onClick={() => {
                      setManuallyExpandedIds((prev) => ({ ...prev, [m.id]: true }))
                      setExpandedMsgIds((prev) => ({ ...prev, [m.id]: true }))
                    }}
                    className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 transition hover:bg-[var(--bg-hover)]"
                    style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
                    title="Click to expand message"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <ChevronRight size={14} className="shrink-0" style={{ color: 'var(--text-muted)' }} />
                      <div
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold"
                        style={{ background: 'var(--bg-main)', color: 'var(--text-secondary)' }}
                      >
                        {(m.from.name || m.from.email).slice(0, 2).toUpperCase()}
                      </div>
                      <span className="shrink-0 text-[13.5px] font-semibold">
                        {m.from.name || m.from.email}
                      </span>
                      {isOpenDraft(m) && (
                        <span
                          className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold"
                          style={{
                            background: 'var(--danger-soft, color-mix(in srgb, var(--danger) 14%, transparent))',
                            color: 'var(--danger)'
                          }}
                        >
                          Draft
                        </span>
                      )}
                      <span className="truncate text-[12px]" style={{ color: 'var(--text-muted)' }}>
                        {m.snippet || m.bodyText.slice(0, 120)}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                      {m.hasAttachments && <Paperclip size={12} />}
                      <MessageFolderPill message={m} messageCount={selectedThread.messages.length} />
                      <span>
                        {new Date(m.date).toLocaleString(regionLocale(), {
                          month: 'short',
                          day: 'numeric',
                          hour: 'numeric',
                          minute: '2-digit'
                        })}
                      </span>
                    </div>
                  </article>
                )
              }

              return (
                <article
                  key={m.id}
                  ref={isLatest ? latestMsgRef : undefined}
                  className={`scroll-mt-4 ${
                    isOpenDraft(m)
                      ? 'rounded-2xl border border-dashed p-4'
                      : 'border-t pt-5 first:border-t-0 first:pt-0'
                  }`}
                  style={{
                    borderColor: isOpenDraft(m)
                      ? 'var(--danger-border, color-mix(in srgb, var(--danger) 45%, transparent))'
                      : 'var(--border-subtle)',
                    background: isOpenDraft(m)
                      ? 'color-mix(in srgb, var(--danger) 5%, transparent)'
                      : undefined
                  }}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      {isMulti && !isLatest && (
                        <button
                          onClick={() => setExpandedMsgIds((prev) => ({ ...prev, [m.id]: false }))}
                          className="-ml-1 rounded-md p-1 transition hover:bg-[var(--bg-hover)]"
                          style={{ color: 'var(--text-muted)' }}
                          title="Collapse message"
                        >
                          <ChevronDown size={14} />
                        </button>
                      )}
                      <div
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold"
                        style={{ background: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}
                      >
                        {(m.from.name || m.from.email).slice(0, 2).toUpperCase()}
                      </div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <div
                            onContextMenu={(e) => openAddressMenu(e, m.from)}
                            className="inline-block cursor-context-menu rounded px-1 -mx-1 text-[13.5px] font-semibold transition hover:bg-[var(--bg-hover)]"
                            title="Right-click for sender options"
                          >
                            <bdi>{m.from.name}</bdi>{' '}
                            <span className="font-normal text-[12px]" style={{ color: 'var(--text-muted)' }}>
                              <bdi>{m.from.email}</bdi>
                            </span>
                          </div>
                          {isOpenDraft(m) ? (
                            <>
                              <span
                                className="rounded-full px-2 py-0.5 text-[11px] font-semibold"
                                style={{
                                  background: 'var(--danger-soft, color-mix(in srgb, var(--danger) 14%, transparent))',
                                  color: 'var(--danger)'
                                }}
                              >
                                Unsent Draft
                              </span>
                              {m.to.some((p) => p.email?.includes('@')) && (
                                <button
                                  type="button"
                                  onClick={() => sendDraftDirectly(m)}
                                  className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold text-white transition hover:opacity-90"
                                  style={{ background: 'var(--accent-btn)' }}
                                >
                                  <Send size={10} />
                                  Send Draft
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => openDraftInComposer(m)}
                                className="inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition hover:bg-[var(--bg-hover)]"
                                style={{
                                  borderColor: 'var(--border-strong)',
                                  background: 'var(--bg-elevated)',
                                  color: 'var(--text-primary)'
                                }}
                              >
                                Edit &amp; Send
                              </button>
                            </>
                          ) : (
                            isMulti &&
                            isLatest && (
                              <span
                                className="rounded-full px-2 py-0.5 text-[11px] font-semibold"
                                style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                              >
                                Latest
                              </span>
                            )
                          )}
                          <MessageFolderPill message={m} messageCount={selectedThread.messages.length} />
                        </div>
                        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          <span className="font-medium">To</span>{' '}
                          {m.to.length > 0 ? (
                            m.to.map((r, rIdx) => {
                              const showAddr =
                                Boolean(r.name && r.email) &&
                                r.name.trim().toLowerCase() !== r.email.trim().toLowerCase()
                              return (
                                <React.Fragment key={`${r.email}-${rIdx}`}>
                                  {rIdx > 0 && ', '}
                                  <span
                                    onClick={(e) => openAddressMenu(e, r)}
                                    onContextMenu={(e) => openAddressMenu(e, r)}
                                    className="cursor-pointer rounded px-0.5 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                    title={`${stripHiddenCharacters(r.name ? `${r.name} <${r.email}>` : r.email)} · Click for options`}
                                  >
                                    <bdi>{r.name || r.email}</bdi>
                                    {showAddr && (
                                      <span className="opacity-75">
                                        {' '}
                                        &lt;<bdi>{r.email}</bdi>&gt;
                                      </span>
                                    )}
                                  </span>
                                </React.Fragment>
                              )
                            })
                          ) : (
                            selectedThread.accountEmail
                          )}
                        </div>
                        {m.cc.length > 0 && (
                          <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                            <span className="font-medium">Cc</span>{' '}
                            {m.cc.map((r, rIdx) => {
                              const showAddr =
                                Boolean(r.name && r.email) &&
                                r.name.trim().toLowerCase() !== r.email.trim().toLowerCase()
                              return (
                                <React.Fragment key={`${r.email}-${rIdx}`}>
                                  {rIdx > 0 && ', '}
                                  <span
                                    onClick={(e) => openAddressMenu(e, r)}
                                    onContextMenu={(e) => openAddressMenu(e, r)}
                                    className="cursor-pointer rounded px-0.5 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                    title={`${stripHiddenCharacters(r.name ? `${r.name} <${r.email}>` : r.email)} · Click for options`}
                                  >
                                    <bdi>{r.name || r.email}</bdi>
                                    {showAddr && (
                                      <span className="opacity-75">
                                        {' '}
                                        &lt;<bdi>{r.email}</bdi>&gt;
                                      </span>
                                    )}
                                  </span>
                                </React.Fragment>
                              )
                            })}
                          </div>
                        )}
                        {m.bcc.length > 0 && (
                          <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                            <span className="font-medium">Bcc</span>{' '}
                            {m.bcc.map((r, rIdx) => {
                              const showAddr =
                                Boolean(r.name && r.email) &&
                                r.name.trim().toLowerCase() !== r.email.trim().toLowerCase()
                              return (
                                <React.Fragment key={`${r.email}-${rIdx}`}>
                                  {rIdx > 0 && ', '}
                                  <span
                                    onClick={(e) => openAddressMenu(e, r)}
                                    onContextMenu={(e) => openAddressMenu(e, r)}
                                    className="cursor-pointer rounded px-0.5 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                    title={`${stripHiddenCharacters(r.name ? `${r.name} <${r.email}>` : r.email)} · Click for options`}
                                  >
                                    <bdi>{r.name || r.email}</bdi>
                                    {showAddr && (
                                      <span className="opacity-75">
                                        {' '}
                                        &lt;<bdi>{r.email}</bdi>&gt;
                                      </span>
                                    )}
                                  </span>
                                </React.Fragment>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <span className="mr-1.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                        {new Date(m.date).toLocaleString(regionLocale(), {
                          month: 'short',
                          day: 'numeric',
                          hour: 'numeric',
                          minute: '2-digit'
                        })}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleReply('reply', m)}
                        className="rounded-lg p-2 text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        title="Reply to this message (R)"
                        aria-label="Reply to this message"
                      >
                        <Reply size={22} />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleReply('replyAll', m)}
                        className="rounded-lg p-2 text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        title="Reply all to this message (A)"
                        aria-label="Reply all to this message"
                      >
                        <ReplyAll size={22} />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleReply('forward', m)}
                        className="rounded-lg p-2 text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        title="Forward this message (F)"
                        aria-label="Forward this message"
                      >
                        <Forward size={22} />
                      </button>
                    </div>
                  </div>

                  {/* .ics Calendar Invite Card */}
                  {m.calendarInvite && (() => {
                    const inv = m.calendarInvite
                    const startDt = new Date(inv.startIso)
                    const timeLabel = inv.allDay
                      ? `${startDt.toLocaleDateString(regionLocale(), { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })} · All day`
                      : formatImplicitEventTime(inv.startIso, inv.endIso)
                    const trimmedLocation = inv.location?.trim() || ''
                    const locSafeUrl = /^https?:\/\//i.test(trimmedLocation) ? normalizeAnchorHttpHref(trimmedLocation) : null
                    const locDeceptiveTitle =
                      !locSafeUrl && /^https?:\/\//i.test(trimmedLocation) && hasUrlUserInfo(trimmedLocation)
                        ? formatLinkPreviewTitle(trimmedLocation)
                        : null
                    const safeInviteMeetingUrl =
                      inv.meetingUrl && /^https?:\/\//i.test(inv.meetingUrl.trim())
                        ? normalizeAnchorHttpHref(inv.meetingUrl.trim())
                        : null
                    const organizerLabel = inv.organizerName || inv.organizerEmail
                    const attendeeCount = inv.attendees?.length || 0
                    const squash = (t: string) => t.replace(/\s+/g, ' ').trim().toLowerCase()
                    const rawDesc = inv.description?.trim()
                    // The email body usually carries the same text (Teams and Google invites); show it once
                    const descPreview =
                      rawDesc && !squash(m.bodyText || '').includes(squash(rawDesc).slice(0, 200)) ? rawDesc : undefined
                    const msgAccount = accounts.find((a) => a.id === m.accountId)
                    const linkedCalendarEvent = inv.calendarEventId
                      ? threadCalendarEvents.find((ev) => ev.id === inv.calendarEventId)
                      : undefined
                    const inviteActions = getInviteCardActions({
                      invite: inv,
                      account: msgAccount,
                      linkedEvent: linkedCalendarEvent,
                      removed: Boolean(removedInviteIds[m.id]),
                      threadAnswer: findOwnAnswerInThread(selectedThread.messages, inv, m.date, msgAccount?.email)
                    })
                    const isCancelled = inviteActions.cancelled
                    const isOrganizerSelf = inviteActions.isOrganizer
                    const supportsRsvp = inviteActions.canRsvp
                    const canRemove = inviteActions.canRemove
                    const inviteAnswer = inviteActions.answer
                    const invStartMs = Date.parse(inv.startIso)
                    const invParsedEndMs = Date.parse(inv.endIso)
                    const invEndMs =
                      Number.isFinite(invParsedEndMs) && invParsedEndMs > invStartMs
                        ? invParsedEndMs
                        : invStartMs + 60 * 60_000
                    const inviteConflicts =
                      !isCancelled && !inv.allDay && Number.isFinite(invStartMs)
                        ? getConflictsForWindow(invStartMs, invEndMs, {
                            excludeEventId: inv.calendarEventId,
                            summary: inv.summary
                          })
                        : []
                    const isRsvpBusy = Boolean(rsvpBusyKey && rsvpBusyKey.startsWith(`${m.id}:`))
                    const handleInviteRsvp = async (response: CalendarRsvpStatus) => {
                      const busyKey = `${m.id}:${response}`
                      setRsvpBusyKey(busyKey)
                      try {
                        const res = await window.glassmail.respondToInvite(m.threadId, m.id, response)
                        if (!res.ok) {
                          showToast(res.error || 'Could not send RSVP response', undefined, 4500)
                          return
                        }
                        await selectThread(selectedThread.id)
                        await refreshTodayEvents()
                        const label =
                          response === 'accepted'
                            ? 'Accepted invite'
                            : response === 'tentative'
                              ? 'Responded Maybe to invite'
                              : 'Declined invite'
                        if (res.calendarError) showToast(`${label}. ${res.calendarError}`, undefined, 10_000)
                        else showToast(label, undefined, 3000)
                      } catch (err) {
                        showToast(
                          err instanceof Error ? err.message : 'Could not send RSVP response',
                          undefined,
                          4500
                        )
                      } finally {
                        setRsvpBusyKey((cur) => (cur === busyKey ? null : cur))
                      }
                    }
                    return (
                      <div
                        className="mt-4 rounded-xl border p-3.5"
                        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
                      >
                        <div className="flex flex-col gap-3">
                          <div className="flex min-w-0 flex-1 items-start gap-3">
                            <div
                              className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
                              style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                            >
                              <Calendar size={18} />
                            </div>
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span
                                  className={`text-[13.5px] font-semibold ${isCancelled ? 'line-through opacity-75' : ''}`}
                                >
                                  {inv.summary}
                                </span>
                                {isCancelled && (
                                  <span
                                    className="rounded-full px-2 py-0.5 text-[11px] font-semibold"
                                    style={{
                                      background: 'var(--danger-soft, color-mix(in srgb, var(--danger) 14%, transparent))',
                                      color: 'var(--danger)'
                                    }}
                                  >
                                    {inv.removedFromMeeting ? 'You were removed from this meeting' : 'Cancelled'}
                                  </span>
                                )}
                                {inv.calendarEventId && inv.calendarMismatch && !isCancelled && (
                                  <span
                                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                                    style={{
                                      background: 'var(--danger-soft, color-mix(in srgb, var(--danger) 14%, transparent))',
                                      color: 'var(--danger)'
                                    }}
                                  >
                                    <AlertTriangle size={10} /> This email's link, time or organizer differs from your calendar
                                  </span>
                                )}
                                {inviteActions.showOnCalendar && (
                                  <span
                                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                                    style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                                  >
                                    <Check size={10} /> On your calendar
                                  </span>
                                )}
                                {inviteAnswer === 'ACCEPTED' && (
                                  <span
                                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                                    style={{
                                      background: 'var(--success-soft, color-mix(in srgb, var(--success) 14%, transparent))',
                                      color: 'var(--success)'
                                    }}
                                  >
                                    <Check size={10} /> Accepted
                                  </span>
                                )}
                                {inviteAnswer === 'TENTATIVE' && (
                                  <span
                                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                                    style={{
                                      background: 'var(--warning-soft, color-mix(in srgb, var(--warning, #f5b841) 16%, transparent))',
                                      color: 'var(--warning-text, var(--warning, #e5a424))'
                                    }}
                                  >
                                    Maybe
                                  </span>
                                )}
                                {inviteAnswer === 'DECLINED' && (
                                  <span
                                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                                    style={{
                                      background: 'var(--danger-soft, color-mix(in srgb, var(--danger) 14%, transparent))',
                                      color: 'var(--danger)'
                                    }}
                                  >
                                    Declined
                                  </span>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                                <span className="inline-flex items-center gap-1">
                                  <Clock size={12} style={{ color: 'var(--text-muted)' }} />
                                  {timeLabel}
                                </span>
                                {organizerLabel && (
                                  <span style={{ color: 'var(--text-muted)' }}>
                                    Organizer: <span style={{ color: 'var(--text-secondary)' }}>{organizerLabel}</span>
                                  </span>
                                )}
                              </div>
                              {inv.location && (
                                <div className="flex items-center gap-1.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                                  <MapPin size={12} className="shrink-0" style={{ color: 'var(--text-muted)' }} />
                                  {locSafeUrl ? (
                                    <button
                                      type="button"
                                      onClick={() => void window.glassmail.openExternal(locSafeUrl)}
                                      title={formatLinkPreviewTitle(locSafeUrl) ?? undefined}
                                      className="truncate underline hover:opacity-80"
                                      style={{ color: 'var(--accent-text)' }}
                                    >
                                      {inv.location}
                                    </button>
                                  ) : locDeceptiveTitle ? (
                                    <span className="inline-flex min-w-0 items-center gap-1.5" title={locDeceptiveTitle}>
                                      <span className="truncate">{inv.location}</span>
                                      <span
                                        className="shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-semibold"
                                        style={{ background: 'var(--danger-soft, color-mix(in srgb, var(--danger) 14%, transparent))', color: 'var(--danger)' }}
                                      >
                                        {locDeceptiveTitle}
                                      </span>
                                    </span>
                                  ) : (
                                    <span className="truncate">{inv.location}</span>
                                  )}
                                </div>
                              )}
                              {attendeeCount > 0 && (
                                <div className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                  <Users size={12} className="shrink-0" />
                                  <span className="truncate">
                                    {attendeeCount} {attendeeCount === 1 ? 'attendee' : 'attendees'}:{' '}
                                    {inv.attendees!
                                      .slice(0, 4)
                                      .map((a) => a.name || a.email)
                                      .join(', ')}
                                    {attendeeCount > 4 ? ` +${attendeeCount - 4} more` : ''}
                                  </span>
                                </div>
                              )}
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 pl-12">
                            {canRemove && (
                              <button
                                type="button"
                                disabled={removingInviteId === m.id}
                                onClick={async () => {
                                  setRemovingInviteId(m.id)
                                  const res = await window.glassmail.removeCancelledInvite(m.threadId, m.id)
                                  setRemovingInviteId(null)
                                  if (!res.ok) {
                                    showToast(res.error || 'Could not remove it from your calendar', undefined, 4000)
                                    return
                                  }
                                  setRemovedInviteIds((prev) => ({ ...prev, [m.id]: true }))
                                  await refreshTodayEvents()
                                  showToast('Removed from your calendar')
                                  // The notice has done its job; a longer conversation is left where it is
                                  if (selectedThread.messages.length === 1) void deleteOpenThread()
                                }}
                                className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
                                style={{ background: 'var(--accent-btn)' }}
                              >
                                <CalendarX size={14} />
                                {removingInviteId === m.id ? 'Removing…' : 'Remove from calendar'}
                              </button>
                            )}
                            {inviteActions.removed && (
                              <span
                                className="inline-flex items-center gap-1 text-[12px]"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                <Check size={13} /> Removed from your calendar
                              </span>
                            )}
                            {safeInviteMeetingUrl && !isCancelled && (
                              <button
                                type="button"
                                onClick={() => void window.glassmail.openExternal(safeInviteMeetingUrl)}
                                title={
                                  formatLinkPreviewTitle(safeInviteMeetingUrl) ||
                                  `Opens ${meetingLinkHost(safeInviteMeetingUrl)}`
                                }
                                className="inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90"
                                style={{ background: 'var(--accent-btn)' }}
                              >
                                <Video size={13} /> Join Meeting
                              </button>
                            )}
                            {supportsRsvp && (
                              <div
                                role="group"
                                aria-label={inviteAnswer ? 'Change your answer' : 'Answer this invite'}
                                className="inline-flex items-center gap-1.5"
                              >
                                {([
                                  ['accepted', 'ACCEPTED', 'Accept', 'Accepting…', 'var(--success)'],
                                  ['tentative', 'TENTATIVE', 'Maybe', 'Saving…', 'var(--warning-text, var(--warning, #e5a424))'],
                                  ['declined', 'DECLINED', 'Decline', 'Declining…', 'var(--danger)']
                                ] as const).map(([response, status, label, busyLabel, tone]) => {
                                  const chosen = inviteAnswer === status
                                  // Unanswered: Accept is the main action. Answered: the current answer is marked.
                                  const style: React.CSSProperties = chosen
                                    ? {
                                        background: `color-mix(in srgb, ${tone} 16%, transparent)`,
                                        color: tone,
                                        border: `1px solid color-mix(in srgb, ${tone} 50%, transparent)`
                                      }
                                    : response === 'accepted' && !inviteAnswer
                                      ? { background: 'var(--accent-btn)', color: '#ffffff', border: '1px solid transparent' }
                                      : {
                                          background: 'var(--bg-main)',
                                          color: 'var(--text-primary)',
                                          border: '1px solid var(--border-strong)'
                                        }
                                  return (
                                    <button
                                      key={response}
                                      type="button"
                                      disabled={isRsvpBusy}
                                      aria-pressed={chosen}
                                      onClick={() => void handleInviteRsvp(response)}
                                      title={chosen ? `Your answer: ${label}` : `${label} and tell the organizer`}
                                      className="inline-flex items-center gap-1 rounded-xl px-3 py-1.5 text-[12px] font-semibold transition hover:opacity-90 disabled:opacity-50"
                                      style={style}
                                    >
                                      {chosen && <Check size={12} aria-hidden="true" />}
                                      {rsvpBusyKey === `${m.id}:${response}` ? busyLabel : label}
                                    </button>
                                  )
                                })}
                              </div>
                            )}
                            {!isCancelled && (
                              <button
                                type="button"
                                onClick={() => handleReply('reply', m)}
                                title="Send a reply message to the organizer"
                                className="inline-flex items-center gap-1 rounded-lg border px-2 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)]"
                                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                              >
                                <Reply size={12} /> Reply
                              </button>
                            )}
                            {!isCancelled && !isOrganizerSelf && (
                              <button
                                type="button"
                                aria-expanded={inviteForm?.messageId === m.id && inviteForm.kind === 'propose'}
                                onClick={() => {
                                  if (inviteForm?.messageId === m.id && inviteForm.kind === 'propose') {
                                    setInviteForm(null)
                                    return
                                  }
                                  setProposeStart(toLocalInputValue(invStartMs))
                                  setProposeEnd(toLocalInputValue(invEndMs))
                                  setInviteFormNote('')
                                  setInviteForm({ messageId: m.id, kind: 'propose' })
                                }}
                                title="Suggest another time to the organizer"
                                className="inline-flex items-center gap-1 rounded-lg border px-2 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)]"
                                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                              >
                                <CalendarClock size={12} /> Propose new time
                              </button>
                            )}
                            {!isCancelled && Boolean(inv.rawIcs) && (
                              <button
                                type="button"
                                aria-expanded={inviteForm?.messageId === m.id && inviteForm.kind === 'forward'}
                                onClick={() => {
                                  if (inviteForm?.messageId === m.id && inviteForm.kind === 'forward') {
                                    setInviteForm(null)
                                    return
                                  }
                                  setForwardTo('')
                                  setInviteFormNote('')
                                  setInviteForm({ messageId: m.id, kind: 'forward' })
                                }}
                                title="Send this meeting invite, with its calendar file, to someone else"
                                className="inline-flex items-center gap-1 rounded-lg border px-2 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)]"
                                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                              >
                                <Forward size={12} /> Forward invite
                              </button>
                            )}
                            {!isCancelled && !inv.calendarEventId && (
                              <button
                                type="button"
                                disabled={isRsvpBusy}
                                onClick={async () => {
                                  const busyKey = `${m.id}:add`
                                  setRsvpBusyKey(busyKey)
                                  try {
                                    const res = await window.glassmail.addInviteToCalendar(m.threadId, m.id)
                                    if (!res.ok) {
                                      showToast(res.error || 'Could not add invite to your calendar', undefined, 4500)
                                      return
                                    }
                                    await selectThread(selectedThread.id)
                                    await refreshTodayEvents()
                                    showToast('Added invite to your combined calendar')
                                  } catch (err) {
                                    showToast(
                                      err instanceof Error ? err.message : 'Could not add invite to your calendar',
                                      undefined,
                                      4500
                                    )
                                  } finally {
                                    setRsvpBusyKey((cur) => (cur === busyKey ? null : cur))
                                  }
                                }}
                                className="rounded-lg border px-2.5 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
                                style={{
                                  background: 'var(--bg-main)',
                                  color: 'var(--text-primary)',
                                  borderColor: 'var(--border-strong)'
                                }}
                              >
                                {rsvpBusyKey === `${m.id}:add` ? 'Adding…' : 'Add to calendar'}
                              </button>
                            )}
                          </div>
                        </div>
                        {renderConflictWarning(inviteConflicts, m.accountId)}
                        {inviteForm?.messageId === m.id && inviteForm.kind === 'propose' && (() => {
                          const startMs = Date.parse(proposeStart)
                          const endMs = Date.parse(proposeEnd)
                          const valid = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
                          const proposedConflicts = valid
                            ? getConflictsForWindow(startMs, endMs, { excludeEventId: inv.calendarEventId, summary: inv.summary })
                            : []
                          return (
                            <form
                              data-invite-form="propose"
                              className="mt-2.5 space-y-2 rounded-lg border px-3 py-2.5"
                              style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
                              onSubmit={async (e) => {
                                e.preventDefault()
                                if (!valid || inviteFormBusy) return
                                setInviteFormBusy(true)
                                try {
                                  const res = await window.glassmail.proposeInviteNewTime(m.threadId, m.id, {
                                    startAt: startMs,
                                    endAt: endMs,
                                    comment: inviteFormNote.trim() || undefined
                                  })
                                  if (!res.ok) {
                                    showToast(res.error || 'Could not send the proposed time', undefined, 4500)
                                    return
                                  }
                                  setInviteForm(null)
                                  showToast(
                                    res.delivery === 'email'
                                      ? `Proposed time emailed to ${organizerLabel || 'the organizer'}`
                                      : `New time proposed to ${organizerLabel || 'the organizer'}`,
                                    undefined,
                                    3500
                                  )
                                } finally {
                                  setInviteFormBusy(false)
                                }
                              }}
                            >
                              <div className="text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                                Propose a new time
                              </div>
                              <div className="flex flex-wrap items-center gap-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                                <label className="inline-flex items-center gap-1.5">
                                  Starts
                                  <input
                                    type="datetime-local"
                                    required
                                    value={proposeStart}
                                    onChange={(e) => {
                                      const next = e.target.value
                                      // Moving the start keeps the meeting's length
                                      const prevStart = Date.parse(proposeStart)
                                      const prevEnd = Date.parse(proposeEnd)
                                      const nextStart = Date.parse(next)
                                      if (Number.isFinite(prevStart) && Number.isFinite(prevEnd) && Number.isFinite(nextStart)) {
                                        setProposeEnd(toLocalInputValue(nextStart + Math.max(prevEnd - prevStart, 5 * 60_000)))
                                      }
                                      setProposeStart(next)
                                    }}
                                    className="rounded-md border px-2 py-1 text-[12px]"
                                    style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                                  />
                                </label>
                                <label className="inline-flex items-center gap-1.5">
                                  Ends
                                  <input
                                    type="datetime-local"
                                    required
                                    value={proposeEnd}
                                    onChange={(e) => setProposeEnd(e.target.value)}
                                    className="rounded-md border px-2 py-1 text-[12px]"
                                    style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                                  />
                                </label>
                              </div>
                              {!valid && proposeStart && proposeEnd && (
                                <div className="text-[11px]" style={{ color: 'var(--danger)' }}>
                                  The end must be after the start.
                                </div>
                              )}
                              {renderConflictWarning(proposedConflicts, m.accountId)}
                              <input
                                type="text"
                                value={inviteFormNote}
                                maxLength={500}
                                onChange={(e) => setInviteFormNote(e.target.value)}
                                placeholder="Add a note for the organizer (optional)"
                                aria-label="Note for the organizer"
                                className="w-full rounded-md border px-2 py-1.5 text-[12px]"
                                style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                              />
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                  {msgAccount?.provider === 'imap' || msgAccount?.isDemo
                                    ? 'Sent to the organizer as a calendar counter-proposal. Your own answer does not change.'
                                    : 'Sent to the organizer as an email with the proposed time attached as a calendar file. Your own answer does not change.'}
                                </span>
                                <span className="flex shrink-0 items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => setInviteForm(null)}
                                    className="rounded-lg px-2.5 py-1.5 text-[12px]"
                                    style={{ color: 'var(--text-secondary)' }}
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="submit"
                                    disabled={!valid || inviteFormBusy}
                                    className="rounded-lg px-3 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                                    style={{ background: 'var(--accent-btn)' }}
                                  >
                                    {inviteFormBusy ? 'Sending…' : 'Send proposal'}
                                  </button>
                                </span>
                              </div>
                            </form>
                          )
                        })()}
                        {inviteForm?.messageId === m.id && inviteForm.kind === 'forward' && (() => {
                          const recipients = forwardTo
                            .split(/[,;\s]+/)
                            .map((r) => r.trim())
                            .filter(Boolean)
                          return (
                            <form
                              data-invite-form="forward"
                              className="mt-2.5 space-y-2 rounded-lg border px-3 py-2.5"
                              style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
                              onSubmit={async (e) => {
                                e.preventDefault()
                                if (recipients.length === 0 || inviteFormBusy) return
                                setInviteFormBusy(true)
                                try {
                                  const res = await window.glassmail.forwardInvite(m.threadId, m.id, {
                                    to: recipients,
                                    note: inviteFormNote.trim() || undefined
                                  })
                                  if (!res.ok) {
                                    showToast(res.error || 'Could not forward the invite', undefined, 4500)
                                    return
                                  }
                                  setInviteForm(null)
                                  showToast(
                                    `Invite forwarded to ${recipients.length === 1 ? recipients[0] : `${recipients.length} people`}`,
                                    undefined,
                                    3500
                                  )
                                } finally {
                                  setInviteFormBusy(false)
                                }
                              }}
                            >
                              <div className="text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                                Forward this invite
                              </div>
                              <input
                                type="text"
                                value={forwardTo}
                                autoFocus
                                onChange={(e) => setForwardTo(e.target.value)}
                                placeholder="To: name@example.com, another@example.com"
                                aria-label="Forward to"
                                className="w-full rounded-md border px-2 py-1.5 text-[12px]"
                                style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                              />
                              <input
                                type="text"
                                value={inviteFormNote}
                                maxLength={500}
                                onChange={(e) => setInviteFormNote(e.target.value)}
                                placeholder="Add a note (optional)"
                                aria-label="Note"
                                className="w-full rounded-md border px-2 py-1.5 text-[12px]"
                                style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                              />
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                  The meeting goes out with its calendar file, so it opens as an invitation. The organizer stays{' '}
                                  {organizerLabel || 'the same'}.
                                </span>
                                <span className="flex shrink-0 items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => setInviteForm(null)}
                                    className="rounded-lg px-2.5 py-1.5 text-[12px]"
                                    style={{ color: 'var(--text-secondary)' }}
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="submit"
                                    disabled={recipients.length === 0 || inviteFormBusy}
                                    className="rounded-lg px-3 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                                    style={{ background: 'var(--accent-btn)' }}
                                  >
                                    {inviteFormBusy ? 'Forwarding…' : 'Forward invite'}
                                  </button>
                                </span>
                              </div>
                            </form>
                          )
                        })()}
                        {descPreview && (
                          <div
                            className="mt-2.5 max-h-28 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border px-3 py-2 text-[12px] leading-relaxed"
                            style={{
                              background: 'var(--bg-main)',
                              borderColor: 'var(--border-subtle)',
                              color: 'var(--text-secondary)'
                            }}
                          >
                            {descPreview.slice(0, 600).split(/(https?:\/\/[^\s<>"]+)/g).map((part, idx) => {
                              if (!/^https?:\/\//i.test(part)) {
                                return <React.Fragment key={idx}>{part}</React.Fragment>
                              }
                              const { url: cleanPartUrl, trailing } = trimTrailingUrlPunctuation(part)
                              const safePartUrl = normalizeAnchorHttpHref(cleanPartUrl)
                              if (safePartUrl) {
                                return (
                                  <React.Fragment key={idx}>
                                    <button
                                      type="button"
                                      onClick={() => void window.glassmail.openExternal(safePartUrl)}
                                      title={formatLinkPreviewTitle(safePartUrl) ?? undefined}
                                      className="inline break-all underline hover:opacity-80"
                                      style={{ color: 'var(--accent-text)' }}
                                    >
                                      {cleanPartUrl}
                                    </button>
                                    {trailing}
                                  </React.Fragment>
                                )
                              }
                              if (hasUrlUserInfo(cleanPartUrl)) {
                                const deceptiveTitle = formatLinkPreviewTitle(cleanPartUrl)
                                return (
                                  <React.Fragment key={idx}>
                                    <span className="inline break-all" title={deceptiveTitle ?? undefined}>
                                      {cleanPartUrl}
                                      {deceptiveTitle && (
                                        <span
                                          className="ml-1 inline-block rounded px-1.5 py-0.5 text-[10.5px] font-semibold"
                                          style={{ background: 'var(--danger-soft, color-mix(in srgb, var(--danger) 14%, transparent))', color: 'var(--danger)' }}
                                        >
                                          {deceptiveTitle}
                                        </span>
                                      )}
                                    </span>
                                    {trailing}
                                  </React.Fragment>
                                )
                              }
                              return <React.Fragment key={idx}>{part}</React.Fragment>
                            })}
                            {descPreview.length > 600 ? '…' : ''}
                          </div>
                        )}
                      </div>
                    )
                  })()}

                  {/* Attachments (prominent, right above body like Outlook) */}
                  <AttachmentBar
                    attachments={m.attachments}
                    accountId={selectedThread.accountId}
                    remoteMessageId={m.remoteId}
                    folderRole={m.folderRole}
                    folderName={m.folderName}
                    onToast={showToast}
                    className="mb-4"
                  />

                  {/* Body (sanitized with DOMPurify and isolated in Shadow DOM) */}
                  <EmailHtmlBody
                    html={m.bodyHtml || plainTextToSafeHtml(m.bodyText)}
                    message={m}
                    scale={readerBodyScale}
                    onBodyContextMenu={handleBodyContextMenu}
                    deferOffscreen={!isLatest && !manuallyExpandedIds[m.id]}
                    scrollRootRef={scrollContainerRef}
                    hydrationScopeKey={selectedThread.id}
                  />
                </article>
              )
            })}
          </div>
        </div>
      </div>

      {/* Bottom Quick Action Bar */}
      <div className={`@container border-t py-3 ${readerWidthMode === 'wide' ? 'px-6' : 'px-8'}`} style={{ borderColor: 'var(--border-subtle)' }}>
        <div className="mx-auto flex w-full items-center gap-2" style={{ maxWidth: readerMaxWidth }}>
          <button
            onClick={() => handleReply('reply')}
            className="flex min-w-0 flex-1 items-center justify-between rounded-xl border px-4 py-2.5 text-[13.5px] transition hover:bg-[var(--bg-hover)]"
            style={{
              background: 'var(--bg-elevated)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-secondary)'
            }}
          >
            <span className="flex items-center gap-2 truncate">
              <Reply size={14} className="shrink-0" />
              <span className="truncate">
                Reply to{' '}
                {(() => {
                  const target = latestMsg && replyRecipients(selectedThread, latestMsg)[0]
                  return target?.name || target?.email || 'sender'
                })()}
                …
              </span>
            </span>
            <kbd
              className="ml-2 shrink-0 rounded border px-1.5 py-0.5 text-[11px]"
              style={{ borderColor: 'var(--border-strong)', color: 'var(--text-muted)' }}
            >
              R
            </kbd>
          </button>
          <button
            onClick={() => handleReply('replyAll')}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-3.5 py-2.5 text-[13.5px] transition hover:bg-[var(--bg-hover)]"
            style={{
              background: 'var(--bg-elevated)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-secondary)'
            }}
            title="Reply All (A)"
            aria-label="Reply all"
          >
            <ReplyAll size={14} />
            <span className="hidden @[420px]:inline">Reply all</span>
          </button>
          <button
            onClick={() => handleReply('forward')}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-3.5 py-2.5 text-[13.5px] transition hover:bg-[var(--bg-hover)]"
            style={{
              background: 'var(--bg-elevated)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-secondary)'
            }}
            title="Forward (F)"
            aria-label="Forward"
          >
            <Forward size={14} />
            <span className="hidden @[420px]:inline">Forward</span>
          </button>
        </div>
      </div>
      <ContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />
      {implicitEditorState && (
        <EventEditorModal
          mode="create"
          accounts={accounts}
          initialValues={implicitEditorState.initialValues}
          existingEvents={mergedThreadCalendarEvents}
          confirmDialogOpen={confirmDialogOpen}
          onRequestDiscard={(onConfirmDiscard) =>
            openConfirm({
              title: 'Discard event?',
              description: 'Your unsaved calendar event changes will be lost.',
              confirmLabel: 'Discard',
              danger: true,
              onConfirm: onConfirmDiscard
            })
          }
          onSubmit={async (data: EventEditorSubmitData) => {
            const res = await window.glassmail.createCalendarEvent({
              accountId: data.accountId,
              title: data.title,
              location: data.location,
              description: data.description,
              startAt: data.startAt,
              endAt: data.endAt,
              allDay: data.allDay,
              attendees: data.attendees,
              sendUpdates: data.sendUpdates
            })
            if (res.ok) {
              const targetThreadId = implicitEditorState.threadId
              if (res.id) {
                await window.glassmail.markImplicitEventAdded(targetThreadId, res.id)
              }
              setAddedImplicitThreadIds((prev) => ({ ...prev, [targetThreadId]: true }))
              void loadThreadAiMetaBatch([targetThreadId])
              await refreshTodayEvents()
              setImplicitEditorState(null)
              showToast(`Added "${data.title}" to Calendar`, undefined, 3000)
            }
            return res
          }}
          onClose={() => setImplicitEditorState(null)}
        />
      )}
    </div>
  )
})
