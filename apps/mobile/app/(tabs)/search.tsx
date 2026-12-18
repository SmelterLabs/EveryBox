import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { FlashList } from '@shopify/flash-list'
import * as Haptics from 'expo-haptics'
import { Calendar, Check, ChevronDown, Folder, Monitor, Paperclip, Search as SearchIcon, Trash2, User, Users, X } from 'lucide-react-native'
import { getThemeTokens, parseSearchQuery } from '@everybox/shared'
import { useMobileStore } from '../../src/store/useMobileStore'
import type { MobileFolderRole, MobileThreadItem } from '../../src/data/demoData'
import {
  loadThreadMessages,
  loadThreadsByIds,
  searchThreadIdsFts
} from '../../src/db/mobileDatabase'
import { AccountBadge } from '../../src/components/AccountBadge'
import { IntentSlotBar } from '../../src/components/IntentSlotBar'
import { SheetModal } from '../../src/components/calendar/SheetModal'
import {
  DATE_RANGE_OPTIONS,
  EMPTY_SEARCH_FILTERS,
  activeFilterCount,
  bridgeSearchFilters,
  matchesSearchFilters,
  type SearchFilters
} from '../../src/data/composeLogic'
import { searchDesktopMail } from '../../src/sync/syncCoordinator'

const EXAMPLE_QUERIES = ['pdf from maya', 'is:unread', 'from:devon', 'code']

const FOLDER_LABELS: Record<MobileFolderRole, string> = {
  inbox: 'Inbox',
  sent: 'Sent',
  drafts: 'Drafts',
  archive: 'Archive',
  trash: 'Trash',
  junk: 'Junk',
  custom: 'Folder'
}

function normalizeSearchFolder(raw: string): MobileFolderRole | 'starred' | 'all' | null {
  const s = raw.trim().toLowerCase()
  if (s === 'inbox') return 'inbox'
  if (s === 'sent') return 'sent'
  if (s === 'draft' || s === 'drafts') return 'drafts'
  if (s === 'archive' || s === 'archived') return 'archive'
  if (s === 'trash' || s === 'deleted' || s === 'bin') return 'trash'
  if (s === 'junk' || s === 'spam') return 'junk'
  if (s === 'starred' || s === 'star') return 'starred'
  if (s === 'all' || s === 'anywhere') return 'all'
  return null
}

export default function SearchScreen() {
  const router = useRouter()
  const insets = useSafeAreaInsets()

  const themeId = useMobileStore((s) => s.themeId)
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const accounts = useMobileStore((s) => s.accounts)
  const focusAccountId = useMobileStore((s) => s.focusAccountId)
  const threads = useMobileStore((s) => s.threads)
  const smartIntentBarEnabled = useMobileStore((s) => s.smartIntentBarEnabled)
  const bulkThreadAction = useMobileStore((s) => s.bulkThreadAction)

  const [query, setQuery] = useState('')
  const [includeTrash, setIncludeTrash] = useState(false)
  const [filters, setFilters] = useState<SearchFilters>(EMPTY_SEARCH_FILTERS)
  const [openPicker, setOpenPicker] = useState<'folder' | 'date' | 'from' | 'account' | null>(null)
  const [fromDraft, setFromDraft] = useState('')
  const folders = useMobileStore((s) => s.folders)
  // What the desktop found in the mail it holds, beyond what has synced to this device
  const [desktop, setDesktop] = useState<{
    ids: Set<string>
    state: 'idle' | 'searching' | 'done' | 'unreachable'
    truncated: boolean
  }>({ ids: new Set(), state: 'idle', truncated: false })
  const hasDesktopAccounts = useMemo(
    () => !isDemoMode && accounts.some((a) => a.provider === 'companion'),
    [accounts, isDemoMode]
  )
  const filterCount = activeFilterCount(filters)

  const theme = getThemeTokens(themeId)
  const filterAccount = accounts.find((a) => a.id === filters.accountId)

  // Folders the person made, offered next to the standard ones; one account's when one is chosen
  const customFolderNames = useMemo(() => {
    const names = new Set<string>()
    for (const f of folders) {
      if (f.role !== 'custom') continue
      if (filters.accountId !== 'all' && f.accountId !== filters.accountId) continue
      names.add(f.name)
    }
    return [...names].sort((a, b) => a.localeCompare(b))
  }, [folders, filters.accountId])

  useEffect(() => {
    const text = query.trim()
    if (!hasDesktopAccounts || (!text && filterCount === 0)) {
      setDesktop({ ids: new Set(), state: 'idle', truncated: false })
      return
    }
    let live = true
    setDesktop((prev) => ({ ...prev, state: 'searching' }))
    // Waits for a pause in typing before asking the computer
    const timer = setTimeout(() => {
      void searchDesktopMail(text, bridgeSearchFilters(filters, Date.now()), {
        accountId: filters.accountId,
        includeTrashAndJunk: includeTrash
      })
        .then((res) => {
          if (!live) return
          setDesktop({
            ids: new Set(res.threadIds),
            state: res.searched > 0 && res.failed === res.searched ? 'unreachable' : 'done',
            truncated: res.truncated
          })
        })
        .catch(() => {
          if (live) setDesktop({ ids: new Set(), state: 'unreachable', truncated: false })
        })
    }, 450)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [query, filters, filterCount, includeTrash, hasDesktopAccounts])

  const parsed = useMemo(() => parseSearchQuery(query), [query])

  const ftsHits = useMemo(() => {
    if (isDemoMode || !parsed.textQuery) return null
    return searchThreadIdsFts(parsed.textQuery)
  }, [isDemoMode, parsed.textQuery])

  // Hydrate older threads matched by FTS that aren't in the in-memory Zustand slice
  const candidateThreads = useMemo(() => {
    if (isDemoMode || ((!ftsHits || ftsHits.size === 0) && desktop.ids.size === 0)) return threads
    const inMemoryIds = new Set(threads.map((t) => t.id))
    const missingIds: string[] = []
    for (const id of [...(ftsHits ?? []), ...desktop.ids]) {
      if (!inMemoryIds.has(id)) missingIds.push(id)
    }
    if (missingIds.length === 0) return threads
    try {
      const hydrated = loadThreadsByIds(missingIds)
      if (hydrated.length === 0) return threads
      return [...threads, ...hydrated].sort((a, b) => b.lastMessageAt - a.lastMessageAt)
    } catch {
      return threads
    }
  }, [threads, ftsHits, isDemoMode, desktop.ids])

  const results = useMemo(() => {
    const requestedFolder = parsed.folder ? normalizeSearchFolder(parsed.folder) : null
    const allowTrashByFolder =
      requestedFolder === 'trash' || requestedFolder === 'junk' || requestedFolder === 'all'
    const fromNeedle = parsed.from?.toLowerCase()
    const toNeedle = parsed.to?.toLowerCase()
    const attTypeNeedle = parsed.attachmentType?.toLowerCase()
    const textNeedle = parsed.textQuery?.toLowerCase()

    const msgCache = new Map<string, MobileThreadItem['messages']>()
    const getMessages = (t: MobileThreadItem): MobileThreadItem['messages'] => {
      if (t.messages.length > 0 || isDemoMode) return t.messages
      const cached = msgCache.get(t.id)
      if (cached) return cached
      try {
        const loaded = loadThreadMessages(t.id)
        msgCache.set(t.id, loaded)
        return loaded
      } catch {
        msgCache.set(t.id, [])
        return []
      }
    }

    const now = Date.now()
    return candidateThreads.filter((t) => {
      // The desktop applied the same words and chips to all the mail it holds
      if (desktop.ids.has(t.id)) return true
      if (
        !matchesSearchFilters(
          { ...t, senders: filters.from.trim() ? getMessages(t).map((m) => ({ name: m.fromName, email: m.fromEmail })) : [] },
          filters,
          now
        )
      ) {
        return false
      }
      if (
        !includeTrash &&
        !filters.folder &&
        !allowTrashByFolder &&
        (t.folderRole === 'trash' || t.folderRole === 'junk')
      ) {
        return false
      }
      if (requestedFolder && requestedFolder !== 'all') {
        if (requestedFolder === 'starred') {
          if (!t.isStarred) return false
        } else if (t.folderRole !== requestedFolder) {
          return false
        }
      }
      if (parsed.isUnread && t.isRead) return false
      if (parsed.hasAttachment && !t.hasAttachments) return false
      if (parsed.afterDate !== undefined && t.lastMessageAt < parsed.afterDate) return false
      if (parsed.beforeDate !== undefined && t.lastMessageAt >= parsed.beforeDate) return false

      if (textNeedle) {
        if (ftsHits !== null) {
          if (!ftsHits.has(t.id)) return false
        } else {
          const hay = `${t.latestFrom.name} ${t.latestFrom.email} ${t.subject} ${t.snippet} ${t.signInCode ?? ''}`.toLowerCase()
          if (!hay.includes(textNeedle)) return false
        }
      }

      if (fromNeedle) {
        const latestHay = `${t.latestFrom.name} ${t.latestFrom.email}`.toLowerCase()
        if (!latestHay.includes(fromNeedle)) {
          const msgs = getMessages(t)
          const anyFromMatch = msgs.some((m) =>
            `${m.fromName} ${m.fromEmail}`.toLowerCase().includes(fromNeedle)
          )
          if (!anyFromMatch) return false
        }
      }

      if (toNeedle) {
        const msgs = getMessages(t)
        const anyToMatch = msgs.some((m) => {
          if (m.toLabel.toLowerCase().includes(toNeedle)) return true
          if (
            m.toAddresses?.some((a) => `${a.name ?? ''} ${a.email}`.toLowerCase().includes(toNeedle))
          ) {
            return true
          }
          if (
            m.ccAddresses?.some((a) => `${a.name ?? ''} ${a.email}`.toLowerCase().includes(toNeedle))
          ) {
            return true
          }
          return false
        })
        if (!anyToMatch) return false
      }

      if (parsed.sentByMe) {
        if (t.folderRole !== 'sent' && !t.isReplied) {
          const msgs = getMessages(t)
          if (!msgs.some((m) => m.isSelf || m.folderRole === 'sent')) return false
        }
      }

      if (attTypeNeedle) {
        const msgs = getMessages(t)
        const anyAttMatch = msgs.some((m) => {
          const atts =
            m.attachments && m.attachments.length > 0
              ? m.attachments
              : m.attachment
                ? [m.attachment]
                : []
          return atts.some((att) => {
            const nameLower = att.filename.toLowerCase()
            const mimeLower =
              'mimeType' in att && typeof att.mimeType === 'string'
                ? att.mimeType.toLowerCase()
                : ''
            return (
              nameLower.includes(`.${attTypeNeedle}`) ||
              nameLower.includes(attTypeNeedle) ||
              mimeLower.includes(attTypeNeedle)
            )
          })
        })
        if (!anyAttMatch) return false
      }

      return true
    })
  }, [candidateThreads, parsed, ftsHits, includeTrash, filters, desktop.ids, isDemoMode])

  const renderResult = useCallback(
    ({ item: t }: { item: MobileThreadItem }) => {
      const isTrashOrJunk = t.folderRole === 'trash' || t.folderRole === 'junk'
      const isInbox = t.folderRole === 'inbox'
      const folderLabel =
        (t.folderRole === 'custom' && t.folderName) || FOLDER_LABELS[t.folderRole] || 'Inbox'
      const badgeBg = isTrashOrJunk
        ? theme.dangerSoft
        : isInbox
          ? theme.accentSoft
          : theme.bgMain
      const badgeColor = isTrashOrJunk
        ? theme.danger
        : isInbox
          ? theme.accentText
          : theme.textSecondary

      return (
        <Pressable
          onPress={() => router.push({ pathname: '/thread/[id]', params: { id: t.id, from: 'search' } })}
          style={[
            styles.resultRow,
            { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
          ]}
        >
          <View style={styles.resultTop}>
            <View style={styles.resultSender}>
              <AccountBadge icon={t.accountIcon} color={t.accountColor} size="xs" />
              <Text numberOfLines={1} style={[styles.senderText, { color: theme.textPrimary }]}>
                {t.latestFrom.name}
              </Text>
            </View>
            <View style={[styles.folderBadge, { backgroundColor: badgeBg }]}>
              <Text style={[styles.folderBadgeText, { color: badgeColor }]}>{folderLabel}</Text>
            </View>
          </View>
          <Text numberOfLines={1} style={[styles.subjectText, { color: theme.textPrimary }]}>
            {t.subject}
          </Text>
          <Text numberOfLines={1} style={[styles.snippetText, { color: theme.textMuted }]}>
            {t.snippet}
          </Text>
        </Pressable>
      )
    },
    [router, theme]
  )

  const renderOption = (label: string, selected: boolean, onPress: () => void) => (
    <Pressable
      key={label}
      onPress={() => {
        void Haptics.selectionAsync()
        onPress()
        setOpenPicker(null)
      }}
      accessibilityRole="radio"
      accessibilityState={{ selected }}
      style={({ pressed }) => [
        styles.optionRow,
        {
          backgroundColor: selected ? theme.accentSoft : pressed ? theme.bgMain : 'transparent',
          borderColor: selected ? theme.accent : theme.borderSubtle
        }
      ]}
    >
      <Text numberOfLines={1} style={[styles.optionText, { color: selected ? theme.accentText : theme.textPrimary }]}>
        {label}
      </Text>
      {selected && <Check size={16} color={theme.accentText} />}
    </Pressable>
  )

  return (
    <View style={[styles.container, { backgroundColor: theme.bgMain }]}>
      <View style={[styles.searchHeader, { paddingTop: insets.top + 8 }]}>
        <View
          style={[
            styles.searchBox,
            { backgroundColor: theme.bgElevated, borderColor: theme.borderStrong }
          ]}
        >
          <SearchIcon size={18} color={theme.textMuted} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder='Try "pdf from maya" or "is:unread"'
            placeholderTextColor={theme.textMuted}
            returnKeyType="search"
            style={[styles.searchInput, { color: theme.textPrimary }]}
          />
          {query.length > 0 && (
            <Pressable
              onPress={() => setQuery('')}
              accessibilityLabel="Clear search"
              style={styles.clearBtn}
            >
              <X size={16} color={theme.textMuted} />
            </Pressable>
          )}
        </View>

        {/* Filter chips: folder, date, attachments, sender, account, then Trash & Junk */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.toggleRow}
          keyboardShouldPersistTaps="handled"
        >
          {(
            [
              {
                key: 'folder',
                icon: Folder,
                active: Boolean(filters.folder),
                label: filters.folder ? FOLDER_LABELS[filters.folder as MobileFolderRole] || filters.folder.split('/').pop() || filters.folder : 'Folder',
                hint: 'Filter by folder'
              },
              {
                key: 'date',
                icon: Calendar,
                active: filters.dateRange !== 'any',
                label: filters.dateRange === 'any' ? 'Date' : DATE_RANGE_OPTIONS.find((o) => o.key === filters.dateRange)?.label || 'Date',
                hint: 'Filter by date'
              }
            ] as const
          ).map((chip) => (
            <Pressable
              key={chip.key}
              onPress={() => {
                void Haptics.selectionAsync()
                setOpenPicker(chip.key)
              }}
              accessibilityRole="button"
              accessibilityLabel={chip.active ? `${chip.hint}: ${chip.label}` : chip.hint}
              style={[
                styles.filterChip,
                {
                  backgroundColor: chip.active ? theme.accentSoft : theme.bgElevated,
                  borderColor: chip.active ? theme.accent : theme.borderSubtle
                }
              ]}
            >
              <chip.icon size={13} color={chip.active ? theme.accentText : theme.textMuted} />
              <Text numberOfLines={1} style={[styles.filterChipText, { color: chip.active ? theme.accentText : theme.textSecondary }]}>
                {chip.label}
              </Text>
              <ChevronDown size={13} color={chip.active ? theme.accentText : theme.textMuted} />
            </Pressable>
          ))}

          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setFilters((f) => ({ ...f, hasAttachment: !f.hasAttachment }))
            }}
            accessibilityRole="switch"
            accessibilityState={{ checked: filters.hasAttachment }}
            accessibilityLabel="Only mail with attachments"
            style={[
              styles.filterChip,
              {
                backgroundColor: filters.hasAttachment ? theme.accentSoft : theme.bgElevated,
                borderColor: filters.hasAttachment ? theme.accent : theme.borderSubtle
              }
            ]}
          >
            <Paperclip size={13} color={filters.hasAttachment ? theme.accentText : theme.textMuted} />
            <Text style={[styles.filterChipText, { color: filters.hasAttachment ? theme.accentText : theme.textSecondary }]}>
              Has attachment
            </Text>
          </Pressable>

          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setFromDraft(filters.from)
              setOpenPicker('from')
            }}
            accessibilityRole="button"
            accessibilityLabel={filters.from ? `Filter by sender: ${filters.from}` : 'Filter by sender'}
            style={[
              styles.filterChip,
              {
                backgroundColor: filters.from ? theme.accentSoft : theme.bgElevated,
                borderColor: filters.from ? theme.accent : theme.borderSubtle
              }
            ]}
          >
            <User size={13} color={filters.from ? theme.accentText : theme.textMuted} />
            <Text numberOfLines={1} style={[styles.filterChipText, { color: filters.from ? theme.accentText : theme.textSecondary }]}>
              {filters.from ? `From ${filters.from}` : 'From'}
            </Text>
            <ChevronDown size={13} color={filters.from ? theme.accentText : theme.textMuted} />
          </Pressable>

          {accounts.length > 1 && (
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync()
                setOpenPicker('account')
              }}
              accessibilityRole="button"
              accessibilityLabel={filterAccount ? `Filter by account: ${filterAccount.name}` : 'Filter by account'}
              style={[
                styles.filterChip,
                {
                  backgroundColor: filterAccount ? theme.accentSoft : theme.bgElevated,
                  borderColor: filterAccount ? theme.accent : theme.borderSubtle
                }
              ]}
            >
              <Users size={13} color={filterAccount ? theme.accentText : theme.textMuted} />
              <Text numberOfLines={1} style={[styles.filterChipText, { color: filterAccount ? theme.accentText : theme.textSecondary }]}>
                {filterAccount ? filterAccount.name : 'All accounts'}
              </Text>
              <ChevronDown size={13} color={filterAccount ? theme.accentText : theme.textMuted} />
            </Pressable>
          )}

          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setIncludeTrash((v) => !v)
            }}
            style={[
              styles.filterChip,
              {
                backgroundColor: includeTrash ? theme.dangerSoft : theme.bgElevated,
                borderColor: includeTrash ? theme.danger : theme.borderSubtle
              }
            ]}
          >
            <Trash2 size={13} color={includeTrash ? theme.danger : theme.textMuted} />
            <Text
              style={[
                styles.filterChipText,
                { color: includeTrash ? theme.danger : theme.textSecondary }
              ]}
            >
              {includeTrash ? 'Including Trash & Junk' : 'Include Trash & Junk'}
            </Text>
          </Pressable>

          {filterCount > 0 && (
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync()
                setFilters(EMPTY_SEARCH_FILTERS)
              }}
              accessibilityRole="button"
              accessibilityLabel="Clear all filters"
              style={[styles.filterChip, { backgroundColor: 'transparent', borderColor: 'transparent' }]}
            >
              <X size={13} color={theme.textSecondary} />
              <Text style={[styles.filterChipText, { color: theme.textSecondary }]}>Clear filters</Text>
            </Pressable>
          )}
        </ScrollView>

        {/* Parsed Natural-Language Pills */}
        {parsed.pills.length > 0 && (
          <View style={styles.parsedRow}>
            {parsed.pills.map((p) => (
              <View
                key={`${p.key}-${p.value}`}
                style={[styles.parsedPill, { backgroundColor: theme.accentSoft }]}
              >
                <Text style={[styles.parsedPillText, { color: theme.accentText }]}>
                  {p.label}
                </Text>
              </View>
            ))}
          </View>
        )}
      </View>

      <View style={{ flex: 1 }}>
        <FlashList
          data={results}
          keyExtractor={(t) => t.id}
          estimatedItemSize={94}
          contentContainerStyle={styles.resultsScroll}
          ListHeaderComponent={
            <View>
              {smartIntentBarEnabled && (
                <IntentSlotBar
                  themeId={themeId}
                  threads={threads}
                  onExecute={({ action, matchedThreads }) => {
                    const ids = matchedThreads.map((t) => t.id)
                    if (ids.length === 0) return
                    if (action.type === 'archive') {
                      bulkThreadAction(ids, 'archive')
                    } else if (action.type === 'markRead') {
                      bulkThreadAction(ids, 'read')
                    } else if (action.type === 'star') {
                      bulkThreadAction(ids, 'star')
                    }
                  }}
                />
              )}

              {query.trim().length === 0 && filterCount === 0 && (
                <View style={styles.quickQueries}>
                  <Text style={[styles.sectionLabel, { color: theme.textMuted }]}>Quick filters</Text>
                  <View style={styles.quickChips}>
                    {EXAMPLE_QUERIES.map((ex) => (
                      <Pressable
                        key={ex}
                        onPress={() => {
                          void Haptics.selectionAsync()
                          setQuery(ex)
                        }}
                        style={[
                          styles.quickChip,
                          { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
                        ]}
                      >
                        <Text style={[styles.quickChipText, { color: theme.textPrimary }]}>{ex}</Text>
                      </Pressable>
                    ))}
                  </View>
                </View>
              )}

              <Text style={[styles.sectionLabel, { color: theme.textMuted }]}>
                {results.length} result{results.length === 1 ? '' : 's'}
              </Text>
              {hasDesktopAccounts && desktop.state !== 'idle' && (
                <View style={styles.desktopNote}>
                  <Monitor size={13} color={theme.textMuted} />
                  <Text style={[styles.desktopNoteText, { color: theme.textMuted }]}>
                    {desktop.state === 'searching'
                      ? 'Also searching the mail on your computer…'
                      : desktop.state === 'unreachable'
                        ? 'Your computer could not be reached, so this shows only mail already on this device.'
                        : desktop.truncated
                          ? 'Includes mail on your computer. There are more matches: add a word or a filter to narrow it.'
                          : 'Includes mail on your computer.'}
                  </Text>
                </View>
              )}
              {results.length === 0 && (query.trim().length > 0 || filterCount > 0) && desktop.state !== 'searching' && (
                <View style={styles.emptyBox}>
                  <Text style={[styles.emptyTitle, { color: theme.textPrimary }]}>Nothing matches</Text>
                  <Text style={[styles.emptyText, { color: theme.textSecondary }]}>
                    {filterCount > 0 ? 'Try removing a filter, or use fewer words.' : 'Try fewer or different words.'}
                  </Text>
                </View>
              )}
            </View>
          }
          renderItem={renderResult}
        />
      </View>

      <SheetModal
        visible={openPicker === 'folder'}
        title="Folder"
        theme={theme}
        onClose={() => setOpenPicker(null)}
      >
        {[
          { value: '', label: 'Any folder' },
          { value: 'inbox', label: 'Inbox' },
          { value: 'sent', label: 'Sent' },
          { value: 'archive', label: 'Archive' },
          { value: 'drafts', label: 'Drafts' },
          ...customFolderNames.map((name) => ({ value: name, label: name }))
        ].map((opt) => renderOption(opt.label, filters.folder === opt.value, () => setFilters((f) => ({ ...f, folder: opt.value }))))}
      </SheetModal>

      <SheetModal visible={openPicker === 'date'} title="Date" theme={theme} onClose={() => setOpenPicker(null)}>
        {DATE_RANGE_OPTIONS.map((opt) =>
          renderOption(opt.label, filters.dateRange === opt.key, () => setFilters((f) => ({ ...f, dateRange: opt.key })))
        )}
      </SheetModal>

      <SheetModal visible={openPicker === 'account'} title="Account" theme={theme} onClose={() => setOpenPicker(null)}>
        {renderOption('All accounts', filters.accountId === 'all', () => setFilters((f) => ({ ...f, accountId: 'all', folder: '' })))}
        {accounts.map((a) =>
          renderOption(`${a.name} · ${a.email}`, filters.accountId === a.id, () =>
            // A folder picked for another account may not exist in this one
            setFilters((f) => ({ ...f, accountId: a.id, folder: FOLDER_LABELS[f.folder as MobileFolderRole] ? f.folder : '' }))
          )
        )}
      </SheetModal>

      <SheetModal visible={openPicker === 'from'} title="From" theme={theme} onClose={() => setOpenPicker(null)}>
        <Text style={[styles.emptyText, { color: theme.textSecondary, textAlign: 'left' }]}>
          Show only mail from a person or address. Part of a name or address is enough.
        </Text>
        <TextInput
          value={fromDraft}
          onChangeText={setFromDraft}
          onSubmitEditing={() => {
            setFilters((f) => ({ ...f, from: fromDraft.trim() }))
            setOpenPicker(null)
          }}
          placeholder="Name or email address"
          placeholderTextColor={theme.textMuted}
          accessibilityLabel="Sender name or address"
          autoCapitalize="none"
          autoCorrect={false}
          autoFocus
          returnKeyType="done"
          style={[styles.fromInput, { color: theme.textPrimary, borderColor: theme.borderStrong, backgroundColor: theme.bgMain }]}
        />
        <Pressable
          onPress={() => {
            setFilters((f) => ({ ...f, from: fromDraft.trim() }))
            setOpenPicker(null)
          }}
          accessibilityRole="button"
          style={[styles.applyBtn, { backgroundColor: theme.accentBtn }]}
        >
          <Text style={[styles.applyBtnText, { color: theme.onPrimary }]}>
            {fromDraft.trim() ? 'Show mail from this sender' : 'Show mail from anyone'}
          </Text>
        </Pressable>
      </SheetModal>
    </View>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  searchHeader: { paddingHorizontal: 14, paddingBottom: 8 },
  searchBox: {
    height: 48,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10
  },
  searchInput: { flex: 1, fontSize: 15 },
  clearBtn: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  toggleRow: { paddingTop: 10, gap: 8 },
  filterChip: {
    height: 36,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6
  },
  filterChipText: { fontSize: 12.5, fontWeight: '600' },
  parsedRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10 },
  parsedPill: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6 },
  parsedPillText: { fontSize: 12, fontWeight: '700' },
  resultsScroll: { padding: 14, paddingBottom: 100 },
  quickQueries: { marginBottom: 12 },
  desktopNote: { flexDirection: 'row', alignItems: 'flex-start', gap: 6, marginBottom: 10 },
  desktopNoteText: { fontSize: 12, lineHeight: 16, flex: 1 },
  emptyBox: { alignItems: 'center', paddingVertical: 28, gap: 4 },
  emptyTitle: { fontSize: 15, fontWeight: '700' },
  emptyText: { fontSize: 13, lineHeight: 18, textAlign: 'center' },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    minHeight: 48,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: 1
  },
  optionText: { fontSize: 14.5, fontWeight: '600', flex: 1 },
  fromInput: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, minHeight: 46, fontSize: 15 },
  applyBtn: { minHeight: 48, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  applyBtnText: { fontSize: 15, fontWeight: '700' },
  sectionLabel: { fontSize: 12.5, fontWeight: '700', marginBottom: 8 },
  quickChips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  quickChip: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: 1
  },
  quickChipText: { fontSize: 13, fontWeight: '600' },
  resultRow: { padding: 13, borderRadius: 12, borderWidth: 1, marginBottom: 8 },
  resultTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8
  },
  resultSender: { flexDirection: 'row', alignItems: 'center', gap: 7, flex: 1 },
  senderText: { fontSize: 14, fontWeight: '700' },
  folderBadge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 },
  folderBadgeText: { fontSize: 11.5, fontWeight: '700' },
  subjectText: { fontSize: 14, fontWeight: '600', marginTop: 5 },
  snippetText: { fontSize: 12.5, marginTop: 2 }
})
