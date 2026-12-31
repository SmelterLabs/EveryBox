import { ShellInviteCard } from './ShellInviteCard'
import { formatGmailRowDate, regionLocale } from '../../../../shared/region'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  Calendar,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Columns2,
  FileText,
  Folder as FolderIcon,
  Forward,
  Inbox,
  Mail,
  MailOpen,
  Menu,
  Newspaper,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  Reply,
  ReplyAll,
  Search,
  Send,
  Settings,
  ShieldAlert,
  Sparkles,
  Star,
  Tag,
  Trash2,
  Users,
  Zap
} from 'lucide-react'
import { useAppStore } from '../../store/useAppStore'
import { dateGroupsKey, groupThreadsByDate } from '../../utils/dateGroups'
import { deleteActionFor } from '../../utils/gmailDelete'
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

const GMAIL_PALETTE_DARK = {
  shellBg: '#111111',
  surfaceBg: '#1E1F20',
  searchBg: '#282A2C',
  composeBg: '#FFFFFF',
  composeText: '#1F1F1F',
  navActiveBg: '#394457',
  navActiveText: '#C2E7FF',
  rowUnreadBg: '#2A2B2E',
  rowReadBg: '#1E1F20',
  rowSelectedBg: '#1E3A5F',
  hoverBg: '#303134',
  border: '#333537',
  text: '#E3E3E3',
  textSec: '#C4C7C5',
  textMuted: '#8E918F',
  blue: '#8AB4F8',
  tabActive: '#8AB4F8',
  chipBg: '#333537'
} as const

const GMAIL_PALETTE_LIGHT = {
  shellBg: '#F6F8FC',
  surfaceBg: '#FFFFFF',
  searchBg: '#EAF1FB',
  composeBg: '#C2E7FF',
  composeText: '#001D35',
  navActiveBg: '#D3E3FD',
  navActiveText: '#001D35',
  rowUnreadBg: '#FFFFFF',
  rowReadBg: '#F2F6FC',
  rowSelectedBg: '#C2DBFF',
  hoverBg: '#E8EAED',
  border: '#ECEFF1',
  text: '#1F1F1F',
  textSec: '#444746',
  textMuted: '#5F6368',
  blue: '#0B57D0',
  tabActive: '#0B57D0',
  chipBg: '#EEEEEE'
} as const

type GmailPalette = typeof GMAIL_PALETTE_DARK | typeof GMAIL_PALETTE_LIGHT

interface GmailRowActions {
  onDragStart: (e: React.DragEvent, t: ThreadSummary) => void
  onClick: (e: React.MouseEvent, t: ThreadSummary) => void
  onCheckboxClick: (e: React.MouseEvent, t: ThreadSummary) => void
  onCheckboxChange: (threadId: string) => void
  onToggleStar: (t: ThreadSummary) => void
  onArchive: (t: ThreadSummary) => void
  onTrash: (t: ThreadSummary) => void
  onToggleRead: (t: ThreadSummary) => void
  onSnooze: (t: ThreadSummary) => void
}

interface GmailThreadRowProps {
  thread: ThreadSummary
  checked: boolean
  isSelected: boolean
  showAccountBadge: boolean
  isBulkHover: boolean
  hoverCount: number
  hoverDelete: 'trash' | 'delete' | 'none'
  anyBulkUnread: boolean
  palette: GmailPalette
  regionKey: string
  onMouseEnter: (e: React.MouseEvent<HTMLElement>) => void
  onMouseLeave: (e: React.MouseEvent<HTMLElement>) => void
  actionsRef: React.RefObject<GmailRowActions>
}

const GmailThreadRow = React.memo(function GmailThreadRow({
  thread: t,
  checked,
  isSelected,
  showAccountBadge,
  isBulkHover,
  hoverCount,
  hoverDelete,
  anyBulkUnread,
  palette: g,
  onMouseEnter,
  onMouseLeave,
  actionsRef
}: GmailThreadRowProps) {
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
      className="group relative flex h-10 cursor-pointer items-center gap-2 border-b px-3 text-[13.5px] hover:z-10 hover:shadow-[inset_1px_0_0_rgba(100,121,143,0.18),inset_-1px_0_0_rgba(100,121,143,0.18),0_1px_2px_0_rgba(60,64,67,0.25)] data-[instant-hover=true]:z-10 data-[instant-hover=true]:shadow-[inset_1px_0_0_rgba(100,121,143,0.18),inset_-1px_0_0_rgba(100,121,143,0.18),0_1px_2px_0_rgba(60,64,67,0.25)]"
      style={{
        background: checked || isSelected ? g.rowSelectedBg : unread ? g.rowUnreadBg : g.rowReadBg,
        borderColor: g.border
      }}
    >
      {/* Checkbox */}
      <input
        type="checkbox"
        checked={checked}
        onClick={(e) => actionsRef.current.onCheckboxClick(e, t)}
        onChange={() => actionsRef.current.onCheckboxChange(t.id)}
        className="h-4 w-4 shrink-0 cursor-pointer accent-[#0B57D0] opacity-60 group-hover:opacity-100 group-data-[instant-hover=true]:opacity-100"
      />

      {/* Star */}
      <button
        onClick={(e) => {
          e.stopPropagation()
          actionsRef.current.onToggleStar(t)
        }}
        className="shrink-0 rounded-full p-1 hover:bg-[var(--bg-hover)]"
        title={t.isStarred ? 'Starred' : 'Not starred'}
      >
        <Star
          size={16}
          fill={t.isStarred ? '#F4B400' : 'none'}
          style={{ color: t.isStarred ? '#F4B400' : g.textMuted }}
        />
      </button>

      {/* Sender Column */}
      <div
        className="flex w-44 shrink-0 items-center gap-1.5 truncate pr-2"
        style={{
          fontWeight: unread ? 700 : 400,
          color: g.text
        }}
      >
        {showAccountBadge && (
          <AccountBadge
            icon={t.accountIcon}
            color={t.accountColor}
            size="xs"
            title={t.accountEmail}
          />
        )}
        <span className="truncate">{t.latestFrom.name || t.latestFrom.email}</span>
        {t.messageCount > 1 && (
          <span className="shrink-0 text-[11.5px] font-normal" style={{ color: g.textMuted }}>
            {t.messageCount}
          </span>
        )}
      </div>

      {/* Subject + Snippet */}
      <div className="flex min-w-0 flex-1 items-center gap-1.5 truncate">
        <span
          className="truncate"
          style={{ fontWeight: unread ? 700 : 400, color: g.text }}
        >
          {t.subject || '(no subject)'}
        </span>
        {t.snippet && (
          <span className="truncate font-normal" style={{ color: g.textMuted }}>
            — {t.snippet}
          </span>
        )}
      </div>

      {/* Attachment indicator */}
      {t.hasAttachments && (
        <Paperclip size={14} className="shrink-0" style={{ color: g.textMuted }} />
      )}

      {/* Right: Timestamp OR Hover Quick Actions */}
      <div className="flex shrink-0 items-center justify-end pl-2">
        <div
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className="hidden items-center gap-0.5 group-hover:flex group-data-[instant-hover=true]:flex"
        >
          <button
            onClick={(e) => {
              e.stopPropagation()
              actionsRef.current.onArchive(t)
            }}
            className="rounded-full p-1.5 hover:bg-[var(--bg-hover)]"
            style={{ color: g.textSec }}
            title={isBulkHover ? `Archive ${hoverCount} selected` : 'Archive'}
          >
            <Archive size={15} />
          </button>
          {hoverDelete !== 'none' && (
            <button
              onClick={(e) => {
                e.stopPropagation()
                actionsRef.current.onTrash(t)
              }}
              className="rounded-full p-1.5 hover:bg-[var(--bg-hover)]"
              style={{ color: g.textSec }}
              title={isBulkHover ? `${hoverDeleteLabel}: ${hoverCount} selected` : hoverDeleteLabel}
            >
              <Trash2 size={15} />
            </button>
          )}
          <button
            onClick={(e) => {
              e.stopPropagation()
              actionsRef.current.onToggleRead(t)
            }}
            className="rounded-full p-1.5 hover:bg-[var(--bg-hover)]"
            style={{ color: g.textSec }}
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
            <MailOpen size={15} />
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation()
              actionsRef.current.onSnooze(t)
            }}
            className="rounded-full p-1.5 hover:bg-[var(--bg-hover)]"
            style={{ color: g.textSec }}
            title={
              isBulkHover
                ? `Snooze ${hoverCount} selected until tomorrow`
                : 'Snooze until tomorrow'
            }
          >
            <Clock size={15} />
          </button>
        </div>
        <span
          className="min-w-[58px] text-right text-[12px] group-hover:hidden group-data-[instant-hover=true]:hidden"
          style={{
            fontWeight: unread ? 700 : 400,
            color: unread ? g.text : g.textMuted
          }}
        >
          {formatGmailRowDate(t.lastMessageAt)}
        </span>
      </div>
    </div>
  )
})

function avatarColor(str: string): string {
  const palette = ['#1A73E8', '#D93025', '#188038', '#E37400', '#9334E6', '#007B83', '#C5221F', '#1967D2']
  let h = 0
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0
  return palette[Math.abs(h) % palette.length]
}

export const GmailShell: React.FC<{
  searchInputRef: React.RefObject<HTMLInputElement | null>
}> = React.memo(function GmailShell({ searchInputRef }) {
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
    hasSearchQuery,
    sidebarVisible,
    assistantOpen,
    isSyncing,
    accountSyncProgress,
    setSidebarVisible,
    setActiveView,
    setActiveMailbox,
    setActiveCategory,
    setActiveFolder,
    toggleFolderExpanded,
    toggleAssistant,
    selectAllAccounts,
    soloAccount,
    selectThread,
    setVisibleThreadIds,
    toggleCheckThread,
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
      hasSearchQuery: Boolean(s.searchQuery),
      sidebarVisible: s.sidebarVisible,
      assistantOpen: s.assistantOpen,
      isSyncing: s.isSyncing,
      accountSyncProgress: s.accountSyncProgress,
      setSidebarVisible: s.setSidebarVisible,
      setActiveView: s.setActiveView,
      setActiveMailbox: s.setActiveMailbox,
      setActiveCategory: s.setActiveCategory,
      setActiveFolder: s.setActiveFolder,
      toggleFolderExpanded: s.toggleFolderExpanded,
      toggleAssistant: s.toggleAssistant,
      selectAllAccounts: s.selectAllAccounts,
      soloAccount: s.soloAccount,
      selectThread: s.selectThread,
      setVisibleThreadIds: s.setVisibleThreadIds,
      toggleCheckThread: s.toggleCheckThread,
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

  const deleteActionOf = (ids: string[], row?: (typeof threads)[number]) =>
    deleteActionFor(row && ids.length === 1 ? [row] : threads.filter((x) => ids.includes(x.id)), accounts, activeMailbox)

  const { ref: sidebarZoomRef, zoom: sidebarZoom, zoomBadge: sidebarZoomBadge } = usePaneZoom<HTMLElement>('sidebar')
  const { ref: listZoomRef, zoom: listZoom, zoomBadge: listZoomBadge } = usePaneZoom<HTMLElement>('list')
  const { ref: readerZoomRef, zoom: readerZoom, zoomBadge: readerZoomBadge } = usePaneZoom<HTMLDivElement>('reader')

  const isDark = ['dark', 'black', 'graphite'].includes(settings?.theme || 'dark')
  const showDateGroups = settings?.showDateGroups !== false
  const [showMoreNav, setShowMoreNav] = useState(false)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [splitPane, setSplitPane] = useState<boolean>(() => localStorage.getItem('everybox:gmail:splitPane') === '1')
  const [listPaneWidth, setListPaneWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('everybox:gmail:listWidth'))
    return Number.isFinite(saved) && saved >= 260 && saved <= 860 ? saved : 440
  })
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

  const regionKey = dateGroupsKey()
  const groupedThreads = useMemo<[string, typeof threads][]>(() => {
    if (!showDateGroups) return [['', threads]]
    return groupThreadsByDate(threads)
  }, [threads, showDateGroups, regionKey])

  const visibleThreadIds = useMemo(() => {
    const ids: string[] = []
    for (const [, items] of groupedThreads) {
      for (const t of items) ids.push(t.id)
    }
    return ids
  }, [groupedThreads])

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
  const bulkDeleteAction = useMemo(
    () => (checkedThreadIds.length > 0 ? deleteActionOf(checkedThreadIds) : 'delete'),
    [checkedThreadIds, threads, accounts, activeMailbox]
  )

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

  const startSplitResize = (e: React.MouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startWidth = listPaneWidth
    const prevCursor = document.body.style.cursor
    const prevSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const onMove = (ev: MouseEvent) => {
      const dynamicMax = Math.min(860, Math.max(260, window.innerWidth - 420))
      const next = Math.min(dynamicMax, Math.max(260, startWidth + (ev.clientX - startX)))
      setListPaneWidth(next)
      localStorage.setItem('everybox:gmail:listWidth', String(next))
    }
    const onUp = () => {
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevSelect
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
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

  const toggleSplitPane = () => {
    const next = !splitPane
    setSplitPane(next)
    localStorage.setItem('everybox:gmail:splitPane', next ? '1' : '0')
    if (next && !selectedThreadId && visibleThreadIds.length > 0) {
      void selectThread(visibleThreadIds[0])
    }
  }

  // Gmail Material You Color Tokens (Light vs Dark)
  const g = isDark ? GMAIL_PALETTE_DARK : GMAIL_PALETTE_LIGHT

  const rowActionsRef = useRef<GmailRowActions>(null!)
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
    onCheckboxClick: (e, t) => {
      e.stopPropagation()
      if (e.shiftKey) {
        e.preventDefault()
        checkThreadRange(t.id, visibleThreadIds)
      }
    },
    onCheckboxChange: (threadId) => {
      toggleCheckThread(threadId)
    },
    onToggleStar: (t) => {
      void toggleStarThread(t.id, t.isStarred)
    },
    onArchive: (t) => {
      const { targetIds } = resolveRowActionTargets(t.id, checkedThreadIds)
      void archiveThreads(targetIds)
    },
    onTrash: (t) => {
      const { targetIds } = resolveRowActionTargets(t.id, checkedThreadIds)
      void trashThreads(targetIds)
    },
    onToggleRead: (t) => {
      const { targetIds, isBulk } = resolveRowActionTargets(t.id, checkedThreadIds)
      if (isBulk) {
        void setReadThreads(targetIds, anyBulkUnread)
      } else {
        void toggleReadThread(t.id, t.isRead)
      }
    },
    onSnooze: (t) => {
      const { targetIds } = resolveRowActionTargets(t.id, checkedThreadIds)
      void snoozeThreads(targetIds, Date.now() + 24 * 3600_000, 'Tomorrow')
    }
  }

  const openReply = (mode: 'reply' | 'replyAll' | 'forward', targetMsg?: Message) => {
    if (!selectedThread) return
    openComposer(buildReplyComposerState(selectedThread, mode, targetMsg))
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

  const primaryNav: { id: MailboxId; label: string; icon: React.ReactNode; total?: number; unread?: number }[] = [
    { id: 'inbox', label: 'Inbox', icon: <Inbox size={17} />, total: counts.inboxTotal, unread: counts.inbox },
    { id: 'starred', label: 'Starred', icon: <Star size={17} />, total: counts.starred, unread: counts.starredUnread },
    { id: 'snoozed', label: 'Snoozed', icon: <Clock size={17} />, total: counts.snoozed, unread: counts.snoozedUnread },
    { id: 'sent', label: 'Sent', icon: <Send size={17} />, total: counts.sent, unread: counts.sentUnread },
    { id: 'drafts', label: 'Drafts', icon: <FileText size={17} />, total: counts.drafts, unread: counts.draftsUnread }
  ]

  const moreNav: { id: MailboxId; label: string; icon: React.ReactNode; total?: number; unread?: number }[] = [
    { id: 'archive', label: 'All Mail / Archive', icon: <Archive size={17} />, total: counts.archive, unread: counts.archiveUnread },
    { id: 'junk', label: 'Spam', icon: <ShieldAlert size={17} />, total: counts.junk, unread: counts.junkUnread },
    { id: 'trash', label: 'Trash', icon: <Trash2 size={17} />, total: counts.trash, unread: counts.trashUnread },
    { id: 'subscriptions', label: 'Subscriptions', icon: <Newspaper size={17} /> },
    { id: 'scheduled', label: 'Scheduled', icon: <Mail size={17} />, total: counts.scheduled }
  ]

  const renderGmailCounts = (total?: number, unread?: number) => {
    const hasTotal = Boolean(total && total > 0)
    const hasUnread = Boolean(unread && unread > 0)
    if (!hasTotal && !hasUnread) return null
    return (
      <span className="ml-1.5 inline-flex shrink-0 items-baseline gap-1.5 tabular-nums">
        {hasUnread && (
          <span className="text-[12px] font-bold" style={{ color: g.text }} title={`${unread} unread`}>
            {unread}
          </span>
        )}
        {hasTotal && (
          <span className="text-[11px] font-normal" style={{ color: g.textMuted }} title={`${total} total`}>
            {total}
          </span>
        )}
      </span>
    )
  }

  const customLabelTree = useMemo(() => {
    const accountSet = activeAccountIds.length > 0 ? new Set(activeAccountIds) : null
    const visibleCustomFolders = folders.filter(
      (f) => f.role === 'custom' && !f.isHidden && (!accountSet || accountSet.has(f.accountId))
    )
    return buildFolderTree(visibleCustomFolders)
  }, [folders, activeAccountIds])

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
      accountId?: string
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
    if (target.accountId && payload.accountId && payload.accountId !== target.accountId) {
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

  const renderGmailLabelNode = (node: FolderTreeNode): React.ReactNode => {
    const folder = node.folder
    const isExpanded = Boolean(expandedFolderIds[node.key])
    const folderTargetName = folder ? folder.path || folder.name : node.fullPath
    const active =
      Boolean(folder) && (activeFolderName === folder!.name || activeFolderName === folderTargetName)
    const dropKey = `gmail-label:${node.key}`
    const isDropTarget = threadDropTargetKey === dropKey
    const displayUnread = node.hasChildren && !isExpanded ? node.rolledUpUnread : node.unreadCount
    const displayTotal = folder?.totalCount || 0
    const indentPx = 14 + node.depth * 14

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
              accountId: folder.accountId,
              role: 'custom',
              folderName: folder.path || folder.name,
              folderId: folder.id
            })
          }}
          className="flex h-8 w-full items-center justify-between rounded-r-full pr-3.5 text-[13px] transition hover:bg-[var(--bg-hover)]"
          style={{
            paddingLeft: `${indentPx}px`,
            background: isDropTarget ? g.navActiveBg : active ? g.navActiveBg : 'transparent',
            color: active ? g.navActiveText : g.textSec,
            outline: isDropTarget ? `1.5px solid ${g.navActiveText}` : undefined,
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
              className="mr-1 flex h-4 w-4 shrink-0 items-center justify-center rounded hover:bg-[var(--bg-hover)]"
              aria-label={isExpanded ? `Collapse ${node.name}` : `Expand ${node.name}`}
            >
              {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
          ) : (
            <span className="mr-1 inline-block w-4 shrink-0" />
          )}

          <button
            type="button"
            onClick={() => {
              if (folder) {
                void setActiveFolder(folder.path || folder.name)
              } else if (node.hasChildren) {
                toggleFolderExpanded(node.key)
              }
            }}
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
            title={node.fullPath}
          >
            {renderFolderIcon(folder?.icon, true, folder?.color, 14)}
            <span className="truncate">{node.name}</span>
          </button>

          {renderGmailCounts(displayTotal, displayUnread)}
        </div>

        {node.hasChildren && isExpanded && (
          <div>{node.children.map((child) => renderGmailLabelNode(child))}</div>
        )}
      </div>
    )
  }

  const allChecked = threads.length > 0 && checkedThreadIds.length === threads.length
  const toggleCheckAll = () => {
    if (allChecked || checkedThreadIds.length > 0) {
      clearCheckedThreads()
    } else {
      threads.forEach((t) => toggleCheckThread(t.id))
    }
  }

  const curThreadIdx = selectedThreadId ? threads.findIndex((t) => t.id === selectedThreadId) : -1
  const readerWidthMode = settings?.readerWidth || 'comfortable'
  const readerBodyScale = readerWidthMode === 'narrow' ? 1 : readerWidthMode === 'wide' ? 1.2 : 1.05

  const showFullWidthReader = !splitPane && Boolean(selectedThreadId)

  const renderThreadView = () => {
    if (!selectedThread) {
      return (
        <div className="flex h-full flex-col items-center justify-center p-8 text-center" style={{ color: g.textMuted }}>
          <Mail size={40} strokeWidth={1.25} className="mb-3 opacity-40" />
          <div className="text-[14px]">No conversation selected</div>
        </div>
      )
    }

    return (
      <div
        ref={readerZoomRef}
        data-reading-pane="true"
        className="relative flex h-full flex-1 flex-col overflow-hidden"
        style={{ background: g.surfaceBg }}
      >
        {readerZoomBadge}
        {/* Gmail Thread Action Toolbar */}
        <div
          className="flex h-12 shrink-0 items-center justify-between border-b px-3"
          style={{ borderColor: g.border }}
        >
          <div className="flex items-center gap-1">
            {!splitPane && (
              <button
                onClick={() => void selectThread(null)}
                className="rounded-full p-2 transition hover:bg-[var(--bg-hover)]"
                style={{ color: g.textSec }}
                title="Back to inbox"
              >
                <ArrowLeft size={18} />
              </button>
            )}
            <button
              onClick={() => void archiveThreads([selectedThread.id])}
              className="rounded-full p-2 transition hover:bg-[var(--bg-hover)]"
              style={{ color: g.textSec }}
              title="Archive (E)"
            >
              <Archive size={17} />
            </button>
            {deleteActionFor([selectedThread], accounts, activeMailbox) !== 'none' && (
              <button
                onClick={() => void trashThreads([selectedThread.id])}
                className="rounded-full p-2 transition hover:bg-[var(--bg-hover)]"
                style={{ color: g.textSec }}
                title={deleteActionFor([selectedThread], accounts) === 'trash' ? 'Move to Trash' : 'Delete'}
              >
                <Trash2 size={17} />
              </button>
            )}
            <button
              onClick={async () => {
                await toggleReadThread(selectedThread.id, selectedThread.isRead)
                if (!splitPane && selectedThread.isRead) {
                  void selectThread(null)
                }
              }}
              className="rounded-full p-2 transition hover:bg-[var(--bg-hover)]"
              style={{ color: g.textSec }}
              title={selectedThread.isRead ? 'Mark as unread' : 'Mark as read'}
            >
              <MailOpen size={17} />
            </button>
            <div className="relative">
              <button
                onClick={() => setShowSnoozeMenu((v) => !v)}
                className="rounded-full p-2 transition hover:bg-[var(--bg-hover)]"
                style={{ color: g.textSec }}
                title="Snooze"
              >
                <Clock size={17} />
              </button>
              {showSnoozeMenu && (
                <div
                  className="absolute left-0 top-10 z-40 w-44 rounded-xl border py-1.5 shadow-xl"
                  style={{ background: g.surfaceBg, borderColor: g.border }}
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
                        void snoozeThreads([selectedThread.id], Date.now() + opt.h * 3600_000, opt.label)
                      }}
                      className="block w-full px-3.5 py-2 text-left text-[12.5px] transition hover:bg-[var(--bg-hover)]"
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1 text-[12px]" style={{ color: g.textMuted }}>
            {curThreadIdx >= 0 && (
              <span className="mr-1">
                {curThreadIdx + 1} of {threads.length}
              </span>
            )}
            <button
              disabled={curThreadIdx <= 0}
              onClick={() => curThreadIdx > 0 && void selectThread(threads[curThreadIdx - 1].id)}
              className="rounded-full p-1.5 transition hover:bg-[var(--bg-hover)] disabled:opacity-35"
              title="Newer"
            >
              <ChevronLeft size={17} />
            </button>
            <button
              disabled={curThreadIdx < 0 || curThreadIdx >= threads.length - 1}
              onClick={() =>
                curThreadIdx >= 0 &&
                curThreadIdx < threads.length - 1 &&
                void selectThread(threads[curThreadIdx + 1].id)
              }
              className="rounded-full p-1.5 transition hover:bg-[var(--bg-hover)] disabled:opacity-35"
              title="Older"
            >
              <ChevronRight size={17} />
            </button>
          </div>
        </div>

        {/* Scrollable Gmail Conversation */}
        <div ref={scrollContainerRef} className="flex-1 overflow-y-auto px-6 py-5 select-text">
          <div className="mx-auto w-full max-w-[960px]" style={{ zoom: readerZoom }}>
            {/* Subject Row with Gmail Label Chips */}
            <div className="flex flex-wrap items-center gap-2.5 pl-12">
              <h1 className="text-[22px] font-normal leading-snug" style={{ color: g.text }}>
                {selectedThread.subject || '(no subject)'}
              </h1>
              <span
                className="rounded px-2 py-0.5 text-[11px] font-medium"
                style={{ background: g.chipBg, color: g.textSec }}
              >
                {activeFolderName || activeMailbox.charAt(0).toUpperCase() + activeMailbox.slice(1)}
              </span>
              <span
                className="inline-flex items-center gap-1.5 rounded px-2 py-0.5 text-[11px] font-medium"
                style={{ background: g.chipBg, color: g.textSec }}
              >
                <AccountBadge
                  icon={selectedThread.accountIcon}
                  color={selectedThread.accountColor}
                  size="xs"
                  title={selectedThread.accountEmail}
                />
                {selectedThread.accountEmail}
              </span>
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
                  className="inline-flex items-center gap-1 rounded-full border px-3 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: g.border, color: g.textSec }}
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
                    className="ml-auto inline-flex items-center gap-1 rounded-full border px-3 py-1 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: g.border, color: g.blue }}
                  >
                    <Sparkles size={13} />
                    {loadingDraft ? 'Drafting…' : 'AI Draft'}
                  </button>
                  <button
                    onClick={() => void handleSummarize()}
                    disabled={loadingSummary}
                    className="inline-flex items-center gap-1 rounded-full border px-3 py-1 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: g.border, color: g.blue }}
                  >
                    <Sparkles size={13} />
                    {loadingSummary ? 'Summarizing…' : 'Summarize'}
                  </button>
                </>
              )}
            </div>

            {draftUnconfigured ? (
              <div className="ml-12 mt-4">
                <AISetupCard
                  compact
                  onConfigured={() => {
                    setDraftUnconfigured(false)
                    void generateAIDraft()
                  }}
                />
              </div>
            ) : (loadingDraft || activePreDraft || draftError) ? (
              <div ref={draftCardRef} className="ml-12 mt-4">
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
                className="ml-12 mt-4 flex items-center gap-2.5 rounded-xl border px-4 py-3 text-[13px]"
                style={{ background: 'rgba(217,48,37,0.1)', borderColor: '#d93025' }}
              >
                <AlertTriangle size={16} style={{ color: '#d93025' }} />
                <span>{selectedThread.scamWarning}</span>
              </div>
            )}

            {summary && (
              summary.unconfigured ? (
                <div className="ml-12 mt-4">
                  <AISetupCard compact onConfigured={() => void handleSummarize()} />
                </div>
              ) : (
              <div
                className="ml-12 mt-4 rounded-2xl border p-4 text-[13px]"
                style={{ background: isDark ? '#282A2C' : '#F8FAFD', borderColor: g.border }}
              >
                <div className="flex items-center justify-between text-[11.5px] font-semibold" style={{ color: g.blue }}>
                  <span className="inline-flex items-center gap-1.5">
                    <Sparkles size={13} /> AI Thread Summary
                  </span>
                  <span style={{ color: g.textMuted }}>{summary.providerLabel}</span>
                </div>
                <p className="mt-1.5 leading-relaxed">{summary.gist}</p>
                {summary.actionItems.length > 0 && (
                  <ul className="mt-2 list-disc space-y-1 pl-5 text-[12.5px]" style={{ color: g.textSec }}>
                    {summary.actionItems.map((it, idx) => (
                      <li key={idx}>{it}</li>
                    ))}
                  </ul>
                )}
              </div>
              )
            )}

            {/* Message Cards */}
            <div className="mt-5 space-y-4">
              {(() => {
                const latestIdx = latestMessageIndex(selectedThread.messages)
                return selectedThread.messages.map((m, idx) => {
                  const displayName = m.from.name || m.from.email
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
                      style={{ borderColor: g.border, background: isDark ? '#242527' : '#F8FAFD' }}
                      title="Click to expand message"
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <div
                          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[12px] font-medium text-white"
                          style={{ background: avatarColor(displayName) }}
                        >
                          {displayName.charAt(0).toUpperCase()}
                        </div>
                        <span className="shrink-0 text-[13.5px] font-semibold" style={{ color: g.text }}>
                          {displayName}
                        </span>
                        <span className="truncate text-[13px]" style={{ color: g.textMuted }}>
                          {m.snippet || m.bodyText.slice(0, 120)}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-2 text-[12px]" style={{ color: g.textMuted }}>
                        {m.hasAttachments && <Paperclip size={13} />}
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
                    className="scroll-mt-4 border-t pt-5 first:border-t-0 first:pt-0"
                    style={{ borderColor: g.border }}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-start gap-3">
                        <div
                          onClick={
                            isMulti && !isLatest
                              ? () => setExpandedMsgIds((prev) => ({ ...prev, [m.id]: false }))
                              : undefined
                          }
                          className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[14px] font-medium text-white ${
                            isMulti && !isLatest ? 'cursor-pointer' : ''
                          }`}
                          style={{ background: avatarColor(displayName) }}
                          title={isMulti && !isLatest ? 'Click to collapse message' : undefined}
                        >
                          {displayName.charAt(0).toUpperCase()}
                        </div>
                        <div>
                          <div className="flex flex-wrap items-baseline gap-1.5">
                            <span className="text-[14px] font-semibold" style={{ color: g.text }}>
                              {displayName}
                            </span>
                            <span className="text-[12px]" style={{ color: g.textMuted }}>
                              &lt;{m.from.email}&gt;
                            </span>
                            {isOpenDraft(m) ? (
                              <>
                                <span
                                  className="rounded-full px-2 py-0.5 text-[10.5px] font-semibold"
                                  style={{ background: 'rgba(229, 83, 75, 0.14)', color: 'var(--danger)' }}
                                >
                                  Unsent Draft
                                </span>
                                {m.to.some((p) => p.email?.includes('@')) && (
                                  <button
                                    type="button"
                                    onClick={() => sendDraftDirectly(selectedThread, m)}
                                    className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold text-white transition hover:opacity-90"
                                    style={{ background: g.blue }}
                                  >
                                    Send Draft
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => openDraftInComposer(selectedThread, m)}
                                  className="inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold transition hover:opacity-90"
                                  style={{ borderColor: g.border, color: g.text }}
                                >
                                  Edit &amp; Send
                                </button>
                              </>
                            ) : (
                              isMulti &&
                              isLatest && (
                                <span
                                  className="rounded-full px-2 py-0.5 text-[10.5px] font-semibold"
                                  style={{ background: g.navActiveBg, color: g.blue }}
                                >
                                  Latest
                                </span>
                              )
                            )}
                            <MessageFolderPill
                              message={m}
                              messageCount={selectedThread.messages.length}
                              className="self-center"
                            />
                          </div>
                          <div className="text-[12px]" style={{ color: g.textMuted }}>
                            to {m.to.map((r) => r.name || r.email).join(', ') || 'me'}
                          </div>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <span className="mr-1 text-[12px]" style={{ color: g.textMuted }}>
                          {new Date(m.date).toLocaleString(regionLocale(), {
                            month: 'short',
                            day: 'numeric',
                            year: 'numeric',
                            hour: 'numeric',
                            minute: '2-digit'
                          })}
                        </span>
                        <button
                          onClick={() => void toggleStarThread(selectedThread.id, selectedThread.isStarred)}
                          className="rounded-full p-1.5 transition hover:bg-[var(--bg-hover)]"
                          title="Star"
                        >
                          <Star
                            size={16}
                            fill={selectedThread.isStarred ? '#F4B400' : 'none'}
                            style={{ color: selectedThread.isStarred ? '#F4B400' : g.textMuted }}
                          />
                        </button>
                        <button
                          onClick={() => openReply('reply', m)}
                          className="rounded-full p-1.5 transition hover:bg-[var(--bg-hover)]"
                          style={{ color: g.textSec }}
                          title="Reply"
                        >
                          <Reply size={16} />
                        </button>
                        <button
                          onClick={() => openReply('replyAll', m)}
                          className="rounded-full p-1.5 transition hover:bg-[var(--bg-hover)]"
                          style={{ color: g.textSec }}
                          title="Reply all"
                        >
                          <ReplyAll size={16} />
                        </button>
                        <button
                          onClick={() => openReply('forward', m)}
                          className="rounded-full p-1.5 transition hover:bg-[var(--bg-hover)]"
                          style={{ color: g.textSec }}
                          title="Forward"
                        >
                          <Forward size={16} />
                        </button>
                      </div>
                    </div>

                    <div className="pl-[52px]">
                      {m.calendarInvite && (
                        <ShellInviteCard
                          message={m}
                          threadMessages={selectedThread.messages}
                          accent={g.blue}
                          buttonBg={g.blue}
                          buttonText={isDark ? '#062E6F' : '#ffffff'}
                          background={isDark ? '#282A2C' : '#F8FAFD'}
                          border={g.border}
                          muted={g.textMuted}
                          rounded="rounded-full"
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
                        fontFamily='Roboto, "Google Sans", "Segoe UI", Arial, sans-serif'
                        deferOffscreen={!isLatest && !manuallyExpandedIds[m.id]}
                        scrollRootRef={scrollContainerRef}
                        hydrationScopeKey={selectedThread.id}
                      />
                    </div>
                  </article>
                )
                })
              })()}
            </div>

            {/* Signature Gmail Pill Reply / Reply All / Forward Buttons */}
            <div className="mt-8 flex flex-wrap items-center gap-2.5 pl-[52px]">
              <button
                onClick={() => openReply('reply')}
                className="inline-flex items-center gap-2 rounded-full border px-5 py-2 text-[13px] font-medium transition hover:bg-[var(--bg-hover)]"
                style={{ borderColor: g.textMuted, color: g.textSec }}
              >
                <Reply size={15} /> Reply
              </button>
              <button
                onClick={() => openReply('replyAll')}
                className="inline-flex items-center gap-2 rounded-full border px-5 py-2 text-[13px] font-medium transition hover:bg-[var(--bg-hover)]"
                style={{ borderColor: g.textMuted, color: g.textSec }}
              >
                <ReplyAll size={15} /> Reply all
              </button>
              <button
                onClick={() => openReply('forward')}
                className="inline-flex items-center gap-2 rounded-full border px-5 py-2 text-[13px] font-medium transition hover:bg-[var(--bg-hover)]"
                style={{ borderColor: g.textMuted, color: g.textSec }}
              >
                <Forward size={15} /> Forward
              </button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      className="flex h-screen w-screen flex-col overflow-hidden select-none"
      style={{
        background: g.shellBg,
        color: g.text,
        fontFamily: '"Google Sans", Roboto, "Segoe UI", Arial, sans-serif'
      }}
    >
      {/* 1. Gmail Top Header Bar */}
      <header className="app-drag app-titlebar-right-inset flex h-[56px] shrink-0 items-center justify-between pl-3">
        {/* Left: Hamburger + Gmail-style EveryBox Logo */}
        <div className="app-no-drag flex w-[236px] shrink-0 items-center gap-2">
          <button
            onClick={() => setSidebarVisible(!sidebarVisible)}
            className="rounded-full p-2.5 transition hover:bg-[var(--bg-hover)]"
            style={{ color: g.textSec }}
            title="Main menu"
          >
            <Menu size={20} />
          </button>
          <button
            onClick={() => {
              setActiveView('mail')
              void setActiveMailbox('inbox')
            }}
            className="flex items-center gap-2 rounded-lg px-1 py-1"
            title="EveryBox Mail"
          >
            <img
              src={appIcon}
              alt="EveryBox"
              className="h-8 w-8 shrink-0 object-contain"
            />
            <span className="text-[19px] font-medium tracking-tight" style={{ color: g.textSec }}>
              EveryBox
            </span>
          </button>
        </div>

        {/* Center: Iconic Gmail Rounded Pill Search Bar */}
        <SearchBarInput
          inputRef={searchInputRef}
          formClassName="app-no-drag flex h-11 min-w-0 flex-1 max-w-[680px] items-center gap-3 rounded-full px-4 transition focus-within:shadow-md"
          formStyle={{ background: g.searchBg }}
          icon={<Search size={18} style={{ color: g.textSec }} className="shrink-0" />}
          placeholder="Search mail"
          ariaLabel="Search mail"
          inputClassName="min-w-0 flex-1 bg-transparent text-[14.5px] outline-none placeholder:opacity-75"
          inputStyle={{ color: g.text }}
          clearButtonClassName="rounded-full p-1 hover:bg-[var(--bg-hover)]"
          clearIconSize={16}
          clearIconStyle={{ color: g.textSec }}
          rightSlot={
            <button
              type="button"
              onClick={() => setCommandPaletteOpen(true)}
              className="rounded-full px-2 py-0.5 text-[11px] font-medium opacity-70 hover:opacity-100"
              style={{ background: g.surfaceBg, color: g.textSec }}
              title="Command Palette (Ctrl+K)"
            >
              Ctrl+K
            </button>
          }
        />

        {/* Right: Quick Action Icons */}
        <div className="app-no-drag ml-3 flex shrink-0 items-center gap-1.5">
          <RunningVersionBadge compact />
          <UpdateAvailableButton />
          <button
            onClick={toggleAssistant}
            className="rounded-full p-2 transition hover:bg-[var(--bg-hover)]"
            style={{
              background: assistantOpen ? g.navActiveBg : 'transparent',
              color: assistantOpen ? g.blue : g.textSec
            }}
            title="AI Assistant"
          >
            <Sparkles size={19} />
          </button>
          <button
            onClick={() => setActiveView(activeView === 'autopilot' ? 'mail' : 'autopilot')}
            className="rounded-full p-2 transition hover:bg-[var(--bg-hover)]"
            style={{
              background: activeView === 'autopilot' ? g.navActiveBg : 'transparent',
              color: activeView === 'autopilot' ? g.blue : g.textSec
            }}
            title="Autopilot"
          >
            <Zap size={19} fill={activeView === 'autopilot' ? '#f5b841' : 'none'} style={activeView === 'autopilot' ? { color: '#e5a424' } : undefined} />
          </button>
          <button
            onClick={() => setActiveView(activeView === 'calendar' ? 'mail' : 'calendar')}
            className="rounded-full p-2 transition hover:bg-[var(--bg-hover)]"
            style={{
              background: activeView === 'calendar' ? g.navActiveBg : 'transparent',
              color: activeView === 'calendar' ? g.blue : g.textSec
            }}
            title="Calendar"
          >
            <Calendar size={19} />
          </button>
          <button
            onClick={() => void triggerSync()}
            className="rounded-full p-2 transition hover:bg-[var(--bg-hover)]"
            style={{ color: g.textSec }}
            title="Refresh"
          >
            <RefreshCw size={18} className={isSyncing ? 'animate-spin' : ''} />
          </button>
          <button
            onClick={() => openSettings('themes')}
            className="rounded-full p-2 transition hover:bg-[var(--bg-hover)]"
            style={{ color: g.textSec }}
            title="Settings & Themes"
          >
            <Settings size={19} />
          </button>
        </div>
      </header>

      <UpdateProgressBanner />
      <DemoModeBanner />

      {/* 2. Main Gmail Body */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Gmail Sidebar */}
        {activeView !== 'triage' && (
          <aside
            ref={sidebarZoomRef}
            className="relative flex h-full shrink-0 flex-col overflow-hidden transition-all"
            style={{ width: sidebarVisible ? 252 : 68 }}
          >
            {sidebarZoomBadge}
            <div className="flex-1 overflow-y-auto pb-4" style={{ zoom: sidebarZoom }}>
            {/* Iconic Floating Compose Button */}
            <div className="px-3 pb-4 pt-1">
              <button
                onClick={() => openComposer({ mode: 'new' })}
                className="flex items-center justify-center gap-3 rounded-2xl shadow-sm transition hover:shadow-md"
                style={{
                  background: g.composeBg,
                  color: g.composeText,
                  height: 54,
                  width: sidebarVisible ? 142 : 46,
                  padding: sidebarVisible ? '0 20px' : '0'
                }}
                title="Compose"
              >
                <Pencil size={19} />
                {sidebarVisible && <span className="text-[14px] font-medium">Compose</span>}
              </button>
            </div>

            {/* Primary Gmail Pill Nav */}
            <nav className="space-y-0.5 pr-3">
              {primaryNav.map((item) => {
                const active = activeView === 'mail' && !activeFolderName && activeMailbox === item.id
                return (
                  <button
                    key={item.id}
                    onClick={() => void setActiveMailbox(item.id)}
                    className="flex h-8 w-full items-center justify-between rounded-r-full transition"
                    style={{
                      paddingLeft: sidebarVisible ? 24 : 22,
                      paddingRight: sidebarVisible ? 14 : 0,
                      background: active ? g.navActiveBg : 'transparent',
                      color: active ? g.navActiveText : g.textSec,
                      fontWeight: active || (item.id === 'inbox' && (item.unread || 0) > 0) ? 600 : 400
                    }}
                    title={item.label}
                  >
                    <span className="flex min-w-0 items-center gap-4">
                      {item.icon}
                      {sidebarVisible && <span className="truncate text-[13.5px]">{item.label}</span>}
                    </span>
                    {sidebarVisible && renderGmailCounts(item.total, item.unread)}
                  </button>
                )
              })}

              {/* More / Less toggle */}
              <button
                onClick={() => setShowMoreNav((v) => !v)}
                className="flex h-8 w-full items-center gap-4 rounded-r-full transition hover:bg-[var(--bg-hover)]"
                style={{
                  paddingLeft: sidebarVisible ? 24 : 22,
                  color: g.textSec
                }}
              >
                {showMoreNav ? <ChevronUp size={17} /> : <ChevronDown size={17} />}
                {sidebarVisible && <span className="text-[13.5px]">{showMoreNav ? 'Less' : 'More'}</span>}
              </button>

              {showMoreNav &&
                moreNav.map((item) => {
                  const active =
                    (activeView === 'mail' || activeView === 'subscriptions') &&
                    !activeFolderName &&
                    activeMailbox === item.id
                  return (
                    <button
                      key={item.id}
                      onClick={() => void setActiveMailbox(item.id)}
                      className="flex h-8 w-full items-center justify-between rounded-r-full transition"
                      style={{
                        paddingLeft: sidebarVisible ? 24 : 22,
                        paddingRight: sidebarVisible ? 14 : 0,
                        background: active ? g.navActiveBg : 'transparent',
                        color: active ? g.navActiveText : g.textSec,
                        fontWeight: active ? 600 : 400
                      }}
                      title={item.label}
                    >
                      <span className="flex min-w-0 items-center gap-4">
                        {item.icon}
                        {sidebarVisible && <span className="truncate text-[13.5px]">{item.label}</span>}
                      </span>
                      {sidebarVisible && renderGmailCounts(item.total, item.unread)}
                    </button>
                  )
                })}
            </nav>

            {/* Accounts Section (Native Gmail "Labels" style) */}
            {sidebarVisible && (
              <div className="mt-5 pr-3">
                <div className="flex items-center justify-between pl-6 pr-2 pb-1.5">
                  <span className="text-[13.5px] font-medium" style={{ color: g.text }}>
                    Accounts
                  </span>
                  <button
                    onClick={() => openSettings('accounts', 'add')}
                    className="rounded-full p-1 transition hover:bg-[var(--bg-hover)]"
                    style={{ color: g.textSec }}
                    title="Add or manage accounts"
                  >
                    <Plus size={15} />
                  </button>
                </div>

                <button
                  onClick={() => void selectAllAccounts()}
                  className="flex h-8 w-full items-center justify-between rounded-r-full pl-6 pr-3.5 text-[13px] transition"
                  style={{
                    background: activeAccountIds.length === 0 ? g.hoverBg : 'transparent',
                    fontWeight: activeAccountIds.length === 0 ? 600 : 400,
                    color: g.textSec
                  }}
                >
                  <span className="truncate">All Inboxes</span>
                  {renderGmailCounts(counts.inboxTotal, counts.inbox)}
                </button>

                {accounts.map((acc) => {
                  const isSolo = activeAccountIds.length === 1 && activeAccountIds[0] === acc.id
                  return (
                    <button
                      key={acc.id}
                      onClick={() => void soloAccount(acc.id)}
                      className="flex h-8 w-full items-center justify-between rounded-r-full pl-6 pr-3.5 text-[13px] transition hover:bg-[var(--bg-hover)]"
                      style={{
                        background: isSolo ? g.navActiveBg : 'transparent',
                        color: isSolo ? g.navActiveText : g.textSec,
                        fontWeight: isSolo ? 600 : 400
                      }}
                      title={`Focus ${acc.email}`}
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <AccountBadge icon={acc.icon} color={acc.color} size="xs" title={acc.email} />
                        <span className="truncate">{acc.name || acc.email}</span>
                      </span>
                      {renderGmailCounts(acc.totalCount, acc.unreadCount)}
                    </button>
                  )
                })}

                {customLabelTree.length > 0 && (
                  <div className="mt-4">
                    <div className="pl-6 pb-1 text-[12.5px] font-medium" style={{ color: g.textMuted }}>
                      Labels
                    </div>
                    {customLabelTree.map((node) => renderGmailLabelNode(node))}
                  </div>
                )}
              </div>
            )}
            </div>
          </aside>
        )}

        {/* Main Rounded Gmail Surface Card */}
        <div
          className="mb-3 mr-3 flex min-w-0 flex-1 overflow-hidden rounded-2xl shadow-xs"
          style={{ background: g.surfaceBg }}
        >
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
              {/* Inbox List (Hidden when full-width Gmail thread is open) */}
              {!showFullWidthReader && (
                <section
                  ref={listZoomRef}
                  className="relative flex h-full shrink-0 flex-col overflow-hidden"
                  style={{
                    width: splitPane ? listPaneWidth : '100%',
                    flex: splitPane ? undefined : 1,
                    borderRight: splitPane ? `1px solid ${g.border}` : undefined
                  }}
                >
                  {listZoomBadge}
                  <div className="flex min-h-0 flex-1 flex-col" style={{ zoom: listZoom }}>
                  {/* Gmail Top Action Toolbar */}
                  <div
                    className="flex h-12 shrink-0 items-center justify-between border-b px-3"
                    style={{ borderColor: g.border }}
                  >
                    <div className="flex items-center gap-1">
                      <input
                        type="checkbox"
                        checked={allChecked}
                        onChange={toggleCheckAll}
                        className="mx-2 h-4 w-4 cursor-pointer accent-[#0B57D0]"
                        title="Select all"
                      />
                      {checkedThreadIds.length > 0 ? (
                        <>
                          <button
                            onClick={() => void archiveThreads(checkedThreadIds)}
                            className="rounded-full p-2 transition hover:bg-[var(--bg-hover)]"
                            style={{ color: g.textSec }}
                            title="Archive selected"
                          >
                            <Archive size={17} />
                          </button>
                          {deleteActionOf(checkedThreadIds) !== 'none' && (
                            <button
                              onClick={() => void trashThreads(checkedThreadIds)}
                              className="rounded-full p-2 transition hover:bg-[var(--bg-hover)]"
                              style={{ color: g.textSec }}
                              title={deleteActionOf(checkedThreadIds) === 'trash' ? 'Move selected to Trash' : 'Delete selected'}
                            >
                              <Trash2 size={17} />
                            </button>
                          )}
                          <button
                            onClick={() =>
                              void snoozeThreads(checkedThreadIds, Date.now() + 24 * 3600_000, 'Tomorrow')
                            }
                            className="rounded-full p-2 transition hover:bg-[var(--bg-hover)]"
                            style={{ color: g.textSec }}
                            title="Snooze until tomorrow"
                          >
                            <Clock size={17} />
                          </button>
                          <span className="ml-1 text-[12px]" style={{ color: g.textMuted }}>
                            {checkedThreadIds.length} selected
                          </span>
                        </>
                      ) : (
                        <button
                          onClick={() => void triggerSync()}
                          className="rounded-full p-2 transition hover:bg-[var(--bg-hover)]"
                          style={{ color: g.textSec }}
                          title="Refresh"
                        >
                          <RefreshCw size={16} className={isSyncing ? 'animate-spin' : ''} />
                        </button>
                      )}
                    </div>

                    <div className="flex items-center gap-2 text-[12px]" style={{ color: g.textMuted }}>
                      <span>
                        {threads.length === 0 ? '0' : `1–${threads.length}`} of {threads.length}
                      </span>
                      <button
                        onClick={toggleSplitPane}
                        className="rounded-full p-1.5 transition hover:bg-[var(--bg-hover)]"
                        style={{
                          background: splitPane ? g.navActiveBg : 'transparent',
                          color: splitPane ? g.blue : g.textSec
                        }}
                        title={splitPane ? 'Switch to Classic Full-Width Gmail View' : 'Toggle Split Reading Pane'}
                      >
                        <Columns2 size={16} />
                      </button>
                    </div>
                  </div>

                  {/* Gmail Category Tabs (Primary / People / Updates) */}
                  {activeMailbox === 'inbox' && !activeFolderName && !hasSearchQuery && (
                    <div className="flex shrink-0 border-b" style={{ borderColor: g.border }}>
                      {(
                        [
                          { id: 'all', label: 'Primary', icon: <Inbox size={16} /> },
                          { id: 'people', label: 'People', icon: <Users size={16} />, count: counts.people },
                          { id: 'updates', label: 'Updates', icon: <Tag size={16} />, count: counts.updates }
                        ] as { id: InboxCategory; label: string; icon: React.ReactNode; count?: number }[]
                      ).map((cat) => {
                        const active = activeCategory === cat.id
                        return (
                          <button
                            key={cat.id}
                            onClick={() => void setActiveCategory(cat.id)}
                            className="relative flex h-12 min-w-[160px] items-center gap-3 px-4 text-[13.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                            style={{ color: active ? g.tabActive : g.textSec }}
                          >
                            {cat.icon}
                            <span>{cat.label}</span>
                            {cat.count !== undefined && cat.count > 0 && (
                              <span
                                className="rounded-full px-1.5 py-0.5 text-[10.5px] font-semibold text-white"
                                style={{ background: cat.id === 'people' ? '#188038' : '#1A73E8' }}
                              >
                                {cat.count} new
                              </span>
                            )}
                            {active && (
                              <span
                                className="absolute bottom-0 left-2 right-2 h-[3px] rounded-t-full"
                                style={{ background: g.tabActive }}
                              />
                            )}
                          </button>
                        )
                      })}
                    </div>
                  )}

                  {/* Dense Single-Row Gmail Message List */}
                  <div
                    key={`${activeMailbox}|${activeFolderName ?? ''}`}
                    className="flex-1 overflow-y-auto"
                    {...listHoverContainerProps}
                  >
                    {(() => {
                      const arrivingAccounts = getArrivingAccounts(accounts, activeAccountIds, accountSyncProgress)
                      if (threads.length === 0) {
                        if (arrivingAccounts.length > 0 && !hasSearchQuery) {
                          return <MailArrivingEmptyState arriving={arrivingAccounts} />
                        }
                        return (
                          <div className="p-12 text-center text-[13.5px]" style={{ color: g.textMuted }}>
                            No conversations in {activeFolderName || activeMailbox}.
                          </div>
                        )
                      }
                      return (
                        <>
                          {arrivingAccounts.length > 0 && <MailArrivingBanner arriving={arrivingAccounts} />}
                          {groupedThreads.map(([bucket, items]) => {
                        const isCollapsed = bucket ? Boolean(collapsedGroups[bucket]) : false
                        return (
                          <div key={bucket || 'all'}>
                            {bucket && (
                              <button
                                type="button"
                                onClick={() =>
                                  setCollapsedGroups((prev) => ({ ...prev, [bucket]: !prev[bucket] }))
                                }
                                className="sticky top-0 z-10 flex w-full items-center justify-between border-b px-3 py-1.5 text-left text-[12px] font-semibold transition"
                                style={{
                                  background: isDark ? '#282A2C' : '#EEF2F7',
                                  borderColor: g.border,
                                  color: g.textSec
                                }}
                              >
                                <span className="flex items-center gap-1.5">
                                  {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                                  <span>{bucket}</span>
                                </span>
                                {isCollapsed && (
                                  <span className="text-[11px] font-normal" style={{ color: g.textMuted }}>
                                    {items.length}
                                  </span>
                                )}
                              </button>
                            )}
                            {!isCollapsed &&
                              items.map((t) => {
                                const checked = checkedSet.has(t.id)
                                const isSelected = splitPane && selectedThreadId === t.id
                                const isBulkHover = checked && checkedThreadIds.length > 1
                                const hoverCount = isBulkHover ? checkedThreadIds.length : 1
                                const hoverDelete = isBulkHover
                                  ? bulkDeleteAction
                                  : deleteActionFor([t], accounts, activeMailbox)
                                return (
                                  <GmailThreadRow
                                    key={t.id}
                                    thread={t}
                                    checked={checked}
                                    isSelected={isSelected}
                                    showAccountBadge={activeAccountIds.length !== 1}
                                    isBulkHover={isBulkHover}
                                    hoverCount={hoverCount}
                                    hoverDelete={hoverDelete}
                                    anyBulkUnread={isBulkHover ? anyBulkUnread : !t.isRead}
                                    palette={g}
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
              )}

              {splitPane && !showFullWidthReader && (
                <div
                  data-testid="gmail-split-resizer"
                  onMouseDown={startSplitResize}
                  onDoubleClick={() => {
                    setListPaneWidth(440)
                    localStorage.setItem('everybox:gmail:listWidth', '440')
                  }}
                  className="pane-splitter"
                  title="Drag to resize message list (double-click to reset)"
                />
              )}

              {/* Full-Width Thread View (default Gmail) OR Right Split Pane */}
              {(showFullWidthReader || splitPane) && (
                <ErrorBoundary paneName="Message Reader" resetKey={selectedThreadId}>
                  {renderThreadView()}
                </ErrorBoundary>
              )}
            </>
            )
          )}
        </div>

        {assistantOpen && activeView !== 'triage' && (
          <div className="mb-3 mr-3 flex overflow-hidden rounded-2xl shadow-xs">
            <ErrorBoundary
              paneName="AI Assistant"
              fallbackClassName="flex h-full items-center justify-center p-4"
              fallbackStyle={{ width: 380 }}
            >
              <AssistantView width={380} />
            </ErrorBoundary>
          </div>
        )}
      </div>
    </div>
  )
})
