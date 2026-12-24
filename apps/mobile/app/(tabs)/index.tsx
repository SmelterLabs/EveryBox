import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Linking,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View
} from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import Animated, { runOnJS, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated'
import { useLocalSearchParams, useNavigationContainerRef, useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { FlashList } from '@shopify/flash-list'
import * as Haptics from 'expo-haptics'
import {
  AlarmClock,
  AlertTriangle,
  Archive,
  BellRing,
  ChevronDown,
  ChevronRight,
  FileEdit,
  Folder as FolderIcon,
  FolderInput,
  Inbox,
  Layers,
  Mail,
  MailOpen,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  RefreshCw,
  Settings,
  Star,
  Trash2,
  X
} from 'lucide-react-native'
import { getThemeTokens, type InboxCategory } from '@everybox/shared'
import { useMobileStore } from '../../src/store/useMobileStore'
import type { MobileThreadItem } from '../../src/data/demoData'
import { folderLeafName, threadIsInFolder, threadMatchesView } from '../../src/data/folderLogic'
import {
  pickNextTabletReaderThreadId,
  resolveTabletReaderThreadId
} from '../../src/data/readerSelection'
import type { StoredDraft } from '../../src/db/mobileDatabase'
import { FocusPillStrip } from '../../src/components/FocusPillStrip'
import { FolderDrawer } from '../../src/components/FolderDrawer'
import { BUILT_IN_VIEWS, FolderPane } from '../../src/components/FolderPane'
import { MoveToFolderSheet } from '../../src/components/MoveToFolderSheet'
import { ScheduledMessagesSheet } from '../../src/components/SettingsSheets'
import { SwipeableThreadRow } from '../../src/components/SwipeableThreadRow'
import { ThreadReaderView } from '../../src/components/ThreadReaderView'
import { PaneDivider } from '../../src/components/PaneDivider'
import { FOLDER_PANE_WIDTH, listPaneBounds, resolveListPaneWidth } from '../../src/data/paneLayout'
import { useLayoutMode } from '../../src/components/useLayoutMode'
import { WorkflowPaneSection } from '../../src/components/WorkflowPaneSection'
import { SnoozeSheet, SnoozedAndRemindersSheet, WorkspaceSheet } from '../../src/components/WorkflowSheets'
import { useExtrasStore } from '../../src/store/useExtrasStore'
import { useAccountScope, useActiveWorkspace, useWorkflowStore } from '../../src/store/useWorkflowStore'
import { accountInScope, dueReminders, isSnoozed, remindersByThread, shortWhen } from '../../src/data/workflowLogic'

type ListRow =
  | { type: 'header'; id: string; label: string; count: number }
  | { type: 'draft'; id: string; draft: StoredDraft }
  | { type: 'thread'; id: string; thread: MobileThreadItem }

// A swipe that starts within this distance of the left edge opens the folder drawer
const DRAWER_EDGE_WIDTH = 36

// The notification tap already opened, so the same tap is not opened again when this screen comes back
let openedNotificationTap: string | undefined

function formatDraftTime(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  return sameDay
    ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' })
}

export default function UnifiedInboxScreen() {
  const router = useRouter()
  const insets = useSafeAreaInsets()

  const initialized = useMobileStore((s) => s.initialized)
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const accounts = useMobileStore((s) => s.accounts)
  const themeId = useMobileStore((s) => s.themeId)
  const rowStyle = useMobileStore((s) => s.rowStyle)
  const savedListPaneWidth = useMobileStore((s) => s.listPaneWidth)
  const setListPaneWidth = useMobileStore((s) => s.setListPaneWidth)
  const activeFolder = useMobileStore((s) => s.activeFolder)
  const openFolder = useMobileStore((s) => s.openFolder)
  const folders = useMobileStore((s) => s.folders)
  const isFolderLoading = useMobileStore((s) => s.isFolderLoading)
  const focusAccountId = useMobileStore((s) => s.focusAccountId)
  const category = useMobileStore((s) => s.category)
  const unreadOnly = useMobileStore((s) => s.unreadOnly)
  const selectedThreadIds = useMobileStore((s) => s.selectedThreadIds)
  const drafts = useMobileStore((s) => s.drafts)
  const threads = useMobileStore((s) => s.threads)
  const isSyncing = useMobileStore((s) => s.isSyncing)
  const hasToast = useMobileStore((s) => Boolean(s.toast))
  const setCategory = useMobileStore((s) => s.setCategory)
  const setUnreadOnly = useMobileStore((s) => s.setUnreadOnly)
  const setFocusAccount = useMobileStore((s) => s.setFocusAccount)
  const toggleThreadSelection = useMobileStore((s) => s.toggleThreadSelection)
  const clearSelection = useMobileStore((s) => s.clearSelection)
  const bulkThreadAction = useMobileStore((s) => s.bulkThreadAction)
  const archiveThread = useMobileStore((s) => s.archiveThread)
  const unarchiveThread = useMobileStore((s) => s.unarchiveThread)
  const trashThread = useMobileStore((s) => s.trashThread)
  const markThreadRead = useMobileStore((s) => s.markThreadRead)
  const deleteLocalDraft = useMobileStore((s) => s.deleteLocalDraft)
  const triggerSync = useMobileStore((s) => s.triggerSync)

  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [folderPaneHidden, setFolderPaneHidden] = useState(false)
  const [readerThreadId, setReaderThreadId] = useState<string | null>(null)
  const [readerDismissed, setReaderDismissed] = useState(false)
  const [readerOutsideScope, setReaderOutsideScope] = useState(false)
  const prevVisibleIdsRef = useRef<string[]>([])
  const prevScopeKeyRef = useRef<string | null>(null)
  const [moveThreadIds, setMoveThreadIds] = useState<string[] | null>(null)
  const [dismissedErrorKey, setDismissedErrorKey] = useState<string | null>(null)
  const theme = getThemeTokens(themeId)

  // One APK for phone and tablet: the panes follow the window's width, so rotation and split screen re-lay out
  const { mode: layoutMode, width: windowWidth } = useLayoutMode()
  const hasReaderPane = layoutMode !== 'compact'
  const hasPersistentFolderPane = layoutMode === 'wide'
  const showFolderPane = hasPersistentFolderPane && !folderPaneHidden

  const openFolderMeta = useMemo(
    () => (openFolder ? folders.find((f) => f.id === openFolder.id) ?? null : null),
    [folders, openFolder]
  )
  const activeViewMeta = useMemo(
    () => BUILT_IN_VIEWS.find((f) => f.id === activeFolder) ?? BUILT_IN_VIEWS[0],
    [activeFolder]
  )
  const activeTitle = openFolder
    ? openFolderMeta
      ? folderLeafName(openFolderMeta)
      : openFolder.name
    : activeViewMeta.label
  const ActiveFolderIcon = openFolder ? FolderIcon : activeViewMeta.icon
  const isRestoreFolder =
    !openFolder && (activeFolder === 'archive' || activeFolder === 'trash' || activeFolder === 'junk')
  const showInboxCategories = !openFolder && activeFolder === 'inbox'
  const showDraftsView = !openFolder && activeFolder === 'drafts'

  // The drawer belongs to the narrow layouts; a wider window shows the pane itself
  useEffect(() => {
    if (hasPersistentFolderPane) setDrawerOpen(false)
  }, [hasPersistentFolderPane])

  const toggleFolders = useCallback(() => {
    void Haptics.selectionAsync()
    if (hasPersistentFolderPane) setFolderPaneHidden((hidden) => !hidden)
    else setDrawerOpen(true)
  }, [hasPersistentFolderPane])

  const openDrawerFromEdge = useCallback(() => {
    void Haptics.selectionAsync()
    setDrawerOpen(true)
  }, [])

  // Swipe in from the left edge to open the folder drawer. Thread rows ignore touches that start in
  // this strip, so the two gestures never compete.
  const edgeSwipe = useMemo(
    () =>
      Gesture.Pan()
        .enabled(!hasPersistentFolderPane)
        .hitSlop({ left: 0, width: DRAWER_EDGE_WIDTH })
        .activeOffsetX(16)
        .failOffsetY([-14, 14])
        .onEnd((e) => {
          if (e.translationX > 48 || e.velocityX > 500) runOnJS(openDrawerFromEdge)()
        }),
    [hasPersistentFolderPane, openDrawerFromEdge]
  )

  useEffect(() => {
    if (initialized && !isDemoMode && accounts.length === 0) {
      router.replace('/onboarding')
    }
  }, [initialized, isDemoMode, accounts.length, router])

  // A tapped mail notification lands here naming its conversation. The router delivers it as route values;
  // when Android starts a new screen for an app already running in the background it arrives only as the
  // launch address, so both are read.
  const linked = useLocalSearchParams<{ thread?: string; n?: string }>()
  const navigation = useNavigationContainerRef()
  useEffect(() => {
    let retry: ReturnType<typeof setTimeout> | undefined
    const open = (threadId?: string, tap?: string): void => {
      if (!threadId || !tap || tap === openedNotificationTap) return
      // This screen mounts before the app's navigation is ready, and opening a screen then is an error
      if (!navigation.isReady()) {
        retry = setTimeout(() => open(threadId, tap), 50)
        return
      }
      openedNotificationTap = tap
      router.push({ pathname: '/thread/[id]', params: { id: threadId } })
    }
    open(linked.thread, linked.n)
    void Linking.getInitialURL().then((url) => {
      const threadId = /[?&]thread=([^&]+)/.exec(url ?? '')?.[1]
      open(threadId && decodeURIComponent(threadId), /[?&]n=(\d+)/.exec(url ?? '')?.[1])
    })
    return () => clearTimeout(retry)
  }, [linked.thread, linked.n, navigation, router])

  // Workflow tools: the saved workspace in use, what is snoozed, and follow-up reminders
  const accountScope = useAccountScope()
  const activeWorkspace = useActiveWorkspace()
  const snoozed = useWorkflowStore((s) => s.snoozed)
  const reminders = useWorkflowStore((s) => s.reminders)
  const workflowPanel = useWorkflowStore((s) => s.openPanel)
  const setWorkflowPanel = useWorkflowStore((s) => s.setOpenPanel)
  const setActiveWorkspace = useWorkflowStore((s) => s.setActiveWorkspace)
  const ensureWorkflowLoaded = useWorkflowStore((s) => s.ensureLoaded)
  const refreshWorkflow = useWorkflowStore((s) => s.refreshFromDesktop)
  const ensureExtrasLoaded = useExtrasStore((s) => s.ensureLoaded)
  const refreshExtras = useExtrasStore((s) => s.refreshFromDesktop)
  const failedSendCount = useMobileStore(
    (s) => s.failedSends.filter((f) => s.accounts.some((a) => a.id === f.message.accountId)).length
  )
  const [unsentOpen, setUnsentOpen] = useState(false)
  const [snoozeIds, setSnoozeIds] = useState<string[] | null>(null)
  // Re-read once a minute so a snoozed conversation comes back, and a reminder turns due, on time
  const [nowTick, setNowTick] = useState(() => Date.now())
  useEffect(() => {
    ensureWorkflowLoaded()
    ensureExtrasLoaded()
    const timer = setInterval(() => setNowTick(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [ensureWorkflowLoaded, ensureExtrasLoaded])
  useEffect(() => {
    // After each sync the desktop's snoozes, reminders, workspaces and image settings are read again
    if (!isSyncing) {
      void refreshWorkflow()
      void refreshExtras()
    }
  }, [isSyncing, refreshWorkflow, refreshExtras])
  const reminderByThread = useMemo(() => remindersByThread(reminders), [reminders])
  // Changes whenever a row's snooze or reminder marker would, so the list redraws those rows
  const workflowMarks = useMemo(() => JSON.stringify([snoozed, reminders.map((r) => [r.id, r.dueAt]), nowTick]), [snoozed, reminders, nowTick])
  const dueCount = useMemo(() => dueReminders(reminders, nowTick).length, [reminders, nowTick])

  const accountScopedThreads = useMemo(
    () => threads.filter((t) => accountInScope(t.accountId, focusAccountId, accountScope)),
    [threads, focusAccountId, accountScope]
  )

  const folderScopedThreads = useMemo(
    () =>
      openFolder
        ? // A custom folder belongs to one account, whichever account is in focus
          threads.filter((t) => threadIsInFolder(t, openFolder))
        : accountScopedThreads.filter(
            (t) =>
              threadMatchesView(t, activeFolder) &&
              // A snoozed conversation is out of the Inbox until its time; other views still show it
              !(activeFolder === 'inbox' && isSnoozed(snoozed, t.id, nowTick))
          ),
    [threads, accountScopedThreads, activeFolder, openFolder, snoozed, nowTick]
  )

  const visibleDrafts = useMemo(() => {
    if (!showDraftsView) return []
    return drafts.filter((d) => accountInScope(d.accountId, focusAccountId, accountScope))
  }, [showDraftsView, drafts, focusAccountId, accountScope])

  const totalUnread = useMemo(
    () => folderScopedThreads.filter((t) => !t.isRead).length,
    [folderScopedThreads]
  )
  const peopleUnread = useMemo(
    () => folderScopedThreads.filter((t) => t.category === 'people' && !t.isRead).length,
    [folderScopedThreads]
  )
  const updatesUnread = useMemo(
    () => folderScopedThreads.filter((t) => t.category === 'updates' && !t.isRead).length,
    [folderScopedThreads]
  )

  const visibleThreads = useMemo(() => {
    let list = folderScopedThreads
    if (showInboxCategories && category !== 'all') {
      list = list.filter((t) => t.category === category)
    }
    if (unreadOnly) {
      list = list.filter((t) => !t.isRead)
    }
    return list
  }, [folderScopedThreads, showInboxCategories, category, unreadOnly])

  const listData = useMemo<ListRow[]>(() => {
    const rows: ListRow[] = []
    if (showDraftsView && visibleDrafts.length > 0) {
      rows.push({
        type: 'header',
        id: 'hdr-local-drafts',
        label: 'Saved Drafts',
        count: visibleDrafts.length
      })
      if (!collapsedGroups['Saved Drafts']) {
        for (const draft of visibleDrafts) {
          rows.push({ type: 'draft', id: `draft-${draft.id}`, draft })
        }
      }
    }

    const groups: Record<string, MobileThreadItem[]> = {}
    for (const t of visibleThreads) {
      if (!groups[t.group]) groups[t.group] = []
      groups[t.group].push(t)
    }
    for (const [label, items] of Object.entries(groups)) {
      rows.push({ type: 'header', id: `hdr-${label}`, label, count: items.length })
      if (!collapsedGroups[label]) {
        for (const thread of items) {
          rows.push({ type: 'thread', id: thread.id, thread })
        }
      }
    }
    return rows
  }, [showDraftsView, visibleDrafts, visibleThreads, collapsedGroups])

  const inScopeThreadIds = useMemo(() => {
    let list = folderScopedThreads
    if (showInboxCategories && category !== 'all') {
      list = list.filter((t) => t.category === category)
    }
    return list.map((t) => t.id)
  }, [folderScopedThreads, showInboxCategories, category])

  const displayedThreadIds = useMemo(() => {
    const ids: string[] = []
    for (const row of listData) {
      if (row.type === 'thread') ids.push(row.thread.id)
    }
    return ids.length > 0 ? ids : visibleThreads.map((t) => t.id)
  }, [listData, visibleThreads])

  const allThreadIds = useMemo(() => threads.map((t) => t.id), [threads])

  const scopeKey = `${activeFolder}|${openFolder?.id ?? ''}|${focusAccountId}|${activeWorkspace?.id ?? ''}|${category}|${unreadOnly ? 1 : 0}`
  const scopeChanged = prevScopeKeyRef.current !== null && prevScopeKeyRef.current !== scopeKey

  const resolvedReaderThreadId = useMemo(
    () =>
      resolveTabletReaderThreadId({
        hasReaderPane,
        currentThreadId: readerThreadId,
        visibleThreadIds: displayedThreadIds,
        inScopeThreadIds,
        allThreadIds,
        prevVisibleThreadIds: prevVisibleIdsRef.current,
        dismissed: readerDismissed,
        scopeChanged,
        allowOutOfScopeCurrent: readerOutsideScope
      }),
    [
      hasReaderPane,
      readerThreadId,
      displayedThreadIds,
      inScopeThreadIds,
      allThreadIds,
      readerDismissed,
      scopeChanged,
      readerOutsideScope
    ]
  )

  const readerThreadExists = useMemo(
    () => resolvedReaderThreadId !== null && threads.some((t) => t.id === resolvedReaderThreadId),
    [threads, resolvedReaderThreadId]
  )

  useEffect(() => {
    const didScopeChange = prevScopeKeyRef.current !== null && prevScopeKeyRef.current !== scopeKey
    prevScopeKeyRef.current = scopeKey
    prevVisibleIdsRef.current = displayedThreadIds
    if (didScopeChange) {
      if (readerDismissed) setReaderDismissed(false)
      if (readerOutsideScope) setReaderOutsideScope(false)
    }
    if (resolvedReaderThreadId !== readerThreadId) {
      setReaderThreadId(resolvedReaderThreadId)
    }
  }, [
    scopeKey,
    displayedThreadIds,
    resolvedReaderThreadId,
    readerThreadId,
    readerDismissed,
    readerOutsideScope
  ])

  const selectedSet = useMemo(() => new Set(selectedThreadIds), [selectedThreadIds])
  const selectionMode = selectedThreadIds.length > 0

  const selectedThreads = useMemo(
    () => threads.filter((t) => selectedSet.has(t.id)),
    [threads, selectedSet]
  )
  const anySelectedUnread = selectedThreads.some((t) => !t.isRead)
  const anySelectedUnstarred = selectedThreads.some((t) => !t.isStarred)

  const errorAccounts = useMemo(
    () => accounts.filter((a) => a.isEnabled && Boolean(a.lastError)),
    [accounts]
  )
  const errorBannerKey = useMemo(
    () => errorAccounts.map((a) => `${a.id}:${a.lastError}`).join('|'),
    [errorAccounts]
  )
  const showErrorBanner = errorAccounts.length > 0 && dismissedErrorKey !== errorBannerKey

  const showAccountTint = focusAccountId === 'all' && !openFolder
  const hasActiveFilters =
    (!openFolder && focusAccountId !== 'all') || (showInboxCategories && category !== 'all') || unreadOnly

  const categories: { id: InboxCategory; label: string; count?: number }[] = [
    { id: 'all', label: 'All' },
    { id: 'people', label: 'People', count: peopleUnread },
    { id: 'updates', label: 'Updates', count: updatesUnread }
  ]

  const openThread = useCallback(
    (thread: MobileThreadItem) => {
      if (useMobileStore.getState().selectedThreadIds.length > 0) {
        void Haptics.selectionAsync()
        toggleThreadSelection(thread.id)
        return
      }
      if (!thread.isRead) markThreadRead(thread.id, true)
      // Beside the list on a tablet; its own screen on a phone
      if (hasReaderPane) {
        setReaderDismissed(false)
        setReaderOutsideScope(!inScopeThreadIds.includes(thread.id))
        setReaderThreadId(thread.id)
      } else {
        router.push({ pathname: '/thread/[id]', params: { id: thread.id } })
      }
    },
    [markThreadRead, router, toggleThreadSelection, hasReaderPane, inScopeThreadIds]
  )

  const handleLongPressThread = useCallback(
    (threadId: string) => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
      toggleThreadSelection(threadId)
    },
    [toggleThreadSelection]
  )

  const toggleGroup = useCallback((label: string) => {
    setCollapsedGroups((prev) => ({
      ...prev,
      [label]: !prev[label]
    }))
  }, [])

  const accountById = useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts]
  )

  const renderRow = useCallback(
    ({ item }: { item: ListRow }) => {
      if (item.type === 'header') {
        const collapsed = Boolean(collapsedGroups[item.label])
        return (
          <Pressable
            onPress={() => toggleGroup(item.label)}
            style={[styles.groupHdr, { backgroundColor: theme.bgElevated }]}
          >
            <View style={styles.groupHdrLeft}>
              {collapsed ? (
                <ChevronRight size={15} color={theme.textSecondary} />
              ) : (
                <ChevronDown size={15} color={theme.textSecondary} />
              )}
              <Text style={[styles.groupHdrLabel, { color: theme.textSecondary }]}>
                {item.label}
              </Text>
            </View>
            <Text style={[styles.groupHdrCount, { color: theme.textMuted }]}>
              {item.count}
            </Text>
          </Pressable>
        )
      }

      if (item.type === 'draft') {
        const acc = accountById.get(item.draft.accountId)
        return (
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              router.push({ pathname: '/compose', params: { draftId: item.draft.id } })
            }}
            style={[
              styles.draftRow,
              { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
            ]}
          >
            <View style={[styles.draftIconWrap, { backgroundColor: theme.amberSoft }]}>
              <FileEdit size={16} color={theme.amber} strokeWidth={2.1} />
            </View>
            <View style={styles.draftContent}>
              <View style={styles.draftTopLine}>
                <Text
                  numberOfLines={1}
                  style={[styles.draftRecipient, { color: theme.textPrimary }]}
                >
                  {item.draft.toText.trim() || '(No recipient)'}
                </Text>
                <Text style={[styles.draftTime, { color: theme.textMuted }]}>
                  {formatDraftTime(item.draft.updatedAt)}
                </Text>
              </View>
              <Text
                numberOfLines={1}
                style={[styles.draftSubject, { color: theme.textSecondary }]}
              >
                {item.draft.subject.trim() || '(No subject)'}
              </Text>
              <Text numberOfLines={1} style={[styles.draftSnippet, { color: theme.textMuted }]}>
                {item.draft.bodyText.trim() || (acc ? `Draft in ${acc.name}` : 'Saved draft')}
              </Text>
            </View>
            <Pressable
              onPress={(e) => {
                e.stopPropagation()
                void Haptics.selectionAsync()
                deleteLocalDraft(item.draft.id)
              }}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Discard draft"
              style={styles.draftDeleteBtn}
            >
              <Trash2 size={16} color={theme.textMuted} strokeWidth={2} />
            </Pressable>
          </Pressable>
        )
      }

      return (
        <SwipeableThreadRow
          thread={item.thread}
          themeId={themeId}
          rowStyle={rowStyle}
          showAccountTint={showAccountTint}
          isSelected={selectedSet.has(item.thread.id)}
          isActive={hasReaderPane && item.thread.id === resolvedReaderThreadId}
          rightSwipeLabel={isRestoreFolder ? 'Move to Inbox' : 'Archive'}
          rightSwipeIcon={isRestoreFolder ? 'inbox' : 'archive'}
          snoozeLabel={
            isSnoozed(snoozed, item.thread.id, nowTick) ? shortWhen(snoozed[item.thread.id], nowTick) : undefined
          }
          reminderLabel={
            reminderByThread[item.thread.id] ? shortWhen(reminderByThread[item.thread.id].dueAt, nowTick) : undefined
          }
          reminderDue={Boolean(reminderByThread[item.thread.id] && reminderByThread[item.thread.id].dueAt <= nowTick)}
          onPress={openThread}
          onLongPress={() => handleLongPressThread(item.thread.id)}
          onArchive={isRestoreFolder ? unarchiveThread : archiveThread}
          onTrash={trashThread}
        />
      )
    },
    [
      collapsedGroups,
      toggleGroup,
      theme,
      themeId,
      rowStyle,
      showAccountTint,
      selectedSet,
      isRestoreFolder,
      openThread,
      handleLongPressThread,
      unarchiveThread,
      archiveThread,
      trashThread,
      accountById,
      router,
      deleteLocalDraft,
      hasReaderPane,
      resolvedReaderThreadId,
      snoozed,
      reminderByThread,
      nowTick
    ]
  )

  const renderEmpty = useCallback(
    () => (
      <View style={styles.emptyWrap}>
        <View style={[styles.emptyIcon, { backgroundColor: theme.bgElevated }]}>
          <ActiveFolderIcon size={26} color={theme.accentText} strokeWidth={2} />
        </View>
        <Text style={[styles.emptyTitle, { color: theme.textPrimary }]}>
          {accounts.length === 0
            ? 'No accounts connected yet'
            : showDraftsView
              ? 'No drafts saved'
              : openFolder && isFolderLoading
                ? `Loading ${activeTitle}…`
                : 'All clear here'}
        </Text>
        <Text style={[styles.emptySub, { color: theme.textMuted }]}>
          {accounts.length === 0
            ? 'Connect your first email account to get started.'
            : hasActiveFilters
              ? 'No conversations match this account and filter.'
              : openFolder && isFolderLoading
                ? 'Fetching this folder from EveryBox on your computer.'
                : `No conversations in ${activeTitle}. Pull down to sync.`}
        </Text>
        {accounts.length === 0 ? (
          <Pressable
            onPress={() => router.push('/onboarding')}
            style={[styles.emptyCta, { backgroundColor: theme.accentBtn }]}
          >
            <Text style={[styles.emptyCtaText, { color: theme.onPrimary }]}>
              Connect an Account
            </Text>
          </Pressable>
        ) : (
          hasActiveFilters && (
            <Pressable
              onPress={() => {
                setFocusAccount('all')
                setCategory('all')
                setUnreadOnly(false)
              }}
              style={[styles.emptyCta, { backgroundColor: theme.accentSoft }]}
            >
              <Text style={[styles.emptyCtaText, { color: theme.accentText }]}>
                Reset filters
              </Text>
            </Pressable>
          )
        )}
      </View>
    ),
    [
      ActiveFolderIcon,
      accounts.length,
      showDraftsView,
      openFolder,
      isFolderLoading,
      activeTitle,
      hasActiveFilters,
      router,
      setCategory,
      setFocusAccount,
      setUnreadOnly,
      theme
    ]
  )

  // The list width on tablet layouts: the width the person dragged the divider to (or the layout's
  // default), held so both panes keep their minimum after rotation, split screen or the folder pane toggling
  const folderPaneOffset = showFolderPane ? FOLDER_PANE_WIDTH : 0
  const listBounds = useMemo(
    () => listPaneBounds({ windowWidth, layoutMode, showFolderPane, folderPaneWidth: FOLDER_PANE_WIDTH }),
    [windowWidth, layoutMode, showFolderPane]
  )
  const listPaneWidth = hasReaderPane
    ? resolveListPaneWidth({
        windowWidth,
        layoutMode,
        showFolderPane,
        folderPaneWidth: FOLDER_PANE_WIDTH,
        savedWidth: savedListPaneWidth
      })
    : windowWidth
  // Dragging moves this value on the UI thread; the store (and SQLite) are written once, when the drag ends
  const liveListWidth = useSharedValue(listPaneWidth)
  useEffect(() => {
    liveListWidth.value = withTiming(listPaneWidth, { duration: 160 })
  }, [listPaneWidth, liveListWidth])
  const listPaneSizeStyle = useAnimatedStyle(() => ({ width: liveListWidth.value }))
  const resetListPaneWidth = useCallback(() => setListPaneWidth(null), [setListPaneWidth])
  const FoldersIcon = hasPersistentFolderPane ? (folderPaneHidden ? PanelLeftOpen : PanelLeftClose) : Menu

  return (
    <View style={[styles.frame, { backgroundColor: theme.bgMain }]}>
      {/* Left folder pane: always there on a wide screen, a slide-out drawer on a narrower one */}
      {showFolderPane && (
        <View style={[styles.folderPane, { width: FOLDER_PANE_WIDTH, borderRightColor: theme.borderSubtle }]}>
          <FolderPane topInset={insets.top} workspacesSlot={<WorkflowPaneSection />} />
        </View>
      )}

      <GestureDetector gesture={edgeSwipe}>
    <Animated.View
      collapsable={false}
      style={[
        styles.container,
        { backgroundColor: theme.bgList, flex: hasReaderPane ? 0 : 1 },
        listPaneSizeStyle
      ]}
    >
      {/* Top App Bar OR Multi-Select Action Bar */}
      {selectionMode ? (
        <View
          style={[
            styles.topBar,
            {
              paddingTop: insets.top + 4,
              backgroundColor: theme.bgElevated,
              borderBottomWidth: 1,
              borderBottomColor: theme.borderSubtle
            }
          ]}
        >
          <View style={styles.selectionLeft}>
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync()
                clearSelection()
              }}
              accessibilityRole="button"
              accessibilityLabel="Cancel selection"
              style={styles.iconBtn}
            >
              <X size={21} color={theme.textPrimary} strokeWidth={2.2} />
            </Pressable>
            {/* The number alone: five actions share this bar on a phone-width list */}
            <Text
              accessibilityLabel={`${selectedThreadIds.length} selected`}
              style={[styles.selectionCount, { color: theme.textPrimary }]}
            >
              {selectedThreadIds.length}
            </Text>
          </View>

          <View style={styles.topRight}>
            <Pressable
              onPress={() => {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
                bulkThreadAction(
                  selectedThreadIds,
                  isRestoreFolder ? 'unarchive' : 'archive'
                )
              }}
              accessibilityRole="button"
              accessibilityLabel={isRestoreFolder ? 'Move to Inbox' : 'Archive selected'}
              style={styles.iconBtn}
            >
              {isRestoreFolder ? (
                <Inbox size={20} color={theme.textPrimary} strokeWidth={2} />
              ) : (
                <Archive size={20} color={theme.textPrimary} strokeWidth={2} />
              )}
            </Pressable>

            <Pressable
              onPress={() => {
                void Haptics.selectionAsync()
                setSnoozeIds(selectedThreadIds)
              }}
              accessibilityRole="button"
              accessibilityLabel="Snooze selected"
              style={styles.iconBtn}
            >
              <AlarmClock size={20} color={theme.textPrimary} strokeWidth={2} />
            </Pressable>

            <Pressable
              onPress={() => {
                void Haptics.selectionAsync()
                setMoveThreadIds(selectedThreadIds)
              }}
              accessibilityRole="button"
              accessibilityLabel="Move selected to a folder"
              style={styles.iconBtn}
            >
              <FolderInput size={20} color={theme.textPrimary} strokeWidth={2} />
            </Pressable>

            <Pressable
              onPress={() => {
                void Haptics.selectionAsync()
                bulkThreadAction(selectedThreadIds, anySelectedUnread ? 'read' : 'unread')
              }}
              accessibilityRole="button"
              accessibilityLabel={anySelectedUnread ? 'Mark selected read' : 'Mark selected unread'}
              style={styles.iconBtn}
            >
              {anySelectedUnread ? (
                <MailOpen size={20} color={theme.textPrimary} strokeWidth={2} />
              ) : (
                <Mail size={20} color={theme.textPrimary} strokeWidth={2} />
              )}
            </Pressable>

            <Pressable
              onPress={() => {
                void Haptics.selectionAsync()
                bulkThreadAction(selectedThreadIds, anySelectedUnstarred ? 'star' : 'unstar')
              }}
              accessibilityRole="button"
              accessibilityLabel={anySelectedUnstarred ? 'Star selected' : 'Unstar selected'}
              style={styles.iconBtn}
            >
              <Star
                size={20}
                color={anySelectedUnstarred ? theme.textPrimary : theme.amber}
                fill={anySelectedUnstarred ? 'transparent' : theme.amber}
                strokeWidth={2}
              />
            </Pressable>

            <Pressable
              onPress={() => {
                void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning)
                bulkThreadAction(selectedThreadIds, 'trash')
              }}
              accessibilityRole="button"
              accessibilityLabel="Move selected to Trash"
              style={styles.iconBtn}
            >
              <Trash2 size={20} color={theme.danger} strokeWidth={2} />
            </Pressable>
          </View>
        </View>
      ) : (
        <View
          style={[
            styles.topBar,
            {
              paddingTop: insets.top + 4,
              backgroundColor: theme.bgMain
            }
          ]}
        >
          <View style={styles.titleWrap}>
            <Pressable
              onPress={toggleFolders}
              accessibilityRole="button"
              accessibilityLabel={
                hasPersistentFolderPane
                  ? folderPaneHidden
                    ? 'Show folders'
                    : 'Hide folders'
                  : 'Open folders'
              }
              style={styles.iconBtn}
            >
              <FoldersIcon size={22} color={theme.textPrimary} strokeWidth={2.1} />
            </Pressable>
            <Pressable
              onPress={toggleFolders}
              accessibilityRole="button"
              accessibilityLabel={`${activeTitle}, tap to ${
                hasPersistentFolderPane ? (folderPaneHidden ? 'show' : 'hide') : 'open'
              } folders`}
              style={styles.folderTrigger}
            >
              <ActiveFolderIcon size={19} color={theme.accentText} strokeWidth={2.2} />
              <Text numberOfLines={1} style={[styles.screenTitle, { color: theme.textPrimary }]}>
                {activeTitle}
              </Text>
              {(showInboxCategories || openFolder) && totalUnread > 0 && (
                <Text style={[styles.unreadMeta, { color: theme.textMuted }]}>{totalUnread} unread</Text>
              )}
            </Pressable>
          </View>

          <View style={styles.topRight}>
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync()
                setWorkflowPanel('workspaces')
              }}
              accessibilityRole="button"
              accessibilityLabel={
                activeWorkspace ? `Workspace: ${activeWorkspace.name}. Change workspace` : 'Workspaces: all accounts'
              }
              style={styles.iconBtn}
            >
              <Layers size={20} color={activeWorkspace ? theme.accentText : theme.textSecondary} strokeWidth={2} />
            </Pressable>
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync()
                void triggerSync()
              }}
              disabled={isSyncing}
              accessibilityRole="button"
              accessibilityLabel={isSyncing ? 'Syncing mail' : 'Sync mail'}
              style={styles.iconBtn}
            >
              {isSyncing ? (
                <ActivityIndicator size="small" color={theme.accent} />
              ) : (
                <RefreshCw size={20} color={theme.textSecondary} strokeWidth={2} />
              )}
            </Pressable>
            {!showFolderPane && (
              <Pressable
                onPress={() => {
                  void Haptics.selectionAsync()
                  router.push('/settings')
                }}
                accessibilityRole="button"
                accessibilityLabel="Accounts and Settings"
                style={styles.iconBtn}
              >
                <Settings size={20} color={theme.textSecondary} strokeWidth={2} />
              </Pressable>
            )}
          </View>
        </View>
      )}

      {/* Account focus pills; the folder pane lists the accounts itself when it is showing */}
      {!showFolderPane && <FocusPillStrip showUnreadCounts />}

      {/* The workspace in use, so it is clear why some accounts are not showing */}
      {activeWorkspace && (
        <View style={[styles.errorBanner, { backgroundColor: theme.accentSoft, borderBottomColor: theme.borderSubtle }]}>
          <View style={[styles.workspaceDot, { backgroundColor: activeWorkspace.color }]} />
          <Text numberOfLines={1} style={[styles.errorBannerText, { color: theme.textPrimary }]}>
            Workspace: {activeWorkspace.name}
          </Text>
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setActiveWorkspace(null)
            }}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Show all accounts"
          >
            <Text style={[styles.bannerAction, { color: theme.accentText }]}>Show all</Text>
          </Pressable>
        </View>
      )}

      {/* Messages this device gave up sending */}
      {failedSendCount > 0 && (
        <Pressable
          onPress={() => {
            void Haptics.selectionAsync()
            setUnsentOpen(true)
          }}
          accessibilityRole="button"
          style={[styles.errorBanner, { backgroundColor: theme.dangerSoft, borderBottomColor: theme.borderSubtle }]}
        >
          <AlertTriangle size={15} color={theme.danger} strokeWidth={2.2} />
          <Text numberOfLines={1} style={[styles.errorBannerText, { color: theme.textPrimary }]}>
            {failedSendCount === 1 ? '1 message was not sent' : `${failedSendCount} messages were not sent`}
          </Text>
          <Text style={[styles.bannerAction, { color: theme.danger }]}>Review</Text>
        </Pressable>
      )}

      {/* Follow-up reminders that have come due */}
      {dueCount > 0 && (
        <Pressable
          onPress={() => {
            void Haptics.selectionAsync()
            setWorkflowPanel('snoozed')
          }}
          accessibilityRole="button"
          style={[styles.errorBanner, { backgroundColor: theme.amberSoft, borderBottomColor: theme.borderSubtle }]}
        >
          <BellRing size={15} color={theme.amber} strokeWidth={2.2} />
          <Text numberOfLines={1} style={[styles.errorBannerText, { color: theme.textPrimary }]}>
            {dueCount === 1 ? '1 follow-up is due' : `${dueCount} follow-ups are due`}
          </Text>
          <Text style={[styles.bannerAction, { color: theme.accentText }]}>Review</Text>
        </Pressable>
      )}

      {/* Compact Sync Error Banner */}
      {showErrorBanner && (
        <Pressable
          onPress={() => {
            void Haptics.selectionAsync()
            router.push('/settings')
          }}
          style={[
            styles.errorBanner,
            {
              backgroundColor: theme.amberSoft,
              borderBottomColor: theme.borderSubtle
            }
          ]}
        >
          <AlertTriangle size={15} color={theme.amber} strokeWidth={2.2} />
          <Text numberOfLines={1} style={[styles.errorBannerText, { color: theme.amber }]}>
            {errorAccounts.length === 1
              ? `${errorAccounts[0].name}: ${errorAccounts[0].lastError}`
              : `${errorAccounts.length} accounts have sync issues — tap to review`}
          </Text>
          <Pressable
            onPress={(e) => {
              e.stopPropagation()
              setDismissedErrorKey(errorBannerKey)
            }}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Dismiss sync error banner"
            style={styles.errorDismissBtn}
          >
            <X size={15} color={theme.amber} strokeWidth={2.2} />
          </Pressable>
        </Pressable>
      )}

      {/* Category & Unread Filter Row */}
      {!showDraftsView && (
        <View
          style={[
            styles.filterRow,
            { backgroundColor: theme.bgList, borderBottomColor: theme.borderSubtle }
          ]}
        >
          <View style={styles.catGroup}>
            {showInboxCategories &&
              categories.map((c) => {
                const active = category === c.id
                return (
                  <Pressable
                    key={c.id}
                    onPress={() => {
                      void Haptics.selectionAsync()
                      setCategory(c.id)
                    }}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: active }}
                    style={styles.catHit}
                  >
                    <View
                      style={[
                        styles.catPill,
                        { backgroundColor: active ? theme.bgElevated : 'transparent' }
                      ]}
                    >
                      <Text
                        style={[
                          styles.catLabel,
                          { color: active ? theme.textPrimary : theme.textMuted }
                        ]}
                      >
                        {c.label}
                      </Text>
                      {typeof c.count === 'number' && c.count > 0 && (
                        <Text style={[styles.catCount, { color: theme.textMuted }]}>
                          {c.count}
                        </Text>
                      )}
                    </View>
                  </Pressable>
                )
              })}

            <Pressable
              onPress={() => {
                void Haptics.selectionAsync()
                setUnreadOnly(!unreadOnly)
              }}
              accessibilityRole="button"
              accessibilityState={{ selected: unreadOnly }}
              accessibilityLabel="Filter unread only"
              style={styles.catHit}
            >
              <View
                style={[
                  styles.catPill,
                  {
                    backgroundColor: unreadOnly ? theme.accentSoft : 'transparent',
                    borderWidth: unreadOnly ? 1 : 0,
                    borderColor: theme.accent
                  }
                ]}
              >
                <Text
                  style={[
                    styles.catLabel,
                    { color: unreadOnly ? theme.accentText : theme.textMuted }
                  ]}
                >
                  Unread
                </Text>
              </View>
            </Pressable>
          </View>

          {openFolder && isFolderLoading && <ActivityIndicator size="small" color={theme.accent} />}
        </View>
      )}

      {/* Date-Grouped FlashList (always mounted so pull-to-refresh works on empty state) */}
      <FlashList
        data={listData}
        keyExtractor={(item) => item.id}
        getItemType={(item) => item.type}
        estimatedItemSize={86}
        extraData={`${selectedThreadIds.join(',')}|${hasReaderPane ? resolvedReaderThreadId : ''}|${workflowMarks}`}
        contentContainerStyle={{ paddingTop: 6, paddingBottom: 108 }}
        ListEmptyComponent={renderEmpty}
        refreshControl={
          <RefreshControl
            refreshing={isSyncing}
            onRefresh={() => void triggerSync()}
            tintColor={theme.accent}
            colors={[theme.accent]}
          />
        }
        renderItem={renderRow}
      />

      {/* Single Primary Material 3 Extended Compose FAB */}
      {!selectionMode && (
        <Pressable
          onPress={() => {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
            router.push('/compose')
          }}
          accessibilityRole="button"
          accessibilityLabel="Compose new email"
          style={[
            styles.fab,
            {
              backgroundColor: theme.accentBtn,
              bottom: hasToast ? 78 : 18
            }
          ]}
        >
          <Pencil size={18} color={theme.onPrimary} strokeWidth={2.2} />
          <Text style={[styles.fabText, { color: theme.onPrimary }]}>Compose</Text>
        </Pressable>
      )}

    </Animated.View>
      </GestureDetector>

      {/* Reader pane beside the list on tablet layouts */}
      {hasReaderPane && (
        <View style={[styles.readerPane, { borderLeftColor: theme.borderSubtle, backgroundColor: theme.bgMain }]}>
          {resolvedReaderThreadId && readerThreadExists ? (
            <ThreadReaderView
              key={resolvedReaderThreadId}
              threadId={resolvedReaderThreadId}
              autoMarkRead={!unreadOnly}
              onClose={() => {
                setReaderDismissed(true)
                setReaderOutsideScope(false)
                setReaderThreadId(null)
              }}
              onThreadRemoved={(removedId) => {
                setReaderDismissed(false)
                setReaderOutsideScope(false)
                setReaderThreadId(pickNextTabletReaderThreadId(displayedThreadIds, [removedId]))
              }}
            />
          ) : (
            <View style={styles.readerEmpty}>
              <View style={[styles.emptyIcon, { backgroundColor: theme.bgElevated }]}>
                <MailOpen size={26} color={theme.textMuted} strokeWidth={1.9} />
              </View>
              <Text style={[styles.emptyTitle, { color: theme.textPrimary }]}>No conversation open</Text>
              <Text style={[styles.emptySub, { color: theme.textMuted }]}>
                Choose a conversation from the list to read it here.
              </Text>
            </View>
          )}
        </View>
      )}

      {/* Drag the bar between list and reader to resize them; double-tap it for the default width */}
      {hasReaderPane && (
        <PaneDivider
          listWidth={liveListWidth}
          offsetLeft={folderPaneOffset}
          min={listBounds.min}
          max={listBounds.max}
          onCommit={setListPaneWidth}
          onReset={resetListPaneWidth}
          gripColor={theme.borderStrong}
          activeColor={theme.accent}
        />
      )}

      {!hasPersistentFolderPane && (
        <FolderDrawer
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          width={Math.min(320, Math.round(windowWidth * 0.86))}
          themeId={themeId}
        >
          <FolderPane
            topInset={insets.top}
            bottomInset={insets.bottom}
            onNavigate={() => setDrawerOpen(false)}
            workspacesSlot={<WorkflowPaneSection onNavigate={() => setDrawerOpen(false)} />}
          />
        </FolderDrawer>
      )}

      <WorkspaceSheet
        visible={workflowPanel === 'workspaces' || workflowPanel === 'new-workspace'}
        theme={theme}
        startNew={workflowPanel === 'new-workspace'}
        onClose={() => setWorkflowPanel(null)}
      />
      <SnoozedAndRemindersSheet
        visible={workflowPanel === 'snoozed'}
        theme={theme}
        onClose={() => setWorkflowPanel(null)}
        onOpenThread={(threadId) => {
          const found = threads.find((t) => t.id === threadId)
          if (found) openThread(found)
        }}
      />
      <ScheduledMessagesSheet visible={unsentOpen} theme={theme} onClose={() => setUnsentOpen(false)} />
      <SnoozeSheet
        visible={snoozeIds !== null}
        theme={theme}
        threadIds={snoozeIds ?? []}
        onClose={() => setSnoozeIds(null)}
        onSnoozed={clearSelection}
      />
      <MoveToFolderSheet
        visible={moveThreadIds !== null}
        threadIds={moveThreadIds ?? []}
        onClose={() => setMoveThreadIds(null)}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  frame: {
    flex: 1,
    flexDirection: 'row'
  },
  folderPane: {
    borderRightWidth: 1
  },
  readerPane: {
    flex: 1,
    minWidth: 0,
    borderLeftWidth: 1
  },
  readerEmpty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32
  },
  container: {
    flex: 1
  },
  titleWrap: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center'
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingLeft: 4,
    paddingRight: 8,
    paddingBottom: 6
  },
  folderTrigger: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 48
  },
  selectionLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4
  },
  selectionCount: {
    fontSize: 17,
    fontWeight: '700',
    fontVariant: ['tabular-nums']
  },
  screenTitle: {
    flexShrink: 1,
    fontSize: 21,
    fontWeight: '700',
    letterSpacing: -0.3
  },
  unreadMeta: {
    fontSize: 13,
    fontWeight: '600',
    fontVariant: ['tabular-nums']
  },
  topRight: {
    flexDirection: 'row',
    alignItems: 'center'
  },
  iconBtn: {
    width: 48,
    height: 48,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 9,
    gap: 8,
    borderBottomWidth: 1
  },
  workspaceDot: { width: 10, height: 10, borderRadius: 3 },
  bannerAction: { fontSize: 12.5, fontWeight: '700' },
  errorBannerText: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: '600'
  },
  errorDismissBtn: {
    padding: 4
  },
  filterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    borderBottomWidth: 1
  },
  catGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4
  },
  catHit: {
    minHeight: 48,
    justifyContent: 'center'
  },
  catPill: {
    height: 32,
    paddingHorizontal: 11,
    borderRadius: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5
  },
  catLabel: {
    fontSize: 13,
    fontWeight: '600'
  },
  catCount: {
    fontSize: 12,
    fontWeight: '600',
    fontVariant: ['tabular-nums']
  },
  groupHdr: {
    marginHorizontal: 8,
    marginTop: 6,
    marginBottom: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between'
  },
  groupHdrLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6
  },
  groupHdrLabel: {
    fontSize: 12.5,
    fontWeight: '600'
  },
  groupHdrCount: {
    fontSize: 12,
    fontWeight: '600',
    fontVariant: ['tabular-nums']
  },
  draftRow: {
    marginHorizontal: 8,
    marginBottom: 6,
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderRadius: 12,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10
  },
  draftIconWrap: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center'
  },
  draftContent: {
    flex: 1,
    minWidth: 0
  },
  draftTopLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8
  },
  draftRecipient: {
    flex: 1,
    fontSize: 14,
    fontWeight: '600'
  },
  draftTime: {
    fontSize: 12,
    fontVariant: ['tabular-nums']
  },
  draftSubject: {
    fontSize: 13,
    fontWeight: '500',
    marginTop: 2
  },
  draftSnippet: {
    fontSize: 12,
    marginTop: 2
  },
  draftDeleteBtn: {
    width: 36,
    height: 36,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  emptyWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    paddingTop: 96,
    paddingBottom: 48
  },
  emptyIcon: {
    width: 56,
    height: 56,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 14
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: '700'
  },
  emptySub: {
    fontSize: 13.5,
    textAlign: 'center',
    marginTop: 6
  },
  emptyCta: {
    marginTop: 16,
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderRadius: 999
  },
  emptyCtaText: {
    fontSize: 13.5,
    fontWeight: '700'
  },
  fab: {
    position: 'absolute',
    right: 16,
    height: 54,
    paddingHorizontal: 20,
    borderRadius: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    elevation: 6
  },
  fabText: {
    fontSize: 14.5,
    fontWeight: '700'
  },
})
