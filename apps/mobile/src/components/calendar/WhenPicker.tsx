import React, { useEffect, useMemo, useRef } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import * as Haptics from 'expo-haptics'
import { ChevronLeft, ChevronRight } from 'lucide-react-native'
import type { EveryBoxThemeTokens } from '@everybox/shared'
import { addDays, startOfDay } from '../../data/calendarLogic'

/** A day, a start time and a length, as the event form and the propose-a-time sheet edit them. */
export interface WhenValue {
  /** Local midnight of the chosen day. */
  dayStart: number
  /** Minutes after midnight. */
  startMin: number
  durationMin: number
  allDay: boolean
}

export function whenFromRange(startAt: number, endAt: number, allDay: boolean): WhenValue {
  const dayStart = startOfDay(startAt)
  const start = new Date(startAt)
  return {
    dayStart,
    startMin: allDay ? 9 * 60 : start.getHours() * 60 + start.getMinutes(),
    durationMin: allDay ? 60 : Math.max(5, Math.round((endAt - startAt) / 60_000)),
    allDay
  }
}

export function rangeFromWhen(value: WhenValue): { startAt: number; endAt: number } {
  if (value.allDay) return { startAt: value.dayStart, endAt: addDays(value.dayStart, 1) }
  const day = new Date(value.dayStart)
  // Built from the wall-clock time so a daylight-saving change on that day lands on the hour chosen
  const startAt = new Date(
    day.getFullYear(),
    day.getMonth(),
    day.getDate(),
    Math.floor(value.startMin / 60),
    value.startMin % 60
  ).getTime()
  return { startAt, endAt: startAt + value.durationMin * 60_000 }
}

const SLOT_START_MIN = 6 * 60
const SLOT_END_MIN = 22 * 60 + 30
const DURATIONS = [15, 30, 45, 60, 90, 120]
const CHIP_WIDTH = 84

function timeLabel(min: number): string {
  const h = Math.floor(min / 60)
  const m = min % 60
  const suffix = h >= 12 ? 'PM' : 'AM'
  const h12 = h % 12 === 0 ? 12 : h % 12
  return `${h12}:${String(m).padStart(2, '0')} ${suffix}`
}

function durationLabel(min: number): string {
  if (min < 60) return `${min} min`
  if (min % 60 === 0) return min === 60 ? '1 hour' : `${min / 60} hours`
  return `${Math.floor(min / 60)}h ${min % 60}m`
}

export const WhenPicker: React.FC<{
  value: WhenValue
  onChange: (next: WhenValue) => void
  theme: EveryBoxThemeTokens
  allowAllDay?: boolean
  /** False when only a moment is being chosen, such as when to send a message */
  showLength?: boolean
  startLabel?: string
}> = ({ value, onChange, theme, allowAllDay = true, showLength = true, startLabel = 'Starts' }) => {
  const timeScroll = useRef<ScrollView>(null)

  // Half-hour slots through the day, plus the current time when it sits between two of them
  const slots = useMemo(() => {
    const list: number[] = []
    for (let m = SLOT_START_MIN; m <= SLOT_END_MIN; m += 30) list.push(m)
    if (!list.includes(value.startMin)) list.push(value.startMin)
    return list.sort((a, b) => a - b)
  }, [value.startMin])

  const durations = useMemo(
    () => (DURATIONS.includes(value.durationMin) ? DURATIONS : [...DURATIONS, value.durationMin].sort((a, b) => a - b)),
    [value.durationMin]
  )

  const selectedIndex = slots.indexOf(value.startMin)
  // Brings the chosen time into view once the row has been laid out. Only the first time a sheet
  // shows a time: scrolling on every tap would move the row under the finger
  const scrolledToTime = useRef(false)
  useEffect(() => {
    if (value.allDay) scrolledToTime.current = false
  }, [value.allDay])
  const showSelectedTime = (): void => {
    if (scrolledToTime.current || value.allDay || selectedIndex < 0) return
    scrolledToTime.current = true
    const lead = allowAllDay ? 1 : 0
    timeScroll.current?.scrollTo({
      x: Math.max(0, (selectedIndex + lead - 1) * (CHIP_WIDTH + 6)),
      animated: false
    })
  }

  const today = startOfDay(Date.now())
  const dayText = new Date(value.dayStart).toLocaleDateString([], {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    year: new Date(value.dayStart).getFullYear() === new Date().getFullYear() ? undefined : 'numeric'
  })
  const relative = value.dayStart === today ? 'Today' : value.dayStart === addDays(today, 1) ? 'Tomorrow' : null

  const pick = (next: Partial<WhenValue>): void => {
    void Haptics.selectionAsync()
    onChange({ ...value, ...next })
  }

  const chip = (active: boolean): object => ({
    backgroundColor: active ? theme.accentSoft : theme.bgMain,
    borderColor: active ? theme.accent : theme.borderSubtle
  })
  const chipText = (active: boolean): object => ({ color: active ? theme.accentText : theme.textSecondary })

  return (
    <View style={styles.wrap}>
      <View style={styles.block}>
        <Text style={[styles.label, { color: theme.textSecondary }]}>Day</Text>
        <View style={[styles.dayRow, { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }]}>
          <Pressable
            onPress={() => pick({ dayStart: addDays(value.dayStart, -1) })}
            accessibilityRole="button"
            accessibilityLabel="Previous day"
            style={styles.stepBtn}
          >
            <ChevronLeft size={20} color={theme.textSecondary} />
          </Pressable>
          <View style={styles.dayTextWrap}>
            <Text numberOfLines={1} style={[styles.dayText, { color: theme.textPrimary }]}>
              {dayText}
            </Text>
            {relative && <Text style={[styles.dayRelative, { color: theme.accentText }]}>{relative}</Text>}
          </View>
          <Pressable
            onPress={() => pick({ dayStart: addDays(value.dayStart, 1) })}
            accessibilityRole="button"
            accessibilityLabel="Next day"
            style={styles.stepBtn}
          >
            <ChevronRight size={20} color={theme.textSecondary} />
          </Pressable>
        </View>
        <View style={styles.quickRow}>
          {[
            { label: 'Today', day: today },
            { label: 'Tomorrow', day: addDays(today, 1) },
            { label: 'Next week', day: addDays(value.dayStart, 7) }
          ].map((q) => (
            <Pressable
              key={q.label}
              onPress={() => pick({ dayStart: q.day })}
              accessibilityRole="button"
              style={[styles.quickChip, chip(q.label !== 'Next week' && q.day === value.dayStart)]}
            >
              <Text style={[styles.chipText, chipText(q.label !== 'Next week' && q.day === value.dayStart)]}>
                {q.label === 'Next week' ? '+1 week' : q.label}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>

      <View style={styles.block}>
        <Text style={[styles.label, { color: theme.textSecondary }]}>{startLabel}</Text>
        <ScrollView
          ref={timeScroll}
          horizontal
          onContentSizeChange={showSelectedTime}
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.chipRow}
        >
          {allowAllDay && (
            <Pressable
              onPress={() => pick({ allDay: true })}
              accessibilityRole="button"
              accessibilityState={{ selected: value.allDay }}
              style={[styles.timeChip, chip(value.allDay)]}
            >
              <Text style={[styles.chipText, chipText(value.allDay)]}>All day</Text>
            </Pressable>
          )}
          {slots.map((min) => {
            const active = !value.allDay && value.startMin === min
            return (
              <Pressable
                key={min}
                onPress={() => pick({ allDay: false, startMin: min })}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                style={[styles.timeChip, chip(active)]}
              >
                <Text style={[styles.chipText, chipText(active)]}>{timeLabel(min)}</Text>
              </Pressable>
            )
          })}
        </ScrollView>
      </View>

      {!value.allDay && showLength && (
        <View style={styles.block}>
          <Text style={[styles.label, { color: theme.textSecondary }]}>Length</Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.chipRow}
          >
            {durations.map((min) => {
              const active = value.durationMin === min
              return (
                <Pressable
                  key={min}
                  onPress={() => pick({ durationMin: min })}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  style={[styles.timeChip, chip(active)]}
                >
                  <Text style={[styles.chipText, chipText(active)]}>{durationLabel(min)}</Text>
                </Pressable>
              )
            })}
          </ScrollView>
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { gap: 12 },
  block: { gap: 6 },
  label: { fontSize: 12, fontWeight: '600' },
  dayRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 10,
    borderWidth: 1,
    height: 48
  },
  stepBtn: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  dayTextWrap: { flex: 1, alignItems: 'center' },
  dayText: { fontSize: 14.5, fontWeight: '700' },
  dayRelative: { fontSize: 11.5, fontWeight: '600' },
  quickRow: { flexDirection: 'row', gap: 6 },
  quickChip: {
    flex: 1,
    minHeight: 40,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center'
  },
  chipRow: { gap: 6 },
  timeChip: {
    width: CHIP_WIDTH,
    minHeight: 40,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center'
  },
  chipText: { fontSize: 12.5, fontWeight: '700', fontVariant: ['tabular-nums'] }
})
