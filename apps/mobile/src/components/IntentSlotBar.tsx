import React, { useMemo, useState } from 'react'
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View
} from 'react-native'
import * as Haptics from 'expo-haptics'
import { ChevronDown, ChevronUp, Search, Sparkles, X } from 'lucide-react-native'
import {
  buildIntentSlotCatalog,
  formatIntentOutcomeLabel,
  getThemeTokens,
  matchIntentThreads,
  type IntentActionOption,
  type IntentFilterOption,
  type IntentPillColor,
  type IntentSlotKind,
  type IntentTargetOption,
  type ThemeId
} from '@everybox/shared'
import type { MobileThreadItem } from '../data/demoData'

interface MobileIntentSlotBarProps {
  themeId: ThemeId
  threads: MobileThreadItem[]
  onExecute: (opts: {
    action: IntentActionOption
    matchedThreads: MobileThreadItem[]
  }) => void
}

const DARK_PILL_COLORS: Record<
  IntentPillColor,
  { bg: string; border: string; text: string }
> = {
  blue: { bg: 'rgba(59, 130, 246, 0.16)', border: 'rgba(96, 165, 250, 0.48)', text: '#60A5FA' },
  green: { bg: 'rgba(45, 212, 191, 0.15)', border: 'rgba(45, 212, 191, 0.48)', text: '#2DD4BF' },
  purple: { bg: 'rgba(168, 85, 247, 0.16)', border: 'rgba(192, 132, 252, 0.48)', text: '#C084FC' },
  amber: { bg: 'rgba(245, 158, 11, 0.15)', border: 'rgba(251, 191, 36, 0.48)', text: '#F59E0B' }
}

const LIGHT_PILL_COLORS: Record<
  IntentPillColor,
  { bg: string; border: string; text: string }
> = {
  blue: { bg: 'rgba(37, 99, 235, 0.11)', border: 'rgba(37, 99, 235, 0.36)', text: '#1D4ED8' },
  green: { bg: 'rgba(15, 118, 110, 0.11)', border: 'rgba(15, 118, 110, 0.36)', text: '#0F766E' },
  purple: { bg: 'rgba(126, 34, 206, 0.10)', border: 'rgba(126, 34, 206, 0.34)', text: '#6B21A8' },
  amber: { bg: 'rgba(180, 83, 9, 0.11)', border: 'rgba(180, 83, 9, 0.36)', text: '#92400E' }
}

function formatPreviewDate(ms: number): string {
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  const now = new Date()
  if (d.getFullYear() === now.getFullYear()) {
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  }
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

export const IntentSlotBar: React.FC<MobileIntentSlotBarProps> = ({
  themeId,
  threads,
  onExecute
}) => {
  const { width } = useWindowDimensions()
  const isTablet = width >= 700
  const theme = getThemeTokens(themeId)
  const pillColors = theme.isDark ? DARK_PILL_COLORS : LIGHT_PILL_COLORS
  const countBadgeBg = theme.isDark ? 'rgba(0,0,0,0.22)' : 'rgba(15,23,42,0.08)'

  const [expanded, setExpanded] = useState(true)
  const [activeSlot, setActiveSlot] = useState<IntentSlotKind>('target')
  const [filterText, setFilterText] = useState('')
  const [target, setTarget] = useState<IntentTargetOption | null>(null)
  const [filter, setFilter] = useState<IntentFilterOption | null>(null)
  const [action, setAction] = useState<IntentActionOption | null>(null)

  const inboxThreads = useMemo(
    () => threads.filter((t) => t.folderRole === 'inbox'),
    [threads]
  )

  const catalog = useMemo(
    () =>
      buildIntentSlotCatalog({
        threads: inboxThreads,
        mode: 'action',
        allowMoveToFolder: false
      }),
    [inboxThreads]
  )

  const matched = useMemo(
    () => matchIntentThreads(inboxThreads, target, filter),
    [inboxThreads, target, filter]
  )

  const q = filterText.trim().toLowerCase()
  const filteredTargets = useMemo(
    () =>
      catalog.targets.filter(
        (t) =>
          !q ||
          t.label.toLowerCase().includes(q) ||
          (t.sublabel && t.sublabel.toLowerCase().includes(q))
      ),
    [catalog.targets, q]
  )
  const filteredFilters = useMemo(
    () => catalog.filters.filter((f) => !q || f.label.toLowerCase().includes(q)),
    [catalog.filters, q]
  )
  const filteredActions = useMemo(
    () => catalog.actions.filter((a) => !q || a.label.toLowerCase().includes(q)),
    [catalog.actions, q]
  )

  const isReady = Boolean(target && action && matched.length > 0)
  const outcomeLabel = formatIntentOutcomeLabel(action, null)

  const reset = () => {
    setActiveSlot('target')
    setFilterText('')
    setTarget(null)
    setFilter(null)
    setAction(null)
  }

  const handleRun = () => {
    if (!isReady || !action) return
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    onExecute({ action, matchedThreads: matched })
    reset()
  }

  const renderSlotChip = (
    slot: IntentSlotKind,
    label: string | null,
    placeholder: string,
    color: IntentPillColor | null,
    onClear: () => void
  ) => {
    const active = activeSlot === slot
    const pal = color ? pillColors[color] : null
    return (
      <Pressable
        onPress={() => {
          void Haptics.selectionAsync()
          setActiveSlot(slot)
          setFilterText('')
        }}
        style={[
          styles.slotBtn,
          {
            borderStyle: label ? 'solid' : 'dashed',
            borderColor: label
              ? pal?.border
              : active
                ? theme.accent
                : theme.borderStrong,
            backgroundColor: label
              ? pal?.bg
              : active
                ? theme.accentSoft
                : theme.bgElevated
          }
        ]}
      >
        <Text
          style={[
            styles.slotBtnText,
            {
              color: label
                ? pal?.text
                : active
                  ? theme.accentText
                  : theme.textSecondary
            }
          ]}
        >
          {label || placeholder}
        </Text>
        {label && (
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              onClear()
            }}
            hitSlop={6}
            style={{ marginLeft: 4 }}
          >
            <X size={12} color={pal?.text || theme.textSecondary} />
          </Pressable>
        )}
      </Pressable>
    )
  }

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.bgElevated,
          borderColor: theme.borderStrong,
          maxWidth: isTablet ? 860 : undefined,
          alignSelf: isTablet ? 'center' : 'stretch',
          width: '100%'
        }
      ]}
    >
      <Pressable
        onPress={() => {
          void Haptics.selectionAsync()
          setExpanded((v) => !v)
        }}
        style={styles.headerRow}
      >
        <View style={styles.headerLeft}>
          <Sparkles size={14} color={theme.accentText} />
          <Text style={[styles.headerTitle, { color: theme.textPrimary }]}>
            Smart Quick Actions
          </Text>
          {!expanded && (
            <Text style={[styles.headerSub, { color: theme.textMuted }]}>
              Tap to build 1-shot bulk actions
            </Text>
          )}
        </View>
        {expanded ? (
          <ChevronUp size={16} color={theme.textMuted} />
        ) : (
          <ChevronDown size={16} color={theme.textMuted} />
        )}
      </Pressable>

      {expanded && (
        <View style={styles.body}>
          {/* Top Floating Pill Tray */}
          <View
            style={[
              styles.tray,
              { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }
            ]}
          >
            <Text style={[styles.trayTitle, { color: theme.textSecondary }]}>
              {activeSlot === 'target'
                ? 'Step 1 · Tap a sender or category'
                : activeSlot === 'filter'
                  ? 'Optional · Narrow down'
                  : 'Step 2 · Tap an action'}
            </Text>

            <ScrollView
              horizontal={!isTablet}
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={isTablet ? styles.pillsWrap : styles.pillsScroll}
            >
              {activeSlot === 'target' &&
                filteredTargets.map((opt) => {
                  const pal = pillColors[opt.color]
                  const count = matchIntentThreads(inboxThreads, opt, filter).length
                  return (
                    <Pressable
                      key={opt.id}
                      onPress={() => {
                        void Haptics.selectionAsync()
                        setTarget(opt)
                        setFilterText('')
                        setActiveSlot('action')
                      }}
                      style={[
                        styles.pill,
                        { backgroundColor: pal.bg, borderColor: pal.border }
                      ]}
                    >
                      <Text style={[styles.pillText, { color: pal.text }]}>{opt.label}</Text>
                      <View style={[styles.countBadge, { backgroundColor: countBadgeBg }]}>
                        <Text style={[styles.countText, { color: pal.text }]}>{count}</Text>
                      </View>
                    </Pressable>
                  )
                })}

              {activeSlot === 'filter' &&
                filteredFilters.map((opt) => {
                  const pal = pillColors[opt.color]
                  return (
                    <Pressable
                      key={opt.id}
                      onPress={() => {
                        void Haptics.selectionAsync()
                        setFilter(opt.kind === 'none' ? null : opt)
                        setFilterText('')
                        setActiveSlot('action')
                      }}
                      style={[
                        styles.pill,
                        { backgroundColor: pal.bg, borderColor: pal.border }
                      ]}
                    >
                      <Text style={[styles.pillText, { color: pal.text }]}>{opt.label}</Text>
                    </Pressable>
                  )
                })}

              {activeSlot === 'action' &&
                filteredActions.map((opt) => {
                  const pal = pillColors[opt.color]
                  return (
                    <Pressable
                      key={opt.id}
                      onPress={() => {
                        void Haptics.selectionAsync()
                        setAction(opt)
                        setFilterText('')
                      }}
                      style={[
                        styles.pill,
                        { backgroundColor: pal.bg, borderColor: pal.border }
                      ]}
                    >
                      <Text style={[styles.pillText, { color: pal.text }]}>{opt.label}</Text>
                    </Pressable>
                  )
                })}
            </ScrollView>
          </View>

          {/* Generic Live Search Box directly above the magnetic slots */}
          <View
            style={[
              styles.searchRow,
              {
                backgroundColor: theme.bgMain,
                borderColor: theme.borderStrong
              }
            ]}
          >
            <Search size={14} color={theme.textMuted} />
            <TextInput
              value={filterText}
              onChangeText={setFilterText}
              placeholder={
                activeSlot === 'target'
                  ? 'Type a sender, domain, or category…'
                  : activeSlot === 'filter'
                    ? 'Type a filter (unread, attachment)…'
                    : 'Type an action (archive, read, star)…'
              }
              placeholderTextColor={theme.textMuted}
              style={[styles.searchInput, { color: theme.textPrimary }]}
            />
            {filterText.length > 0 && (
              <Pressable onPress={() => setFilterText('')} hitSlop={8}>
                <X size={14} color={theme.textMuted} />
              </Pressable>
            )}
          </View>

          {/* Middle Magnetic Sentence Slots */}
          <View style={styles.slotsRow}>
            {renderSlotChip('target', target?.label ?? null, '+ sender', target?.color ?? null, () => {
              setTarget(null)
              setActiveSlot('target')
            })}
            {renderSlotChip('filter', filter?.label ?? null, '+ filter', filter?.color ?? null, () => {
              setFilter(null)
              setActiveSlot('filter')
            })}
            <Text style={{ color: theme.textMuted, fontWeight: '700' }}>→</Text>
            {renderSlotChip('action', action?.label ?? null, '+ action', action?.color ?? null, () => {
              setAction(null)
              setActiveSlot('action')
            })}
          </View>

          {/* Bottom Live Preview & Action Button */}
          <View style={styles.footerRow}>
            <Text style={[styles.previewText, { color: matched.length > 0 ? theme.success : theme.textMuted }]}>
              {!target
                ? `${inboxThreads.length} Inbox threads ready`
                : action
                  ? `${matched.length} thread${matched.length === 1 ? '' : 's'} → ${outcomeLabel}`
                  : `${matched.length} matching Inbox thread${matched.length === 1 ? '' : 's'}`}
            </Text>

            <View style={styles.footerBtns}>
              {(target || filter || action) && (
                <Pressable
                  onPress={reset}
                  style={[styles.resetBtn, { borderColor: theme.borderStrong }]}
                >
                  <Text style={[styles.resetText, { color: theme.textSecondary }]}>Reset</Text>
                </Pressable>
              )}
              <Pressable
                disabled={!isReady}
                onPress={handleRun}
                style={[
                  styles.runBtn,
                  { backgroundColor: theme.accentBtn, opacity: isReady ? 1 : 0.4 }
                ]}
              >
                <Text style={[styles.runBtnText, { color: theme.onPrimary }]}>
                  {action ? `${action.label} (${matched.length})` : 'Run'}
                </Text>
              </Pressable>
            </View>
          </View>

          {/* Mini preview of top 3 matching threads */}
          {matched.length > 0 && (
            <View style={styles.previewList}>
              {matched.slice(0, isTablet ? 4 : 3).map((t) => (
                <View
                  key={t.id}
                  style={[
                    styles.previewRow,
                    {
                      backgroundColor: action ? pillColors.green.bg : pillColors.blue.bg,
                      borderColor: action ? pillColors.green.border : pillColors.blue.border
                    }
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[styles.previewRowText, { color: theme.textPrimary }]}
                  >
                    <Text style={{ fontWeight: '700' }}>{t.latestFrom.name || t.latestFrom.email}</Text>
                    {' · '}
                    {t.subject || '(No subject)'}
                  </Text>
                  <Text style={[styles.previewDate, { color: theme.textMuted }]}>
                    {formatPreviewDate(t.lastMessageAt)}
                  </Text>
                  <Text style={[styles.previewTag, { color: action ? pillColors.green.text : theme.textSecondary }]}>
                    {action ? outcomeLabel : 'Inbox'}
                  </Text>
                </View>
              ))}
            </View>
          )}
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginBottom: 10
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between'
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1
  },
  headerTitle: {
    fontSize: 13,
    fontWeight: '700'
  },
  headerSub: {
    fontSize: 11.5
  },
  body: {
    marginTop: 10,
    gap: 10
  },
  tray: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 9,
    gap: 8
  },
  trayHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8
  },
  trayTitle: {
    fontSize: 11.5,
    fontWeight: '600'
  },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 7
  },
  searchInput: {
    flex: 1,
    fontSize: 13,
    paddingVertical: 0
  },
  pillsScroll: {
    flexDirection: 'row',
    gap: 7,
    paddingRight: 8
  },
  pillsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 7
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 6
  },
  pillText: {
    fontSize: 12,
    fontWeight: '600'
  },
  countBadge: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 999
  },
  countText: {
    fontSize: 10,
    fontWeight: '700'
  },
  slotsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6
  },
  slotBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1.5,
    borderRadius: 9,
    paddingHorizontal: 10,
    paddingVertical: 5
  },
  slotBtnText: {
    fontSize: 12,
    fontWeight: '600'
  },
  footerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    flexWrap: 'wrap'
  },
  previewText: {
    fontSize: 11.5,
    fontWeight: '600',
    flex: 1
  },
  footerBtns: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6
  },
  resetBtn: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6
  },
  resetText: {
    fontSize: 11.5,
    fontWeight: '600'
  },
  runBtn: {
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 6
  },
  runBtnText: {
    fontSize: 12,
    fontWeight: '700'
  },
  previewList: {
    gap: 5
  },
  previewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 6
  },
  previewRowText: {
    fontSize: 11.5,
    flex: 1
  },
  previewDate: {
    fontSize: 10.5
  },
  previewTag: {
    fontSize: 10.5,
    fontWeight: '700'
  }
})
