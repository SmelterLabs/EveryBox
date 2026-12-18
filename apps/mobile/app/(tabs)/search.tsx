import React, { useCallback, useMemo, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { FlashList } from '@shopify/flash-list'
import * as Haptics from 'expo-haptics'
import { Search as SearchIcon, Trash2, X } from 'lucide-react-native'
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
  const [searchAllAccounts, setSearchAllAccounts] = useState(true)
  const [includeTrash, setIncludeTrash] = useState(false)

  const theme = getThemeTokens(themeId)
  const activeAccount = accounts.find((a) => a.id === focusAccountId)

  const parsed = useMemo(() => parseSearchQuery(query), [query])

  const ftsHits = useMemo(() => {
    if (isDemoMode || !parsed.textQuery) return null
    return searchThreadIdsFts(parsed.textQuery)
  }, [isDemoMode, parsed.textQuery])

  // Hydrate older threads matched by FTS that aren't in the in-memory Zustand slice
  const candidateThreads = useMemo(() => {
    if (isDemoMode || !ftsHits || ftsHits.size === 0) return threads
    const inMemoryIds = new Set(threads.map((t) => t.id))
    const missingIds: string[] = []
    for (const id of ftsHits) {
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
  }, [threads, ftsHits, isDemoMode])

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

    return candidateThreads.filter((t) => {
      if (
        !includeTrash &&
        !allowTrashByFolder &&
        (t.folderRole === 'trash' || t.folderRole === 'junk')
      ) {
        return false
      }
      if (!searchAllAccounts && focusAccountId !== 'all' && t.accountId !== focusAccountId) {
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
  }, [candidateThreads, parsed, ftsHits, includeTrash, searchAllAccounts, focusAccountId, isDemoMode])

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

        {/* Scope & Trash Toggles */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.toggleRow}
        >
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setSearchAllAccounts((v) => !v)
            }}
            style={[
              styles.filterChip,
              {
                backgroundColor: searchAllAccounts ? theme.accentSoft : theme.bgElevated,
                borderColor: searchAllAccounts ? theme.accent : theme.borderSubtle
              }
            ]}
          >
            <Text
              style={[
                styles.filterChipText,
                { color: searchAllAccounts ? theme.accentText : theme.textSecondary }
              ]}
            >
              {searchAllAccounts
                ? 'Search all accounts'
                : `Scoped: ${activeAccount?.name || 'All'}`}
            </Text>
          </Pressable>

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

              {query.trim().length === 0 && (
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
            </View>
          }
          renderItem={renderResult}
        />
      </View>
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
