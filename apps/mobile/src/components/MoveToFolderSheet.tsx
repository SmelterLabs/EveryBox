import React, { useEffect, useMemo, useState } from 'react'
import {
  Alert,
  KeyboardAvoidingView,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import {
  Archive,
  Check,
  Folder as FolderIcon,
  FolderPlus,
  Inbox,
  Search,
  ShieldAlert,
  Trash2,
  X,
  type LucideIcon
} from 'lucide-react-native'
import { folderDisplayName, getThemeTokens } from '@everybox/shared'
import { useMobileStore } from '../store/useMobileStore'
import type { MobileFolder } from '../data/demoData'
import {
  accountHasCustomFolders,
  customFoldersInTreeOrder,
  filterFoldersByQuery,
  folderDepth,
  folderLeafName,
  spamActionFor,
  systemMoveRoles,
  threadIsInFolder,
  type MoveDestination
} from '../data/folderLogic'
import { AccountBadge } from './AccountBadge'
import { FolderNameDialog } from './FolderNameDialog'

const SYSTEM_ICONS: Record<Exclude<MoveDestination['role'], 'custom'>, LucideIcon> = {
  inbox: Inbox,
  archive: Archive,
  junk: ShieldAlert,
  trash: Trash2
}

/**
 * Move-to-Folder picker for one conversation or a selection: search across folders, the
 * conversation's own account first, and other accounts below it for a move between accounts.
 */
export const MoveToFolderSheet: React.FC<{
  visible: boolean
  threadIds: string[]
  onClose: () => void
  /** Called once a destination was chosen and the move has started. */
  onMoved?: () => void
}> = ({ visible, threadIds, onClose, onMoved }) => {
  const insets = useSafeAreaInsets()
  const themeId = useMobileStore((s) => s.themeId)
  const accounts = useMobileStore((s) => s.accounts)
  const folders = useMobileStore((s) => s.folders)
  const threads = useMobileStore((s) => s.threads)
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const moveThreadsToFolder = useMobileStore((s) => s.moveThreadsToFolder)
  const markSpam = useMobileStore((s) => s.markSpam)
  const createFolder = useMobileStore((s) => s.createFolder)

  const theme = getThemeTokens(themeId)
  const [query, setQuery] = useState('')
  const [newFolderFor, setNewFolderFor] = useState<{ accountId: string; accountName: string } | null>(null)

  useEffect(() => {
    if (visible) setQuery('')
  }, [visible])

  const selected = useMemo(() => {
    const ids = new Set(threadIds)
    return threads.filter((t) => ids.has(t.id))
  }, [threads, threadIds])

  const sourceAccountIds = useMemo(() => new Set(selected.map((t) => t.accountId)), [selected])

  // The selection's own accounts first; then accounts mail can be moved into from them
  const sections = useMemo(() => {
    const enabled = accounts.filter((a) => a.isEnabled)
    const own = enabled.filter((a) => sourceAccountIds.has(a.id))
    const ownHosts = new Set(own.filter((a) => a.provider === 'companion').map((a) => a.imapHost))
    const allOwnCanCross = own.length > 0 && own.every((a) => accountHasCustomFolders(a))
    const others = enabled.filter(
      (a) =>
        !sourceAccountIds.has(a.id) &&
        allOwnCanCross &&
        accountHasCustomFolders(a) &&
        (isDemoMode || (a.provider === 'companion' && ownHosts.size === 1 && ownHosts.has(a.imapHost)))
    )
    return [...own.map((a) => ({ account: a, isOther: false })), ...others.map((a) => ({ account: a, isOther: true }))]
  }, [accounts, sourceAccountIds, isDemoMode])

  const single = selected.length === 1 ? selected[0] : null
  const words = query.trim().toLowerCase()
  const spamAction = spamActionFor(selected)

  const choose = (destination: MoveDestination, label: string, isOther: boolean, accountName: string): void => {
    const run = (): void => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
      moveThreadsToFolder(threadIds, destination)
      onClose()
      onMoved?.()
    }
    if (!isOther) {
      run()
      return
    }
    const n = selected.length
    Alert.alert(
      `Move to ${accountName}?`,
      `${n === 1 ? 'This conversation is' : `These ${n} conversations are`} copied into ${label} in ${accountName} and removed from ${
        n === 1 ? 'its' : 'their'
      } current account. This cannot be undone from here.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Move', onPress: run }
      ]
    )
  }

  const renderRow = (opts: {
    key: string
    Icon: LucideIcon
    iconColor?: string | null
    label: string
    indent?: number
    current?: boolean
    onPress: () => void
  }): React.ReactNode => (
    <Pressable
      key={opts.key}
      onPress={opts.onPress}
      disabled={opts.current}
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(opts.current) }}
      accessibilityLabel={opts.current ? `${opts.label}, current folder` : `Move to ${opts.label}`}
      style={[styles.row, { paddingLeft: 14 + (opts.indent ?? 0) * 16, opacity: opts.current ? 0.5 : 1 }]}
    >
      <opts.Icon size={18} color={opts.iconColor || theme.textSecondary} strokeWidth={2} />
      <Text numberOfLines={1} style={[styles.rowLabel, { color: theme.textPrimary }]}>
        {opts.label}
      </Text>
      {opts.current && (
        <View style={styles.currentWrap}>
          <Check size={14} color={theme.textMuted} strokeWidth={2.4} />
          <Text style={[styles.currentText, { color: theme.textMuted }]}>Here now</Text>
        </View>
      )}
    </Pressable>
  )

  let anyMatch = false
  const body = sections.map(({ account, isOther }) => {
    const systemRows = systemMoveRoles(account)
      .map((role) => ({ role, label: folderDisplayName(role, undefined, account.provider) }))
      .filter((r) => !words || r.label.toLowerCase().includes(words))
    const customRows: MobileFolder[] = accountHasCustomFolders(account)
      ? filterFoldersByQuery(customFoldersInTreeOrder(folders, account.id), query)
      : []
    if (systemRows.length === 0 && customRows.length === 0) return null
    anyMatch = true
    return (
      <View key={account.id}>
        <View style={styles.accountHdr}>
          <AccountBadge icon={account.icon} color={account.color} size="xs" />
          <View style={styles.accountHdrTextWrap}>
            <Text numberOfLines={1} style={[styles.accountHdrText, { color: theme.textSecondary }]}>
              {account.name}
            </Text>
            {isOther && (
              <Text numberOfLines={1} style={[styles.accountHdrSub, { color: theme.textMuted }]}>
                Another account · {account.email}
              </Text>
            )}
          </View>
          {accountHasCustomFolders(account) && (
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync()
                setNewFolderFor({ accountId: account.id, accountName: account.name })
              }}
              accessibilityRole="button"
              accessibilityLabel={`New folder in ${account.name}`}
              style={styles.newFolderBtn}
            >
              <FolderPlus size={16} color={theme.accentText} strokeWidth={2.1} />
              <Text style={[styles.newFolderText, { color: theme.accentText }]}>New folder</Text>
            </Pressable>
          )}
        </View>
        {systemRows.map(({ role, label }) =>
          renderRow({
            key: `${account.id}:${role}`,
            Icon: SYSTEM_ICONS[role],
            label,
            current: Boolean(single && !isOther && single.folderRole === role),
            onPress: () => choose({ accountId: account.id, role }, label, isOther, account.name)
          })
        )}
        {customRows.map((folder) =>
          renderRow({
            key: folder.id,
            Icon: FolderIcon,
            iconColor: folder.color,
            // While searching, the full name tells two folders with the same last part apart
            label: words ? folder.name : folderLeafName(folder),
            indent: words ? 0 : Math.min(folderDepth(folder), 4),
            current: Boolean(
              single &&
                !isOther &&
                single.folderRole === 'custom' &&
                threadIsInFolder(single, { accountId: account.id, name: folder.name })
            ),
            onPress: () =>
              choose(
                { accountId: account.id, role: 'custom', folderName: folder.name },
                folderLeafName(folder),
                isOther,
                account.name
              )
          })
        )}
      </View>
    )
  })

  return (
    <Modal visible={visible} transparent animationType="slide" statusBarTranslucent onRequestClose={onClose}>
      <KeyboardAvoidingView behavior="padding" style={styles.backdrop}>
        {/* Tap outside to dismiss; the close button is the labelled way out for a screen reader */}
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} importantForAccessibility="no" />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: theme.bgElevated,
              borderColor: theme.borderStrong,
              paddingBottom: Math.max(16, insets.bottom + 8)
            }
          ]}
        >
          <View style={styles.header}>
            <View style={styles.headerTextWrap}>
              <Text style={[styles.title, { color: theme.textPrimary }]}>Move to folder</Text>
              <Text numberOfLines={1} style={[styles.subtitle, { color: theme.textMuted }]}>
                {single ? single.subject : `${selected.length} conversations`}
              </Text>
            </View>
            <Pressable
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel="Close move to folder"
              style={styles.closeBtn}
            >
              <X size={20} color={theme.textSecondary} strokeWidth={2.2} />
            </Pressable>
          </View>

          <View style={[styles.searchWrap, { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }]}>
            <Search size={16} color={theme.textMuted} strokeWidth={2.1} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="Search folders"
              placeholderTextColor={theme.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
              accessibilityLabel="Search folders"
              style={[styles.searchInput, { color: theme.textPrimary }]}
            />
            {query.length > 0 && (
              <Pressable onPress={() => setQuery('')} accessibilityLabel="Clear search" hitSlop={8}>
                <X size={16} color={theme.textMuted} strokeWidth={2.2} />
              </Pressable>
            )}
          </View>

          <ScrollView keyboardShouldPersistTaps="handled" style={styles.list}>
            {spamAction && !words && (
              <Pressable
                onPress={() => {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
                  markSpam(threadIds, spamAction.spam)
                  onClose()
                  onMoved?.()
                }}
                accessibilityRole="button"
                accessibilityLabel={`${spamAction.label}. ${spamAction.detail}`}
                style={[styles.row, { paddingLeft: 14 }]}
              >
                <ShieldAlert size={18} color={theme.textSecondary} strokeWidth={2} />
                <View style={styles.spamText}>
                  <Text style={[styles.spamLabel, { color: theme.textPrimary }]}>{spamAction.label}</Text>
                  <Text style={[styles.accountHdrSub, { color: theme.textMuted }]}>{spamAction.detail}</Text>
                </View>
              </Pressable>
            )}
            {body}
            {!anyMatch && (
              <Text style={[styles.empty, { color: theme.textMuted }]}>
                {selected.length === 0
                  ? 'Nothing is selected to move.'
                  : `No folder matches "${query.trim()}".`}
              </Text>
            )}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>

      <FolderNameDialog
        visible={newFolderFor !== null}
        themeId={themeId}
        title="New folder"
        detail={newFolderFor ? `In ${newFolderFor.accountName}` : undefined}
        confirmLabel="Create"
        onCancel={() => setNewFolderFor(null)}
        onSubmit={(name) => {
          const target = newFolderFor
          setNewFolderFor(null)
          if (target) void createFolder(target.accountId, name)
        }}
      />
    </Modal>
  )
}

const styles = StyleSheet.create({
  spamText: { flex: 1, paddingVertical: 6 },
  spamLabel: { fontSize: 15, fontWeight: '500' },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    justifyContent: 'flex-end',
    alignItems: 'center'
  },
  sheet: {
    width: '100%',
    maxWidth: 560,
    maxHeight: '82%',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: 1,
    borderBottomWidth: 0,
    paddingTop: 12
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 18,
    paddingRight: 8
  },
  headerTextWrap: {
    flex: 1,
    minWidth: 0
  },
  title: {
    fontSize: 17,
    fontWeight: '700'
  },
  subtitle: {
    fontSize: 12.5,
    marginTop: 2
  },
  closeBtn: {
    width: 44,
    height: 44,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  searchWrap: {
    marginHorizontal: 14,
    marginTop: 10,
    marginBottom: 6,
    height: 46,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8
  },
  searchInput: {
    flex: 1,
    fontSize: 14.5,
    paddingVertical: 0
  },
  list: {
    flexGrow: 0
  },
  accountHdr: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingLeft: 18,
    paddingRight: 8,
    minHeight: 46,
    marginTop: 6
  },
  accountHdrTextWrap: {
    flex: 1,
    minWidth: 0
  },
  accountHdrText: {
    fontSize: 12.5,
    fontWeight: '700'
  },
  accountHdrSub: {
    fontSize: 11.5,
    marginTop: 1
  },
  newFolderBtn: {
    minHeight: 44,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6
  },
  newFolderText: {
    fontSize: 13,
    fontWeight: '700'
  },
  row: {
    minHeight: 48,
    marginHorizontal: 8,
    paddingRight: 14,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12
  },
  rowLabel: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600'
  },
  currentWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4
  },
  currentText: {
    fontSize: 12,
    fontWeight: '600'
  },
  empty: {
    fontSize: 13.5,
    textAlign: 'center',
    paddingHorizontal: 24,
    paddingVertical: 28
  }
})
