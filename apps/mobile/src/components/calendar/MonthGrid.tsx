import React, { useMemo } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { hexToRgba, type EveryBoxThemeTokens } from '@everybox/shared'
import { isOnDay, isSameMonth, monthGridDays, startOfDay } from '../../data/calendarLogic'
import type { GridEvent } from './WeekGrid'

const DOW = [0, 1, 2, 3, 4, 5, 6]

/**
 * A month of whole weeks. Each day shows its entries as titled bars on a wide window and as
 * account-coloured dots on a phone; tapping a day selects it, and its entries are listed beside or below.
 */
export function MonthGrid<T extends GridEvent>({
  monthStart,
  events,
  theme,
  wide,
  selectedDay,
  firstDay,
  onSelectDay
}: {
  /** Any moment inside the month shown. */
  monthStart: number
  events: T[]
  theme: EveryBoxThemeTokens
  wide: boolean
  selectedDay: number
  /** The day weeks start on, 0 (Sunday) to 6 (Saturday). */
  firstDay: number
  onSelectDay: (dayStart: number) => void
}): React.ReactElement {
  const today = startOfDay(Date.now())
  const days = useMemo(() => monthGridDays(monthStart, firstDay), [monthStart, firstDay])
  const byDay = useMemo(
    () =>
      days.map((day) =>
        events
          .filter((ev) => isOnDay(ev, day))
          .sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.startAt - b.startAt)
      ),
    [days, events]
  )
  const weeks = days.length / 7
  const barsShown = wide ? 3 : 0

  return (
    <View style={styles.wrap}>
      <View style={[styles.dowRow, { borderBottomColor: theme.borderSubtle }]}>
        {DOW.map((i) => (
          <Text key={i} style={[styles.dow, { color: theme.textMuted }]}>
            {new Date(days[i]).toLocaleDateString([], { weekday: wide ? 'short' : 'narrow' })}
          </Text>
        ))}
      </View>
      {Array.from({ length: weeks }, (_, w) => (
        <View key={w} style={[styles.weekRow, { borderBottomColor: theme.borderSubtle }]}>
          {DOW.map((i) => {
            const idx = w * 7 + i
            const day = days[idx]
            const list = byDay[idx]
            const inMonth = isSameMonth(day, monthStart)
            const isToday = day === today
            const isSelected = day === selectedDay
            const date = new Date(day)
            const dots = Array.from(new Set(list.map((ev) => ev.color))).slice(0, 4)
            return (
              <Pressable
                key={day}
                onPress={() => onSelectDay(day)}
                accessibilityRole="button"
                accessibilityState={{ selected: isSelected }}
                accessibilityLabel={`${date.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })}, ${
                  list.length === 0 ? 'no events' : list.length === 1 ? '1 event' : `${list.length} events`
                }`}
                style={[
                  styles.cell,
                  wide ? styles.cellWide : styles.cellCompact,
                  {
                    borderLeftColor: theme.borderSubtle,
                    backgroundColor: isSelected ? hexToRgba(theme.accent, 0.12) : 'transparent',
                    opacity: inMonth ? 1 : 0.45
                  }
                ]}
              >
                <View
                  style={[
                    styles.num,
                    { backgroundColor: isToday ? theme.accentBtn : 'transparent' }
                  ]}
                >
                  <Text style={[styles.numText, { color: isToday ? theme.onPrimary : theme.textPrimary }]}>
                    {date.getDate()}
                  </Text>
                </View>
                {wide ? (
                  <View style={styles.bars}>
                    {list.slice(0, barsShown).map((ev) => (
                      <View key={ev.id} style={[styles.bar, { backgroundColor: hexToRgba(ev.color, 0.24), borderLeftColor: ev.color, opacity: ev.off ? 0.55 : 1 }]}>
                        <Text numberOfLines={1} style={[styles.barText, { color: theme.textPrimary }, ev.off && styles.off]}>
                          {ev.allDay ? ev.title : `${ev.startLabel.replace(':00', '').replace(' ', '').toLowerCase()} ${ev.title}`}
                        </Text>
                      </View>
                    ))}
                    {list.length > barsShown && (
                      <Text style={[styles.more, { color: theme.textMuted }]}>+{list.length - barsShown} more</Text>
                    )}
                  </View>
                ) : (
                  <View style={styles.dots}>
                    {dots.map((c) => (
                      <View key={c} style={[styles.dot, { backgroundColor: c }]} />
                    ))}
                  </View>
                )}
              </Pressable>
            )
          })}
        </View>
      ))}
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { alignSelf: 'stretch' },
  off: { textDecorationLine: 'line-through' },
  dowRow: { flexDirection: 'row', borderBottomWidth: 1, paddingVertical: 6 },
  dow: { flex: 1, textAlign: 'center', fontSize: 11.5, fontWeight: '600' },
  weekRow: { flexDirection: 'row', borderBottomWidth: StyleSheet.hairlineWidth },
  cell: { flex: 1, borderLeftWidth: StyleSheet.hairlineWidth, paddingTop: 4 },
  cellCompact: { minHeight: 52, alignItems: 'center' },
  cellWide: { minHeight: 104, paddingHorizontal: 3 },
  num: { width: 26, height: 26, borderRadius: 999, alignItems: 'center', justifyContent: 'center' },
  numText: { fontSize: 12.5, fontWeight: '700', fontVariant: ['tabular-nums'] },
  dots: { flexDirection: 'row', gap: 3, height: 6, marginTop: 3 },
  dot: { width: 5, height: 5, borderRadius: 999 },
  bars: { gap: 2, marginTop: 2, alignSelf: 'stretch' },
  bar: { height: 19, borderRadius: 4, borderLeftWidth: 3, paddingHorizontal: 4, justifyContent: 'center' },
  barText: { fontSize: 11, fontWeight: '600' },
  more: { fontSize: 10.5, fontWeight: '600', paddingLeft: 4 }
})
