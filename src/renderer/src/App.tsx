import React, { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Command, Eye, Layers, PanelLeft, Plus, Search, Sparkles, Trash2, X } from 'lucide-react'
import { isMac, modKeyPrefix } from './utils/platform'
import appIcon from './assets/icon.png'
import type { ActiveView } from '../../shared/types'
import {
  formatComboForDisplay,
  getEffectiveShortcut,
  hasBlockingOverlay,
  isEditableKeyboardTarget,
  matchesShortcutAction
} from './utils/shortcuts'
import { buildReplyComposerState } from './utils/replyHelper'
import { formatSnoozeLabel, getTomorrowMorningTime } from './utils/snoozeTime'
import { useAppStore, type DataUpdatePayload } from './store/useAppStore'
import { ErrorBoundary } from './components/ErrorBoundary'
import { Sidebar } from './components/Sidebar'
import { ThreadList } from './components/ThreadList'
import { ThreadReader } from './components/ThreadReader'
import { TodayBrief } from './components/TodayBrief'
import { AssistantView } from './components/AssistantView'
import { CalendarView } from './components/CalendarView'
import { TriageView } from './components/TriageView'
import { SubscriptionsView } from './components/SubscriptionsView'
import { AutopilotView } from './components/AutopilotView'
import { HabitSuggestionPreview } from './components/HabitSuggestionPreview'
import { Composer } from './components/Composer'
import { CommandPalette } from './components/CommandPalette'
import { MoveToFolderModal } from './components/MoveToFolderModal'
import { SettingsModal } from './components/SettingsModal'
import { ConfirmModal } from './components/ConfirmModal'
import { ShortcutHelpModal } from './components/ShortcutHelpModal'
import { CursorFeedbackPill } from './components/CursorFeedbackPill'
import { AccountBadge } from './components/AccountIcon'
import { DemoModeBanner } from './components/DemoModeBanner'
import { RunningVersionBadge, UpdateAvailableButton, UpdateProgressBanner } from './components/UpdateControls'
import { UpdateModal } from './components/UpdateModal'
import { OutlookClassicShell } from './components/themes/OutlookClassicShell'
import { GmailShell } from './components/themes/GmailShell'

const WORKSPACE_COLORS = [
  '#3B82F6',
  '#2DD4BF',
  '#A78BFA',
  '#34C77B',
  '#F5B841',
  '#EC5C8A',
  '#E87A48',
  '#EF4444',
  '#818CF8',
  '#94A3B8'
]

export const MIN_READER_WIDTH = 180
export const MIN_THREAD_LIST_WIDTH = 220
export const ASSISTANT_OVERLAY_BREAKPOINT = 1160
const RESIZE_HANDLE_PX = 6

export interface MailPaneLayout {
  isCompactViewport: boolean
  isSinglePaneMail: boolean
  overlaySidebar: boolean
  overlayAssistant: boolean
  effectiveSidebarWidth: number
  effectiveAssistantWidth: number
  effectiveThreadListWidth: number
  remainingReaderWidth: number
}

/**
 * Compute responsive 3-pane widths so ThreadReader never crushes below 150px
 * (enforces MIN_READER_WIDTH = 180px across all non-single-pane widths).
 * Below 1160px, Assistant overlays as a drawer; below 900px, Sidebar overlays too.
 */
export function computeMailPaneLayout(params: {
  viewportWidth: number
  sidebarVisible: boolean
  sidebarWidth: number
  assistantOpen: boolean
  assistantWidth: number
  threadListWidth: number
  activeView: ActiveView
}): MailPaneLayout {
  const {
    viewportWidth,
    sidebarVisible,
    sidebarWidth,
    assistantOpen,
    assistantWidth,
    threadListWidth,
    activeView
  } = params

  const isCompactViewport = viewportWidth < 900
  const isSinglePaneMail = viewportWidth < 720
  const overlaySidebar = isCompactViewport
  const overlayAssistant = isCompactViewport || viewportWidth < ASSISTANT_OVERLAY_BREAKPOINT

  const showInlineSidebar = sidebarVisible && !overlaySidebar && activeView !== 'triage'
  const showInlineAssistant = assistantOpen && !overlayAssistant && activeView !== 'triage'

  const handlesWidth =
    (showInlineSidebar ? RESIZE_HANDLE_PX : 0) +
    (showInlineAssistant ? RESIZE_HANDLE_PX : 0) +
    (isSinglePaneMail ? 0 : RESIZE_HANDLE_PX)

  const maxInlineSidebar = Math.max(
    190,
    viewportWidth - MIN_THREAD_LIST_WIDTH - MIN_READER_WIDTH - handlesWidth
  )
  const effectiveSidebarWidth = showInlineSidebar ? Math.min(sidebarWidth, maxInlineSidebar) : 0

  const maxInlineAssistant = Math.max(
    300,
    viewportWidth - effectiveSidebarWidth - MIN_THREAD_LIST_WIDTH - MIN_READER_WIDTH - handlesWidth
  )
  const effectiveAssistantWidth = showInlineAssistant ? Math.min(assistantWidth, maxInlineAssistant) : 0

  const maxThreadListWidth = Math.max(
    MIN_THREAD_LIST_WIDTH,
    viewportWidth - effectiveSidebarWidth - effectiveAssistantWidth - MIN_READER_WIDTH - handlesWidth
  )
  const effectiveThreadListWidth = isSinglePaneMail
    ? viewportWidth
    : Math.min(threadListWidth, maxThreadListWidth)

  const remainingReaderWidth = isSinglePaneMail
    ? viewportWidth
    : Math.max(
        0,
        viewportWidth -
          effectiveSidebarWidth -
          effectiveAssistantWidth -
          effectiveThreadListWidth -
          handlesWidth
      )

  return {
    isCompactViewport,
    isSinglePaneMail,
    overlaySidebar,
    overlayAssistant,
    effectiveSidebarWidth,
    effectiveAssistantWidth,
    effectiveThreadListWidth,
    remainingReaderWidth
  }
}

// Synchronously apply persisted theme from main-process query params before first paint
// so light/paper themes never flash dark on startup.
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const params = new URLSearchParams(window.location.search)
  const initialTheme = params.get('theme')
  if (initialTheme) {
    document.documentElement.setAttribute('data-theme', initialTheme)
  }
  const initialUiTheme = params.get('uiTheme')
  if (initialUiTheme) {
    document.documentElement.setAttribute('data-ui-theme', initialUiTheme)
  }
}

export const App: React.FC = () => {
  const {
    bootstrap,
    refreshAll,
    settings,
    settingsOpen,
    accounts,
    activeAccountIds,
    activeWorkspaceId,
    activeView,
    activeMailbox,
    activeFolderName,
    selectedThreadId,
    selectedThread,
    checkedThreadIds,
    threads,
    visibleThreadIds,
    workspaces,
    sidebarVisible,
    assistantOpen,
    commandPaletteOpen,
    searchQuery,
    searchScopeAccountId,
    shortcutHelpOpen,
    moveToPopover,
    confirmDialog,
    composer,
    toast,
    failedRemoteMutations,
    activeHabitToast,
    setSidebarVisible,
    setAssistantOpen,
    setActiveView,
    setCommandPaletteOpen,
    setShortcutHelpOpen,
    openMoveToPopover,
    closeConfirm,
    openSettings,
    openComposer,
    selectThread,
    selectAllAccounts,
    selectWorkspace,
    runSearch,
    clearSearch,
    setSearchScopeAccountId,
    archiveThreads,
    trashThreads,
    deleteThreadsPermanently,
    snoozeThreads,
    toggleStarThread,
    toggleReadThread,
    setStarredThreads,
    setReadThreads,
    toggleCheckThread,
    checkThreadRange,
    clearCheckedThreads,
    clearToast,
    performUndo,
    retryFailedRemoteMutation,
    dismissFailedRemoteMutation,
    refreshHabits,
    acceptHabitSuggestion,
    dismissHabitSuggestion,
    setActiveHabitToast,
    showToast
  } = useAppStore()

  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const [showSearchScopeMenu, setShowSearchScopeMenu] = useState(false)
  const [showWorkspacesMenu, setShowWorkspacesMenu] = useState(false)
  const [newWorkspaceName, setNewWorkspaceName] = useState('')
  const [addingWorkspace, setAddingWorkspace] = useState(false)
  const [habitToastHovered, setHabitToastHovered] = useState(false)
  const [habitToastPreviewOpen, setHabitToastPreviewOpen] = useState(false)
  const getEffectiveViewportWidth = () =>
    Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth)

  const [viewportWidth, setViewportWidth] = useState<number>(getEffectiveViewportWidth)
  const wasCompactRef = useRef<boolean>(getEffectiveViewportWidth() < 900)

  useEffect(() => {
    const syncViewportWidth = () => {
      const w = getEffectiveViewportWidth()
      setViewportWidth(w)
      const nowCompact = w < 900
      if (nowCompact && !wasCompactRef.current) {
        setSidebarVisible(false)
      }
      wasCompactRef.current = nowCompact
    }
    if (getEffectiveViewportWidth() < 900) {
      setSidebarVisible(false)
    }
    window.addEventListener('resize', syncViewportWidth)
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncViewportWidth) : null
    ro?.observe(document.documentElement)
    return () => {
      window.removeEventListener('resize', syncViewportWidth)
      ro?.disconnect()
    }
  }, [setSidebarVisible])

  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('everybox:sidebarWidth'))
    return Number.isFinite(saved) && saved >= 190 && saved <= 480 ? saved : 244
  })
  const [threadListWidth, setThreadListWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('everybox:threadListWidth'))
    return Number.isFinite(saved) && saved >= 250 && saved <= 960 ? saved : 340
  })
  const [assistantWidth, setAssistantWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('everybox:assistantWidth'))
    return Number.isFinite(saved) && saved >= 300 && saved <= 640 ? saved : 390
  })

  const paneLayout = computeMailPaneLayout({
    viewportWidth,
    sidebarVisible,
    sidebarWidth,
    assistantOpen,
    assistantWidth,
    threadListWidth,
    activeView
  })
  const {
    isCompactViewport,
    isSinglePaneMail,
    overlaySidebar,
    overlayAssistant,
    effectiveSidebarWidth,
    effectiveAssistantWidth,
    effectiveThreadListWidth
  } = paneLayout

  const startResizeLeft = (
    e: React.MouseEvent,
    startWidth: number,
    min: number,
    max: number,
    storageKey: string,
    setter: (w: number) => void,
    reservedOtherWidth = 0
  ) => {
    e.preventDefault()
    const startX = e.clientX
    const prevCursor = document.body.style.cursor
    const prevSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const onMove = (ev: MouseEvent) => {
      const dynamicMax = Math.min(
        max,
        Math.max(min, window.innerWidth - reservedOtherWidth - MIN_READER_WIDTH - 24)
      )
      const next = Math.min(dynamicMax, Math.max(min, startWidth - (ev.clientX - startX)))
      setter(next)
      localStorage.setItem(storageKey, String(next))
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

  const startResize = (
    e: React.MouseEvent,
    startWidth: number,
    min: number,
    max: number,
    storageKey: string,
    setter: (w: number) => void,
    reservedOtherWidth = 0
  ) => {
    e.preventDefault()
    const startX = e.clientX
    const prevCursor = document.body.style.cursor
    const prevSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const onMove = (ev: MouseEvent) => {
      const dynamicMax = Math.min(
        max,
        Math.max(min, window.innerWidth - reservedOtherWidth - MIN_READER_WIDTH - 24)
      )
      const next = Math.min(dynamicMax, Math.max(min, startWidth + (ev.clientX - startX)))
      setter(next)
      localStorage.setItem(storageKey, String(next))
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
    void bootstrap()
    const unsubData = window.glassmail.onDataUpdated((...args: unknown[]) => {
      void useAppStore.getState().refreshTopics(args[0] as DataUpdatePayload)
    })
    const unsubFocus = window.glassmail.onFocusThread((threadId) => {
      setActiveView('mail')
      void selectThread(threadId)
    })
    const unsubPopoutDeleted = window.glassmail.onPopoutThreadDeleted?.((deleted) => {
      useAppStore.getState().showPopoutDeletedToast(deleted)
    })
    const unsubHabit = window.glassmail.onHabitSuggestion((s) => {
      setActiveHabitToast(s)
      void refreshHabits()
    })
    const unsubUpdateProgress = window.glassmail.onUpdateProgress?.((ev) => {
      useAppStore.getState().setUpdateProgress(ev)
    })
    const unsubUpdateStatus = window.glassmail.onUpdateStatus?.((status) => {
      useAppStore.getState().setUpdateStatus(status)
    })
    const onOnline = () => {
      void window.glassmail.notifyNetworkOnline?.()
    }
    window.addEventListener('online', onOnline)
    const updateTimer = window.setTimeout(() => {
      void useAppStore.getState().checkForUpdates({ silent: true, force: false })
    }, 10_000)
    return () => {
      window.removeEventListener('online', onOnline)
      window.clearTimeout(updateTimer)
      unsubData()
      unsubFocus()
      unsubPopoutDeleted?.()
      unsubHabit()
      unsubUpdateProgress?.()
      unsubUpdateStatus?.()
    }
  }, [])

  useEffect(() => {
    setHabitToastHovered(false)
    setHabitToastPreviewOpen(false)
  }, [activeHabitToast?.id])

  useEffect(() => {
    if (!activeHabitToast || habitToastHovered || habitToastPreviewOpen) return
    const timer = window.setTimeout(() => {
      setActiveHabitToast(null)
    }, 7000)
    return () => window.clearTimeout(timer)
  }, [activeHabitToast?.id, habitToastHovered, habitToastPreviewOpen, setActiveHabitToast])

  // Global OS-aware & customizable keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Block all background shortcuts while any modal, popover, palette, or active Composer is open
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

      const inInput = isEditableKeyboardTarget(e.target)
      const overrides = settings?.shortcuts
      const match = (id: Parameters<typeof matchesShortcutAction>[1]) =>
        matchesShortcutAction(e, id, overrides, { inInput })

      // Modifier shortcuts safe even when focused in an input
      if (match('commandPalette')) {
        e.preventDefault()
        setCommandPaletteOpen(true)
        return
      }
      if (match('settings')) {
        e.preventDefault()
        openSettings('accounts')
        return
      }
      if (match('compose')) {
        e.preventDefault()
        openComposer({ mode: 'new' })
        return
      }

      // Stop search (Mod+F), workspace switching (Ctrl+1..9), and mail shortcuts from hijacking inputs
      if (inInput) return

      if (match('search')) {
        e.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
        return
      }

      // Ctrl/Cmd+1..9: Switch workspaces
      if ((isMac ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey && e.key >= '1' && e.key <= '9') {
        const idx = Number(e.key)
        const ws = workspaces.find((w) => w.shortcutIndex === idx)
        if (ws) {
          e.preventDefault()
          void selectWorkspace(ws)
        }
        return
      }

      if (match('undo')) {
        e.preventDefault()
        void performUndo()
        return
      }

      if (activeView === 'triage') return

      const actionTargets = checkedThreadIds.length > 0 ? checkedThreadIds : selectedThreadId ? [selectedThreadId] : []

      if (match('permanentDelete') && actionTargets.length > 0) {
        e.preventDefault()
        void deleteThreadsPermanently(actionTargets)
        return
      }

      if (match('delete') && actionTargets.length > 0) {
        e.preventDefault()
        void trashThreads(actionTargets)
        return
      }

      if (match('archive') && actionTargets.length > 0) {
        e.preventDefault()
        void archiveThreads(actionTargets)
        return
      }

      if (match('snooze') && actionTargets.length > 0) {
        e.preventDefault()
        const until = getTomorrowMorningTime()
        void snoozeThreads(actionTargets, until, formatSnoozeLabel(until))
        return
      }

      if (match('star') && actionTargets.length > 0) {
        e.preventDefault()
        if (checkedThreadIds.length > 0) {
          const anyUnstarred = threads.some((t) => checkedThreadIds.includes(t.id) && !t.isStarred)
          void setStarredThreads(checkedThreadIds, anyUnstarred)
        } else if (selectedThread) {
          void toggleStarThread(selectedThread.id, selectedThread.isStarred)
        }
        return
      }

      if (match('toggleRead') && actionTargets.length > 0) {
        e.preventDefault()
        if (checkedThreadIds.length > 0) {
          const anyUnread = threads.some((t) => checkedThreadIds.includes(t.id) && !t.isRead)
          void setReadThreads(checkedThreadIds, anyUnread)
        } else if (selectedThread) {
          void toggleReadThread(selectedThread.id, selectedThread.isRead)
        }
        return
      }

      if ((match('reply') || match('replyAll') || match('forward')) && selectedThread) {
        e.preventDefault()
        const mode: 'reply' | 'replyAll' | 'forward' = match('replyAll')
          ? 'replyAll'
          : match('forward')
            ? 'forward'
            : 'reply'
        openComposer(
          buildReplyComposerState(selectedThread, mode, undefined, {
            outlookPrefixes: settings?.uiTheme === 'outlook-classic'
          })
        )
        return
      }

      if (match('inboxHome')) {
        e.preventDefault()
        void selectThread(null)
        return
      }

      if (
        activeView === 'mail' &&
        e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        (e.key === 'ArrowDown' || e.key === 'ArrowUp')
      ) {
        e.preventDefault()
        const orderedIds = visibleThreadIds.length > 0 ? visibleThreadIds : threads.map((t) => t.id)
        if (orderedIds.length === 0) return
        const curIdx = selectedThreadId ? orderedIds.indexOf(selectedThreadId) : -1
        const targetId =
          e.key === 'ArrowDown'
            ? curIdx === -1
              ? orderedIds[0]
              : orderedIds[Math.min(orderedIds.length - 1, curIdx + 1)]
            : curIdx === -1
              ? orderedIds[orderedIds.length - 1]
              : orderedIds[Math.max(0, curIdx - 1)]
        if (targetId) {
          checkThreadRange(targetId, orderedIds)
          if (targetId !== selectedThreadId) void selectThread(targetId)
        }
        return
      }

      if (match('nextThread')) {
        e.preventDefault()
        const orderedIds = visibleThreadIds.length > 0 ? visibleThreadIds : threads.map((t) => t.id)
        if (orderedIds.length === 0) return
        const curIdx = selectedThreadId ? orderedIds.indexOf(selectedThreadId) : -1
        const nextId =
          curIdx === -1 ? orderedIds[0] : orderedIds[Math.min(orderedIds.length - 1, curIdx + 1)]
        if (nextId && nextId !== selectedThreadId) void selectThread(nextId)
        return
      }

      if (match('prevThread')) {
        e.preventDefault()
        const orderedIds = visibleThreadIds.length > 0 ? visibleThreadIds : threads.map((t) => t.id)
        if (orderedIds.length === 0) return
        const curIdx = selectedThreadId ? orderedIds.indexOf(selectedThreadId) : -1
        const prevId =
          curIdx === -1 ? orderedIds[orderedIds.length - 1] : orderedIds[Math.max(0, curIdx - 1)]
        if (prevId && prevId !== selectedThreadId) void selectThread(prevId)
        return
      }

      // Secondary convenience single-key shortcuts
      const k = e.key.toLowerCase()
      if (!e.ctrlKey && !e.metaKey && !e.altKey && k === 'v' && activeView === 'mail' && actionTargets.length > 0) {
        e.preventDefault()
        const targetAccId =
          checkedThreadIds.length > 0
            ? threads.find((t) => t.id === checkedThreadIds[0])?.accountId
            : selectedThread?.accountId
        openMoveToPopover(actionTargets, targetAccId)
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && k === 'x' && selectedThreadId) {
        toggleCheckThread(selectedThreadId)
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === '?') {
        e.preventDefault()
        setShortcutHelpOpen(!shortcutHelpOpen)
      } else if (e.key === 'Escape') {
        if (showWorkspacesMenu) {
          setShowWorkspacesMenu(false)
          setAddingWorkspace(false)
        } else if (showSearchScopeMenu) {
          setShowSearchScopeMenu(false)
        } else {
          clearCheckedThreads()
        }
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    settingsOpen,
    moveToPopover?.open,
    confirmDialog,
    commandPaletteOpen,
    composer.open,
    composer.minimized,
    settings?.shortcuts,
    activeView,
    selectedThreadId,
    selectedThread,
    checkedThreadIds,
    threads,
    visibleThreadIds,
    workspaces,
    toast,
    shortcutHelpOpen,
    showSearchScopeMenu,
    showWorkspacesMenu,
    openMoveToPopover,
    deleteThreadsPermanently
  ])

  const uiTheme = settings?.uiTheme || 'everybox'
  const composerMinimized = Boolean(composer.open && composer.minimized)
  const toastBottomClass = uiTheme === 'outlook-classic' ? 'bottom-9' : 'bottom-5'
  const habitToastBottomClass = composerMinimized
    ? uiTheme === 'outlook-classic'
      ? 'bottom-[100px]'
      : 'bottom-[80px]'
    : toastBottomClass
  const scopedSearchAccount = searchScopeAccountId
    ? accounts.find((a) => a.id === searchScopeAccountId) || null
    : null
  const activeWorkspace = activeWorkspaceId
    ? workspaces.find((w) => w.id === activeWorkspaceId) || null
    : null
  const filteredAccounts =
    activeAccountIds.length > 0
      ? accounts.filter((a) => activeAccountIds.includes(a.id))
      : []
  const workspaceHeaderLabel =
    activeWorkspace && activeWorkspace.id !== 'ws-all'
      ? activeWorkspace.name
      : activeAccountIds.length === 1
        ? accounts.find((a) => a.id === activeAccountIds[0])?.name || 'Focused'
        : activeAccountIds.length > 1
          ? `${activeAccountIds.length} Accounts`
          : 'EveryBox'
  const showCollapsedFilterBadge = !sidebarVisible && (Boolean(activeWorkspace) || filteredAccounts.length > 0)
  const undoShortcutLabel = formatComboForDisplay(getEffectiveShortcut('undo', settings?.shortcuts))
  const commandPaletteShortcutLabel = formatComboForDisplay(getEffectiveShortcut('commandPalette', settings?.shortcuts))

  const overlays = (
    <>
      {/* Overlays */}
      <ErrorBoundary
        paneName="Composer"
        resetKey={composer.sessionId ?? (composer.open ? 'open' : 'closed')}
        fallbackClassName="fixed bottom-6 right-6 z-50 w-[420px] max-w-[calc(100vw-2rem)]"
        fallbackStyle={{ background: 'transparent' }}
      >
        <Composer />
      </ErrorBoundary>
      <CommandPalette />
      <MoveToFolderModal />
      <SettingsModal />
      <UpdateModal />
      <ConfirmModal dialog={confirmDialog} onClose={closeConfirm} />
      <ShortcutHelpModal open={shortcutHelpOpen} onClose={() => setShortcutHelpOpen(false)} />
      <CursorFeedbackPill />

      {/* Bottom-Left Translucent Undo / Notification Toast */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className={`fixed ${toastBottomClass} left-5 z-50 flex items-center gap-3.5 rounded-xl border px-4 py-2.5 text-[13.5px] font-medium shadow-xl backdrop-blur-md`}
          style={{
            background: 'color-mix(in srgb, var(--bg-elevated) 92%, transparent)',
            borderColor: 'var(--border-strong)'
          }}
        >
          <span>{toast.message}</span>
          {toast.undo && (
            <button
              key={toast.id}
              onClick={() => {
                void performUndo()
              }}
              className="relative inline-flex items-center gap-1.5 overflow-visible rounded-lg px-3.5 py-1 text-[13px] font-semibold transition hover:opacity-90"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
              title={`Undo (${undoShortcutLabel})`}
            >
              <svg
                className="pointer-events-none absolute inset-0 h-full w-full"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <rect
                  x="1"
                  y="1"
                  width="calc(100% - 2px)"
                  height="calc(100% - 2px)"
                  rx="7"
                  ry="7"
                  fill="none"
                  stroke="var(--border-strong)"
                  strokeWidth="1.5"
                  opacity="0.25"
                />
                <rect
                  x="1"
                  y="1"
                  width="calc(100% - 2px)"
                  height="calc(100% - 2px)"
                  rx="7"
                  ry="7"
                  pathLength={100}
                  fill="none"
                  stroke="var(--accent)"
                  strokeWidth="2"
                  strokeLinecap="round"
                  className="undo-fuse-stroke"
                  style={{ animationDuration: `${toast.durationMs}ms` }}
                />
              </svg>
              <span className="relative z-10">{toast.actionLabel || 'Undo'}</span>
              {!toast.actionLabel && (
                <span className="relative z-10 text-[10.5px] font-medium opacity-70">
                  {undoShortcutLabel}
                </span>
              )}
            </button>
          )}
        </div>
      )}

      {/* Persistent Remote Mutation Failure Banner (visible across all shells) */}
      {failedRemoteMutations.length > 0 && (
        <div
          role="alert"
          className="fixed bottom-4 left-4 z-50 flex max-w-[520px] items-center gap-3 rounded-xl border px-3.5 py-2.5 text-[12.5px] shadow-xl backdrop-blur-md"
          style={{
            background: 'color-mix(in srgb, var(--bg-elevated) 96%, transparent)',
            borderColor: 'color-mix(in srgb, var(--danger) 55%, var(--border-strong))'
          }}
        >
          <div className="min-w-0 flex-1">
            <div className="font-semibold" style={{ color: 'var(--danger)' }}>
              {failedRemoteMutations.length === 1
                ? `1 mail action failed to sync (${failedRemoteMutations[0].action})`
                : `${failedRemoteMutations.length} mail actions failed to sync`}
            </div>
            {failedRemoteMutations[0]?.lastError && (
              <div className="mt-0.5 truncate text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                {failedRemoteMutations[0].lastError}
              </div>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void retryFailedRemoteMutation()}
              className="rounded-lg px-2.5 py-1 text-[11.5px] font-semibold transition hover:opacity-90"
              style={{ background: 'var(--accent-btn)', color: '#fff' }}
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => void dismissFailedRemoteMutation()}
              className="rounded-lg px-2 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-secondary)' }}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Bottom-Right Calm Habit Learning Toast */}
      {activeHabitToast && (
        <div
          role="status"
          aria-live="polite"
          onMouseEnter={() => setHabitToastHovered(true)}
          onMouseLeave={() => setHabitToastHovered(false)}
          className={`fixed ${habitToastBottomClass} right-5 z-50 flex max-w-[580px] flex-col items-end gap-2`}
        >
          {habitToastPreviewOpen && (
            <div
              className="w-[460px] max-w-[calc(100vw-2.5rem)] rounded-2xl border p-3.5 shadow-2xl backdrop-blur-md"
              style={{
                background: 'color-mix(in srgb, var(--bg-elevated) 96%, transparent)',
                borderColor: 'var(--border-strong)'
              }}
            >
              <div className="mb-2 flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {activeHabitToast.title}
                  </div>
                  <div className="mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {activeHabitToast.reason}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setHabitToastPreviewOpen(false)}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-muted)' }}
                  aria-label="Close email preview"
                >
                  <X size={13} />
                </button>
              </div>
              <div className="max-h-[340px] overflow-y-auto pr-0.5">
                <HabitSuggestionPreview
                  suggestion={activeHabitToast}
                  compact
                  onJumpToThread={(threadId) => {
                    setHabitToastPreviewOpen(false)
                    setActiveView('mail')
                    void selectThread(threadId)
                  }}
                />
              </div>
            </div>
          )}

          <div
            className="flex max-w-full items-center gap-2.5 rounded-full border py-2 pl-3.5 pr-2.5 text-[12.5px] shadow-xl backdrop-blur-md"
            style={{
              background: 'color-mix(in srgb, var(--bg-elevated) 94%, transparent)',
              borderColor: 'var(--border-strong)'
            }}
          >
            <Sparkles
              size={14}
              aria-hidden="true"
              className="shrink-0"
              style={{ color: 'var(--accent-text)' }}
            />
            <span
              className="min-w-0 truncate font-medium"
              style={{ color: 'var(--text-primary)' }}
              title={activeHabitToast.reason || activeHabitToast.title}
            >
              {activeHabitToast.title}
            </span>
            <div className="ml-1 flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => setHabitToastPreviewOpen((v) => !v)}
                aria-expanded={habitToastPreviewOpen}
                className="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                style={{
                  borderColor: habitToastPreviewOpen ? 'var(--accent)' : 'var(--border-strong)',
                  background: habitToastPreviewOpen ? 'var(--accent-soft)' : 'transparent',
                  color: habitToastPreviewOpen ? 'var(--accent-text)' : 'var(--text-secondary)'
                }}
                title="Preview the emails behind this suggestion"
              >
                <Eye size={12} />
                <span>{habitToastPreviewOpen ? 'Hide' : 'Preview'}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setHabitToastHovered(false)
                  setHabitToastPreviewOpen(false)
                  void acceptHabitSuggestion(activeHabitToast.id)
                }}
                className="rounded-full px-3 py-1 text-[12px] font-semibold transition hover:opacity-90"
                style={{ background: 'var(--accent-btn)', color: '#fff' }}
              >
                Always do this
              </button>
              <button
                type="button"
                onClick={() => {
                  setHabitToastHovered(false)
                  setHabitToastPreviewOpen(false)
                  void dismissHabitSuggestion(activeHabitToast.id)
                }}
                className="rounded-full px-2.5 py-1 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                Not now
              </button>
              <button
                type="button"
                onClick={() => {
                  setHabitToastHovered(false)
                  setHabitToastPreviewOpen(false)
                  setActiveHabitToast(null)
                }}
                className="flex h-6 w-6 items-center justify-center rounded-full transition hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-muted)' }}
                title="Hide for now"
                aria-label="Hide suggestion"
              >
                <X size={13} />
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )

  if (uiTheme === 'outlook-classic') {
    return (
      <>
        <OutlookClassicShell searchInputRef={searchInputRef} />
        {overlays}
      </>
    )
  }

  if (uiTheme === 'gmail') {
    return (
      <>
        <GmailShell searchInputRef={searchInputRef} />
        {overlays}
      </>
    )
  }

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden" style={{ background: 'var(--bg-main)' }}>
      {/* Unified 48px Top Bar (brand mark + workspace switcher + search + caption inset) */}
      <header
        data-testid="everybox-topbar"
        className="app-drag app-titlebar-right-inset flex h-[48px] shrink-0 items-center justify-between gap-2 sm:gap-3 border-b pl-2.5"
        style={{
          background: 'var(--bg-sidebar)',
          borderColor: 'var(--border-subtle)'
        }}
      >
        <div className="app-no-drag flex shrink-0 items-center gap-1.5">
          <button
            onClick={() => setSidebarVisible(!sidebarVisible)}
            className="rounded-lg p-2 transition hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
            title="Toggle Sidebar"
            aria-label="Toggle sidebar"
          >
            <PanelLeft size={16} />
          </button>

          {/* Consolidated Nordic Prism Brand Mark + Workspace Switcher */}
          <div className="relative">
            <button
              type="button"
              data-testid="workspace-switcher-btn"
              onClick={() => setShowWorkspacesMenu((v) => !v)}
              aria-expanded={showWorkspacesMenu}
              className="flex items-center gap-2 rounded-lg px-2 py-1 text-[13px] font-semibold tracking-tight transition hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-primary)' }}
              title="Switch workspace or show all accounts"
            >
              <img
                src={appIcon}
                alt="EveryBox"
                className="h-6 w-6 shrink-0 object-contain"
              />
              {activeWorkspace && activeWorkspace.id !== 'ws-all' && (
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ background: activeWorkspace.color }}
                />
              )}
              <span className="hidden sm:inline max-w-[140px] truncate">{workspaceHeaderLabel}</span>
              <ChevronDown size={13} style={{ color: 'var(--text-muted)' }} />
            </button>

            {showWorkspacesMenu && (
              <div
                data-testid="workspace-switcher-menu"
                className="absolute left-0 top-10 z-50 w-60 rounded-xl border p-1.5 shadow-2xl"
                style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
              >
                <div className="px-2 py-1 text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                  Workspaces (Account Groups)
                </div>
                {workspaces.map((ws) => (
                  <div
                    key={ws.id}
                    className="group flex items-center justify-between rounded-lg px-2 py-1.5 text-[12.5px] transition hover:bg-[var(--bg-hover)]"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        void selectWorkspace(ws)
                        setShowWorkspacesMenu(false)
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: ws.color }} />
                      <span className="truncate">{ws.name}</span>
                    </button>
                    <div className="flex shrink-0 items-center gap-1">
                      {ws.shortcutIndex && (
                        <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          {modKeyPrefix}{ws.shortcutIndex}
                        </span>
                      )}
                      {ws.id !== 'ws-all' && (
                        <button
                          type="button"
                          onClick={async (e) => {
                            e.stopPropagation()
                            await window.glassmail.deleteWorkspace(ws.id)
                            await refreshAll()
                            showToast(`Deleted workspace "${ws.name}"`)
                          }}
                          className="hidden rounded p-0.5 hover:bg-[var(--bg-selected)] group-hover:flex"
                          style={{ color: 'var(--danger)' }}
                          title={`Delete ${ws.name}`}
                        >
                          <Trash2 size={11} />
                        </button>
                      )}
                    </div>
                  </div>
                ))}

                <div className="mt-1 border-t pt-1.5" style={{ borderColor: 'var(--border-subtle)' }}>
                  {!addingWorkspace ? (
                    <button
                      type="button"
                      disabled={activeAccountIds.length === 0}
                      onClick={() => setAddingWorkspace(true)}
                      className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[12px] font-medium transition hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                      style={{ color: 'var(--accent-text)' }}
                      title={
                        activeAccountIds.length === 0
                          ? 'Select 1 or more accounts (Ctrl+Click) first to save them as a Workspace'
                          : 'Save currently selected accounts as a Workspace'
                      }
                    >
                      <Plus size={12} />
                      <span>
                        {activeAccountIds.length > 0
                          ? `Save ${activeAccountIds.length} selected as Workspace…`
                          : 'Select accounts first to save group'}
                      </span>
                    </button>
                  ) : (
                    <form
                      onSubmit={async (e) => {
                        e.preventDefault()
                        const name = newWorkspaceName.trim()
                        if (!name || activeAccountIds.length === 0) return
                        const usedShortcuts = new Set(workspaces.map((w) => w.shortcutIndex).filter(Boolean))
                        let nextShortcut: number | undefined
                        for (let i = 2; i <= 9; i++) {
                          if (!usedShortcuts.has(i)) {
                            nextShortcut = i
                            break
                          }
                        }
                        const color = WORKSPACE_COLORS[workspaces.length % WORKSPACE_COLORS.length]
                        await window.glassmail.saveWorkspace({
                          id: `ws-${Date.now()}`,
                          name,
                          accountIds: [...activeAccountIds],
                          color,
                          shortcutIndex: nextShortcut
                        })
                        setNewWorkspaceName('')
                        setAddingWorkspace(false)
                        setShowWorkspacesMenu(false)
                        await refreshAll()
                        showToast(`Saved workspace "${name}"`)
                      }}
                      className="space-y-1.5 px-1 py-0.5"
                    >
                      <input
                        autoFocus
                        value={newWorkspaceName}
                        onChange={(e) => setNewWorkspaceName(e.target.value)}
                        placeholder="Workspace name (e.g. Work)"
                        className="w-full rounded-md border bg-transparent px-2 py-1 text-[12px] outline-none"
                        style={{ borderColor: 'var(--border-strong)' }}
                      />
                      <div className="flex justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            setAddingWorkspace(false)
                            setNewWorkspaceName('')
                          }}
                          className="rounded px-2 py-0.5 text-[11px] hover:bg-[var(--bg-hover)]"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          className="rounded px-2.5 py-0.5 text-[11px] font-semibold text-white"
                          style={{ background: 'var(--accent-btn)' }}
                        >
                          Save
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              </div>
            )}
          </div>

          {showCollapsedFilterBadge && (
            <div
              data-testid="collapsed-filter-badge"
              className="inline-flex max-w-[170px] items-center gap-1 rounded-full border py-0.5 pl-2 pr-1 text-[11.5px] font-medium"
              style={{
                background: 'var(--accent-soft)',
                borderColor: 'color-mix(in srgb, var(--accent) 35%, transparent)',
                color: 'var(--accent-text)'
              }}
            >
              <button
                type="button"
                onClick={() => setSidebarVisible(true)}
                className="inline-flex min-w-0 items-center gap-1.5 truncate text-left transition hover:opacity-80"
                title="Active filter — click to open sidebar"
              >
                {activeWorkspace ? (
                  <>
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ background: activeWorkspace.color || 'var(--accent)' }}
                    />
                    <span className="truncate">{activeWorkspace.name}</span>
                  </>
                ) : filteredAccounts.length === 1 ? (
                  <>
                    <AccountBadge
                      icon={filteredAccounts[0].icon}
                      color={filteredAccounts[0].color}
                      size="xs"
                    />
                    <span className="truncate">{filteredAccounts[0].name}</span>
                  </>
                ) : (
                  <>
                    <Layers size={11} className="shrink-0" />
                    <span className="truncate">{filteredAccounts.length} accounts</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => void selectAllAccounts()}
                className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full transition hover:bg-black/10"
                title="Show all accounts"
                aria-label="Clear account filter"
              >
                <X size={11} />
              </button>
            </div>
          )}
        </div>

        {/* Universal Search Bar with Account Scope Toggle + Separate Command Palette Button. The row stretches
            across the bar, so only the search box and the button refuse dragging: the space around them still
            moves the window. */}
        <div className="flex min-w-0 flex-1 items-center justify-center gap-2">
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void runSearch(searchQuery)
            }}
            className="app-no-drag relative flex min-w-0 w-full max-w-[560px] items-center gap-2 rounded-full border py-1 pl-1.5 pr-3 transition focus-within:border-[var(--accent)]"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
          >
            {/* Account Scope Selector Pill (All accounts by default, or pick any single account) */}
            <div className="relative shrink-0">
              <button
                type="button"
                onClick={() => setShowSearchScopeMenu((v) => !v)}
                className="inline-flex max-w-[160px] items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                style={{
                  background: scopedSearchAccount ? 'var(--bg-main)' : 'transparent',
                  borderColor: scopedSearchAccount ? 'var(--border-strong)' : 'var(--border-subtle)',
                  color: 'var(--text-primary)'
                }}
                title="Choose whether search covers All Accounts or a single account"
                aria-label="Search account scope"
              >
                {scopedSearchAccount ? (
                  <AccountBadge icon={scopedSearchAccount.icon} color={scopedSearchAccount.color} size="xs" />
                ) : (
                  <Layers size={12} style={{ color: 'var(--accent)' }} className="shrink-0" />
                )}
                <span className="truncate">{scopedSearchAccount ? scopedSearchAccount.name : 'All accounts'}</span>
                <ChevronDown size={11} className="shrink-0" style={{ color: 'var(--text-muted)' }} />
              </button>

              {showSearchScopeMenu && (
                <div
                  className="absolute left-0 top-9 z-40 w-64 rounded-xl border p-1.5 shadow-2xl"
                  style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
                >
                  <div
                    className="px-2.5 py-1 text-[10.5px] font-semibold uppercase tracking-wider"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Search scope
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setShowSearchScopeMenu(false)
                      void setSearchScopeAccountId(null)
                    }}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition hover:bg-[var(--bg-hover)]"
                  >
                    <span className="flex items-center gap-2 font-medium">
                      <Layers size={13} style={{ color: 'var(--accent)' }} />
                      All accounts
                    </span>
                    {!scopedSearchAccount && <Check size={13} style={{ color: 'var(--accent)' }} />}
                  </button>
                  {accounts.length > 0 && (
                    <div className="my-1 h-px" style={{ background: 'var(--border-subtle)' }} />
                  )}
                  {accounts.map((acc) => {
                    const selected = searchScopeAccountId === acc.id
                    return (
                      <button
                        key={acc.id}
                        type="button"
                        onClick={() => {
                          setShowSearchScopeMenu(false)
                          void setSearchScopeAccountId(acc.id)
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition hover:bg-[var(--bg-hover)]"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <AccountBadge icon={acc.icon} color={acc.color} size="xs" />
                          <span className="truncate font-medium">{acc.name}</span>
                        </span>
                        {selected && <Check size={13} style={{ color: 'var(--accent)' }} />}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>

            <Search size={14} style={{ color: 'var(--text-muted)' }} className="shrink-0" />
            <input
              ref={searchInputRef}
              value={searchQuery}
              onChange={(e) => void runSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  if (searchQuery) {
                    void clearSearch()
                  }
                  e.currentTarget.blur()
                }
              }}
              placeholder={
                scopedSearchAccount
                  ? `Search ${scopedSearchAccount.name}…`
                  : 'Search all accounts, e.g. "pdf from maya last week"'
              }
              aria-label="Search emails"
              className="min-w-0 flex-1 bg-transparent py-0.5 text-[13px] outline-none placeholder:text-[var(--text-muted)]"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => void clearSearch()}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-muted)' }}
                title="Clear search (Esc)"
                aria-label="Clear search"
              >
                <X size={13} />
              </button>
            )}
          </form>

          {/* Dedicated Command Palette Trigger (separated from Search input) */}
          <button
            type="button"
            onClick={() => setCommandPaletteOpen(true)}
            className="app-no-drag inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1.5 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
            style={{
              background: 'var(--bg-elevated)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-secondary)'
            }}
            title={`Command Palette (${commandPaletteShortcutLabel})`}
            aria-label="Open Command Palette"
          >
            {isMac && !settings?.shortcuts?.commandPalette ? <Command size={11} /> : null}
            <span>{isMac && !settings?.shortcuts?.commandPalette ? 'K' : commandPaletteShortcutLabel}</span>
          </button>
        </div>

        <div className="app-no-drag flex shrink-0 items-center justify-end gap-2">
          <RunningVersionBadge />
          <UpdateAvailableButton />
        </div>
      </header>

      {/* Active Update Progress / Error Banner (never shown for routine availability) */}
      <UpdateProgressBanner />

      {/* Persistent Demo Mode Strip */}
      <DemoModeBanner />

      {/* Main Content Area */}
      <main className="relative flex min-h-0 flex-1 overflow-hidden">
        {sidebarVisible && activeView !== 'triage' && (
          overlaySidebar ? (
            <>
              <div
                className="fixed inset-x-0 bottom-0 top-[48px] z-30 bg-black/45"
                onClick={() => setSidebarVisible(false)}
                aria-hidden="true"
              />
              <div className="fixed bottom-0 left-0 top-[48px] z-40 flex shadow-2xl">
                <ErrorBoundary
                  paneName="Sidebar"
                  fallbackClassName="flex h-full shrink-0 items-center justify-center border-r p-4"
                  fallbackStyle={{
                    width: Math.min(sidebarWidth, Math.max(220, viewportWidth - 48)),
                    borderColor: 'var(--border-subtle)'
                  }}
                >
                  <Sidebar width={Math.min(sidebarWidth, Math.max(220, viewportWidth - 48))} />
                </ErrorBoundary>
              </div>
            </>
          ) : (
            <>
              <ErrorBoundary
                paneName="Sidebar"
                fallbackClassName="flex h-full shrink-0 items-center justify-center border-r p-4"
                fallbackStyle={{ width: effectiveSidebarWidth, borderColor: 'var(--border-subtle)' }}
              >
                <Sidebar width={effectiveSidebarWidth} />
              </ErrorBoundary>
              <div
                onMouseDown={(e) =>
                  startResize(
                    e,
                    effectiveSidebarWidth,
                    190,
                    480,
                    'everybox:sidebarWidth',
                    setSidebarWidth,
                    effectiveThreadListWidth + effectiveAssistantWidth
                  )
                }
                onDoubleClick={() => {
                  setSidebarWidth(244)
                  localStorage.setItem('everybox:sidebarWidth', '244')
                }}
                className="group relative z-10 -ml-0.5 w-1.5 shrink-0 cursor-col-resize transition-colors hover:bg-[var(--accent)]/40"
                title="Drag to resize sidebar (double-click to reset)"
              />
            </>
          )
        )}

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
          isSinglePaneMail ? (
            selectedThreadId ? (
              <ErrorBoundary paneName="Message Reader" resetKey={selectedThreadId}>
                <ThreadReader />
              </ErrorBoundary>
            ) : (
              <ErrorBoundary
                paneName="Message List"
                resetKey={`${activeMailbox}:${activeFolderName ?? ''}`}
                fallbackClassName="flex h-full flex-1 items-center justify-center p-4"
              >
                <ThreadList width={viewportWidth} />
              </ErrorBoundary>
            )
          ) : (
            <>
              <ErrorBoundary
                paneName="Message List"
                resetKey={`${activeMailbox}:${activeFolderName ?? ''}`}
                fallbackClassName="flex h-full shrink-0 items-center justify-center border-r p-4"
                fallbackStyle={{
                  width: effectiveThreadListWidth,
                  borderColor: 'var(--border-subtle)'
                }}
              >
                <ThreadList width={effectiveThreadListWidth} />
              </ErrorBoundary>
              <div
                onMouseDown={(e) =>
                  startResize(
                    e,
                    effectiveThreadListWidth,
                    250,
                    960,
                    'everybox:threadListWidth',
                    setThreadListWidth,
                    effectiveSidebarWidth + effectiveAssistantWidth
                  )
                }
                onDoubleClick={() => {
                  setThreadListWidth(340)
                  localStorage.setItem('everybox:threadListWidth', '340')
                }}
                data-testid="thread-list-resizer"
                className="pane-splitter -ml-0.5"
                title="Drag to resize message list (double-click to reset)"
              />
              {selectedThreadId ? (
                <ErrorBoundary paneName="Message Reader" resetKey={selectedThreadId}>
                  <ThreadReader />
                </ErrorBoundary>
              ) : (
                <ErrorBoundary paneName="Today Brief">
                  <TodayBrief />
                </ErrorBoundary>
              )}
            </>
          )
        )}

        {assistantOpen && activeView !== 'triage' && (
          overlayAssistant ? (
            <>
              <div
                data-testid="assistant-overlay-backdrop"
                className="fixed inset-x-0 bottom-0 top-[48px] z-30 bg-black/45"
                onClick={() => setAssistantOpen(false)}
                aria-hidden="true"
              />
              <div
                data-testid="assistant-overlay-drawer"
                className="fixed bottom-0 right-0 top-[48px] z-40 flex shadow-2xl"
              >
                <ErrorBoundary
                  paneName="AI Assistant"
                  fallbackClassName="flex h-full items-center justify-center border-l p-4"
                  fallbackStyle={{
                    width: Math.min(assistantWidth, Math.max(280, viewportWidth - 24)),
                    borderColor: 'var(--border-subtle)'
                  }}
                >
                  <AssistantView width={Math.min(assistantWidth, Math.max(280, viewportWidth - 24))} />
                </ErrorBoundary>
              </div>
            </>
          ) : (
            <>
              <div
                onMouseDown={(e) =>
                  startResizeLeft(
                    e,
                    effectiveAssistantWidth,
                    300,
                    640,
                    'everybox:assistantWidth',
                    setAssistantWidth,
                    effectiveSidebarWidth + effectiveThreadListWidth
                  )
                }
                onDoubleClick={() => {
                  setAssistantWidth(390)
                  localStorage.setItem('everybox:assistantWidth', '390')
                }}
                className="group relative z-10 -mr-0.5 w-1.5 shrink-0 cursor-col-resize transition-colors hover:bg-[var(--accent)]/40"
                title="Drag to resize AI Assistant (double-click to reset)"
              />
              <ErrorBoundary
                paneName="AI Assistant"
                fallbackClassName="flex h-full shrink-0 items-center justify-center border-l p-4"
                fallbackStyle={{ width: effectiveAssistantWidth, borderColor: 'var(--border-subtle)' }}
              >
                <AssistantView width={effectiveAssistantWidth} />
              </ErrorBoundary>
            </>
          )
        )}
      </main>

      {overlays}
    </div>
  )
}
