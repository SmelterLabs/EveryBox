import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  ActivityIndicator,
  Linking,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View
} from 'react-native'
import { useLocalSearchParams, useNavigationContainerRef, useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { FlashList } from '@shopify/flash-list'
import * as Haptics from 'expo-haptics'
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  FileEdit,
  Folder,
  Inbox,
  Mail,
  MailOpen,
  Pencil,
  RefreshCw,
  RotateCcw,
  Send,
  Settings,
  ShieldAlert,
  Star,
  Trash2,
  X,
  type LucideIcon
} from 'lucide-react-native'
import { getThemeTokens, type InboxCategory } from '@everybox/shared'
import { useMobileStore } from '../../src/store/useMobileStore'
import type { MobileFolderView, MobileThreadItem } from '../../src/data/demoData'
import type { StoredCustomFolder, StoredDraft } from '../../src/db/mobileDatabase'
import {
  describeFailedQueueItem,
  FailedActionsSheet
} from '../../src/components/FailedActionsSheet'
import { FocusPillStrip } from '../../src/components/FocusPillStrip'
import { SwipeableThreadRow } from '../../src/components/SwipeableThreadRow'

type ListRow =
  | { type: 'header'; id: string; label: string; count: number }
  | { type: 'draft'; id: string; draft: StoredDraft }
  | { type: 'thread'; id: string; thread: MobileThreadItem }

interface FolderOption {
  id: MobileFolderView
  label: string
  icon: LucideIcon
}

const FOLDER_OPTIONS: FolderOption[] = [
  { id: 'inbox', label: 'Inbox', icon: Inbox },
  { id: 'starred', label: 'Starred', icon: Star },
  { id: 'sent', label: 'Sent', icon: Send },
  { id: 'drafts', label: 'Drafts', icon: FileEdit },
  { id: 'archive', label: 'Archive', icon: Archive },
  { id: 'trash', label: 'Trash', icon: Trash2 },
  { id: 'junk', label: 'Junk', icon: ShieldAlert },
  { id: 'all', label: 'All Mail', icon: Mail }
]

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
  const activeFolder = useMobileStore((s) => s.activeFolder)
  const focusAccountId = useMobileStore((s) => s.focusAccountId)
  const category = useMobileStore((s) => s.category)
  const unreadOnly = useMobileStore((s) => s.unreadOnly)
  const folderCounts = useMobileStore((s) => s.folderCounts)
  const selectedThreadIds = useMobileStore((s) => s.selectedThreadIds)
  const drafts = useMobileStore((s) => s.drafts)
  const threads = useMobileStore((s) => s.threads)
  const failedQueueItems = useMobileStore((s) => s.failedQueueItems)
  const customFolders = useMobileStore((s) => s.customFolders)
  const activeCustomFolder = useMobileStore((s) => s.activeCustomFolder)
  const customFolderThreads = useMobileStore((s) => s.customFolderThreads)
  const isLoadingCustomFolder = useMobileStore((s) => s.isLoadingCustomFolder)
  const isSyncing = useMobileStore((s) => s.isSyncing)
  const hasToast = useMobileStore((s) => Boolean(s.toast))
  const setActiveFolder = useMobileStore((s) => s.setActiveFolder)
  const openCustomFolder = useMobileStore((s) => s.openCustomFolder)
  const refreshActiveCustomFolder = useMobileStore((s) => s.refreshActiveCustomFolder)
  const retryFailedAction = useMobileStore((s) => s.retryFailedAction)
  const discardFailedAction = useMobileStore((s) => s.discardFailedAction)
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
  const [collapsedCustomAccounts, setCollapsedCustomAccounts] = useState<Record<string, boolean>>({})
  const [folderPickerOpen, setFolderPickerOpen] = useState(false)
  const [failedSheetOpen, setFailedSheetOpen] = useState(false)
  const [dismissedErrorKey, setDismissedErrorKey] = useState<string | null>(null)
  const theme = getThemeTokens(themeId)

  const activeFolderMeta = useMemo(
    () => FOLDER_OPTIONS.find((f) => f.id === activeFolder) ?? FOLDER_OPTIONS[0],
    [activeFolder]
  )
  const ActiveFolderIcon = activeCustomFolder ? Folder : activeFolderMeta.icon
  const activeFolderLabel = activeCustomFolder ? activeCustomFolder.name : activeFolderMeta.label
  const isRestoreFolder =
    !activeCustomFolder &&
    (activeFolder === 'archive' || activeFolder === 'trash' || activeFolder === 'junk')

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

  const accountScopedThreads = useMemo(
    () =>
      threads.filter(
        (t) => focusAccountId === 'all' || t.accountId === focusAccountId
      ),
    [threads, focusAccountId]
  )

  const folderScopedThreads = useMemo(() => {
    if (activeCustomFolder) {
      return customFolderThreads
    }
    switch (activeFolder) {
      case 'inbox':
        return accountScopedThreads.filter((t) => t.folderRole === 'inbox')
      case 'starred':
        return accountScopedThreads.filter(
          (t) => t.isStarred && t.folderRole !== 'trash' && t.folderRole !== 'junk'
        )
      case 'sent':
        return accountScopedThreads.filter((t) => t.folderRole === 'sent')
      case 'drafts':
        return accountScopedThreads.filter((t) => t.folderRole === 'drafts')
      case 'archive':
        return accountScopedThreads.filter((t) => t.folderRole === 'archive')
      case 'trash':
        return accountScopedThreads.filter((t) => t.folderRole === 'trash')
      case 'junk':
        return accountScopedThreads.filter((t) => t.folderRole === 'junk')
      case 'all':
        return accountScopedThreads.filter(
          (t) => t.folderRole !== 'trash' && t.folderRole !== 'junk'
        )
    }
  }, [accountScopedThreads, activeFolder, activeCustomFolder, customFolderThreads])

  const visibleDrafts = useMemo(() => {
    if (activeCustomFolder || activeFolder !== 'drafts') return []
    return drafts.filter(
      (d) => focusAccountId === 'all' || d.accountId === focusAccountId
    )
  }, [activeCustomFolder, activeFolder, drafts, focusAccountId])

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
    if (!activeCustomFolder && activeFolder === 'inbox' && category !== 'all') {
      list = list.filter((t) => t.category === category)
    }
    if (unreadOnly) {
      list = list.filter((t) => !t.isRead)
    }
    return list
  }, [folderScopedThreads, activeCustomFolder, activeFolder, category, unreadOnly])

  const listData = useMemo<ListRow[]>(() => {
    const rows: ListRow[] = []
    if (activeFolder === 'drafts' && visibleDrafts.length > 0) {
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
  }, [activeFolder, visibleDrafts, visibleThreads, collapsedGroups])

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
    () =>
      `${failedQueueItems.map((i) => i.id).join(',')}|${errorAccounts
        .map((a) => `${a.id}:${a.lastError}`)
        .join('|')}`,
    [errorAccounts, failedQueueItems]
  )
  const showErrorBanner =
    (errorAccounts.length > 0 || failedQueueItems.length > 0) &&
    dismissedErrorKey !== errorBannerKey

  const errorBannerText = useMemo(() => {
    const parts: string[] = []
    if (failedQueueItems.length > 0) {
      parts.push(
        `${failedQueueItems.length} failed action${failedQueueItems.length === 1 ? '' : 's'}`
      )
    }
    if (errorAccounts.length === 1) {
      parts.push(`${errorAccounts[0].name} sync error`)
    } else if (errorAccounts.length > 1) {
      parts.push(`${errorAccounts.length} sync errors`)
    }
    return parts.join(' · ')
  }, [errorAccounts, failedQueueItems.length])

  const customFoldersByAccount = useMemo(() => {
    const grouped = new Map<string, StoredCustomFolder[]>()
    for (const folder of customFolders) {
      const list = grouped.get(folder.accountId)
      if (list) list.push(folder)
      else grouped.set(folder.accountId, [folder])
    }
    return accounts
      .filter((a) => (grouped.get(a.id)?.length ?? 0) > 0)
      .map((account) => ({
        account,
        folders: grouped.get(account.id) ?? []
      }))
  }, [accounts, customFolders])

  const firstFailedItem = failedQueueItems[0] ?? null
  const firstFailedSummary = useMemo(
    () => (firstFailedItem ? describeFailedQueueItem(firstFailedItem, threads) : null),
    [firstFailedItem, threads]
  )

  const showAccountTint = focusAccountId === 'all' && !activeCustomFolder
  const hasActiveFilters =
    (!activeCustomFolder && focusAccountId !== 'all') ||
    (!activeCustomFolder && activeFolder === 'inbox' && category !== 'all') ||
    unreadOnly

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
      router.push({ pathname: '/thread/[id]', params: { id: thread.id } })
    },
    [markThreadRead, router, toggleThreadSelection]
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
          rightSwipeLabel={isRestoreFolder ? 'Move to Inbox' : 'Archive'}
          rightSwipeIcon={isRestoreFolder ? 'inbox' : 'archive'}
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
      deleteLocalDraft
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
            : activeCustomFolder && isLoadingCustomFolder
              ? `Loading ${activeCustomFolder.name}…`
              : !activeCustomFolder && activeFolder === 'drafts'
                ? 'No drafts saved'
                : 'All clear here'}
        </Text>
        <Text style={[styles.emptySub, { color: theme.textMuted }]}>
          {accounts.length === 0
            ? 'Connect your first email account to get started.'
            : activeCustomFolder && isLoadingCustomFolder
              ? 'Fetching recent messages on demand.'
              : hasActiveFilters
                ? 'No conversations match this account and filter.'
                : `No conversations in ${activeFolderLabel}. Pull down to sync.`}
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
      activeCustomFolder,
      activeFolder,
      activeFolderLabel,
      hasActiveFilters,
      isLoadingCustomFolder,
      router,
      setCategory,
      setFocusAccount,
      setUnreadOnly,
      theme
    ]
  )

  return (
    <View style={[styles.container, { backgroundColor: theme.bgList }]}>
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
            <Text style={[styles.selectionCount, { color: theme.textPrimary }]}>
              {selectedThreadIds.length} selected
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
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setFolderPickerOpen(true)
            }}
            accessibilityRole="button"
            accessibilityLabel={`Current folder ${activeFolderLabel}, tap to switch folders`}
            style={styles.folderTrigger}
          >
            <View style={[styles.brandBadge, { backgroundColor: theme.accentSoft }]}>
              <ActiveFolderIcon size={18} color={theme.accentText} strokeWidth={2.2} />
            </View>
            <Text numberOfLines={1} style={[styles.screenTitle, { color: theme.textPrimary, maxWidth: 185 }]}>
              {activeFolderLabel}
            </Text>
            <ChevronDown size={17} color={theme.textSecondary} strokeWidth={2.3} />
            {!activeCustomFolder && activeFolder === 'inbox' && (
              <Text style={[styles.unreadMeta, { color: theme.textMuted }]}>
                {totalUnread} unread
              </Text>
            )}
          </Pressable>

          <View style={styles.topRight}>
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync()
                if (activeCustomFolder) {
                  void refreshActiveCustomFolder()
                } else {
                  void triggerSync()
                }
              }}
              disabled={isSyncing || isLoadingCustomFolder}
              accessibilityRole="button"
              accessibilityLabel={
                isSyncing || isLoadingCustomFolder ? 'Syncing mail' : 'Sync mail'
              }
              style={styles.iconBtn}
            >
              {isSyncing || isLoadingCustomFolder ? (
                <ActivityIndicator size="small" color={theme.accent} />
              ) : (
                <RefreshCw size={20} color={theme.textSecondary} strokeWidth={2} />
              )}
            </Pressable>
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
          </View>
        </View>
      )}

      {/* Synchronized Multi-Account Focus Pill Strip */}
      <FocusPillStrip showUnreadCounts />

      {/* Compact Sync & Failed Actions Banner */}
      {showErrorBanner && (
        <Pressable
          onPress={() => {
            void Haptics.selectionAsync()
            if (failedQueueItems.length > 0) {
              setFailedSheetOpen(true)
            } else {
              router.push('/settings')
            }
          }}
          accessibilityRole="button"
          accessibilityLabel={`${errorBannerText}. Review`}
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
            {errorBannerText}
          </Text>
          <Text style={[styles.errorBannerCta, { color: theme.amber }]}>Review</Text>
          <Pressable
            onPress={(e) => {
              e.stopPropagation()
              setDismissedErrorKey(errorBannerKey)
            }}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel="Dismiss sync error banner"
            style={styles.errorDismissBtn}
          >
            <X size={15} color={theme.amber} strokeWidth={2.2} />
          </Pressable>
        </Pressable>
      )}

      {/* Category & Unread Filter Row */}
      {(activeCustomFolder || activeFolder !== 'drafts') && (
        <View
          style={[
            styles.filterRow,
            { backgroundColor: theme.bgList, borderBottomColor: theme.borderSubtle }
          ]}
        >
          <View style={styles.catGroup}>
            {!activeCustomFolder &&
              activeFolder === 'inbox' &&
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

          <Text style={[styles.swipeHint, { color: theme.textMuted }]}>
            {selectionMode ? 'Tap to select' : 'Swipe to triage'}
          </Text>
        </View>
      )}

      {/* Date-Grouped FlashList (always mounted so pull-to-refresh works on empty state) */}
      <FlashList
        data={listData}
        keyExtractor={(item) => item.id}
        getItemType={(item) => item.type}
        estimatedItemSize={86}
        extraData={selectedThreadIds}
        contentContainerStyle={{ paddingTop: 6, paddingBottom: 108 }}
        ListEmptyComponent={renderEmpty}
        refreshControl={
          <RefreshControl
            refreshing={activeCustomFolder ? isLoadingCustomFolder : isSyncing}
            onRefresh={() => {
              if (activeCustomFolder) {
                void refreshActiveCustomFolder()
              } else {
                void triggerSync()
              }
            }}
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

      {/* Folder Switcher Bottom Sheet Modal */}
      <Modal
        visible={folderPickerOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setFolderPickerOpen(false)}
      >
        <Pressable
          style={styles.modalBackdrop}
          onPress={() => setFolderPickerOpen(false)}
        >
          <Pressable
            style={[
              styles.sheet,
              {
                backgroundColor: theme.bgElevated,
                borderColor: theme.borderStrong,
                paddingBottom: Math.max(20, insets.bottom + 12)
              }
            ]}
            onPress={(e) => e.stopPropagation()}
          >
            <View style={styles.sheetHandleWrap}>
              <View style={[styles.sheetHandle, { backgroundColor: theme.borderStrong }]} />
            </View>
            <View style={styles.sheetHeader}>
              <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>
                Folders
              </Text>
              <Pressable
                onPress={() => setFolderPickerOpen(false)}
                accessibilityRole="button"
                accessibilityLabel="Close folders"
                style={styles.sheetCloseBtn}
              >
                <X size={20} color={theme.textSecondary} strokeWidth={2.2} />
              </Pressable>
            </View>

            <ScrollView
              showsVerticalScrollIndicator={false}
              contentContainerStyle={styles.sheetScrollContent}
            >
              {/* Coral Failed Queue Alert Card */}
              {failedQueueItems.length > 0 && firstFailedItem && firstFailedSummary && (
                <View
                  style={[
                    styles.failedCard,
                    {
                      backgroundColor: theme.dangerSoft,
                      borderColor: theme.danger
                    }
                  ]}
                >
                  <View style={styles.failedCardHeader}>
                    <View style={styles.failedCardHeaderLeft}>
                      <AlertCircle size={17} color={theme.danger} strokeWidth={2.2} />
                      <Text
                        numberOfLines={1}
                        style={[styles.failedCardTitle, { color: theme.danger }]}
                      >
                        {failedQueueItems.length} failed action
                        {failedQueueItems.length === 1 ? '' : 's'} in queue
                      </Text>
                    </View>
                    <Pressable
                      onPress={() => {
                        void Haptics.selectionAsync()
                        setFolderPickerOpen(false)
                        setFailedSheetOpen(true)
                      }}
                      accessibilityRole="button"
                      accessibilityLabel="Review failed actions"
                      style={[
                        styles.failedReviewBtn,
                        { backgroundColor: theme.bgElevated, borderColor: theme.danger }
                      ]}
                    >
                      <Text style={[styles.failedReviewBtnText, { color: theme.danger }]}>
                        Review
                      </Text>
                    </Pressable>
                  </View>

                  <View
                    style={[
                      styles.failedPreviewBox,
                      {
                        borderTopColor: theme.borderSubtle,
                        backgroundColor: theme.bgMain
                      }
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[styles.failedPreviewTitle, { color: theme.textPrimary }]}
                    >
                      {firstFailedSummary.actionLabel}: {firstFailedSummary.detailLabel}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[styles.failedPreviewErr, { color: theme.danger }]}
                    >
                      {firstFailedSummary.errorText}
                    </Text>
                    <View style={styles.failedPreviewActions}>
                      <Pressable
                        onPress={() => {
                          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
                          void retryFailedAction(firstFailedItem.id)
                        }}
                        accessibilityRole="button"
                        accessibilityLabel="Retry failed action"
                        style={[
                          styles.failedMiniBtn,
                          { backgroundColor: theme.accentSoft, borderColor: theme.accent }
                        ]}
                      >
                        <RotateCcw size={13} color={theme.accentText} strokeWidth={2.2} />
                        <Text style={[styles.failedMiniBtnText, { color: theme.accentText }]}>
                          Retry
                        </Text>
                      </Pressable>
                      <Pressable
                        onPress={() => {
                          void Haptics.selectionAsync()
                          discardFailedAction(firstFailedItem.id)
                        }}
                        accessibilityRole="button"
                        accessibilityLabel="Discard failed action"
                        style={[
                          styles.failedMiniBtn,
                          { backgroundColor: theme.bgElevated, borderColor: theme.borderStrong }
                        ]}
                      >
                        <Trash2 size={13} color={theme.textSecondary} strokeWidth={2} />
                        <Text style={[styles.failedMiniBtnText, { color: theme.textSecondary }]}>
                          Discard
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                </View>
              )}

              {/* Standard Mailboxes */}
              {FOLDER_OPTIONS.map((folder) => {
                const Icon = folder.icon
                const active = !activeCustomFolder && folder.id === activeFolder
                const count = folderCounts[folder.id] ?? 0
                return (
                  <Pressable
                    key={folder.id}
                    onPress={() => {
                      void Haptics.selectionAsync()
                      setActiveFolder(folder.id)
                      setFolderPickerOpen(false)
                    }}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    style={[
                      styles.folderRow,
                      active && { backgroundColor: theme.accentSoft }
                    ]}
                  >
                    <View style={styles.folderRowLeft}>
                      <Icon
                        size={18}
                        color={active ? theme.accentText : theme.textSecondary}
                        strokeWidth={active ? 2.3 : 2}
                      />
                      <Text
                        style={[
                          styles.folderRowLabel,
                          { color: active ? theme.accentText : theme.textPrimary }
                        ]}
                      >
                        {folder.label}
                      </Text>
                    </View>
                    <View style={styles.folderRowRight}>
                      {count > 0 && (
                        <Text
                          style={[
                            styles.folderRowCount,
                            { color: active ? theme.accentText : theme.textMuted }
                          ]}
                        >
                          {count}
                        </Text>
                      )}
                      {active && <Check size={16} color={theme.accentText} strokeWidth={2.5} />}
                    </View>
                  </Pressable>
                )
              })}

              {/* Custom Folders grouped by account */}
              {customFoldersByAccount.length > 0 && (
                <View style={[styles.customFoldersSection, { borderTopColor: theme.borderSubtle }]}>
                  <Text style={[styles.customSectionHdr, { color: theme.textMuted }]}>
                    CUSTOM FOLDERS
                  </Text>
                  {customFoldersByAccount.map(({ account, folders }) => {
                    const isCollapsed = Boolean(collapsedCustomAccounts[account.id])
                    return (
                      <View key={account.id} style={styles.customAccountGroup}>
                        <Pressable
                          onPress={() => {
                            void Haptics.selectionAsync()
                            setCollapsedCustomAccounts((prev) => ({
                              ...prev,
                              [account.id]: !prev[account.id]
                            }))
                          }}
                          accessibilityRole="button"
                          accessibilityLabel={`${account.name} custom folders`}
                          style={styles.customAccountRow}
                        >
                          <View style={styles.customAccountLeft}>
                            {isCollapsed ? (
                              <ChevronRight size={15} color={theme.textMuted} />
                            ) : (
                              <ChevronDown size={15} color={theme.textMuted} />
                            )}
                            <View
                              style={[
                                styles.customAccountDot,
                                { backgroundColor: account.color }
                              ]}
                            />
                            <Text
                              numberOfLines={1}
                              style={[styles.customAccountName, { color: theme.textSecondary }]}
                            >
                              {account.name}
                            </Text>
                          </View>
                          <Text style={[styles.folderRowCount, { color: theme.textMuted }]}>
                            {folders.length}
                          </Text>
                        </Pressable>

                        {!isCollapsed &&
                          folders.map((folder) => {
                            const active =
                              activeCustomFolder?.accountId === folder.accountId &&
                              activeCustomFolder?.remoteId === folder.remoteId
                            const count =
                              folder.unreadCount > 0
                                ? folder.unreadCount
                                : folder.totalCount
                            return (
                              <Pressable
                                key={folder.id}
                                onPress={() => {
                                  void Haptics.selectionAsync()
                                  setFolderPickerOpen(false)
                                  void openCustomFolder(folder)
                                }}
                                accessibilityRole="button"
                                accessibilityState={{ selected: active }}
                                style={[
                                  styles.customFolderRow,
                                  active && { backgroundColor: theme.accentSoft }
                                ]}
                              >
                                <View style={styles.folderRowLeft}>
                                  <Folder
                                    size={17}
                                    color={active ? theme.accentText : theme.textSecondary}
                                    strokeWidth={active ? 2.3 : 2}
                                  />
                                  <Text
                                    numberOfLines={1}
                                    style={[
                                      styles.customFolderLabel,
                                      { color: active ? theme.accentText : theme.textPrimary }
                                    ]}
                                  >
                                    {folder.name}
                                  </Text>
                                </View>
                                <View style={styles.folderRowRight}>
                                  {count > 0 && (
                                    <Text
                                      style={[
                                        styles.folderRowCount,
                                        { color: active ? theme.accentText : theme.textMuted }
                                      ]}
                                    >
                                      {count}
                                    </Text>
                                  )}
                                  {active && (
                                    <Check size={16} color={theme.accentText} strokeWidth={2.5} />
                                  )}
                                </View>
                              </Pressable>
                            )
                          })}
                      </View>
                    )
                  })}
                </View>
              )}
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>

      {/* Failed Actions Recovery Sheet */}
      <FailedActionsSheet
        visible={failedSheetOpen}
        onClose={() => setFailedSheetOpen(false)}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingBottom: 6
  },
  folderTrigger: {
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
  brandBadge: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center'
  },
  screenTitle: {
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
  errorBannerText: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: '600'
  },
  errorBannerCta: {
    fontSize: 12.5,
    fontWeight: '700'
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
  swipeHint: {
    fontSize: 12,
    fontWeight: '500'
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
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    justifyContent: 'flex-end'
  },
  sheet: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: 1,
    paddingHorizontal: 14,
    paddingTop: 8,
    maxHeight: '84%'
  },
  sheetHandleWrap: {
    alignItems: 'center',
    paddingBottom: 6
  },
  sheetHandle: {
    width: 36,
    height: 4,
    borderRadius: 999
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 6,
    paddingBottom: 8
  },
  sheetTitle: {
    fontSize: 16,
    fontWeight: '700'
  },
  sheetCloseBtn: {
    width: 48,
    height: 48,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: -8
  },
  sheetScrollContent: {
    paddingBottom: 8
  },
  failedCard: {
    borderRadius: 14,
    borderWidth: 1,
    marginBottom: 12,
    overflow: 'hidden'
  },
  failedCardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 8
  },
  failedCardHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 0
  },
  failedCardTitle: {
    fontSize: 13.5,
    fontWeight: '700',
    flexShrink: 1
  },
  failedReviewBtn: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center'
  },
  failedReviewBtnText: {
    fontSize: 12.5,
    fontWeight: '700'
  },
  failedPreviewBox: {
    borderTopWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 4
  },
  failedPreviewTitle: {
    fontSize: 13,
    fontWeight: '600'
  },
  failedPreviewErr: {
    fontSize: 12
  },
  failedPreviewActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 6
  },
  failedMiniBtn: {
    flex: 1,
    minHeight: 40,
    borderRadius: 8,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6
  },
  failedMiniBtnText: {
    fontSize: 12.5,
    fontWeight: '700'
  },
  folderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    minHeight: 48,
    paddingVertical: 11,
    borderRadius: 12,
    marginBottom: 2
  },
  folderRowLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flex: 1,
    minWidth: 0
  },
  folderRowLabel: {
    fontSize: 15,
    fontWeight: '600'
  },
  folderRowRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8
  },
  folderRowCount: {
    fontSize: 13,
    fontWeight: '600',
    fontVariant: ['tabular-nums']
  },
  customFoldersSection: {
    borderTopWidth: 1,
    marginTop: 10,
    paddingTop: 12
  },
  customSectionHdr: {
    fontSize: 11.5,
    fontWeight: '700',
    letterSpacing: 0.7,
    paddingHorizontal: 12,
    marginBottom: 6
  },
  customAccountGroup: {
    marginBottom: 6
  },
  customAccountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    minHeight: 44
  },
  customAccountLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 0
  },
  customAccountDot: {
    width: 8,
    height: 8,
    borderRadius: 999
  },
  customAccountName: {
    fontSize: 13.5,
    fontWeight: '700',
    flexShrink: 1
  },
  customFolderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingLeft: 32,
    paddingRight: 12,
    minHeight: 48,
    paddingVertical: 10,
    borderRadius: 12,
    marginBottom: 2
  },
  customFolderLabel: {
    fontSize: 14.5,
    fontWeight: '600',
    flexShrink: 1
  }
})
