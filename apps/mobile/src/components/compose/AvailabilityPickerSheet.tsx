import React, { useEffect, useMemo, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import * as Haptics from 'expo-haptics'
import { Check, Copy, Globe, Sparkles } from 'lucide-react-native'
import {
  buildHoldTitle,
  COMMON_TIMEZONES,
  computeAvailabilityDays,
  formatAvailabilityBlock,
  formatSlotTimeOnly,
  getLocalTimeZone,
  pickRecommendedSlots,
  shortTimeZoneName,
  type AvailabilitySlot,
  type EveryBoxThemeTokens
} from '@everybox/shared'
import type { MobileCalendarItem } from '../../data/demoData'
import { SheetModal } from '../calendar/SheetModal'

const DURATION_OPTIONS = [15, 30, 45, 60] as const
const HORIZON_OPTIONS = [5, 10] as const

export const AvailabilityPickerSheet: React.FC<{
  visible: boolean
  theme: EveryBoxThemeTokens
  events: MobileCalendarItem[]
  ownAccountEmails: string[]
  focusAccountId: string
  focusAccountName?: string
  activeAccountId?: string
  activeAccountName?: string
  accountCount: number
  subject: string
  recipients: string[]
  onClose: () => void
  onCopy?: (text: string, holdWasEnabled: boolean) => void
  onInsert: (
    text: string,
    slots: AvailabilitySlot[],
    holdOnCalendar: boolean,
    secondaryTimeZone?: string
  ) => Promise<void> | void
}> = ({
  visible,
  theme,
  events,
  ownAccountEmails,
  focusAccountId,
  focusAccountName,
  activeAccountId,
  activeAccountName,
  accountCount,
  subject,
  recipients,
  onClose,
  onCopy,
  onInsert
}) => {
  const singleScopeId = focusAccountId !== 'all' ? focusAccountId : activeAccountId
  const singleScopeLabel =
    (focusAccountId !== 'all' ? focusAccountName : activeAccountName) || 'This account'
  const hasMultipleAccounts = accountCount > 1 && Boolean(singleScopeId)
  const [scope, setScope] = useState<'all' | 'focus'>('all')
  const [durationMinutes, setDurationMinutes] = useState<number>(30)
  const [horizonDays, setHorizonDays] = useState<number>(5)
  const [bufferMinutes, setBufferMinutes] = useState<number>(0)
  const [includeDaysOff, setIncludeDaysOff] = useState<boolean>(false)
  const [secondaryTz, setSecondaryTz] = useState<string>('')
  const [showTzRow, setShowTzRow] = useState<boolean>(false)
  const [holdOnCalendar, setHoldOnCalendar] = useState<boolean>(false)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [submitting, setSubmitting] = useState<boolean>(false)
  const [nowAnchor, setNowAnchor] = useState<number>(() => Date.now())

  useEffect(() => {
    if (visible) {
      setNowAnchor(Date.now())
      setSelectedIds([])
      setHoldOnCalendar(false)
    }
  }, [visible])

  const localTz = useMemo(() => getLocalTimeZone(), [])
  const localTzShort = useMemo(() => shortTimeZoneName(nowAnchor, localTz), [nowAnchor, localTz])

  const scopedEvents = useMemo(() => {
    if (scope === 'all' || !hasMultipleAccounts || !singleScopeId) return events
    return events.filter((e) => e.accountId === singleScopeId)
  }, [events, scope, hasMultipleAccounts, singleScopeId])

  const dayGroups = useMemo(() => {
    return computeAvailabilityDays(scopedEvents, {
      rangeStartAt: nowAnchor,
      rangeEndAt: nowAnchor + (horizonDays + 7) * 86_400_000,
      durationMinutes,
      nowMs: nowAnchor,
      bufferMinutes,
      maxDays: horizonDays,
      includeDaysOff,
      ownAccountEmails
    })
  }, [scopedEvents, nowAnchor, horizonDays, durationMinutes, bufferMinutes, includeDaysOff, ownAccountEmails])

  const slotIndex = useMemo(() => {
    const map = new Map<string, AvailabilitySlot>()
    for (const day of dayGroups) {
      for (const s of day.slots) map.set(s.id, s)
    }
    return map
  }, [dayGroups])

  useEffect(() => {
    setSelectedIds((prev) => {
      const next = prev.filter((id) => slotIndex.has(id))
      return next.length === prev.length ? prev : next
    })
  }, [slotIndex])

  const selectedSlots = useMemo(() => {
    const list: AvailabilitySlot[] = []
    for (const id of selectedIds) {
      const found = slotIndex.get(id)
      if (found) list.push(found)
    }
    return list.sort((a, b) => a.startAt - b.startAt)
  }, [selectedIds, slotIndex])

  const formatted = useMemo(
    () =>
      formatAvailabilityBlock(selectedSlots, {
        primaryTimeZone: localTz,
        secondaryTimeZone: secondaryTz || undefined
      }),
    [selectedSlots, localTz, secondaryTz]
  )

  const tzChoices = useMemo(() => COMMON_TIMEZONES.filter((t) => t.iana !== localTz), [localTz])
  const holdTitle = useMemo(() => buildHoldTitle(subject, recipients), [subject, recipients])

  const toggleSlot = (id: string) => {
    void Haptics.selectionAsync()
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const handleSuggest = () => {
    void Haptics.selectionAsync()
    const recs = pickRecommendedSlots(dayGroups, 3)
    setSelectedIds(recs.map((s) => s.id))
  }

  const handleCopy = async () => {
    if (selectedSlots.length === 0 || submitting) return
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    await Clipboard.setStringAsync(formatted.text)
    onCopy?.(formatted.text, holdOnCalendar)
    onClose()
  }

  const handleInsert = async () => {
    if (selectedSlots.length === 0 || submitting) return
    setSubmitting(true)
    try {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
      await onInsert(formatted.text, selectedSlots, holdOnCalendar, secondaryTz || undefined)
      onClose()
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <SheetModal visible={visible} title={`Share availability (${localTzShort})`} theme={theme} onClose={onClose}>
      {/* Controls */}
      <View style={styles.controlsRow}>
        {DURATION_OPTIONS.map((mins) => {
          const active = durationMinutes === mins
          return (
            <Pressable
              key={mins}
              onPress={() => {
                void Haptics.selectionAsync()
                setDurationMinutes(mins)
              }}
              accessibilityRole="button"
              style={[
                styles.pill,
                {
                  backgroundColor: active ? theme.accentBtn : theme.bgMain,
                  borderColor: active ? theme.accentBtn : theme.borderSubtle
                }
              ]}
            >
              <Text style={[styles.pillText, { color: active ? theme.onPrimary : theme.textPrimary }]}>{mins}m</Text>
            </Pressable>
          )
        })}
        <Pressable
          onPress={() => {
            void Haptics.selectionAsync()
            setBufferMinutes((b) => (b === 0 ? 15 : 0))
          }}
          accessibilityRole="button"
          style={[
            styles.pill,
            {
              backgroundColor: bufferMinutes > 0 ? theme.accentSoft : theme.bgMain,
              borderColor: bufferMinutes > 0 ? theme.accent : theme.borderSubtle
            }
          ]}
        >
          <Text style={[styles.pillText, { color: bufferMinutes > 0 ? theme.accentText : theme.textSecondary }]}>
            {bufferMinutes > 0 ? '15m buffer' : 'Buffer'}
          </Text>
        </Pressable>
        <Pressable
          onPress={handleSuggest}
          disabled={dayGroups.length === 0}
          accessibilityRole="button"
          style={[
            styles.pill,
            { backgroundColor: theme.accentSoft, borderColor: theme.accentSoft, opacity: dayGroups.length === 0 ? 0.45 : 1 }
          ]}
        >
          <Sparkles size={12} color={theme.accentText} />
          <Text style={[styles.pillText, { color: theme.accentText }]}>Suggest 3</Text>
        </Pressable>
      </View>

      <View style={styles.controlsRow}>
        {HORIZON_OPTIONS.map((days) => {
          const active = horizonDays === days
          return (
            <Pressable
              key={days}
              onPress={() => {
                void Haptics.selectionAsync()
                setHorizonDays(days)
              }}
              accessibilityRole="button"
              style={[
                styles.pill,
                {
                  backgroundColor: active ? theme.accentSoft : theme.bgMain,
                  borderColor: active ? theme.accent : theme.borderSubtle
                }
              ]}
            >
              <Text style={[styles.pillText, { color: active ? theme.accentText : theme.textSecondary }]}>
                {days}d
              </Text>
            </Pressable>
          )
        })}
        {hasMultipleAccounts && (
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setScope((s) => (s === 'all' ? 'focus' : 'all'))
            }}
            accessibilityRole="button"
            style={[
              styles.pill,
              {
                backgroundColor: scope === 'all' ? theme.bgMain : theme.accentSoft,
                borderColor: scope === 'all' ? theme.borderSubtle : theme.accent
              }
            ]}
          >
            <Text style={[styles.pillText, { color: scope === 'all' ? theme.textSecondary : theme.accentText }]}>
              {scope === 'all' ? `All calendars (${accountCount})` : singleScopeLabel}
            </Text>
          </Pressable>
        )}
        <Pressable
          onPress={() => {
            void Haptics.selectionAsync()
            setShowTzRow((v) => !v)
          }}
          accessibilityRole="button"
          style={[
            styles.pill,
            {
              backgroundColor: secondaryTz ? theme.accentSoft : theme.bgMain,
              borderColor: secondaryTz ? theme.accent : theme.borderSubtle
            }
          ]}
        >
          <Globe size={12} color={secondaryTz ? theme.accentText : theme.textSecondary} />
          <Text style={[styles.pillText, { color: secondaryTz ? theme.accentText : theme.textSecondary }]}>
            {secondaryTz
              ? `+ ${tzChoices.find((t) => t.iana === secondaryTz)?.label || secondaryTz}`
              : '+ 2nd timezone'}
          </Text>
        </Pressable>
      </View>

      {showTzRow && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tzScroll}>
          <Pressable
            onPress={() => {
              setSecondaryTz('')
              setShowTzRow(false)
            }}
            style={[
              styles.pill,
              {
                backgroundColor: !secondaryTz ? theme.accentBtn : theme.bgMain,
                borderColor: !secondaryTz ? theme.accentBtn : theme.borderSubtle
              }
            ]}
          >
            <Text style={[styles.pillText, { color: !secondaryTz ? theme.onPrimary : theme.textPrimary }]}>Local only</Text>
          </Pressable>
          {tzChoices.map((tz) => {
            const active = secondaryTz === tz.iana
            return (
              <Pressable
                key={tz.iana}
                onPress={() => {
                  setSecondaryTz(tz.iana)
                  setShowTzRow(false)
                }}
                style={[
                  styles.pill,
                  {
                    backgroundColor: active ? theme.accentBtn : theme.bgMain,
                    borderColor: active ? theme.accentBtn : theme.borderSubtle
                  }
                ]}
              >
                <Text style={[styles.pillText, { color: active ? theme.onPrimary : theme.textPrimary }]}>
                  {tz.label}
                </Text>
              </Pressable>
            )
          })}
        </ScrollView>
      )}

      {/* Day slot groups */}
      {dayGroups.length === 0 ? (
        <View style={[styles.emptyBox, { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }]}>
          <Text style={[styles.emptyTitle, { color: theme.textPrimary }]}>
            No open {durationMinutes}-minute slots in the next {horizonDays} days
          </Text>
          <View style={styles.controlsRow}>
            {!includeDaysOff && (
              <Pressable
                onPress={() => setIncludeDaysOff(true)}
                style={[styles.pill, { backgroundColor: theme.bgElevated, borderColor: theme.borderStrong }]}
              >
                <Text style={[styles.pillText, { color: theme.textPrimary }]}>Include days off</Text>
              </Pressable>
            )}
            {horizonDays < 10 && (
              <Pressable
                onPress={() => setHorizonDays(10)}
                style={[styles.pill, { backgroundColor: theme.accentBtn, borderColor: theme.accentBtn }]}
              >
                <Text style={[styles.pillText, { color: theme.onPrimary }]}>Look 10 days ahead</Text>
              </Pressable>
            )}
          </View>
        </View>
      ) : (
        <View style={styles.dayList}>
          {dayGroups.map((day) => (
            <View key={day.dayKey} style={styles.daySection}>
              <View style={styles.dayHeader}>
                <Text style={[styles.dayLabel, { color: theme.textPrimary }]}>{day.dateLabel}</Text>
                <Text style={[styles.dayMeta, { color: theme.textMuted }]}>
                  {day.busyCount === 0
                    ? 'Open'
                    : day.busyCount === 1
                      ? '1 meeting'
                      : `${day.busyCount} meetings`}
                </Text>
              </View>
              <View style={styles.slotGrid}>
                {day.slots.map((slot) => {
                  const picked = selectedIds.includes(slot.id)
                  return (
                    <Pressable
                      key={slot.id}
                      onPress={() => toggleSlot(slot.id)}
                      accessibilityRole="button"
                      accessibilityState={{ selected: picked }}
                      style={[
                        styles.slotChip,
                        {
                          backgroundColor: picked ? theme.accentBtn : theme.bgMain,
                          borderColor: picked ? theme.accentBtn : theme.borderSubtle
                        }
                      ]}
                    >
                      {picked && <Check size={12} color={theme.onPrimary} strokeWidth={2.5} />}
                      <Text style={[styles.slotText, { color: picked ? theme.onPrimary : theme.textPrimary }]}>
                        {formatSlotTimeOnly(slot.startAt, localTz)}
                      </Text>
                    </Pressable>
                  )
                })}
              </View>
            </View>
          ))}
        </View>
      )}

      {/* Live preview */}
      {selectedSlots.length > 0 && (
        <View style={[styles.previewBox, { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }]}>
          <Text style={[styles.previewText, { color: theme.textSecondary }]}>{formatted.text}</Text>
        </View>
      )}

      {/* Hold toggle */}
      <View style={[styles.holdRow, { borderTopColor: theme.borderSubtle }]}>
        <View style={{ flex: 1 }}>
          <Text style={[styles.holdLabel, { color: theme.textPrimary }]}>Hold selected times on calendar</Text>
          <Text numberOfLines={1} style={[styles.holdHint, { color: theme.textMuted }]}>
            {holdOnCalendar
              ? `${holdTitle} · auto-releases others on confirm`
              : `${holdTitle} · links to thread for 1-tap booking`}
          </Text>
        </View>
        <Switch
          value={holdOnCalendar}
          onValueChange={setHoldOnCalendar}
          trackColor={{ false: theme.borderStrong, true: theme.accentBtn }}
          thumbColor={theme.onPrimary}
        />
      </View>

      <View style={styles.footerActions}>
        <Pressable
          onPress={() => void handleCopy()}
          disabled={selectedSlots.length === 0 || submitting}
          accessibilityRole="button"
          accessibilityLabel="Copy availability"
          style={[
            styles.secondaryBtn,
            {
              backgroundColor: theme.bgMain,
              borderColor: theme.borderStrong,
              opacity: selectedSlots.length === 0 || submitting ? 0.45 : 1
            }
          ]}
        >
          <Copy size={15} color={theme.textPrimary} />
          <Text style={[styles.secondaryBtnText, { color: theme.textPrimary }]}>
            {holdOnCalendar ? 'Copy text' : 'Copy'}
          </Text>
        </Pressable>
        <Pressable
          onPress={() => void handleInsert()}
          disabled={selectedSlots.length === 0 || submitting}
          accessibilityRole="button"
          style={[
            styles.primaryBtn,
            {
              flex: 1,
              backgroundColor: theme.accentBtn,
              opacity: selectedSlots.length === 0 || submitting ? 0.45 : 1
            }
          ]}
        >
          <Text style={[styles.primaryBtnText, { color: theme.onPrimary }]}>
            {selectedSlots.length === 0
              ? 'Select times above'
              : holdOnCalendar
                ? `Insert & hold ${selectedSlots.length}`
                : `Insert ${selectedSlots.length} ${selectedSlots.length === 1 ? 'time' : 'times'}`}
          </Text>
        </Pressable>
      </View>
    </SheetModal>
  )
}

const styles = StyleSheet.create({
  controlsRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 34,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: 1
  },
  pillText: { fontSize: 12.5, fontWeight: '600' },
  tzScroll: { gap: 6, paddingVertical: 2 },
  dayList: { gap: 12 },
  daySection: { gap: 6 },
  dayHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  dayLabel: { fontSize: 13.5, fontWeight: '700' },
  dayMeta: { fontSize: 11.5 },
  slotGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  slotChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 36,
    paddingHorizontal: 10,
    borderRadius: 9,
    borderWidth: 1
  },
  slotText: { fontSize: 13, fontWeight: '600', fontVariant: ['tabular-nums'] },
  emptyBox: { padding: 14, borderRadius: 12, borderWidth: 1, alignItems: 'center', gap: 10 },
  emptyTitle: { fontSize: 13.5, fontWeight: '600', textAlign: 'center' },
  previewBox: { padding: 10, borderRadius: 10, borderWidth: 1 },
  previewText: { fontSize: 12.5, lineHeight: 18 },
  holdRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingTop: 10, borderTopWidth: StyleSheet.hairlineWidth },
  holdLabel: { fontSize: 13.5, fontWeight: '600' },
  holdHint: { fontSize: 11.5, marginTop: 1 },
  footerActions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  secondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 48,
    paddingHorizontal: 14,
    borderRadius: 11,
    borderWidth: 1
  },
  secondaryBtnText: { fontSize: 14, fontWeight: '600' },
  primaryBtn: { minHeight: 48, borderRadius: 11, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 14 },
  primaryBtnText: { fontSize: 15, fontWeight: '700' }
})
