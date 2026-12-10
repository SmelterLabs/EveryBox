import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  ActivityIndicator,
  Linking,
  Modal,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View
} from 'react-native'
import { useLocalSearchParams, useNavigationContainerRef, useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { FlashList } from '@shopify/flash-list'
import * as Haptics from 'expo-haptics'
import {
  AlertTriangle,
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  FileEdit,
  Inbox,
  Mail,
  MailOpen,
  Pencil,
  RefreshCw,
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
import type { LocalDraft } from '../../src/compose/composerUtils'
import type { MobileFolderView, MobileThreadItem } from '../../src/data/demoData'
import { FocusPillStrip } from '../../src/components/FocusPillStrip'
import { SwipeableThreadRow } from '../../src/components/SwipeableThreadRow'

type ListRow =
  | { type: 'header'; id: string; label: string; count: number }
  | { type: 'draft'; id: string; draft: LocalDraft }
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
  const threads = useMobileStore((s) => s.threads)
  const drafts = useMobileStore((s) => s.drafts)
  const isSyncing = useMobileStore((s) => s.isSyncing)
  const hasToast = useMobileStore((s) => Boolean(s.toast))
  const setActiveFolder = useMobileStore((s) => s.setActiveFolder)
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
  const saveDraft = useMobileStore((s) => s.saveDraft)
  const deleteDraft = useMobileStore((s) => s.deleteDraft)
  const showToast = useMobileStore((s) => s.showToast)
  const triggerSync = useMobileStore((s) => s.triggerSync)

  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [draftsCollapsed, setDraftsCollapsed] = useState(false)
  const [folderPickerOpen, setFolderPickerOpen] = useState(false)
  const [dismissedErrorKey, setDismissedErrorKey] = useState<string | null>(null)
  const theme = getThemeTokens(themeId)

  const activeFolderMeta = useMemo(
    () => FOLDER_OPTIONS.find((f) => f.id === activeFolder) ?? FOLDER_OPTIONS[0],
    [activeFolder]
  )
  const ActiveFolderIcon = activeFolderMeta.icon
  const isRestoreFolder =
    activeFolder === 'archive' || activeFolder === 'trash' || activeFolder === 'junk'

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
  }, [accountScopedThreads, activeFolder])

  const accountDrafts = useMemo(
    () =>
      drafts.filter((d) => focusAccountId === 'all' || d.accountId === focusAccountId),
    [drafts, focusAccountId]
  )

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
    if (activeFolder === 'inbox' && category !== 'all') {
      list = list.filter((t) => t.category === category)
    }
    if (unreadOnly) {
      list = list.filter((t) => !t.isRead)
    }
    return list
  }, [folderScopedThreads, activeFolder, category, unreadOnly])

  const accountById = useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts]
  )

  const handleDiscardDraft = useCallback(
    (draft: LocalDraft) => {
      void Haptics.selectionAsync()
      deleteDraft(draft.id)
      showToast(
        'Draft discarded',
        () => {
          saveDraft(draft)
        },
        4000
      )
    },
    [deleteDraft, saveDraft, showToast]
  )

  const listData = useMemo<ListRow[]>(() => {
    const rows: ListRow[] = []
    if (activeFolder === 'drafts' && accountDrafts.length > 0) {
      rows.push({
        type: 'header',
        id: 'hdr-local-drafts',
        label: 'Saved Drafts',
        count: accountDrafts.length
      })
      if (!collapsedGroups['Saved Drafts']) {
        for (const draft of accountDrafts) {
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
  }, [activeFolder, accountDrafts, visibleThreads, collapsedGroups])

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

  const showAccountTint = focusAccountId === 'all'
  const hasActiveFilters =
    focusAccountId !== 'all' || (activeFolder === 'inbox' && category !== 'all') || unreadOnly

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
                  {item.draft.to.length > 0 ? item.draft.to.join(', ') : '(No recipient)'}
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
                {item.draft.body.trim() || (acc ? `Draft in ${acc.name}` : 'Saved draft')}
              </Text>
            </View>
            <Pressable
              onPress={(e) => {
                e.stopPropagation()
                handleDiscardDraft(item.draft)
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
      handleDiscardDraft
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
            : activeFolder === 'drafts'
              ? 'No drafts saved'
              : 'All clear here'}
        </Text>
        <Text style={[styles.emptySub, { color: theme.textMuted }]}>
          {accounts.length === 0
            ? 'Connect your first email account to get started.'
            : hasActiveFilters
              ? 'No conversations match this account and filter.'
              : `No conversations in ${activeFolderMeta.label}. Pull down to sync.`}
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
      activeFolder,
      activeFolderMeta.label,
      hasActiveFilters,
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
            accessibilityLabel={`Current folder ${activeFolderMeta.label}, tap to switch folders`}
            style={styles.folderTrigger}
          >
            <View style={[styles.brandBadge, { backgroundColor: theme.accentSoft }]}>
              <ActiveFolderIcon size={18} color={theme.accentText} strokeWidth={2.2} />
            </View>
            <Text style={[styles.screenTitle, { color: theme.textPrimary }]}>
              {activeFolderMeta.label}
            </Text>
            <ChevronDown size={17} color={theme.textSecondary} strokeWidth={2.3} />
            {activeFolder === 'inbox' && (
              <Text style={[styles.unreadMeta, { color: theme.textMuted }]}>
                {totalUnread} unread
              </Text>
            )}
          </Pressable>

          <View style={styles.topRight}>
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

      {/* Collapsible Local Drafts Strip on Inbox */}
      {activeFolder === 'inbox' && accountDrafts.length > 0 && (
        <View
          style={[
            styles.draftsSection,
            { backgroundColor: theme.bgMain, borderBottomColor: theme.borderSubtle }
          ]}
        >
          <Pressable
            onPress={() => setDraftsCollapsed((v) => !v)}
            accessibilityRole="button"
            accessibilityLabel={draftsCollapsed ? 'Expand drafts' : 'Collapse drafts'}
            style={styles.draftsHdr}
          >
            <View style={styles.draftsHdrLeft}>
              {draftsCollapsed ? (
                <ChevronRight size={15} color={theme.textSecondary} />
              ) : (
                <ChevronDown size={15} color={theme.textSecondary} />
              )}
              <FileEdit size={14} color={theme.accentText} />
              <Text style={[styles.draftsHdrTitle, { color: theme.textPrimary }]}>Drafts</Text>
              <Text style={[styles.draftsHdrCount, { color: theme.textMuted }]}>
                {accountDrafts.length}
              </Text>
            </View>
          </Pressable>

          {!draftsCollapsed && (
            <View style={styles.draftsList}>
              {accountDrafts.map((draft) => {
                const acc = accountById.get(draft.accountId)
                const recipientsLabel =
                  draft.to.length > 0
                    ? `To: ${draft.to[0]}${draft.to.length > 1 ? ` +${draft.to.length - 1}` : ''}`
                    : 'No recipients'
                return (
                  <View
                    key={draft.id}
                    style={[
                      styles.stripDraftRow,
                      {
                        backgroundColor: theme.bgElevated,
                        borderColor: theme.borderSubtle
                      }
                    ]}
                  >
                    <Pressable
                      onPress={() => {
                        void Haptics.selectionAsync()
                        router.push({
                          pathname: '/compose',
                          params: { draftId: draft.id }
                        })
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={`Resume draft ${draft.subject || 'No subject'}`}
                      style={styles.draftRowBody}
                    >
                      <View
                        style={[
                          styles.draftAccountDot,
                          { backgroundColor: acc?.color || theme.accent }
                        ]}
                      />
                      <View style={styles.draftTextCol}>
                        <View style={styles.stripDraftTopLine}>
                          <Text
                            numberOfLines={1}
                            style={[styles.stripDraftSubject, { color: theme.textPrimary }]}
                          >
                            {draft.subject.trim() || '(No subject)'}
                          </Text>
                          <Text
                            style={[
                              styles.draftModeBadge,
                              {
                                backgroundColor: theme.accentSoft,
                                color: theme.accentText
                              }
                            ]}
                          >
                            {draft.mode === 'New Message' ? 'Draft' : draft.mode}
                          </Text>
                        </View>
                        <Text
                          numberOfLines={1}
                          style={[styles.draftSubline, { color: theme.textSecondary }]}
                        >
                          {recipientsLabel}
                          {draft.body.trim() ? ` · ${draft.body.trim().replace(/\s+/g, ' ')}` : ''}
                        </Text>
                      </View>
                    </Pressable>

                    <Pressable
                      onPress={() => handleDiscardDraft(draft)}
                      accessibilityRole="button"
                      accessibilityLabel={`Discard draft ${draft.subject || 'No subject'}`}
                      style={styles.draftDiscardBtn}
                    >
                      <Trash2 size={17} color={theme.textSecondary} />
                    </Pressable>
                  </View>
                )
              })}
            </View>
          )}
        </View>
      )}

      {/* Category & Unread Filter Row */}
      {activeFolder !== 'drafts' && (
        <View
          style={[
            styles.filterRow,
            { backgroundColor: theme.bgList, borderBottomColor: theme.borderSubtle }
          ]}
        >
          <View style={styles.catGroup}>
            {activeFolder === 'inbox' &&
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

            {FOLDER_OPTIONS.map((folder) => {
              const Icon = folder.icon
              const active = folder.id === activeFolder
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
          </Pressable>
        </Pressable>
      </Modal>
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
  draftsSection: {
    borderBottomWidth: 1,
    paddingHorizontal: 12,
    paddingBottom: 8
  },
  draftsHdr: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between'
  },
  draftsHdrLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6
  },
  draftsHdrTitle: {
    fontSize: 13,
    fontWeight: '700'
  },
  draftsHdrCount: {
    fontSize: 12,
    fontWeight: '600',
    fontVariant: ['tabular-nums']
  },
  draftsList: {
    gap: 6
  },
  stripDraftRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderRadius: 12,
    paddingLeft: 12,
    paddingRight: 2,
    minHeight: 54
  },
  draftRowBody: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 8,
    minWidth: 0
  },
  draftAccountDot: {
    width: 8,
    height: 8,
    borderRadius: 999
  },
  draftTextCol: {
    flex: 1,
    minWidth: 0,
    gap: 2
  },
  stripDraftTopLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6
  },
  stripDraftSubject: {
    flex: 1,
    fontSize: 14,
    fontWeight: '600'
  },
  draftModeBadge: {
    fontSize: 10.5,
    fontWeight: '700',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    overflow: 'hidden'
  },
  draftSubline: {
    fontSize: 12.5
  },
  draftDiscardBtn: {
    width: 48,
    height: 48,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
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
    paddingTop: 12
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
    width: 40,
    height: 40,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  folderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 12,
    borderRadius: 12,
    marginBottom: 2
  },
  folderRowLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12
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
  }
})
