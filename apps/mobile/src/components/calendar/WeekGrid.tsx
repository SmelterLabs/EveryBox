import React, { useEffect, useMemo, useRef } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { formatHourLabel, hexToRgba, type EveryBoxThemeTokens } from '@everybox/shared'
import { useHourLabelLocale } from '../../store/useMobileStore'
import { firstBusyHour, isOnDay, layoutDayBlocks, startOfDay, type TimedItem } from '../../data/calendarLogic'

export interface GridEvent extends TimedItem {
  color: string
  startLabel: string
  /** Cancelled or declined: shown dimmed and crossed out */
  off?: boolean
}

const HOURS = Array.from({ length: 24 }, (_, h) => h)

/**
 * Days side by side on an hour grid, entries drawn at their time and length. Used for the week
 * (seven days) on any width: columns narrow on a phone, where an entry shows its title only.
 */
export function WeekGrid<T extends GridEvent>({
  days,
  events,
  theme,
  wide,
  selectedDay,
  refreshControl,
  onSelectDay,
  onOpenEvent
}: {
  days: number[]
  events: T[]
  theme: EveryBoxThemeTokens
  /** A tablet-width window: taller hours, and each entry shows its start time. */
  wide: boolean
  selectedDay: number
  refreshControl?: React.ComponentProps<typeof ScrollView>['refreshControl']
  onSelectDay: (dayStart: number) => void
  onOpenEvent: (event: T) => void
}): React.ReactElement {
  const hourLocale = useHourLabelLocale()
  const hourHeight = wide ? 56 : 48
  const scroll = useRef<ScrollView>(null)
  const today = startOfDay(Date.now())
  const now = new Date()
  const nowMin = now.getHours() * 60 + now.getMinutes()

  const blocksByDay = useMemo(() => days.map((day) => layoutDayBlocks(events, day)), [days, events])
  const allDayByDay = useMemo(
    () => days.map((day) => events.filter((ev) => ev.allDay && isOnDay(ev, day))),
    [days, events]
  )
  const hasAllDay = allDayByDay.some((list) => list.length > 0)
  const maxAllDay = Math.min(3, allDayByDay.reduce((max, list) => Math.max(max, list.length), 0))

  const weekKey = days[0]
  useEffect(() => {
    // Opens on the first busy hour, or on the current hour when this week holds today
    const startHour = days.includes(today) ? Math.max(0, Math.min(firstBusyHour(blocksByDay), now.getHours() - 1)) : firstBusyHour(blocksByDay)
    const timer = setTimeout(() => scroll.current?.scrollTo({ y: startHour * hourHeight, animated: false }), 0)
    return () => clearTimeout(timer)
    // Only when the week shown changes: an event arriving must not jump the grid
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weekKey, hourHeight])

  return (
    <View style={styles.wrap}>
      {/* Day headers */}
      <View style={[styles.headRow, { borderBottomColor: theme.borderSubtle }]}>
        <View style={styles.gutter} />
        {days.map((day) => {
          const d = new Date(day)
          const isToday = day === today
          const isSelected = day === selectedDay
          return (
            <Pressable
              key={day}
              onPress={() => onSelectDay(day)}
              accessibilityRole="button"
              accessibilityLabel={d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })}
              accessibilityState={{ selected: isSelected }}
              style={styles.headCell}
            >
              <Text style={[styles.headDow, { color: isToday ? theme.accentText : theme.textMuted }]}>
                {d.toLocaleDateString([], { weekday: wide ? 'short' : 'narrow' })}
              </Text>
              <View
                style={[
                  styles.headNum,
                  { backgroundColor: isSelected ? theme.accentBtn : isToday ? theme.accentSoft : 'transparent' }
                ]}
              >
                <Text style={[styles.headNumText, { color: isSelected ? theme.onPrimary : theme.textPrimary }]}>
                  {d.getDate()}
                </Text>
              </View>
            </Pressable>
          )
        })}
      </View>

      {/* All-day entries */}
      {hasAllDay && (
        <View style={[styles.allDayRow, { borderBottomColor: theme.borderSubtle }]}>
          <View style={styles.gutter}>
            <Text style={[styles.gutterText, { color: theme.textMuted }]}>all day</Text>
          </View>
          {allDayByDay.map((list, i) => (
            <View key={days[i]} style={[styles.allDayCell, { minHeight: maxAllDay * 22 + 4 }]}>
              {list.slice(0, 3).map((ev) => (
                <Pressable
                  key={ev.id}
                  onPress={() => onOpenEvent(ev)}
                  accessibilityRole="button"
                  accessibilityLabel={`${ev.title}, all day`}
                  style={[styles.allDayChip, { backgroundColor: hexToRgba(ev.color, 0.22), opacity: ev.off ? 0.55 : 1 }]}
                >
                  <Text numberOfLines={1} style={[styles.allDayText, { color: theme.textPrimary }, ev.off && styles.off]}>
                    {ev.title}
                  </Text>
                </Pressable>
              ))}
            </View>
          ))}
        </View>
      )}

      <ScrollView ref={scroll} style={styles.wrap} refreshControl={refreshControl} contentContainerStyle={styles.gridContent}>
        <View style={[styles.gridRow, { height: hourHeight * 24 }]}>
          <View style={styles.gutter}>
            {HOURS.map((h) => (
              <View key={h} style={{ height: hourHeight }}>
                {h > 0 && <Text style={[styles.gutterText, styles.hourText, { color: theme.textMuted }]}>{formatHourLabel(h, hourLocale)}</Text>}
              </View>
            ))}
          </View>
          {days.map((day, i) => (
            <View
              key={day}
              style={[
                styles.dayCol,
                { borderLeftColor: theme.borderSubtle, backgroundColor: day === today ? hexToRgba(theme.accent, 0.05) : 'transparent' }
              ]}
            >
              {HOURS.map((h) => (
                <View key={h} style={[styles.hourLine, { top: h * hourHeight, backgroundColor: theme.borderSubtle }]} />
              ))}
              {blocksByDay[i].map((b) => {
                const widthPct = 100 / b.columns
                const tall = b.endMin - b.startMin >= 45
                return (
                  <Pressable
                    key={b.item.id}
                    onPress={() => onOpenEvent(b.item)}
                    accessibilityRole="button"
                    accessibilityLabel={`${b.item.title}, ${b.item.startLabel}`}
                    style={[
                      styles.block,
                      {
                        top: (b.startMin / 60) * hourHeight + 1,
                        height: Math.max(20, ((b.endMin - b.startMin) / 60) * hourHeight - 2),
                        left: `${b.column * widthPct}%`,
                        width: `${widthPct}%`,
                        backgroundColor: hexToRgba(b.item.color, 0.24),
                        borderLeftColor: b.item.color,
                        opacity: b.item.off ? 0.55 : 1
                      }
                    ]}
                  >
                    <Text numberOfLines={tall ? 2 : 1} style={[wide ? styles.blockTitleWide : styles.blockTitle, { color: theme.textPrimary }, b.item.off && styles.off]}>
                      {b.item.title}
                    </Text>
                    {wide && tall && (
                      <Text numberOfLines={1} style={[styles.blockTime, { color: theme.textSecondary }]}>
                        {b.item.startLabel}
                      </Text>
                    )}
                  </Pressable>
                )
              })}
              {day === today && (
                <View style={[styles.nowLine, { top: (nowMin / 60) * hourHeight, backgroundColor: theme.danger }]} />
              )}
            </View>
          ))}
        </View>
      </ScrollView>
    </View>
  )
}

const GUTTER = 44

const styles = StyleSheet.create({
  wrap: { flex: 1 },
  off: { textDecorationLine: 'line-through' },
  headRow: { flexDirection: 'row', borderBottomWidth: 1, paddingVertical: 4 },
  gutter: { width: GUTTER, alignItems: 'flex-end', paddingRight: 5 },
  gutterText: { fontSize: 10.5, fontVariant: ['tabular-nums'] },
  hourText: { marginTop: -7 },
  headCell: { flex: 1, alignItems: 'center', minHeight: 48, justifyContent: 'center', gap: 2 },
  headDow: { fontSize: 11.5, fontWeight: '600' },
  headNum: { width: 28, height: 28, borderRadius: 999, alignItems: 'center', justifyContent: 'center' },
  headNumText: { fontSize: 13, fontWeight: '700', fontVariant: ['tabular-nums'] },
  allDayRow: { flexDirection: 'row', alignItems: 'center', borderBottomWidth: 1, paddingVertical: 2 },
  allDayCell: { flex: 1, paddingHorizontal: 1, gap: 2 },
  allDayChip: { height: 20, borderRadius: 5, paddingHorizontal: 4, justifyContent: 'center' },
  allDayText: { fontSize: 10.5, fontWeight: '600' },
  gridContent: { paddingTop: 8, paddingBottom: 24 },
  gridRow: { flexDirection: 'row' },
  dayCol: { flex: 1, borderLeftWidth: StyleSheet.hairlineWidth },
  hourLine: { position: 'absolute', left: 0, right: 0, height: StyleSheet.hairlineWidth },
  block: {
    position: 'absolute',
    borderRadius: 5,
    borderLeftWidth: 3,
    paddingHorizontal: 3,
    paddingVertical: 2,
    overflow: 'hidden'
  },
  blockTitle: { fontSize: 10.5, fontWeight: '700', lineHeight: 13 },
  blockTitleWide: { fontSize: 12.5, fontWeight: '700', lineHeight: 16 },
  blockTime: { fontSize: 11, fontVariant: ['tabular-nums'] },
  nowLine: { position: 'absolute', left: 0, right: 0, height: 2 }
})
