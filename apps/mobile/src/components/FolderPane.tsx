import React, { useMemo, useState } from 'react'
import { Alert, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useRouter } from 'expo-router'
import * as Haptics from 'expo-haptics'
import {
  Archive,
  FileEdit,
  Folder as FolderIcon,
  FolderPlus,
  Inbox,
  Layers,
  Mail,
  Pencil,
  Plus,
  Send,
  Settings,
  ShieldAlert,
  Star,
  Trash2,
  type LucideIcon
} from 'lucide-react-native'
import { getThemeTokens } from '@everybox/shared'
import { useMobileStore } from '../store/useMobileStore'
import { useAccountScope } from '../store/useWorkflowStore'
import type { MobileFolder, MobileFolderView } from '../data/demoData'
import {
  accountHasCustomFolders,
  customFoldersInTreeOrder,
  folderDepth,
  folderLeafName
} from '../data/folderLogic'
import { AccountBadge } from './AccountBadge'
import { FolderNameDialog } from './FolderNameDialog'

export interface BuiltInView {
  id: MobileFolderView
  label: string
  icon: LucideIcon
}

export const BUILT_IN_VIEWS: BuiltInView[] = [
  { id: 'inbox', label: 'Inbox', icon: Inbox },
  { id: 'starred', label: 'Starred', icon: Star },
  { id: 'sent', label: 'Sent', icon: Send },
  { id: 'drafts', label: 'Drafts', icon: FileEdit },
  { id: 'archive', label: 'Archive', icon: Archive },
  { id: 'trash', label: 'Trash', icon: Trash2 },
  { id: 'junk', label: 'Junk', icon: ShieldAlert },
  { id: 'all', label: 'All Mail', icon: Mail }
]

type NameDialog =
  | { kind: 'create'; accountId: string; accountName: string; parent: MobileFolder | null }
  | { kind: 'rename'; folder: MobileFolder }

/**
 * The left folder pane: accounts, the built-in mail views and each account's own folders.
 * The same component is the persistent pane on a wide screen and the content of the slide-out
 * drawer on a narrow one; `onNavigate` lets the drawer close once a destination is chosen.
 */
export const FolderPane: React.FC<{
  topInset: number
  bottomInset?: number
  onNavigate?: () => void
  /** Reserved place under Accounts for saved account groups; nothing is drawn while it is empty. */
  workspacesSlot?: React.ReactNode
}> = ({ topInset, bottomInset = 0, onNavigate, workspacesSlot }) => {
  const router = useRouter()
  const themeId = useMobileStore((s) => s.themeId)
  const accounts = useMobileStore((s) => s.accounts)
  const folders = useMobileStore((s) => s.folders)
  const activeFolder = useMobileStore((s) => s.activeFolder)
  const openFolder = useMobileStore((s) => s.openFolder)
  const focusAccountId = useMobileStore((s) => s.focusAccountId)
  const folderCounts = useMobileStore((s) => s.folderCounts)
  const unreadCountsByAccount = useMobileStore((s) => s.unreadCountsByAccount)
  const setActiveFolder = useMobileStore((s) => s.setActiveFolder)
  const openCustomFolder = useMobileStore((s) => s.openCustomFolder)
  const setFocusAccount = useMobileStore((s) => s.setFocusAccount)
  const createFolder = useMobileStore((s) => s.createFolder)
  const renameFolder = useMobileStore((s) => s.renameFolder)
  const deleteFolder = useMobileStore((s) => s.deleteFolder)

  const theme = getThemeTokens(themeId)
  const [nameDialog, setNameDialog] = useState<NameDialog | null>(null)
  const [actionsFor, setActionsFor] = useState<MobileFolder | null>(null)

  // A saved workspace narrows the pane to its own accounts
  const accountScope = useAccountScope()
  const enabledAccounts = useMemo(
    () => accounts.filter((a) => a.isEnabled && (!accountScope || accountScope.includes(a.id))),
    [accounts, accountScope]
  )
  const totalUnread = useMemo(
    () => enabledAccounts.reduce((sum, a) => sum + (unreadCountsByAccount[a.id] ?? 0), 0),
    [enabledAccounts, unreadCountsByAccount]
  )

  // Folders are listed for the account in focus, or for every account when none is
  const folderAccounts = useMemo(
    () =>
      enabledAccounts.filter(
        (a) => accountHasCustomFolders(a) && (focusAccountId === 'all' || a.id === focusAccountId)
      ),
    [enabledAccounts, focusAccountId]
  )
  const anyFolderAccount = enabledAccounts.some((a) => accountHasCustomFolders(a))

  const go = (fn: () => void): void => {
    void Haptics.selectionAsync()
    fn()
    onNavigate?.()
  }

  const confirmDelete = (folder: MobileFolder): void => {
    const leaf = folderLeafName(folder)
    Alert.alert(
      `Delete "${leaf}"?`,
      'The folder is deleted on your mail server too. The mail in it is kept: it moves to Archive, or stays in All Mail without the label on Gmail.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete folder',
          style: 'destructive',
          onPress: () => {
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning)
            void deleteFolder(folder)
          }
        }
      ]
    )
  }

  const sectionLabel = (text: string): React.ReactNode => (
    <Text style={[styles.sectionLabel, { color: theme.textMuted }]}>{text}</Text>
  )

  return (
    <View style={[styles.pane, { backgroundColor: theme.bgMain }]}>
      <View style={[styles.header, { paddingTop: topInset + 6 }]}>
        <Text style={[styles.brand, { color: theme.textPrimary }]}>EveryBox</Text>
        <Pressable
          onPress={() => go(() => router.push('/settings'))}
          accessibilityRole="button"
          accessibilityLabel="Accounts and Settings"
          style={styles.headerBtn}
        >
          <Settings size={20} color={theme.textSecondary} strokeWidth={2} />
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={{ paddingBottom: bottomInset + 24 }} showsVerticalScrollIndicator={false}>
        {sectionLabel('Accounts')}
        <Pressable
          onPress={() => go(() => setFocusAccount('all'))}
          accessibilityRole="button"
          accessibilityState={{ selected: focusAccountId === 'all' }}
          style={[styles.row, focusAccountId === 'all' && { backgroundColor: theme.bgSelected }]}
        >
          <View style={[styles.allBadge, { backgroundColor: theme.accentSoft }]}>
            <Layers size={13} color={theme.accentText} strokeWidth={2.3} />
          </View>
          <Text numberOfLines={1} style={[styles.rowLabel, { color: theme.textPrimary }]}>
            All accounts
          </Text>
          {totalUnread > 0 && <Text style={[styles.rowCount, { color: theme.textMuted }]}>{totalUnread}</Text>}
        </Pressable>
        {enabledAccounts.map((acc) => {
          const active = focusAccountId === acc.id
          const unread = unreadCountsByAccount[acc.id] ?? 0
          return (
            <Pressable
              key={acc.id}
              onPress={() => go(() => setFocusAccount(active ? 'all' : acc.id))}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              accessibilityLabel={`${acc.name}, ${unread} unread${active ? ', showing only this account' : ''}`}
              style={[styles.row, active && { backgroundColor: theme.bgSelected }]}
            >
              <AccountBadge icon={acc.icon} color={acc.color} size="xs" />
              <View style={styles.rowTextWrap}>
                <Text numberOfLines={1} style={[styles.rowTitle, { color: theme.textPrimary }]}>
                  {acc.name}
                </Text>
                <Text numberOfLines={1} style={[styles.rowSub, { color: theme.textMuted }]}>
                  {acc.email}
                </Text>
              </View>
              {unread > 0 && <Text style={[styles.rowCount, { color: theme.textMuted }]}>{unread}</Text>}
            </Pressable>
          )
        })}
        <Pressable
          onPress={() => go(() => router.push('/add-account'))}
          accessibilityRole="button"
          style={styles.row}
        >
          <View style={styles.iconSlot}>
            <Plus size={17} color={theme.textSecondary} strokeWidth={2.2} />
          </View>
          <Text style={[styles.rowLabel, { color: theme.textSecondary }]}>Add account</Text>
        </Pressable>

        {workspacesSlot}

        {sectionLabel('Mail')}
        {BUILT_IN_VIEWS.map((view) => {
          const Icon = view.icon
          const active = !openFolder && activeFolder === view.id
          const count = folderCounts[view.id] ?? 0
          return (
            <Pressable
              key={view.id}
              onPress={() => go(() => setActiveFolder(view.id))}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              style={[styles.row, active && { backgroundColor: theme.accentSoft }]}
            >
              <View style={styles.iconSlot}>
                <Icon
                  size={18}
                  color={active ? theme.accentText : theme.textSecondary}
                  strokeWidth={active ? 2.3 : 2}
                />
              </View>
              <Text style={[styles.rowLabel, { color: active ? theme.accentText : theme.textPrimary }]}>
                {view.label}
              </Text>
              {count > 0 && (
                <Text style={[styles.rowCount, { color: active ? theme.accentText : theme.textMuted }]}>
                  {count}
                </Text>
              )}
            </Pressable>
          )
        })}

        {sectionLabel('Folders')}
        {!anyFolderAccount && (
          <Text style={[styles.note, { color: theme.textMuted }]}>
            Your own folders appear here for accounts synced through EveryBox on your computer. Pair this device
            with it in Settings.
          </Text>
        )}
        {anyFolderAccount && folderAccounts.length === 0 && (
          <Text style={[styles.note, { color: theme.textMuted }]}>
            This account is signed in on this device directly, so only the folders above are available.
          </Text>
        )}
        {folderAccounts.map((acc) => {
          const tree = customFoldersInTreeOrder(folders, acc.id)
          return (
            <View key={acc.id}>
              <View style={styles.accountHdr}>
                <AccountBadge icon={acc.icon} color={acc.color} size="xs" />
                <Text numberOfLines={1} style={[styles.accountHdrText, { color: theme.textSecondary }]}>
                  {acc.name}
                </Text>
                <Pressable
                  onPress={() => {
                    void Haptics.selectionAsync()
                    setNameDialog({ kind: 'create', accountId: acc.id, accountName: acc.name, parent: null })
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`New folder in ${acc.name}`}
                  hitSlop={6}
                  style={styles.accountHdrBtn}
                >
                  <FolderPlus size={17} color={theme.textSecondary} strokeWidth={2} />
                </Pressable>
              </View>
              {tree.length === 0 && (
                <Text style={[styles.note, { color: theme.textMuted }]}>No folders yet.</Text>
              )}
              {tree.map((folder) => {
                const active = openFolder?.id === folder.id
                return (
                  <Pressable
                    key={folder.id}
                    onPress={() => go(() => openCustomFolder(folder))}
                    onLongPress={() => {
                      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
                      setActionsFor(folder)
                    }}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    accessibilityHint="Touch and hold to rename or delete"
                    style={[
                      styles.row,
                      { paddingLeft: 14 + Math.min(folderDepth(folder), 4) * 16 },
                      active && { backgroundColor: theme.accentSoft }
                    ]}
                  >
                    <View style={styles.iconSlot}>
                      <FolderIcon
                        size={17}
                        color={folder.color || (active ? theme.accentText : theme.textSecondary)}
                        strokeWidth={active ? 2.3 : 2}
                      />
                    </View>
                    <Text
                      numberOfLines={1}
                      style={[styles.rowLabel, { color: active ? theme.accentText : theme.textPrimary }]}
                    >
                      {folderLeafName(folder)}
                    </Text>
                    {folder.unreadCount > 0 && (
                      <Text style={[styles.rowCount, { color: active ? theme.accentText : theme.textMuted }]}>
                        {folder.unreadCount}
                      </Text>
                    )}
                  </Pressable>
                )
              })}
            </View>
          )
        })}
      </ScrollView>

      {/* Touch-and-hold menu for one folder */}
      <Modal
        visible={actionsFor !== null}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => setActionsFor(null)}
      >
        <Pressable style={styles.menuBackdrop} onPress={() => setActionsFor(null)}>
          {actionsFor && (
            <Pressable
              onPress={(e) => e.stopPropagation()}
              style={[styles.menu, { backgroundColor: theme.bgElevated, borderColor: theme.borderStrong }]}
            >
              <Text numberOfLines={1} style={[styles.menuTitle, { color: theme.textMuted }]}>
                {folderLeafName(actionsFor)}
              </Text>
              <Pressable
                style={styles.menuRow}
                accessibilityRole="button"
                onPress={() => {
                  const folder = actionsFor
                  setActionsFor(null)
                  setNameDialog({ kind: 'rename', folder })
                }}
              >
                <Pencil size={17} color={theme.textSecondary} strokeWidth={2} />
                <Text style={[styles.menuLabel, { color: theme.textPrimary }]}>Rename</Text>
              </Pressable>
              <Pressable
                style={styles.menuRow}
                accessibilityRole="button"
                onPress={() => {
                  const folder = actionsFor
                  setActionsFor(null)
                  const acc = accounts.find((a) => a.id === folder.accountId)
                  setNameDialog({
                    kind: 'create',
                    accountId: folder.accountId,
                    accountName: acc?.name || '',
                    parent: folder
                  })
                }}
              >
                <FolderPlus size={17} color={theme.textSecondary} strokeWidth={2} />
                <Text style={[styles.menuLabel, { color: theme.textPrimary }]}>New folder inside</Text>
              </Pressable>
              <Pressable
                style={styles.menuRow}
                accessibilityRole="button"
                onPress={() => {
                  const folder = actionsFor
                  setActionsFor(null)
                  confirmDelete(folder)
                }}
              >
                <Trash2 size={17} color={theme.danger} strokeWidth={2} />
                <Text style={[styles.menuLabel, { color: theme.danger }]}>Delete folder</Text>
              </Pressable>
            </Pressable>
          )}
        </Pressable>
      </Modal>

      <FolderNameDialog
        visible={nameDialog !== null}
        themeId={themeId}
        title={nameDialog?.kind === 'rename' ? 'Rename folder' : 'New folder'}
        detail={
          nameDialog?.kind === 'rename'
            ? undefined
            : nameDialog?.parent
              ? `Inside ${folderLeafName(nameDialog.parent)} · ${nameDialog.accountName}`
              : nameDialog
                ? `In ${nameDialog.accountName}`
                : undefined
        }
        initialValue={nameDialog?.kind === 'rename' ? folderLeafName(nameDialog.folder) : ''}
        confirmLabel={nameDialog?.kind === 'rename' ? 'Rename' : 'Create'}
        onCancel={() => setNameDialog(null)}
        onSubmit={(name) => {
          const dialog = nameDialog
          setNameDialog(null)
          if (!dialog) return
          if (dialog.kind === 'rename') void renameFolder(dialog.folder, name)
          else void createFolder(dialog.accountId, name, dialog.parent)
        }}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  pane: {
    flex: 1
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingLeft: 18,
    paddingRight: 6,
    paddingBottom: 4
  },
  brand: {
    fontSize: 19,
    fontWeight: '700',
    letterSpacing: -0.3
  },
  headerBtn: {
    width: 48,
    height: 48,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  sectionLabel: {
    fontSize: 11.5,
    fontWeight: '700',
    letterSpacing: 0.6,
    textTransform: 'uppercase',
    paddingHorizontal: 18,
    paddingTop: 16,
    paddingBottom: 6
  },
  row: {
    minHeight: 48,
    marginHorizontal: 8,
    paddingHorizontal: 14,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12
  },
  rowTextWrap: {
    flex: 1,
    minWidth: 0,
    paddingVertical: 7
  },
  // The name above an account's address: no flex, or the two lines are pushed apart
  rowTitle: {
    fontSize: 14.5,
    fontWeight: '600'
  },
  rowLabel: {
    flex: 1,
    fontSize: 14.5,
    fontWeight: '600'
  },
  rowSub: {
    fontSize: 12,
    marginTop: 1
  },
  rowCount: {
    fontSize: 12.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums']
  },
  iconSlot: {
    width: 20,
    alignItems: 'center'
  },
  allBadge: {
    width: 20,
    height: 20,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center'
  },
  note: {
    fontSize: 12.5,
    lineHeight: 18,
    paddingHorizontal: 22,
    paddingVertical: 6
  },
  accountHdr: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingLeft: 22,
    paddingRight: 10,
    minHeight: 40
  },
  accountHdrText: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: '700'
  },
  accountHdrBtn: {
    width: 44,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center'
  },
  menuBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24
  },
  menu: {
    width: '100%',
    maxWidth: 320,
    borderRadius: 16,
    borderWidth: 1,
    paddingVertical: 8
  },
  menuTitle: {
    fontSize: 12.5,
    fontWeight: '700',
    paddingHorizontal: 18,
    paddingVertical: 8
  },
  menuRow: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingHorizontal: 18
  },
  menuLabel: {
    fontSize: 15,
    fontWeight: '600'
  }
})
