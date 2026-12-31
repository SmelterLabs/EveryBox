import { ShellInviteCard } from './ShellInviteCard'
import { formatOutlookRowDate, regionLocale } from '../../../../shared/region'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertTriangle,
  Archive,
  Calendar,
  ChevronDown,
  ChevronRight,
  Clock,
  FileText,
  Flag,
  Folder as FolderIcon,
  Forward,
  Inbox,
  Mail,
  MailOpen,
  MailPlus,
  Newspaper,
  PanelLeft,
  Paperclip,
  RefreshCw,
  Reply,
  ReplyAll,
  Search,
  Send,
  Settings,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
  Zap
} from 'lucide-react'
import { useAppStore } from '../../store/useAppStore'
import { dateGroupsKey, getDateGroupLabel } from '../../utils/dateGroups'
import { GMAIL_TRASH_NOTE, deleteActionFor } from '../../utils/gmailDelete'
import { EmailHtmlBody } from '../EmailHtmlBody'
import { plainTextToSafeHtml } from '../../utils/sanitizeHtml'
import { AttachmentBar } from '../AttachmentBar'
import { MessageFolderPill } from '../MessageFolderPill'
import { isOpenDraft, latestMessageIndex } from '../../utils/messageFolder'
import { CalendarView } from '../CalendarView'
import { ErrorBoundary } from '../ErrorBoundary'
import { TriageView } from '../TriageView'
import { SubscriptionsView } from '../SubscriptionsView'
import { AutopilotView } from '../AutopilotView'
import { AssistantView } from '../AssistantView'
import { TodayBrief } from '../TodayBrief'
import { EmptyAccountsWelcome } from '../EmptyAccountsWelcome'
import { useAddAccountDraft } from '../../store/addAccountDraft'
import { DemoModeBanner } from '../DemoModeBanner'
import { getArrivingAccounts, MailArrivingBanner, MailArrivingEmptyState } from '../MailArrivingNotice'
import { RunningVersionBadge, UpdateAvailableButton, UpdateProgressBanner } from '../UpdateControls'
import { SearchBarInput } from '../SearchBarInput'
import { AISetupCard, isAIUnconfigured } from '../AISetupCard'
import { isComposerBodyEmpty } from '../../utils/composerHtml'
import { AIDraftCard, buildAIDraftSendPayload, draftedFor } from '../AIDraftCard'
import { AccountBadge } from '../AccountIcon'
import { buildReplyComposerState, messageToAnswer } from '../../utils/replyHelper'
import { buildFolderTree, renderFolderIcon, type FolderTreeNode } from '../../utils/folderTree'
import { useInstantRowHoverDom } from '../../hooks/useInstantRowHover'
import { usePaneZoom } from '../../hooks/usePaneZoom'
import { resolveRowActionTargets } from '../../utils/threadSelection'
import appIcon from '../../assets/icon.png'
import type {
  Account,
  Folder,
  InboxCategory,
  MailboxId,
  Message,
  ThreadAISummary,
  ThreadDetail,
  ThreadPreDraft,
  ThreadSummary
} from '../../../../shared/types'

const THREAD_DND_MIME = 'application/x-everybox-threads'
/** Message list width used until the divider is dragged, and restored by double-clicking it */
const OUTLOOK_DEFAULT_LIST_WIDTH = 344

type RibbonTab = 'home' | 'send-receive' | 'view'
type ListFilter = 'all' | 'unread' | 'people' | 'updates'
type SortField = 'date' | 'sender' | 'subject' | 'unread'

const OUTLOOK_PALETTE_DARK = {
  titleBg: '#1F1F1F',
  titleText: '#FFFFFF',
  ribbonTabBg: '#252423',
  ribbonBg: '#292827',
  railBg: '#1B1A19',
  folderBg: '#201F1E',
  listBg: '#1F1F1F',
  readerBg: '#1F1F1F',
  readerHeaderBg: '#252423',
  statusBg: '#1B1A19',
  border: '#3B3A39',
  borderSubtle: '#2D2C2B',
  hover: '#323130',
  selected: '#1D354D',
  selectedBorder: '#4BA0E8',
  blue: '#4BA0E8',
  bluePrimary: '#0F6CBD',
  text: '#F3F2F1',
  textSec: '#C8C6C4',
  textMuted: '#8A8886'
} as const

const OUTLOOK_PALETTE_LIGHT = {
  titleBg: '#0F6CBD',
  titleText: '#FFFFFF',
  ribbonTabBg: '#F3F2F1',
  ribbonBg: '#FFFFFF',
  railBg: '#EDEBE9',
  folderBg: '#F3F2F1',
  listBg: '#FFFFFF',
  readerBg: '#FFFFFF',
  readerHeaderBg: '#FAF9F8',
  statusBg: '#F3F2F1',
  border: '#E1DFDD',
  borderSubtle: '#EDEBE9',
  hover: '#EFF6FC',
  selected: '#CFE4FA',
  selectedBorder: '#0F6CBD',
  blue: '#0F6CBD',
  bluePrimary: '#0F6CBD',
  text: '#242424',
  textSec: '#484644',
  textMuted: '#605E5C'
} as const

type OutlookPalette = typeof OUTLOOK_PALETTE_DARK | typeof OUTLOOK_PALETTE_LIGHT

interface OutlookRowActions {
  onDragStart: (e: React.DragEvent, t: ThreadSummary) => void
  onClick: (e: React.MouseEvent, t: ThreadSummary) => void
  onToggleRead: (t: ThreadSummary) => void
  onToggleFlag: (t: ThreadSummary) => void
  onTrash: (t: ThreadSummary) => void
}

interface OutlookThreadRowProps {
  thread: ThreadSummary
  isSelected: boolean
  isChecked: boolean
  showAccountBadge: boolean
  isBulkHover: boolean
  hoverCount: number
  hoverDelete: 'trash' | 'delete' | 'none'
  anyBulkUnread: boolean
  anyBulkUnstarred: boolean
  palette: OutlookPalette
  regionKey: string
  onMouseEnter: (e: React.MouseEvent<HTMLElement>) => void
  onMouseLeave: (e: React.MouseEvent<HTMLElement>) => void
  actionsRef: React.RefObject<OutlookRowActions>
}

const OutlookThreadRow = React.memo(function OutlookThreadRow({
  thread: t,
  isSelected,
  isChecked,
  showAccountBadge,
  isBulkHover,
  hoverCount,
  hoverDelete,
  anyBulkUnread,
  anyBulkUnstarred,
  palette: c,
  onMouseEnter,
  onMouseLeave,
  actionsRef
}: OutlookThreadRowProps) {
  const unread = !t.isRead
  const hoverDeleteLabel = hoverDelete === 'trash' ? 'Move to Trash' : 'Delete'

  return (
    <div
      data-thread-id={t.id}
      draggable
      onDragStart={(e) => actionsRef.current.onDragStart(e, t)}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onMouseDown={(e) => {
        if (e.shiftKey || e.ctrlKey || e.metaKey) e.preventDefault()
      }}
      onClick={(e) => actionsRef.current.onClick(e, t)}
      onDoubleClick={(e) => {
        e.stopPropagation()
        void window.glassmail.openThreadWindow(t.id)
      }}
      className="group relative cursor-pointer border-b py-2 pl-3 pr-2.5"
      style={{
        background: isSelected || isChecked ? c.selected : c.listBg,
        borderColor: c.borderSubtle,
        borderLeft: unread
          ? `3px solid ${c.blue}`
          : isSelected || isChecked
            ? `3px solid ${c.selectedBorder}`
            : '3px solid transparent'
      }}
    >
      {/* Top line: Sender + Time / Hover Quick Actions */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {showAccountBadge && (
            <AccountBadge
              icon={t.accountIcon}
              color={t.accountColor}
              size="xs"
              title={t.accountEmail}
            />
          )}
          <span
            className="truncate text-[13px]"
            style={{
              fontWeight: unread ? 600 : 400,
              color: c.text
            }}
          >
            {t.latestFrom.name || t.latestFrom.email}
          </span>
          {t.messageCount > 1 && (
            <span className="text-[11px]" style={{ color: c.textMuted }}>
              ({t.messageCount})
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <div
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            className="hidden items-center gap-0.5 group-hover:flex group-data-[instant-hover=true]:flex"
          >
            <button
              onClick={(e) => {
                e.stopPropagation()
                actionsRef.current.onToggleRead(t)
              }}
              className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
              title={
                isBulkHover
                  ? anyBulkUnread
                    ? `Mark ${hoverCount} selected as read`
                    : `Mark ${hoverCount} selected as unread`
                  : t.isRead
                    ? 'Mark as unread'
                    : 'Mark as read'
              }
            >
              <MailOpen size={12} style={{ color: c.textSec }} />
            </button>
            <button
              onClick={(e) => {
                e.stopPropagation()
                actionsRef.current.onToggleFlag(t)
              }}
              className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
              title={
                isBulkHover
                  ? anyBulkUnstarred
                    ? `Flag ${hoverCount} selected`
                    : `Clear flag on ${hoverCount} selected`
                  : 'Flag'
              }
            >
              <Flag
                size={12}
                fill={(isBulkHover ? !anyBulkUnstarred : t.isStarred) ? '#d13438' : 'none'}
                style={{
                  color: (isBulkHover ? !anyBulkUnstarred : t.isStarred) ? '#d13438' : c.textSec
                }}
              />
            </button>
            {hoverDelete !== 'none' && (
              <button
                onClick={(e) => {
                  e.stopPropagation()
                  actionsRef.current.onTrash(t)
                }}
                className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
                title={isBulkHover ? `${hoverDeleteLabel}: ${hoverCount} selected` : hoverDeleteLabel}
              >
                <Trash2 size={12} style={{ color: '#d13438' }} />
              </button>
            )}
          </div>
          <span
            className="text-[11px] group-hover:hidden group-data-[instant-hover=true]:hidden"
            style={{
              color: unread ? c.blue : c.textMuted,
              fontWeight: unread ? 600 : 400
            }}
          >
            {formatOutlookRowDate(t.lastMessageAt)}
          </span>
        </div>
      </div>

      {/* Line 2: Subject + Attachment / Flag */}
      <div className="mt-0.5 flex items-center justify-between gap-2">
        <span
          className="truncate text-[12px]"
          style={{
            fontWeight: unread ? 600 : 400,
            color: unread ? c.blue : c.textSec
          }}
        >
          {t.subject || '(No subject)'}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {t.hasAttachments && <Paperclip size={11} style={{ color: c.textMuted }} />}
          {t.isStarred && <Flag size={11} fill="#d13438" style={{ color: '#d13438' }} />}
        </div>
      </div>

      {/* Line 3: Preview Snippet */}
      <div className="mt-0.5 truncate text-[11.5px]" style={{ color: c.textMuted }}>
        {t.snippet}
      </div>
    </div>
  )
})

export const OutlookClassicShell: React.FC<{
  searchInputRef: React.RefObject<HTMLInputElement | null>
}> = React.memo(function OutlookClassicShell({ searchInputRef }) {
  const holdWelcome = useAddAccountDraft((s) => s.holdWelcome)
  const {
    settings,
    accounts,
    folders,
    counts,
    activeAccountIds,
    activeView,
    activeMailbox,
    activeCategory,
    activeFolderName,
    threads,
    selectedThreadId,
    selectedThread,
    checkedThreadIds,
    expandedFolderIds,
    sidebarVisible,
    assistantOpen,
    isSyncing,
    accountSyncProgress,
    setSidebarVisible,
    setActiveView,
    setActiveMailbox,
    setActiveCategory,
    toggleFolderExpanded,
    toggleAssistant,
    selectAllAccounts,
    soloAccount,
    selectAccountMailbox,
    selectThread,
    setVisibleThreadIds,
    ctrlToggleCheckThread,
    checkThreadRange,
    clearCheckedThreads,
    openComposer,
    openSettings,
    setCommandPaletteOpen,
    archiveThreads,
    trashThreads,
    snoozeThreads,
    moveThreadsToFolder,
    moveThreadsToAccount,
    toggleStarThread,
    toggleReadThread,
    setStarredThreads,
    setReadThreads,
    triggerSync,
    refreshAll,
    saveSettings,
    showToast,
    storePreDraft,
    voiceProfiles,
    pendingDraftThreadId,
    clearPendingDraft,
    dismissPreDraft,
    openConfirm,
    queueSendWithUndo
  } = useAppStore(
    useShallow((s) => ({
      settings: s.settings,
      accounts: s.accounts,
      folders: s.folders,
      counts: s.counts,
      activeAccountIds: s.activeAccountIds,
      activeView: s.activeView,
      activeMailbox: s.activeMailbox,
      activeCategory: s.activeCategory,
      activeFolderName: s.activeFolderName,
      threads: s.threads,
      selectedThreadId: s.selectedThreadId,
      selectedThread: s.selectedThread,
      checkedThreadIds: s.checkedThreadIds,
      expandedFolderIds: s.expandedFolderIds,
      sidebarVisible: s.sidebarVisible,
      assistantOpen: s.assistantOpen,
      isSyncing: s.isSyncing,
      accountSyncProgress: s.accountSyncProgress,
      setSidebarVisible: s.setSidebarVisible,
      setActiveView: s.setActiveView,
      setActiveMailbox: s.setActiveMailbox,
      setActiveCategory: s.setActiveCategory,
      toggleFolderExpanded: s.toggleFolderExpanded,
      toggleAssistant: s.toggleAssistant,
      selectAllAccounts: s.selectAllAccounts,
      soloAccount: s.soloAccount,
      selectAccountMailbox: s.selectAccountMailbox,
      selectThread: s.selectThread,
      setVisibleThreadIds: s.setVisibleThreadIds,
      ctrlToggleCheckThread: s.ctrlToggleCheckThread,
      checkThreadRange: s.checkThreadRange,
      clearCheckedThreads: s.clearCheckedThreads,
      openComposer: s.openComposer,
      openSettings: s.openSettings,
      setCommandPaletteOpen: s.setCommandPaletteOpen,
      archiveThreads: s.archiveThreads,
      trashThreads: s.trashThreads,
      snoozeThreads: s.snoozeThreads,
      moveThreadsToFolder: s.moveThreadsToFolder,
      moveThreadsToAccount: s.moveThreadsToAccount,
      toggleStarThread: s.toggleStarThread,
      toggleReadThread: s.toggleReadThread,
      setStarredThreads: s.setStarredThreads,
      setReadThreads: s.setReadThreads,
      triggerSync: s.triggerSync,
      refreshAll: s.refreshAll,
      saveSettings: s.saveSettings,
      showToast: s.showToast,
      storePreDraft: s.selectedThread
        ? s.preDrafts.find((p) => p.threadId === s.selectedThread!.id && p.status !== 'dismissed') || null
        : null,
      voiceProfiles: s.voiceProfiles,
      pendingDraftThreadId: s.pendingDraftThreadId,
      clearPendingDraft: s.clearPendingDraft,
      dismissPreDraft: s.dismissPreDraft,
      openConfirm: s.openConfirm,
      queueSendWithUndo: s.queueSendWithUndo
    }))
  )

  const aiUnconfigured = isAIUnconfigured(settings?.ai)

  const { ref: sidebarZoomRef, zoom: sidebarZoom, zoomBadge: sidebarZoomBadge } = usePaneZoom<HTMLElement>('sidebar')
  const { ref: listZoomRef, zoom: listZoom, zoomBadge: listZoomBadge } = usePaneZoom<HTMLElement>('list')
  const { ref: readerZoomRef, zoom: readerZoom, zoomBadge: readerZoomBadge } = usePaneZoom<HTMLElement>('reader')

  const isDark = ['dark', 'black', 'graphite'].includes(settings?.theme || 'dark')
  const showDateGroups = settings?.showDateGroups !== false
  const [ribbonTab, setRibbonTab] = useState<RibbonTab>('home')
  const [readingPaneVisible, setReadingPaneVisible] = useState(true)
  const [showBriefOnEmpty, setShowBriefOnEmpty] = useState(false)
  const [favoritesExpanded, setFavoritesExpanded] = useState(true)
  const [expandedAccounts, setExpandedAccounts] = useState<Record<string, boolean>>({})
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [listFilter, setListFilter] = useState<ListFilter>('all')
  const [sortField, setSortField] = useState<SortField>('date')
  const [sortAsc, setSortAsc] = useState(false)
  const [localFilter, setLocalFilter] = useState('')
  const [summary, setSummary] = useState<ThreadAISummary | null>(null)
  const [loadingSummary, setLoadingSummary] = useState(false)
  const [draftingThreadId, setDraftingThreadId] = useState<string | null>(null)
  const [draftStreamRequestId, setDraftStreamRequestId] = useState<string | null>(null)
  const [draftError, setDraftError] = useState<{ message: string; retryable?: boolean } | null>(null)
  const [draftUnconfigured, setDraftUnconfigured] = useState(false)
  const [localPreDraft, setLocalPreDraft] = useState<ThreadPreDraft | null>(null)
  const [editablePreDraftBody, setEditablePreDraftBody] = useState('')
  const [selectedVoiceId, setSelectedVoiceId] = useState<string | undefined>(undefined)
  const [showSnoozeMenu, setShowSnoozeMenu] = useState(false)
  const [expandedMsgIds, setExpandedMsgIds] = useState<Record<string, boolean>>({})
  const [manuallyExpandedIds, setManuallyExpandedIds] = useState<Record<string, boolean>>({})

  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const latestMsgRef = useRef<HTMLElement | null>(null)
  const draftCardRef = useRef<HTMLDivElement | null>(null)
  const activeDraftRequestIdRef = useRef<string | null>(null)
  const initializedThreadIdRef = useRef<string | null>(null)
  const [threadDropTargetKey, setThreadDropTargetKey] = useState<string | null>(null)
  const springLoadTimerRef = useRef<number | null>(null)

  const clearSpringLoad = () => {
    if (springLoadTimerRef.current !== null) {
      window.clearTimeout(springLoadTimerRef.current)
      springLoadTimerRef.current = null
    }
  }

  const scheduleSpringLoad = (fn: () => void) => {
    clearSpringLoad()
    springLoadTimerRef.current = window.setTimeout(() => {
      springLoadTimerRef.current = null
      fn()
    }, 550)
  }

  const isThreadDragEvent = (e: React.DragEvent): boolean =>
    Array.from(e.dataTransfer.types || []).includes(THREAD_DND_MIME)

  const handleThreadDropOnFolder = (
    e: React.DragEvent,
    target: {
      accountId: string
      role: Folder['role']
      folderName?: string
      folderId?: string
    }
  ) => {
    e.preventDefault()
    e.stopPropagation()
    clearSpringLoad()
    setThreadDropTargetKey(null)
    const raw = e.dataTransfer.getData(THREAD_DND_MIME)
    if (!raw) return
    let payload: { threadIds?: string[]; accountId?: string } | null = null
    try {
      payload = JSON.parse(raw) as { threadIds?: string[]; accountId?: string }
    } catch {
      return
    }
    if (!payload?.threadIds?.length) return
    if (payload.accountId && payload.accountId !== target.accountId) {
      void moveThreadsToAccount(
        payload.threadIds,
        target.accountId,
        target.role,
        target.folderName,
        target.folderId
      )
      return
    }
    void moveThreadsToFolder(payload.threadIds, target.role, target.folderName, target.folderId)
  }

  const [folderPaneWidth, setFolderPaneWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('everybox:outlook:folderWidth'))
    return Number.isFinite(saved) && saved >= 170 && saved <= 360 ? saved : 224
  })
  const [listPaneWidth, setListPaneWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('everybox:outlook:listWidth'))
    return Number.isFinite(saved) && saved >= 260 && saved <= 620 ? saved : OUTLOOK_DEFAULT_LIST_WIDTH
  })
  const [assistantWidth] = useState<number>(380)

  const loadingDraft = Boolean(selectedThread && draftingThreadId === selectedThread.id)
  const activePreDraft =
    localPreDraft && localPreDraft.threadId === selectedThread?.id && localPreDraft.status !== 'dismissed'
      ? localPreDraft
      : storePreDraft
  const draftMessage = selectedThread ? draftedFor(selectedThread, loadingDraft ? null : activePreDraft) : undefined

  useEffect(() => {
    setEditablePreDraftBody(activePreDraft?.body || '')
  }, [activePreDraft?.threadId, activePreDraft?.body])

  useEffect(() => {
    setSummary(null)
    setLoadingSummary(false)
    setLocalPreDraft(null)
    setDraftStreamRequestId(null)
    setDraftError(null)
    setDraftUnconfigured(false)
    activeDraftRequestIdRef.current = null
    setShowSnoozeMenu(false)
    setManuallyExpandedIds({})
  }, [selectedThread?.id])

  const generateAIDraft = async (voiceProfileId?: string) => {
    if (!selectedThread) return
    setDraftError(null)
    setDraftStreamRequestId(null)
    if (aiUnconfigured) {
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

  useEffect(() => {
    if (loadingDraft) draftCardRef.current?.scrollIntoView({ block: 'nearest', behavior: 'auto' })
  }, [selectedThread?.id, loadingDraft])

  const buildDraftComposerState = (detail: ThreadDetail, msg: Message) => ({
    mode: (detail.messages.length > 1 ? 'reply' : 'new') as 'reply' | 'new',
    accountId: detail.accountId,
    to: msg.to.map((p) => p.email).filter(Boolean).join(', '),
    cc: msg.cc.map((p) => p.email).filter(Boolean).join(', '),
    bcc: msg.bcc.map((p) => p.email).filter(Boolean).join(', '),
    subject: msg.subject || detail.subject,
    body: msg.bodyText || '',
    bodyHtml: msg.bodyHtml || undefined,
    replyToThreadId: detail.messages.length > 1 ? detail.id : undefined,
    replyToMessageId: detail.messages.length > 1 ? messageToAnswer(detail.messages)?.messageIdHeader : undefined,
    draftThreadId: detail.messages.length === 1 ? detail.id : undefined,
    draftRemoteId: msg.remoteId,
    attachments: msg.attachments
      .filter((a) => !a.isInline)
      .map((a) => ({
        id: a.id,
        filename: a.filename,
        mimeType: a.mimeType,
        size: a.size,
        localPath: a.localPath,
        remoteMessageId: msg.remoteId,
        remoteAttachmentId: a.remoteAttachmentId
      }))
  })

  const openDraftInComposer = (detail: ThreadDetail, msg: Message) => {
    openComposer(buildDraftComposerState(detail, msg))
  }

  const sendDraftDirectly = (detail: ThreadDetail, msg: Message) => {
    const to = msg.to.map((p) => p.email.trim()).filter((e) => e.includes('@'))
    if (to.length === 0) {
      openDraftInComposer(detail, msg)
      showToast('Add a recipient before sending', undefined, 3000)
      return
    }
    const draftRestore = buildDraftComposerState(detail, msg)
    const payload = {
      accountId: detail.accountId,
      to,
      cc: msg.cc.map((p) => p.email.trim()).filter((e) => e.includes('@')),
      bcc: msg.bcc.map((p) => p.email.trim()).filter((e) => e.includes('@')),
      subject: msg.subject || detail.subject || '(No subject)',
      bodyHtml: msg.bodyHtml || plainTextToSafeHtml(msg.bodyText || ''),
      bodyText: msg.bodyText || '',
      threadId: detail.messages.length > 1 ? detail.id : undefined,
      replyToMessageId: draftRestore.replyToMessageId,
      draftThreadId: detail.messages.length === 1 ? detail.id : undefined,
      draftRemoteId: msg.remoteId,
      attachments: draftRestore.attachments
    }
    const isForwardDraft = /^\s*fwd:/i.test(payload.subject)
    if (
      isComposerBodyEmpty(msg.bodyHtml, msg.bodyText) &&
      !isForwardDraft &&
      draftRestore.attachments.length === 0
    ) {
      openConfirm({
        title: 'Send this message without any text?',
        description: 'You have not written anything in the message yet.',
        confirmLabel: 'Send without text',
        cancelLabel: 'Cancel',
        onConfirm: () => {
          queueSendWithUndo(payload, draftRestore, settings?.undoSendSeconds ?? 5)
        }
      })
      return
    }
    queueSendWithUndo(payload, draftRestore, settings?.undoSendSeconds ?? 5)
  }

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
        if (msgs.length > 1 && latestMsgRef.current) {
          latestMsgRef.current.scrollIntoView({ block: 'start', behavior: 'auto' })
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

  const startResize = (
    e: React.MouseEvent,
    startWidth: number,
    min: number,
    max: number,
    storageKey: string,
    setter: (w: number) => void
  ) => {
    e.preventDefault()
    const startX = e.clientX
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    const onMove = (ev: MouseEvent) => {
      const next = Math.min(max, Math.max(min, startWidth + (ev.clientX - startX)))
      setter(next)
      localStorage.setItem(storageKey, String(next))
    }
    const onUp = () => {
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  // Outlook Classic color palette (Light = Office Colorful, Dark = Office Dark Gray)
  const c = isDark ? OUTLOOK_PALETTE_DARK : OUTLOOK_PALETTE_LIGHT

  const actionTargets = checkedThreadIds.length > 0 ? checkedThreadIds : selectedThreadId ? [selectedThreadId] : []
  const deleteActionOf = (ids: string[], row?: ThreadSummary) =>
    deleteActionFor(row && ids.length === 1 ? [row] : threads.filter((x) => ids.includes(x.id)), accounts, activeMailbox)
  const ribbonDelete = deleteActionOf(actionTargets)

  const openReply = (mode: 'reply' | 'replyAll' | 'forward', targetMsg?: Message) => {
    if (!selectedThread) return
    openComposer(buildReplyComposerState(selectedThread, mode, targetMsg, { outlookPrefixes: true }))
  }

  const handleFilterChange = (f: ListFilter) => {
    setListFilter(f)
    if (f === 'people' || f === 'updates') {
      void setActiveCategory(f as InboxCategory)
    } else if (activeCategory !== 'all') {
      void setActiveCategory('all')
    }
  }

  const filteredSortedThreads = useMemo(() => {
    let list = [...threads]
    if (listFilter === 'unread') {
      list = list.filter((t) => !t.isRead)
    }
    const q = localFilter.trim().toLowerCase()
    if (q) {
      list = list.filter((t) =>
        `${t.latestFrom.name} ${t.latestFrom.email} ${t.subject} ${t.snippet} ${t.accountEmail}`
          .toLowerCase()
          .includes(q)
      )
    }
    const mult = sortAsc ? 1 : -1
    list.sort((a, b) => {
      let cmp = 0
      if (sortField === 'date') cmp = a.lastMessageAt - b.lastMessageAt
      else if (sortField === 'sender')
        cmp = (a.latestFrom.name || a.latestFrom.email).localeCompare(b.latestFrom.name || b.latestFrom.email)
      else if (sortField === 'subject') cmp = (a.subject || '').localeCompare(b.subject || '')
      else if (sortField === 'unread') cmp = (a.isRead ? 0 : 1) - (b.isRead ? 0 : 1)
      return cmp !== 0 ? cmp * mult : b.lastMessageAt - a.lastMessageAt
    })
    return list
  }, [threads, listFilter, localFilter, sortField, sortAsc])

  const regionKey = dateGroupsKey()
  const groupedThreads = useMemo(() => {
    if (!showDateGroups) {
      return { '': filteredSortedThreads }
    }
    if (sortField !== 'date') {
      return { [`Arranged by ${sortField.charAt(0).toUpperCase() + sortField.slice(1)}`]: filteredSortedThreads }
    }
    const now = new Date()
    return filteredSortedThreads.reduce<Record<string, ThreadSummary[]>>((acc, t) => {
      const b = getDateGroupLabel(t.lastMessageAt, now)
      if (!acc[b]) acc[b] = []
      acc[b].push(t)
      return acc
    }, {})
  }, [filteredSortedThreads, sortField, showDateGroups, regionKey])

  const visibleThreadIds = useMemo(() => {
    const ids: string[] = []
    for (const [bucket, items] of Object.entries(groupedThreads)) {
      if (bucket && collapsedGroups[bucket]) continue
      for (const t of items) ids.push(t.id)
    }
    return ids
  }, [groupedThreads, collapsedGroups])

  useEffect(() => {
    setVisibleThreadIds(visibleThreadIds)
  }, [visibleThreadIds, setVisibleThreadIds])

  const hoverLayoutKey = useMemo(() => visibleThreadIds.join(','), [visibleThreadIds])
  const {
    containerProps: listHoverContainerProps,
    onRowMouseEnter,
    onRowMouseLeave
  } = useInstantRowHoverDom(hoverLayoutKey)

  const checkedSet = useMemo(() => new Set(checkedThreadIds), [checkedThreadIds])
  const anyBulkUnread = useMemo(
    () =>
      checkedThreadIds.length > 0 && threads.some((x) => checkedSet.has(x.id) && !x.isRead),
    [checkedThreadIds.length, threads, checkedSet]
  )
  const anyBulkUnstarred = useMemo(
    () =>
      checkedThreadIds.length > 0 && threads.some((x) => checkedSet.has(x.id) && !x.isStarred),
    [checkedThreadIds.length, threads, checkedSet]
  )
  const bulkDeleteAction = useMemo(
    () => (checkedThreadIds.length > 0 ? deleteActionOf(checkedThreadIds) : 'delete'),
    [checkedThreadIds, threads, accounts, activeMailbox]
  )

  const rowActionsRef = useRef<OutlookRowActions>(null!)
  rowActionsRef.current = {
    onDragStart: (e, t) => {
      const dragIds = checkedSet.has(t.id) && checkedThreadIds.length > 0 ? checkedThreadIds : [t.id]
      e.dataTransfer.setData(
        THREAD_DND_MIME,
        JSON.stringify({ threadIds: dragIds, accountId: t.accountId })
      )
      e.dataTransfer.setData('text/plain', t.subject || 'Conversation')
      e.dataTransfer.effectAllowed = 'move'
    },
    onClick: async (e, t) => {
      if (e.shiftKey) {
        e.preventDefault()
        checkThreadRange(t.id, visibleThreadIds)
        return
      }
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        ctrlToggleCheckThread(t.id, visibleThreadIds)
        return
      }
      if (checkedThreadIds.length > 0) {
        clearCheckedThreads()
      }
      if (activeMailbox === 'drafts') {
        const detail = await window.glassmail.getThread(t.id)
        const msg =
          [...(detail?.messages || [])].reverse().find(isOpenDraft)
        if (detail && msg) {
          openDraftInComposer(detail, msg)
          return
        }
      }
      void selectThread(t.id)
    },
    onToggleRead: (t) => {
      const { targetIds, isBulk } = resolveRowActionTargets(t.id, checkedThreadIds)
      if (isBulk) {
        void setReadThreads(targetIds, anyBulkUnread)
      } else {
        void toggleReadThread(t.id, t.isRead)
      }
    },
    onToggleFlag: (t) => {
      const { targetIds, isBulk } = resolveRowActionTargets(t.id, checkedThreadIds)
      if (isBulk) {
        void setStarredThreads(targetIds, anyBulkUnstarred)
      } else {
        void toggleStarThread(t.id, t.isStarred)
      }
    },
    onTrash: (t) => {
      const { targetIds } = resolveRowActionTargets(t.id, checkedThreadIds)
      void trashThreads(targetIds)
    }
  }

  const handleSummarize = async () => {
    if (!selectedThread) return
    setLoadingSummary(true)
    try {
      const res = await window.glassmail.summarizeThread(selectedThread.id)
      setSummary(res)
    } finally {
      setLoadingSummary(false)
    }
  }

  const mailboxDisplayTitle =
    activeFolderName ||
    ({
      inbox: 'Inbox',
      starred: 'Flagged',
      sent: 'Sent Items',
      drafts: 'Drafts',
      archive: 'Archive',
      junk: 'Junk Email',
      trash: 'Deleted Items',
      snoozed: 'Snoozed',
      waiting: 'Waiting',
      subscriptions: 'Subscriptions',
      scheduled: 'Outbox / Scheduled'
    }[activeMailbox] || activeMailbox)

  const favoriteItems: { id: MailboxId; label: string; icon: React.ReactNode; total?: number; unread?: number }[] = [
    { id: 'inbox', label: 'Inbox', icon: <Inbox size={14} />, total: counts.inboxTotal, unread: counts.inbox },
    { id: 'sent', label: 'Sent Items', icon: <Send size={14} />, total: counts.sent, unread: counts.sentUnread },
    { id: 'drafts', label: 'Drafts', icon: <FileText size={14} />, total: counts.drafts, unread: counts.draftsUnread },
    { id: 'trash', label: 'Deleted Items', icon: <Trash2 size={14} />, total: counts.trash, unread: counts.trashUnread },
    { id: 'starred', label: 'Flagged', icon: <Flag size={14} />, total: counts.starred, unread: counts.starredUnread }
  ]

  const renderOutlookCounts = (total?: number, unread?: number) => {
    const hasTotal = Boolean(total && total > 0)
    const hasUnread = Boolean(unread && unread > 0)
    if (!hasTotal && !hasUnread) return null
    return (
      <span className="ml-1.5 inline-flex shrink-0 items-baseline gap-1.5 tabular-nums">
        {hasUnread && (
          <span className="text-[11.5px] font-bold" style={{ color: c.blue }} title={`${unread} unread`}>
            {unread}
          </span>
        )}
        {hasTotal && (
          <span className="text-[10.5px] font-normal" style={{ color: c.textMuted }} title={`${total} total`}>
            {total}
          </span>
        )}
      </span>
    )
  }

  const accountFolderTreesById = useMemo(() => {
    const grouped = new Map<
      string,
      {
        byRole: Partial<Record<Folder['role'], Folder>>
        visibleCustom: Folder[]
      }
    >()
    for (const f of folders) {
      let bucket = grouped.get(f.accountId)
      if (!bucket) {
        bucket = { byRole: {}, visibleCustom: [] }
        grouped.set(f.accountId, bucket)
      }
      if (f.role === 'custom') {
        if (!f.isHidden) bucket.visibleCustom.push(f)
      } else if (!bucket.byRole[f.role]) {
        bucket.byRole[f.role] = f
      }
    }
    const out = new Map<
      string,
      {
        byRole: Partial<Record<Folder['role'], Folder>>
        customTree: FolderTreeNode[]
      }
    >()
    for (const [accountId, bucket] of grouped) {
      out.set(accountId, {
        byRole: bucket.byRole,
        customTree: bucket.visibleCustom.length > 0 ? buildFolderTree(bucket.visibleCustom) : []
      })
    }
    return out
  }, [folders])

  const accountTreeDataById = useMemo(() => {
    const standard: {
      role: 'inbox' | 'drafts' | 'sent' | 'trash' | 'junk' | 'archive'
      label: string
      icon: React.ReactNode
    }[] = [
      { role: 'inbox', label: 'Inbox', icon: <Inbox size={13} /> },
      { role: 'drafts', label: 'Drafts', icon: <FileText size={13} /> },
      { role: 'sent', label: 'Sent Items', icon: <Send size={13} /> },
      { role: 'trash', label: 'Deleted Items', icon: <Trash2 size={13} /> },
      { role: 'junk', label: 'Junk Email', icon: <ShieldAlert size={13} /> },
      { role: 'archive', label: 'Archive', icon: <Archive size={13} /> }
    ]
    const out = new Map<
      string,
      {
        standardItems: {
          key: string
          label: string
          role: Folder['role']
          mailbox: MailboxId
          folderId: string | undefined
          icon: React.ReactNode
          total: number
          unread: number
        }[]
        customTree: FolderTreeNode[]
      }
    >()
    for (const acc of accounts) {
      const folderEntry = accountFolderTreesById.get(acc.id)
      const byRole = folderEntry?.byRole
      const standardItems = standard.map((s) => {
        const m = byRole?.[s.role]
        return {
          key: `${acc.id}:${s.role}`,
          label: s.label,
          role: s.role as Folder['role'],
          mailbox: s.role as MailboxId,
          folderId: m?.id,
          icon: s.icon,
          total: s.role === 'inbox' ? acc.totalCount || m?.totalCount || 0 : m?.totalCount || 0,
          unread: s.role === 'inbox' ? acc.unreadCount || 0 : m?.unreadCount || 0
        }
      })
      out.set(acc.id, {
        standardItems,
        customTree: folderEntry?.customTree ?? []
      })
    }
    return out
  }, [accounts, accountFolderTreesById])

  const renderOutlookFolderNode = (acc: Account, node: FolderTreeNode, isSolo: boolean): React.ReactNode => {
    const folder = node.folder
    const isExpanded = Boolean(expandedFolderIds[node.key])
    const folderTargetName = folder ? folder.path || folder.name : node.fullPath
    const active =
      Boolean(folder) &&
      activeView === 'mail' &&
      isSolo &&
      (activeFolderName === folder!.name || activeFolderName === folderTargetName)
    const dropKey = `outlook-custom:${acc.id}:${node.key}`
    const isDropTarget = threadDropTargetKey === dropKey
    const displayUnread = node.hasChildren && !isExpanded ? node.rolledUpUnread : node.unreadCount
    const displayTotal = folder?.totalCount || 0
    const indentPx = 6 + node.depth * 14

    return (
      <div key={node.key}>
        <div
          onDragOver={(e) => {
            if (!isThreadDragEvent(e)) return
            if (!folder && !node.hasChildren) return
            e.preventDefault()
            e.stopPropagation()
            e.dataTransfer.dropEffect = 'move'
            if (folder && threadDropTargetKey !== dropKey) {
              setThreadDropTargetKey(dropKey)
            }
            if (node.hasChildren && !isExpanded) {
              scheduleSpringLoad(() => toggleFolderExpanded(node.key))
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              clearSpringLoad()
              if (threadDropTargetKey === dropKey) setThreadDropTargetKey(null)
            }
          }}
          onDrop={(e) => {
            if (!folder || !isThreadDragEvent(e)) return
            handleThreadDropOnFolder(e, {
              accountId: acc.id,
              role: 'custom',
              folderName: folder.path || folder.name,
              folderId: folder.id
            })
          }}
          className="flex w-full items-center justify-between pr-2 py-0.5 text-[12px] transition rounded"
          style={{
            paddingLeft: `${indentPx}px`,
            background: isDropTarget ? c.selected : active ? c.selected : 'transparent',
            color: active ? c.blue : c.text,
            outline: isDropTarget ? `1.5px solid ${c.blue}` : undefined,
            fontWeight: active || displayUnread > 0 ? 600 : 400
          }}
        >
          {node.hasChildren ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                toggleFolderExpanded(node.key)
              }}
              className="mr-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded hover:bg-[var(--bg-hover)]"
              aria-label={isExpanded ? `Collapse ${node.name}` : `Expand ${node.name}`}
            >
              {isExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            </button>
          ) : (
            <span className="mr-0.5 inline-block w-4 shrink-0" />
          )}

          <button
            type="button"
            onClick={() => {
              if (folder) {
                void selectAccountMailbox(acc.id, 'inbox', folder.path || folder.name)
              } else if (node.hasChildren) {
                toggleFolderExpanded(node.key)
              }
            }}
            className="flex min-w-0 flex-1 items-center gap-1.5 py-0.5 text-left"
            title={node.fullPath}
          >
            {renderFolderIcon(folder?.icon, acc.provider === 'gmail', folder?.color, 13)}
            <span className="truncate">{node.name}</span>
          </button>

          {renderOutlookCounts(displayTotal, displayUnread)}
        </div>

        {node.hasChildren && isExpanded && (
          <div>{node.children.map((child) => renderOutlookFolderNode(acc, child, isSolo))}</div>
        )}
      </div>
    )
  }

  const readerWidthMode = settings?.readerWidth || 'comfortable'
  const readerBodyScale = readerWidthMode === 'narrow' ? 1 : readerWidthMode === 'wide' ? 1.2 : 1.05

  return (
    <div
      className="flex h-screen w-screen flex-col overflow-hidden select-none"
      style={{
        background: c.listBg,
        color: c.text,
        fontFamily: '"Segoe UI", "Segoe UI Variable", -apple-system, BlinkMacSystemFont, sans-serif'
      }}
    >
      {/* 1. Office Blue Title Bar */}
      <header
        className="app-drag app-titlebar-right-inset flex h-[36px] shrink-0 items-center justify-between gap-2 pl-2.5"
        style={{ background: c.titleBg, color: c.titleText }}
      >
        {/* Quick Access Toolbar + App Title */}
        <div className="app-no-drag flex shrink-0 items-center gap-1.5">
          <button
            onClick={() => void triggerSync()}
            className="rounded p-1 transition hover:bg-white/15"
            title="Send/Receive All Folders"
          >
            <RefreshCw size={13} className={isSyncing ? 'animate-spin' : ''} />
          </button>
          <button
            onClick={() => openComposer({ mode: 'new' })}
            className="rounded p-1 transition hover:bg-white/15"
            title="New Email (Ctrl+N)"
          >
            <MailPlus size={13} />
          </button>
          <img
            src={appIcon}
            alt="EveryBox"
            className="ml-1 h-5 w-5 shrink-0 object-contain"
          />
          <span className="ml-1 text-[12px] font-semibold tracking-tight opacity-95">
            EveryBox — Mail
          </span>
        </div>

        {/* Classic Outlook Top Search Bar */}
        <SearchBarInput
          inputRef={searchInputRef}
          formClassName="app-no-drag flex h-[26px] min-w-0 w-full max-w-[460px] items-center gap-2 rounded-[4px] px-2.5"
          formStyle={{
            background: isDark ? '#323130' : 'rgba(255, 255, 255, 0.92)',
            color: isDark ? '#F3F2F1' : '#242424'
          }}
          icon={<Search size={13} style={{ color: isDark ? '#8A8886' : '#0F6CBD' }} className="shrink-0" />}
          placeholder="Search"
          ariaLabel="Search"
          inputClassName="min-w-0 flex-1 bg-transparent text-[12px] outline-none placeholder:opacity-70"
          clearButtonClassName="rounded p-0.5 hover:bg-[var(--bg-hover)]"
          clearIconSize={12}
          rightSlot={
            <button
              type="button"
              onClick={() => setCommandPaletteOpen(true)}
              className="rounded px-1.5 py-0.5 text-[10px] font-medium opacity-70 hover:opacity-100"
              title="Command Palette (Ctrl+K)"
            >
              Ctrl+K
            </button>
          }
        />

        <div className="app-no-drag flex shrink-0 items-center justify-end gap-2">
          <UpdateAvailableButton compact />
        </div>
      </header>

      <UpdateProgressBanner />
      <DemoModeBanner />

      {/* 2. Classic Outlook Ribbon */}
      <div className="shrink-0 border-b" style={{ background: c.ribbonTabBg, borderColor: c.border }}>
        {/* Ribbon Tabs */}
        <div className="flex h-7 items-center gap-1 px-2 text-[12px]">
          <button
            onClick={() => openSettings('accounts')}
            className="mr-1 rounded-[3px] px-3 py-0.5 font-medium text-white transition hover:opacity-90"
            style={{ background: c.bluePrimary }}
          >
            File
          </button>
          {(
            [
              { id: 'home', label: 'Home' },
              { id: 'send-receive', label: 'Send / Receive' },
              { id: 'view', label: 'View' }
            ] as { id: RibbonTab; label: string }[]
          ).map((t) => {
            const active = ribbonTab === t.id
            return (
              <button
                key={t.id}
                onClick={() => setRibbonTab(t.id)}
                className="relative h-full px-3 text-[12px] transition hover:bg-[var(--bg-hover)]"
                style={{
                  fontWeight: active ? 600 : 400,
                  color: active ? c.text : c.textSec
                }}
              >
                {t.label}
                {active && (
                  <span
                    className="absolute bottom-0 left-2 right-2 h-[2px]"
                    style={{ background: c.blue }}
                  />
                )}
              </button>
            )
          })}
          <div className="flex-1" />
          <button
            onClick={() => openSettings('themes')}
            className="rounded px-2 py-0.5 text-[11px] transition hover:bg-[var(--bg-hover)]"
            style={{ color: c.textMuted }}
            title="Switch Experience Theme"
          >
            Theme: Outlook Classic
          </button>
        </div>

        {/* Ribbon Command Strip */}
        <div
          className="flex h-[42px] items-center gap-1 overflow-x-auto border-t px-2.5"
          style={{ background: c.ribbonBg, borderColor: c.borderSubtle }}
        >
          {ribbonTab === 'home' && (
            <>
              <button
                onClick={() => openComposer({ mode: 'new' })}
                className="inline-flex items-center gap-1.5 rounded-[4px] px-3 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90"
                style={{ background: c.bluePrimary }}
              >
                <MailPlus size={14} />
                New Email
              </button>

              <div className="mx-1.5 h-6 w-px" style={{ background: c.border }} />

              <button
                disabled={actionTargets.length === 0 || ribbonDelete === 'none'}
                onClick={() => void trashThreads(actionTargets)}
                className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)] disabled:opacity-40"
                title={ribbonDelete === 'none' ? GMAIL_TRASH_NOTE : ribbonDelete === 'trash' ? 'Move to Trash' : 'Delete'}
              >
                <Trash2 size={14} style={{ color: '#d13438' }} />
                {ribbonDelete === 'delete' ? 'Delete' : 'Move to Trash'}
              </button>
              <button
                disabled={actionTargets.length === 0}
                onClick={() => void archiveThreads(actionTargets)}
                className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)] disabled:opacity-40"
                title="Archive (E)"
              >
                <Archive size={14} style={{ color: '#107c10' }} />
                Archive
              </button>

              <div className="mx-1.5 h-6 w-px" style={{ background: c.border }} />

              <button
                disabled={!selectedThread}
                onClick={() => openReply('reply')}
                className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)] disabled:opacity-40"
                title="Reply (R)"
              >
                <Reply size={14} style={{ color: c.blue }} />
                Reply
              </button>
              <button
                disabled={!selectedThread}
                onClick={() => openReply('replyAll')}
                className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)] disabled:opacity-40"
                title="Reply All (A)"
              >
                <ReplyAll size={14} style={{ color: c.blue }} />
                Reply All
              </button>
              <button
                disabled={!selectedThread}
                onClick={() => openReply('forward')}
                className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)] disabled:opacity-40"
                title="Forward (F)"
              >
                <Forward size={14} style={{ color: c.blue }} />
                Forward
              </button>

              <div className="mx-1.5 h-6 w-px" style={{ background: c.border }} />

              <button
                disabled={!selectedThread}
                onClick={() => selectedThread && void toggleReadThread(selectedThread.id, selectedThread.isRead)}
                className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)] disabled:opacity-40"
                title="Toggle Read / Unread"
              >
                <MailOpen size={14} />
                {selectedThread?.isRead ? 'Mark Unread' : 'Mark Read'}
              </button>
              <button
                disabled={!selectedThread}
                onClick={() => selectedThread && void toggleStarThread(selectedThread.id, selectedThread.isStarred)}
                className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)] disabled:opacity-40"
                title="Flag / Follow Up"
              >
                <Flag
                  size={14}
                  fill={selectedThread?.isStarred ? '#d13438' : 'none'}
                  style={{ color: selectedThread?.isStarred ? '#d13438' : 'currentColor' }}
                />
                Flag
              </button>

              <div className="relative">
                <button
                  disabled={actionTargets.length === 0}
                  onClick={() => setShowSnoozeMenu((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)] disabled:opacity-40"
                  title="Snooze"
                >
                  <Clock size={14} />
                  Snooze
                </button>
                {showSnoozeMenu && actionTargets.length > 0 && (
                  <div
                    className="absolute left-0 top-9 z-40 w-44 rounded border py-1 shadow-lg"
                    style={{ background: c.ribbonBg, borderColor: c.border }}
                  >
                    {[
                      { h: 3, label: 'Later today (+3h)' },
                      { h: 24, label: 'Tomorrow morning' },
                      { h: 72, label: 'In 3 days' },
                      { h: 168, label: 'Next week' }
                    ].map((opt) => (
                      <button
                        key={opt.h}
                        onClick={() => {
                          setShowSnoozeMenu(false)
                          void snoozeThreads(actionTargets, Date.now() + opt.h * 3600_000, opt.label)
                        }}
                        className="block w-full px-3 py-1.5 text-left text-[12px] hover:bg-[var(--bg-hover)]"
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="mx-1.5 h-6 w-px" style={{ background: c.border }} />

              <button
                onClick={toggleAssistant}
                className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 text-[12px] font-medium transition"
                style={{
                  background: assistantOpen ? c.selected : 'transparent',
                  color: assistantOpen ? c.blue : c.text
                }}
                title="EveryBox AI Assistant"
              >
                <Sparkles size={14} style={{ color: c.blue }} />
                AI Assistant
              </button>
            </>
          )}

          {ribbonTab === 'send-receive' && (
            <>
              <button
                onClick={() => void triggerSync()}
                className="inline-flex items-center gap-1.5 rounded-[4px] px-3 py-1.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
              >
                <RefreshCw size={14} className={isSyncing ? 'animate-spin' : ''} style={{ color: c.blue }} />
                Send/Receive All Folders
              </button>
              <div className="mx-1.5 h-6 w-px" style={{ background: c.border }} />
              <button
                onClick={() => openSettings('accounts')}
                className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)]"
              >
                <Settings size={14} />
                Account Settings
              </button>
            </>
          )}

          {ribbonTab === 'view' && (
            <>
              <button
                onClick={() => setSidebarVisible(!sidebarVisible)}
                className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)]"
              >
                <PanelLeft size={14} />
                Folder Pane: {sidebarVisible ? 'Normal' : 'Hidden'}
              </button>
              <button
                onClick={() => setReadingPaneVisible((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)]"
              >
                Reading Pane: {readingPaneVisible ? 'Right' : 'Off'}
              </button>
              <div className="mx-1.5 h-6 w-px" style={{ background: c.border }} />
              <button
                onClick={() => setShowBriefOnEmpty((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)]"
              >
                Empty Pane: {showBriefOnEmpty ? 'Today Brief' : 'Classic Blank'}
              </button>
              <button
                onClick={() => settings && void saveSettings({ ...settings, showDateGroups: !showDateGroups })}
                className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)]"
              >
                Day Separators: {showDateGroups ? 'On' : 'Off'}
              </button>
              <div className="mx-1.5 h-6 w-px" style={{ background: c.border }} />
              <button
                onClick={() => openSettings('themes')}
                className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)]"
              >
                Switch Theme…
              </button>
            </>
          )}
        </div>
      </div>

      {/* 3. Main Outlook Workspace */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Far-Left Classic Outlook Navigation Rail */}
        <nav
          className="flex w-[46px] shrink-0 flex-col items-center justify-between border-r py-2"
          style={{ background: c.railBg, borderColor: c.border }}
        >
          <div className="flex flex-col items-center gap-1 w-full">
            {[
              { id: 'mail' as const, label: 'Mail', icon: <Mail size={18} />, active: activeView === 'mail' },
              { id: 'calendar' as const, label: 'Calendar', icon: <Calendar size={18} />, active: activeView === 'calendar' },
              {
                id: 'autopilot' as const,
                label: 'Autopilot',
                icon: <Zap size={18} fill={activeView === 'autopilot' ? '#f5b841' : 'none'} style={activeView === 'autopilot' ? { color: '#e5a424' } : undefined} />,
                active: activeView === 'autopilot'
              },
              { id: 'subscriptions' as const, label: 'Subscriptions', icon: <Newspaper size={18} />, active: activeView === 'subscriptions' }
            ].map((item) => (
              <button
                key={item.id}
                onClick={() => setActiveView(item.id)}
                className="relative flex h-10 w-full items-center justify-center transition hover:bg-[var(--bg-hover)]"
                style={{ color: item.active ? c.blue : c.textSec }}
                title={item.label}
              >
                {item.active && (
                  <span className="absolute left-0 top-2 bottom-2 w-[3px] rounded-r" style={{ background: c.blue }} />
                )}
                {item.icon}
              </button>
            ))}
            <button
              onClick={toggleAssistant}
              className="relative flex h-10 w-full items-center justify-center transition hover:bg-[var(--bg-hover)]"
              style={{ color: assistantOpen ? c.blue : c.textSec }}
              title="AI Assistant"
            >
              {assistantOpen && (
                <span className="absolute left-0 top-2 bottom-2 w-[3px] rounded-r" style={{ background: c.blue }} />
              )}
              <Sparkles size={18} />
            </button>
          </div>

          <button
            onClick={() => openSettings('accounts')}
            className="flex h-10 w-full items-center justify-center transition hover:bg-[var(--bg-hover)]"
            style={{ color: c.textSec }}
            title="Settings"
          >
            <Settings size={17} />
          </button>
        </nav>

        {/* Left Folder Pane (Favorites + Per-Account Collapsible Trees) */}
        {sidebarVisible && activeView !== 'triage' && (
          <>
            <aside
              ref={sidebarZoomRef}
              className="relative flex h-full shrink-0 flex-col overflow-hidden border-r"
              style={{ width: folderPaneWidth, background: c.folderBg, borderColor: c.border }}
            >
              {sidebarZoomBadge}
              <div className="flex-1 overflow-y-auto py-2" style={{ zoom: sidebarZoom }}>
              {/* Favorites */}
              <div className="mb-2">
                <button
                  onClick={() => setFavoritesExpanded((v) => !v)}
                  className="flex w-full items-center gap-1.5 px-2.5 py-1 text-[11.5px] font-semibold uppercase tracking-wide"
                  style={{ color: c.textSec }}
                >
                  {favoritesExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  Favorites
                </button>
                {favoritesExpanded && (
                  <div className="mt-0.5">
                    {favoriteItems.map((item) => {
                      const isActive =
                        activeView === 'mail' &&
                        activeAccountIds.length === 0 &&
                        !activeFolderName &&
                        activeMailbox === item.id
                      return (
                        <button
                          key={item.id}
                          onClick={async () => {
                            if (activeAccountIds.length > 0) await selectAllAccounts()
                            await setActiveMailbox(item.id)
                          }}
                          className="flex w-full items-center justify-between px-4 py-1.5 text-[12.5px] transition"
                            style={{
                            background: isActive ? c.selected : 'transparent',
                            color: isActive ? c.blue : c.text,
                            fontWeight: isActive || (item.unread && item.unread > 0) ? 600 : 400
                          }}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            {item.icon}
                            <span className="truncate">{item.label}</span>
                          </span>
                          {renderOutlookCounts(item.total, item.unread)}
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>

              <div className="mx-3 my-1.5 h-px" style={{ background: c.border }} />

              {/* All Mailboxes Focus Reset */}
              <button
                onClick={() => void selectAllAccounts()}
                className="mb-1 flex w-full items-center justify-between px-3 py-1.5 text-[12px] font-semibold transition"
                style={{
                  background: activeAccountIds.length === 0 && !activeFolderName ? c.hover : 'transparent',
                  color: activeAccountIds.length === 0 ? c.blue : c.textSec
                }}
              >
                <span>All Mailboxes ({accounts.length})</span>
                {renderOutlookCounts(counts.inboxTotal, counts.inbox)}
              </button>

              {/* Per-Account Collapsible Trees */}
              <div className="space-y-1">
                {accounts.map((acc) => {
                  const isExpanded = Boolean(expandedAccounts[acc.id])
                  const isSolo = activeAccountIds.length === 1 && activeAccountIds[0] === acc.id
                  const accountTree = accountTreeDataById.get(acc.id)
                  const standardItems = accountTree?.standardItems ?? []
                  const customTree = accountTree?.customTree ?? []
                  return (
                    <div key={acc.id}>
                      <div
                        onDragOver={(e) => {
                          if (!isThreadDragEvent(e)) return
                          e.preventDefault()
                          e.dataTransfer.dropEffect = 'move'
                          if (!isExpanded) {
                            scheduleSpringLoad(() =>
                              setExpandedAccounts((prev) => ({ ...prev, [acc.id]: true }))
                            )
                          }
                        }}
                        onDragLeave={(e) => {
                          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                            clearSpringLoad()
                          }
                        }}
                        onDrop={(e) => {
                          if (!isThreadDragEvent(e)) return
                          handleThreadDropOnFolder(e, {
                            accountId: acc.id,
                            role: 'inbox',
                            folderName: 'Inbox'
                          })
                        }}
                        className="flex items-center gap-1 px-2 py-1 text-[12.5px] font-semibold"
                        style={{
                          background: isSolo && !activeFolderName ? c.hover : 'transparent',
                          color: c.text
                        }}
                      >
                        <button
                          onClick={() =>
                            setExpandedAccounts((prev) => ({ ...prev, [acc.id]: !prev[acc.id] }))
                          }
                          className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
                        >
                          {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        </button>
                        <button
                          onClick={() => void soloAccount(acc.id)}
                          className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-left"
                          title={`Focus ${acc.email}`}
                        >
                          <AccountBadge icon={acc.icon} color={acc.color} size="xs" title={acc.email} />
                          <span className="truncate">{acc.email}</span>
                        </button>
                        <span className="pr-1">{renderOutlookCounts(acc.totalCount, acc.unreadCount)}</span>
                      </div>

                      {isExpanded && (
                        <div className="pl-3">
                          {standardItems.map((fi) => {
                            const active =
                              activeView === 'mail' &&
                              isSolo &&
                              !activeFolderName &&
                              activeMailbox === fi.mailbox
                            const canDrop = ['inbox', 'archive', 'junk', 'trash'].includes(fi.role)
                            const dropKey = `outlook-sys:${fi.key}`
                            const isDropTarget = threadDropTargetKey === dropKey
                            return (
                              <button
                                key={fi.key}
                                onClick={() => void selectAccountMailbox(acc.id, fi.mailbox, null)}
                                onDragOver={(e) => {
                                  if (!canDrop || !isThreadDragEvent(e)) return
                                  e.preventDefault()
                                  e.stopPropagation()
                                  e.dataTransfer.dropEffect = 'move'
                                  if (threadDropTargetKey !== dropKey) setThreadDropTargetKey(dropKey)
                                }}
                                onDragLeave={(e) => {
                                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                                    if (threadDropTargetKey === dropKey) setThreadDropTargetKey(null)
                                  }
                                }}
                                onDrop={(e) => {
                                  if (!canDrop || !isThreadDragEvent(e)) return
                                  handleThreadDropOnFolder(e, {
                                    accountId: acc.id,
                                    role: fi.role,
                                    folderName: fi.label,
                                    folderId: fi.folderId
                                  })
                                }}
                                className="flex w-full items-center justify-between rounded px-2.5 py-1 text-[12px] transition"
                                style={{
                                  background: isDropTarget ? c.selected : active ? c.selected : 'transparent',
                                  color: active ? c.blue : c.text,
                                  outline: isDropTarget ? `1.5px solid ${c.blue}` : undefined,
                                  fontWeight: active || fi.unread > 0 ? 600 : 400
                                }}
                              >
                                <span className="flex min-w-0 items-center gap-2">
                                  {fi.icon}
                                  <span className="truncate">{fi.label}</span>
                                </span>
                                {renderOutlookCounts(fi.total, fi.unread)}
                              </button>
                            )
                          })}
                          {customTree.map((node) => renderOutlookFolderNode(acc, node, isSolo))}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
              </div>
            </aside>

            <div
              onMouseDown={(e) =>
                startResize(e, folderPaneWidth, 170, 360, 'everybox:outlook:folderWidth', setFolderPaneWidth)
              }
              className="w-1 shrink-0 cursor-col-resize hover:bg-[#0F6CBD]/40"
            />
          </>
        )}

        {/* Active Center / Right Views */}
        {activeView === 'calendar' && (
          <ErrorBoundary paneName="Calendar">
            <CalendarView />
          </ErrorBoundary>
        )}
        {activeView === 'triage' && (
          <ErrorBoundary paneName="Triage">
            <TriageView />
          </ErrorBoundary>
        )}
        {activeView === 'subscriptions' && (
          <ErrorBoundary paneName="Subscriptions">
            <SubscriptionsView />
          </ErrorBoundary>
        )}
        {activeView === 'autopilot' && (
          <ErrorBoundary paneName="Autopilot">
            <AutopilotView />
          </ErrorBoundary>
        )}
        {(activeView === 'mail' || activeView === 'assistant') && (
          settings !== null && (accounts.length === 0 || holdWelcome) ? (
            <EmptyAccountsWelcome />
          ) : (
          <>
            {/* Message List Pane */}
            <section
              ref={listZoomRef}
              className="relative flex h-full shrink-0 flex-col border-r"
              style={{
                width: readingPaneVisible ? listPaneWidth : '100%',
                flex: readingPaneVisible ? undefined : 1,
                background: c.listBg,
                borderColor: c.border
              }}
            >
              {listZoomBadge}
              <div className="flex min-h-0 flex-1 flex-col" style={{ zoom: listZoom }}>
              {/* Classic Outlook List Header */}
              <div className="border-b px-3 py-2" style={{ borderColor: c.border }}>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-3 text-[12.5px]">
                    {(
                      [
                        { id: 'all', label: 'All' },
                        { id: 'unread', label: 'Unread' },
                        { id: 'people', label: 'Focused' },
                        { id: 'updates', label: 'Other' }
                      ] as { id: ListFilter; label: string }[]
                    ).map((tab) => {
                      const active = listFilter === tab.id
                      return (
                        <button
                          key={tab.id}
                          onClick={() => handleFilterChange(tab.id)}
                          className="relative pb-1 transition"
                          style={{
                            fontWeight: active ? 600 : 400,
                            color: active ? c.blue : c.textSec
                          }}
                        >
                          {tab.label}
                          {active && (
                            <span
                              className="absolute bottom-0 left-0 right-0 h-[2px]"
                              style={{ background: c.blue }}
                            />
                          )}
                        </button>
                      )
                    })}
                  </div>

                  <button
                    onClick={() => {
                      const order: SortField[] = ['date', 'sender', 'subject', 'unread']
                      const next = order[(order.indexOf(sortField) + 1) % order.length]
                      setSortField(next)
                      setSortAsc(next === 'sender' || next === 'subject')
                    }}
                    className="rounded px-1.5 py-0.5 text-[11px] transition hover:bg-[var(--bg-hover)]"
                    style={{ color: c.textMuted }}
                    title="Cycle sort order"
                  >
                    By {sortField.charAt(0).toUpperCase() + sortField.slice(1)} {sortAsc ? '↑' : '↓'}
                  </button>
                </div>

                {/* Inline Mailbox Search */}
                <div
                  className="mt-1.5 flex items-center gap-1.5 rounded-[3px] border px-2 py-1"
                  style={{ borderColor: c.border, background: isDark ? '#252423' : '#FAF9F8' }}
                >
                  <Search size={12} style={{ color: c.textMuted }} />
                  <input
                    value={localFilter}
                    onChange={(e) => setLocalFilter(e.target.value)}
                    placeholder={`Search ${mailboxDisplayTitle}`}
                    className="flex-1 bg-transparent text-[11.5px] outline-none"
                  />
                  {localFilter && (
                    <button onClick={() => setLocalFilter('')}>
                      <X size={11} style={{ color: c.textMuted }} />
                    </button>
                  )}
                </div>
              </div>

              {/* Scrollable Message Rows; the key opens another folder at its top */}
              <div key={`${activeMailbox}|${activeFolderName ?? ''}`} className="flex-1 overflow-y-auto" {...listHoverContainerProps}>
                {(() => {
                  const arrivingAccounts = getArrivingAccounts(accounts, activeAccountIds, accountSyncProgress)
                  if (Object.keys(groupedThreads).length === 0) {
                    if (arrivingAccounts.length > 0 && !localFilter.trim()) {
                      return <MailArrivingEmptyState arriving={arrivingAccounts} />
                    }
                    return (
                      <div className="p-8 text-center text-[12.5px]" style={{ color: c.textMuted }}>
                        We didn&apos;t find anything to show here.
                      </div>
                    )
                  }
                  return (
                    <>
                      {arrivingAccounts.length > 0 && <MailArrivingBanner arriving={arrivingAccounts} />}
                      {Object.entries(groupedThreads).map(([bucket, items]) => {
                    const isCollapsed = bucket ? Boolean(collapsedGroups[bucket]) : false
                    return (
                    <div key={bucket || 'all'}>
                      {bucket && (
                        <button
                          type="button"
                          onClick={() =>
                            setCollapsedGroups((prev) => ({ ...prev, [bucket]: !prev[bucket] }))
                          }
                          className="sticky top-0 z-10 flex w-full items-center justify-between border-y px-2.5 py-1 text-left text-[11.5px] font-semibold transition"
                          style={{
                            background: isDark ? '#3F3E3D' : '#E5E3E1',
                            borderColor: isDark ? '#525150' : '#D2D0CE',
                            color: isDark ? '#FFFFFF' : '#242424'
                          }}
                        >
                          <span className="flex items-center gap-1.5">
                            {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                            <span>{bucket}</span>
                          </span>
                          {isCollapsed && (
                            <span className="text-[11px] font-normal opacity-80">
                              {items.length}
                            </span>
                          )}
                        </button>
                      )}
                      {!isCollapsed &&
                        items.map((t) => {
                          const isSelected = selectedThreadId === t.id
                          const isChecked = checkedSet.has(t.id)
                          const isBulkHover = isChecked && checkedThreadIds.length > 1
                          const hoverCount = isBulkHover ? checkedThreadIds.length : 1
                          const hoverDelete = isBulkHover
                            ? bulkDeleteAction
                            : deleteActionFor([t], accounts, activeMailbox)
                          return (
                            <OutlookThreadRow
                              key={t.id}
                              thread={t}
                              isSelected={isSelected}
                              isChecked={isChecked}
                              showAccountBadge={activeAccountIds.length !== 1}
                              isBulkHover={isBulkHover}
                              hoverCount={hoverCount}
                              hoverDelete={hoverDelete}
                              anyBulkUnread={isBulkHover ? anyBulkUnread : !t.isRead}
                              anyBulkUnstarred={isBulkHover ? anyBulkUnstarred : !t.isStarred}
                              palette={c}
                              regionKey={regionKey}
                              onMouseEnter={onRowMouseEnter}
                              onMouseLeave={onRowMouseLeave}
                              actionsRef={rowActionsRef}
                            />
                          )
                        })}
                    </div>
                    )
                  })}
                    </>
                  )
                })()}
              </div>
              </div>
            </section>

            {/* Resizer between List and Reading Pane */}
            {readingPaneVisible && (
              <>
                <div
                  data-testid="outlook-list-resizer"
                  onMouseDown={(e) =>
                    startResize(e, listPaneWidth, 260, 620, 'everybox:outlook:listWidth', setListPaneWidth)
                  }
                  onDoubleClick={() => {
                    setListPaneWidth(OUTLOOK_DEFAULT_LIST_WIDTH)
                    localStorage.setItem('everybox:outlook:listWidth', String(OUTLOOK_DEFAULT_LIST_WIDTH))
                  }}
                  className="pane-splitter"
                  style={{ '--splitter-accent': '#0F6CBD' } as React.CSSProperties}
                  title="Drag to resize message list (double-click to reset)"
                />

                {/* Right Reading Pane */}
                <section
                  ref={readerZoomRef}
                  data-reading-pane="true"
                  className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
                  style={{ background: c.readerBg }}
                >
                  {readerZoomBadge}
                  {selectedThread ? (
                    <div ref={scrollContainerRef} className="flex h-full flex-col overflow-y-auto">
                      <div className="flex min-h-full flex-col" style={{ zoom: readerZoom }}>
                      {/* Subject Header */}
                      <div
                        className="border-b px-6 py-3.5"
                        style={{ background: c.readerHeaderBg, borderColor: c.border }}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <h1 className="text-[18px] font-semibold leading-snug">{selectedThread.subject}</h1>
                          <div className="flex shrink-0 items-center gap-2">
                            {selectedThread.messages.length > 1 && (
                              <button
                                onClick={() => {
                                  const allExp = selectedThread.messages.every((m) => expandedMsgIds[m.id] !== false)
                                  const latestIdxForToggle = latestMessageIndex(selectedThread.messages)
                                  const next: Record<string, boolean> = {}
                                  selectedThread.messages.forEach((m, idx) => {
                                    next[m.id] = allExp ? idx === latestIdxForToggle : true
                                  })
                                  setManuallyExpandedIds({})
                                  setExpandedMsgIds(next)
                                }}
                                className="inline-flex items-center gap-1 rounded-[3px] border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                                style={{ borderColor: c.border, color: c.textSec }}
                              >
                                {selectedThread.messages.every((m) => expandedMsgIds[m.id] !== false)
                                  ? 'Collapse older'
                                  : `Expand all (${selectedThread.messages.length})`}
                              </button>
                            )}
                            {!aiUnconfigured && (
                              <>
                                <button
                                  onClick={() => void generateAIDraft()}
                                  disabled={loadingDraft}
                                  className="inline-flex items-center gap-1 rounded-[3px] border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                                  style={{ borderColor: c.border, color: c.blue }}
                                >
                                  <Sparkles size={12} />
                                  {loadingDraft ? 'Drafting…' : 'AI Draft'}
                                </button>
                                <button
                                  onClick={() => void handleSummarize()}
                                  disabled={loadingSummary}
                                  className="inline-flex items-center gap-1 rounded-[3px] border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                                  style={{ borderColor: c.border, color: c.blue }}
                                >
                                  <Sparkles size={12} />
                                  {loadingSummary ? 'Summarizing…' : 'AI Summary'}
                                </button>
                              </>
                            )}
                            <span
                              className="inline-flex items-center gap-1.5 rounded-[3px] border px-2 py-1 text-[11px]"
                              style={{ borderColor: c.border, color: c.textMuted }}
                            >
                              <AccountBadge
                                icon={selectedThread.accountIcon}
                                color={selectedThread.accountColor}
                                size="xs"
                                title={selectedThread.accountEmail}
                              />
                              {selectedThread.accountEmail}
                            </span>
                          </div>
                        </div>

                        {draftUnconfigured ? (
                          <div className="mt-3">
                            <AISetupCard
                              compact
                              onConfigured={() => {
                                setDraftUnconfigured(false)
                                void generateAIDraft()
                              }}
                            />
                          </div>
                        ) : (loadingDraft || activePreDraft || draftError) ? (
                          <div ref={draftCardRef} className="mt-3">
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
                        ) : null}

                        {selectedThread.scamWarning && (
                          <div
                            className="mt-2.5 flex items-center gap-2 rounded-[3px] border px-3 py-2 text-[12px]"
                            style={{ background: 'rgba(209,52,56,0.1)', borderColor: '#d13438' }}
                          >
                            <AlertTriangle size={14} style={{ color: '#d13438' }} />
                            <span>{selectedThread.scamWarning}</span>
                          </div>
                        )}

                        {summary && (
                          summary.unconfigured ? (
                            <div className="mt-3">
                              <AISetupCard compact onConfigured={() => void handleSummarize()} />
                            </div>
                          ) : (
                          <div
                            className="mt-3 rounded-[4px] border p-3 text-[12.5px]"
                            style={{ background: c.listBg, borderColor: c.border }}
                          >
                            <div className="flex items-center justify-between text-[11px] font-semibold" style={{ color: c.blue }}>
                              <span className="inline-flex items-center gap-1">
                                <Sparkles size={12} /> AI Summary
                              </span>
                              <span style={{ color: c.textMuted }}>{summary.providerLabel}</span>
                            </div>
                            <p className="mt-1.5 leading-relaxed">{summary.gist}</p>
                            {summary.actionItems.length > 0 && (
                              <ul className="mt-2 list-disc space-y-0.5 pl-4 text-[12px]" style={{ color: c.textSec }}>
                                {summary.actionItems.map((it, idx) => (
                                  <li key={idx}>{it}</li>
                                ))}
                              </ul>
                            )}
                          </div>
                          )
                        )}
                      </div>

                      {/* Messages */}
                      <div className="flex-1 space-y-4 px-6 py-4 select-text">
                        {(() => {
                          const latestIdx = latestMessageIndex(selectedThread.messages)
                          return selectedThread.messages.map((m, idx) => {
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
                                  className="flex cursor-pointer items-center justify-between gap-3 rounded-[4px] border px-3 py-2 transition hover:bg-[var(--bg-hover)]"
                                style={{ background: c.readerHeaderBg, borderColor: c.border }}
                                title="Click to expand message"
                              >
                                <div className="flex min-w-0 items-center gap-2.5">
                                  <ChevronRight size={13} className="shrink-0" style={{ color: c.textMuted }} />
                                  <span className="shrink-0 text-[12.5px] font-semibold">
                                    {m.from.name || m.from.email}
                                  </span>
                                  <span className="truncate text-[12px]" style={{ color: c.textMuted }}>
                                    {m.snippet || m.bodyText.slice(0, 120)}
                                  </span>
                                </div>
                                <div className="flex shrink-0 items-center gap-2 text-[11.5px]" style={{ color: c.textMuted }}>
                                  {m.hasAttachments && <Paperclip size={11} />}
                                  <MessageFolderPill message={m} messageCount={selectedThread.messages.length} />
                                  <span>{formatOutlookRowDate(m.date)}</span>
                                </div>
                              </article>
                            )
                          }

                          return (
                          <article
                            key={m.id}
                            ref={isLatest ? latestMsgRef : undefined}
                            className="scroll-mt-4 border-b pb-5 last:border-b-0"
                            style={{ borderColor: c.borderSubtle }}
                          >
                            {/* Classic Outlook Message Header with inline Reply/Reply All/Forward */}
                            <div className="flex items-start justify-between gap-3">
                              <div className="flex items-start gap-3">
                                {isMulti && !isLatest && (
                                  <button
                                    onClick={() => setExpandedMsgIds((prev) => ({ ...prev, [m.id]: false }))}
                                    className="mt-1 rounded p-0.5 hover:bg-[var(--bg-hover)]"
                                    style={{ color: c.textMuted }}
                                    title="Collapse message"
                                  >
                                    <ChevronDown size={13} />
                                  </button>
                                )}
                                <div
                                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[12px] font-semibold text-white"
                                  style={{ background: c.bluePrimary }}
                                >
                                  {(m.from.name || m.from.email).slice(0, 2).toUpperCase()}
                                </div>
                                <div>
                                  <div className="flex flex-wrap items-center gap-1.5 text-[13.5px] font-semibold">
                                    <span>{m.from.name || m.from.email}</span>
                                    <span className="text-[12px] font-normal" style={{ color: c.textMuted }}>
                                      &lt;{m.from.email}&gt;
                                    </span>
                                    {isOpenDraft(m) ? (
                                      <>
                                        <span
                                          className="rounded px-1.5 py-0.5 text-[10px] font-semibold"
                                          style={{ background: 'rgba(229, 83, 75, 0.14)', color: 'var(--danger)' }}
                                        >
                                          Unsent Draft
                                        </span>
                                        {m.to.some((p) => p.email?.includes('@')) && (
                                          <button
                                            type="button"
                                            onClick={() => sendDraftDirectly(selectedThread, m)}
                                            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10.5px] font-semibold text-white transition hover:opacity-90"
                                            style={{ background: c.bluePrimary }}
                                          >
                                            Send Draft
                                          </button>
                                        )}
                                        <button
                                          type="button"
                                          onClick={() => openDraftInComposer(selectedThread, m)}
                                          className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10.5px] font-semibold transition hover:opacity-90"
                                          style={{ borderColor: c.border, color: c.text }}
                                        >
                                          Edit &amp; Send
                                        </button>
                                      </>
                                    ) : (
                                      isMulti &&
                                      isLatest && (
                                        <span
                                          className="rounded px-1.5 py-0.5 text-[10px] font-semibold"
                                          style={{ background: c.selected, color: c.blue }}
                                        >
                                          Latest
                                        </span>
                                      )
                                    )}
                                    <MessageFolderPill
                                      message={m}
                                      messageCount={selectedThread.messages.length}
                                    />
                                  </div>
                                  <div className="mt-0.5 text-[11.5px]" style={{ color: c.textMuted }}>
                                    {new Date(m.date).toLocaleString(regionLocale(), {
                                      weekday: 'short',
                                      month: 'numeric',
                                      day: 'numeric',
                                      year: 'numeric',
                                      hour: 'numeric',
                                      minute: '2-digit'
                                    })}
                                  </div>
                                  <div className="mt-0.5 text-[11.5px]" style={{ color: c.textSec }}>
                                    <span className="font-semibold">To:</span>{' '}
                                    {m.to.map((r) => r.name || r.email).join('; ') || selectedThread.accountEmail}
                                  </div>
                                </div>
                              </div>

                              {/* Signature Classic Outlook Inline Action Buttons */}
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  onClick={() => openReply('reply', m)}
                                  className="inline-flex items-center gap-1 rounded-[3px] border px-2 py-1 text-[11.5px] transition hover:bg-[var(--bg-hover)]"
                                  style={{ borderColor: c.border }}
                                >
                                  <Reply size={12} style={{ color: c.blue }} /> Reply
                                </button>
                                <button
                                  onClick={() => openReply('replyAll', m)}
                                  className="inline-flex items-center gap-1 rounded-[3px] border px-2 py-1 text-[11.5px] transition hover:bg-[var(--bg-hover)]"
                                  style={{ borderColor: c.border }}
                                >
                                  <ReplyAll size={12} style={{ color: c.blue }} /> Reply All
                                </button>
                                <button
                                  onClick={() => openReply('forward', m)}
                                  className="inline-flex items-center gap-1 rounded-[3px] border px-2 py-1 text-[11.5px] transition hover:bg-[var(--bg-hover)]"
                                  style={{ borderColor: c.border }}
                                >
                                  <Forward size={12} style={{ color: c.blue }} /> Forward
                                </button>
                              </div>
                            </div>

                            {m.calendarInvite && (
                              <ShellInviteCard
                                message={m}
                                threadMessages={selectedThread.messages}
                                accent={c.blue}
                                buttonBg={c.bluePrimary}
                                buttonText="#ffffff"
                                background={c.readerHeaderBg}
                                border={c.border}
                                muted={c.textMuted}
                                rounded="rounded-[3px]"
                              />
                            )}

                            <AttachmentBar
                              attachments={m.attachments}
                              accountId={selectedThread.accountId}
                              remoteMessageId={m.remoteId}
                              folderRole={m.folderRole}
                              folderName={m.folderName}
                              onToast={showToast}
                              className="mb-4"
                            />

                            <EmailHtmlBody
                              html={m.bodyHtml || plainTextToSafeHtml(m.bodyText)}
                              message={m}
                              scale={readerBodyScale}
                              fontFamily='"Segoe UI", Calibri, -apple-system, sans-serif'
                              deferOffscreen={!isLatest && !manuallyExpandedIds[m.id]}
                              scrollRootRef={scrollContainerRef}
                              hydrationScopeKey={selectedThread.id}
                            />
                          </article>
                          )
                          })
                        })()}
                      </div>
                      </div>
                    </div>
                  ) : showBriefOnEmpty ? (
                    <ErrorBoundary paneName="Today Brief">
                      <TodayBrief />
                    </ErrorBoundary>
                  ) : (
                    <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
                      <Mail size={40} strokeWidth={1.25} style={{ color: c.textMuted, opacity: 0.45 }} />
                      <div className="text-[14px] font-medium" style={{ color: c.textSec }}>
                        Select an item to read
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => setShowBriefOnEmpty(true)}
                          className="rounded-[3px] border px-3 py-1 text-[12px] transition hover:bg-[var(--bg-hover)]"
                          style={{ borderColor: c.border, color: c.blue }}
                        >
                          Show Today Brief
                        </button>
                        <button
                          onClick={toggleAssistant}
                          className="inline-flex items-center gap-1 rounded-[3px] border px-3 py-1 text-[12px] transition hover:bg-[var(--bg-hover)]"
                          style={{ borderColor: c.border, color: c.textSec }}
                        >
                          <Sparkles size={12} style={{ color: c.blue }} /> Ask AI Assistant
                        </button>
                      </div>
                    </div>
                  )}
                </section>
              </>
            )}
          </>
          )
        )}

        {assistantOpen && activeView !== 'triage' && (
          <ErrorBoundary
            paneName="AI Assistant"
            fallbackClassName="flex h-full shrink-0 items-center justify-center border-l p-4"
            fallbackStyle={{ width: assistantWidth, borderColor: c.border }}
          >
            <AssistantView width={assistantWidth} />
          </ErrorBoundary>
        )}
      </div>

      {/* 4. Classic Outlook Bottom Status Bar */}
      <footer
        className="flex h-6 shrink-0 items-center justify-between gap-3 border-t px-3 text-[11px]"
        style={{ background: c.statusBg, borderColor: c.border, color: c.textMuted }}
      >
        <div className="flex min-w-0 items-center gap-3">
          <span>Items: {filteredSortedThreads.length}</span>
          <span>Unread: {counts.inbox || 0}</span>
          {activeAccountIds.length > 0 && (
            <button
              onClick={() => void selectAllAccounts()}
              className="hover:underline"
              style={{ color: c.blue }}
            >
              Filter: {activeAccountIds.length === 1 ? accounts.find((a) => a.id === activeAccountIds[0])?.email : `${activeAccountIds.length} accounts`} (Show all)
            </button>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <span>{isSyncing ? 'Updating folders…' : 'All folders are up to date. Connected.'}</span>
          <span className="opacity-40">|</span>
          <RunningVersionBadge bare />
        </div>
      </footer>
    </div>
  )
})
