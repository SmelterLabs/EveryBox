import React, { useCallback, useMemo, useState } from 'react'
import {
  Linking,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from 'react-native'
import { useFocusEffect, useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Clipboard from 'expo-clipboard'
import * as Haptics from 'expo-haptics'
import {
  Calendar as CalendarIcon,
  ChevronLeft,
  ChevronRight,
  Copy,
  Layers,
  MapPin,
  Plus,
  Settings,
  Trash2,
  Users,
  Video,
  X
} from 'lucide-react-native'
import { getThemeTokens, hexToRgba } from '@everybox/shared'
import { checkMailQuietly, syncCalendarsQuietly, useMobileStore } from '../../src/store/useMobileStore'
import type { MobileCalendarItem } from '../../src/data/demoData'
import { FocusPillStrip } from '../../src/components/FocusPillStrip'
import { AccountBadge } from '../../src/components/AccountBadge'

interface MergedEvent {
  primary: MobileCalendarItem
  occurrences: Array<{ accountId: string; color: string; name: string; email: string }>
}

const WEEK_DAYS = [
  { dow: 'M', num: 23, dots: ['#3B82F6'] },
  { dow: 'T', num: 24, dots: ['#3B82F6', '#34C77B'] },
  { dow: 'W', num: 25, dots: ['#E87A48'] },
  { dow: 'T', num: 26, dots: ['#3B82F6', '#34C77B', '#E87A48'], today: true },
  { dow: 'F', num: 27, dots: ['#3B82F6', '#34C77B'] },
  { dow: 'S', num: 28, dots: ['#E87A48'] },
  { dow: 'S', num: 29, dots: [] }
]

const DAY_OFFSET_OPTIONS = [
  { label: 'Today', offset: 0 },
  { label: 'Tomorrow', offset: 1 },
  { label: '+2d', offset: 2 },
  { label: '+3d', offset: 3 },
  { label: '+7d', offset: 7 }
] as const

const START_HOUR_OPTIONS = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18] as const

function formatHourLabel(hour: number): string {
  if (hour === 12) return '12 PM'
  return hour > 12 ? `${hour - 12} PM` : `${hour} AM`
}

function formatEventDate(startAt: number): string {
  return new Date(startAt).toLocaleDateString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric'
  })
}

function getTodayDateKey(): string {
  const d = new Date()
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

export default function CombinedCalendarScreen() {
  const router = useRouter()
  const insets = useSafeAreaInsets()

  const themeId = useMobileStore((s) => s.themeId)
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const accounts = useMobileStore((s) => s.accounts)
  const focusAccountId = useMobileStore((s) => s.focusAccountId)
  const calendarEvents = useMobileStore((s) => s.calendarEvents)
  const isCalendarSyncing = useMobileStore((s) => s.isCalendarSyncing)
  const createCalendarEvent = useMobileStore((s) => s.createCalendarEvent)
  const deleteCalendarEvent = useMobileStore((s) => s.deleteCalendarEvent)
  const triggerCalendarSync = useMobileStore((s) => s.triggerCalendarSync)
  const showToast = useMobileStore((s) => s.showToast)

  const [mode, setMode] = useState<'agenda' | '3day'>('agenda')
  const [merged, setMerged] = useState(true)
  const [selectedEvent, setSelectedEvent] = useState<MergedEvent | null>(null)
  const [weekOffset, setWeekOffset] = useState(0)
  const [selectedDayOffset, setSelectedDayOffset] = useState(0)
  const [todayKey, setTodayKey] = useState(getTodayDateKey)
  const [createOpen, setCreateOpen] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [newLocation, setNewLocation] = useState('')
  const [newNotes, setNewNotes] = useState('')
  const [newDayOffset, setNewDayOffset] = useState(0)
  const [newAllDay, setNewAllDay] = useState(false)
  const [newStartHour, setNewStartHour] = useState(9)
  const [newDurationMins, setNewDurationMins] = useState<30 | 60 | 120>(60)
  const [newAccountId, setNewAccountId] = useState<string>('')

  useFocusEffect(
    useCallback(() => {
      setTodayKey(getTodayDateKey())
      void syncCalendarsQuietly()
      void checkMailQuietly({ companionOnly: true })
    }, [])
  )

  const theme = getThemeTokens(themeId)
  const nowDate = useMemo(() => new Date(), [todayKey])
  const monthHeader = useMemo(() => {
    if (isDemoMode) return 'Nov 2026'
    const d = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + selectedDayOffset)
    return d.toLocaleDateString([], { month: 'short', year: 'numeric' })
  }, [isDemoMode, nowDate, selectedDayOffset])

  const liveWeekDays = useMemo(() => {
    if (isDemoMode) {
      return WEEK_DAYS.map((d, idx) => ({ ...d, offset: idx - 3 }))
    }
    const dowLetters = ['S', 'M', 'T', 'W', 'T', 'F', 'S']
    return [-2, -1, 0, 1, 2, 3, 4].map((delta) => {
      const offset = weekOffset * 7 + delta
      const d = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + offset)
      const dayStart = d.getTime()
      const dayEnd = dayStart + 86_400_000
      const colors = Array.from(
        new Set(
          calendarEvents
            .filter((ev) => ev.startAt < dayEnd && ev.endAt > dayStart)
            .map((ev) => ev.accountColor)
        )
      ).slice(0, 3)
      return {
        dow: dowLetters[d.getDay()],
        num: d.getDate(),
        dots: colors,
        today: offset === 0,
        offset
      }
    })
  }, [isDemoMode, nowDate, weekOffset, calendarEvents])

  const priorityRank = useMemo(
    () => new Map(accounts.map((a, idx) => [a.id, idx])),
    [accounts]
  )

  const scopedEvents = useMemo(
    () =>
      calendarEvents.filter(
        (ev) => focusAccountId === 'all' || ev.accountId === focusAccountId
      ),
    [calendarEvents, focusAccountId]
  )

  const combinedEvents = useMemo<MergedEvent[]>(() => {
    if (!merged) {
      return scopedEvents.map((ev) => ({
        primary: ev,
        occurrences: [
          {
            accountId: ev.accountId,
            color: ev.accountColor,
            name: ev.calendarName,
            email: ev.accountEmail
          }
        ]
      }))
    }
    const map = new Map<string, MergedEvent>()
    for (const ev of scopedEvents) {
      const key = `${ev.title.toLowerCase()}|${ev.startAt}|${ev.endAt}|${ev.allDay}`
      const occ = {
        accountId: ev.accountId,
        color: ev.accountColor,
        name: ev.calendarName,
        email: ev.accountEmail
      }
      const existing = map.get(key)
      if (!existing) {
        map.set(key, { primary: ev, occurrences: [occ] })
      } else {
        const curRank = priorityRank.get(existing.primary.accountId) ?? 99
        const newRank = priorityRank.get(ev.accountId) ?? 99
        if (newRank < curRank) existing.primary = ev
        existing.occurrences.push(occ)
        existing.occurrences.sort(
          (a, b) => (priorityRank.get(a.accountId) ?? 99) - (priorityRank.get(b.accountId) ?? 99)
        )
      }
    }
    return Array.from(map.values())
  }, [scopedEvents, merged, priorityRank])

  const eventsForDayOffset = (offset: number, timedOnly: boolean): MergedEvent[] => {
    const d = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + offset)
    const start = d.getTime()
    const end = start + 86_400_000
    return combinedEvents.filter((e) => {
      if (timedOnly && e.primary.allDay) return false
      if (!timedOnly && !e.primary.allDay) return false
      return e.primary.startAt < end && e.primary.endAt > start
    })
  }

  const allDayEvents = isDemoMode
    ? combinedEvents.filter((e) => e.primary.allDay)
    : eventsForDayOffset(selectedDayOffset, false)
  const thuTimed = isDemoMode
    ? combinedEvents.filter((e) => !e.primary.allDay && e.primary.dayKey === 'thu')
    : eventsForDayOffset(selectedDayOffset, true)
  const friTimed = isDemoMode
    ? combinedEvents.filter((e) => !e.primary.allDay && e.primary.dayKey === 'fri')
    : eventsForDayOffset(selectedDayOffset + 1, true)
  const satTimed = isDemoMode
    ? combinedEvents.filter((e) => !e.primary.allDay && e.primary.dayKey === 'sat')
    : eventsForDayOffset(selectedDayOffset + 2, true)

  const threeDayCols = useMemo(() => {
    if (isDemoMode) {
      return [
        { label: 'Thu 26', highlight: true, items: thuTimed },
        { label: 'Fri 27', highlight: false, items: friTimed },
        { label: 'Sat 28', highlight: false, items: satTimed }
      ]
    }
    return [0, 1, 2].map((delta) => {
      const off = selectedDayOffset + delta
      const d = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + off)
      const label = d.toLocaleDateString([], { weekday: 'short', day: 'numeric' })
      return {
        label,
        highlight: off === 0,
        items: delta === 0 ? thuTimed : delta === 1 ? friTimed : satTimed
      }
    })
  }, [isDemoMode, selectedDayOffset, nowDate, thuTimed, friTimed, satTimed])

  const nowTimeLabel = isDemoMode
    ? '9:41 AM'
    : nowDate.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

  const openCreateModal = () => {
    void Haptics.selectionAsync()
    const nextHour = Math.min(18, Math.max(8, new Date().getHours() + 1))
    const defaultOffset = DAY_OFFSET_OPTIONS.some((o) => o.offset === selectedDayOffset)
      ? selectedDayOffset
      : 0
    setNewDayOffset(defaultOffset)
    setNewAllDay(false)
    setNewStartHour(nextHour)
    setNewDurationMins(60)
    setNewAccountId(focusAccountId !== 'all' ? focusAccountId : accounts[0]?.id ?? '')
    setCreateOpen(true)
  }

  const handleSaveNewEvent = async () => {
    if (!newTitle.trim()) return
    const base = new Date()
    let startAt: number
    let endAt: number
    if (newAllDay) {
      const t = new Date(
        base.getFullYear(),
        base.getMonth(),
        base.getDate() + newDayOffset,
        0,
        0,
        0,
        0
      )
      startAt = t.getTime()
      endAt = startAt + 86_400_000
    } else {
      const t = new Date(
        base.getFullYear(),
        base.getMonth(),
        base.getDate() + newDayOffset,
        newStartHour,
        0,
        0,
        0
      )
      startAt = t.getTime()
      endAt = startAt + newDurationMins * 60_000
    }
    await createCalendarEvent({
      accountId: newAccountId || (focusAccountId !== 'all' ? focusAccountId : accounts[0]?.id),
      title: newTitle.trim(),
      startAt,
      endAt,
      allDay: newAllDay,
      location: newLocation.trim() || undefined,
      description: newNotes.trim() || undefined
    })
    setNewTitle('')
    setNewLocation('')
    setNewNotes('')
    setCreateOpen(false)
  }

  const activeSheetEvent = selectedEvent ?? thuTimed[0] ?? null

  // The button names the host it opens, so a lookalike meeting address is visible before the tap
  const meetingHost = (url?: string) => url?.match(/^https?:\/\/(?:[^@/?#]*@)?([^:/?#]+)/i)?.[1] ?? ''

  const handleJoinMeeting = (url?: string) => {
    if (!url) return
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    void Linking.openURL(url).catch(() => {
      showToast('Could not open meeting link')
    })
  }

  const handleCopyMeetingLink = async (url?: string) => {
    if (!url) return
    await Clipboard.setStringAsync(url)
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    showToast('Copied meeting link', undefined, 2400)
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.bgMain }]}>
      {/* Top App Bar */}
      <View
        style={[
          styles.topBar,
          { paddingTop: insets.top + 4, backgroundColor: theme.bgMain }
        ]}
      >
        <View style={styles.topLeft}>
          <View style={[styles.brandBadge, { backgroundColor: theme.accentSoft }]}>
            <CalendarIcon size={18} color={theme.accentText} strokeWidth={2.2} />
          </View>
          <Text style={[styles.screenTitle, { color: theme.textPrimary }]}>{monthHeader}</Text>
        </View>

        <View style={styles.topRight}>
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setWeekOffset(0)
              setSelectedDayOffset(0)
              showToast('Jumped to Today', undefined, 1600)
            }}
            style={[styles.todayPill, { borderColor: theme.borderStrong }]}
          >
            <Text style={[styles.todayText, { color: theme.textPrimary }]}>Today</Text>
          </Pressable>
          <Pressable
            onPress={openCreateModal}
            accessibilityLabel="Create calendar event"
            style={styles.iconBtn}
          >
            <Plus size={20} color={theme.textSecondary} strokeWidth={2.2} />
          </Pressable>
          <Pressable
            onPress={() => router.push('/settings')}
            accessibilityLabel="Accounts and Settings"
            style={styles.iconBtn}
          >
            <Settings size={20} color={theme.textSecondary} strokeWidth={2} />
          </Pressable>
        </View>
      </View>

      {/* Coupled Multi-Account Focus Pill Strip */}
      <FocusPillStrip showUnreadCounts={false} />

      {/* View Switcher (Agenda / 3-Day) + Merged vs. Raw Toggle */}
      <View
        style={[
          styles.controlsBar,
          { backgroundColor: theme.bgList, borderBottomColor: theme.borderSubtle }
        ]}
      >
        <View style={[styles.modeSeg, { backgroundColor: theme.bgElevated }]}>
          {(['agenda', '3day'] as const).map((m) => {
            const active = mode === m
            return (
              <Pressable
                key={m}
                onPress={() => {
                  void Haptics.selectionAsync()
                  setMode(m)
                }}
                style={[
                  styles.modeBtn,
                  { backgroundColor: active ? theme.bgMain : 'transparent' }
                ]}
              >
                <Text
                  style={[
                    styles.modeBtnText,
                    { color: active ? theme.textPrimary : theme.textMuted }
                  ]}
                >
                  {m === 'agenda' ? 'Agenda' : '3-Day'}
                </Text>
              </Pressable>
            )
          })}
        </View>

        <Pressable
          onPress={() => {
            void Haptics.selectionAsync()
            setMerged((v) => !v)
          }}
          accessibilityRole="switch"
          accessibilityState={{ checked: merged }}
          style={[
            styles.mergePill,
            {
              backgroundColor: merged ? theme.accentSoft : theme.bgElevated,
              borderColor: merged ? theme.accent : theme.borderStrong
            }
          ]}
        >
          <Layers size={14} color={merged ? theme.accentText : theme.textSecondary} />
          <Text
            style={[
              styles.mergeText,
              { color: merged ? theme.accentText : theme.textSecondary }
            ]}
          >
            {merged ? 'Merged' : 'Raw'}
          </Text>
        </Pressable>
      </View>

      {/* Week Day Strip with Prev / Next Week Navigation */}
      <View
        style={[
          styles.weekStrip,
          { backgroundColor: theme.bgList, borderBottomColor: theme.borderSubtle }
        ]}
      >
        {!isDemoMode && (
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setWeekOffset((w) => w - 1)
              setSelectedDayOffset((d) => d - 7)
            }}
            accessibilityLabel="Previous week"
            style={styles.weekNavBtn}
          >
            <ChevronLeft size={18} color={theme.textSecondary} />
          </Pressable>
        )}
        {liveWeekDays.map((d) => {
          const isSelected = !isDemoMode && d.offset === selectedDayOffset
          const highlight = isDemoMode ? d.today : isSelected || d.today
          return (
            <Pressable
              key={String(d.offset)}
              onPress={() => {
                if (!isDemoMode) {
                  void Haptics.selectionAsync()
                  setSelectedDayOffset(d.offset)
                }
              }}
              style={styles.dayCol}
            >
              <Text
                style={[
                  styles.dayDow,
                  { color: highlight ? theme.accentText : theme.textMuted }
                ]}
              >
                {d.dow}
              </Text>
              <View
                style={[
                  styles.dayNumCircle,
                  {
                    backgroundColor: isSelected
                      ? theme.accentBtn
                      : d.today
                        ? isDemoMode
                          ? theme.accentBtn
                          : theme.accentSoft
                        : 'transparent'
                  }
                ]}
              >
                <Text
                  style={[
                    styles.dayNumText,
                    {
                      color:
                        isSelected || (isDemoMode && d.today)
                          ? theme.onPrimary
                          : theme.textPrimary
                    }
                  ]}
                >
                  {d.num}
                </Text>
              </View>
              <View style={styles.dotRow}>
                {d.dots.map((dot, idx) => (
                  <View key={idx} style={[styles.dot, { backgroundColor: dot }]} />
                ))}
              </View>
            </Pressable>
          )
        })}
        {!isDemoMode && (
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setWeekOffset((w) => w + 1)
              setSelectedDayOffset((d) => d + 7)
            }}
            accessibilityLabel="Next week"
            style={styles.weekNavBtn}
          >
            <ChevronRight size={18} color={theme.textSecondary} />
          </Pressable>
        )}
      </View>

      {/* Pinned All-Day Strip */}
      {allDayEvents.length > 0 && (
        <View style={[styles.allDayStrip, { borderBottomColor: theme.borderSubtle }]}>
          <Text style={[styles.allDayLabel, { color: theme.textMuted }]}>ALL DAY</Text>
          <View style={styles.allDayList}>
            {allDayEvents.map((item) => (
              <Pressable
                key={item.primary.id}
                onPress={() => setSelectedEvent(item)}
                style={[
                  styles.allDayChip,
                  {
                    backgroundColor: hexToRgba(item.primary.accountColor, 0.14),
                    borderColor: hexToRgba(item.primary.accountColor, 0.34)
                  }
                ]}
              >
                <AccountBadge
                  icon={item.primary.accountIcon}
                  color={item.primary.accountColor}
                  size="xs"
                />
                <Text numberOfLines={1} style={[styles.allDayText, { color: theme.textPrimary }]}>
                  {item.primary.title}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>
      )}

      {/* Schedule Content */}
      <ScrollView
        style={styles.bodyScroll}
        contentContainerStyle={{ padding: 12, paddingBottom: 24 }}
        refreshControl={
          <RefreshControl
            refreshing={isCalendarSyncing}
            onRefresh={() => void triggerCalendarSync()}
            tintColor={theme.accent}
            colors={[theme.accent]}
          />
        }
      >
        {mode === 'agenda' ? (
          <>
            <View style={styles.nowLine}>
              <View style={[styles.nowDot, { backgroundColor: theme.accent }]} />
              <View style={[styles.nowRule, { backgroundColor: theme.accent }]} />
              <Text style={[styles.nowLabel, { color: theme.accentText }]}>{nowTimeLabel}</Text>
            </View>

            {thuTimed.length === 0 ? (
              <Text style={[styles.emptyCal, { color: theme.textMuted }]}>
                Your schedule is clear for the selected account today.
              </Text>
            ) : (
              thuTimed.map((item) => {
                const ev = item.primary
                return (
                  <Pressable
                    key={`${ev.id}-${item.occurrences.length}`}
                    onPress={() => {
                      void Haptics.selectionAsync()
                      setSelectedEvent(item)
                    }}
                    style={styles.agendaRow}
                  >
                    <View style={styles.timeCol}>
                      <Text style={[styles.timeStart, { color: theme.textPrimary }]}>
                        {ev.startLabel}
                      </Text>
                      <Text style={[styles.timeDur, { color: theme.textMuted }]}>
                        {ev.durationLabel}
                      </Text>
                    </View>
                    <View
                      style={[
                        styles.eventBlock,
                        {
                          backgroundColor: hexToRgba(ev.accountColor, 0.14),
                          borderColor: hexToRgba(ev.accountColor, 0.32)
                        }
                      ]}
                    >
                      <View style={styles.eventTop}>
                        <Text
                          numberOfLines={1}
                          style={[styles.eventTitle, { color: theme.textPrimary }]}
                        >
                          {ev.title}
                        </Text>
                        <View style={styles.occDots}>
                          {item.occurrences.map((o, i) => (
                            <View
                              key={`${o.accountId}-${i}`}
                              style={[styles.occDot, { backgroundColor: o.color }]}
                            />
                          ))}
                        </View>
                      </View>
                      <Text
                        numberOfLines={1}
                        style={[styles.eventSub, { color: theme.textSecondary }]}
                      >
                        {ev.location || ev.calendarName}
                        {!merged ? ` · ${ev.calendarName}` : ''}
                      </Text>
                    </View>
                  </Pressable>
                )
              })
            )}
          </>
        ) : (
          <View style={styles.threeDayGrid}>
            {threeDayCols.map((col) => (
              <View
                key={col.label}
                style={[styles.threeDayCol, { backgroundColor: theme.bgList }]}
              >
                <Text
                  style={[
                    styles.threeDayHdr,
                    { color: col.highlight ? theme.accentText : theme.textSecondary }
                  ]}
                >
                  {col.label}
                </Text>
                {col.items.map((item) => (
                  <Pressable
                    key={item.primary.id}
                    onPress={() => setSelectedEvent(item)}
                    style={[
                      styles.miniEv,
                      {
                        backgroundColor: hexToRgba(item.primary.accountColor, 0.16),
                        borderColor: hexToRgba(item.primary.accountColor, 0.34)
                      }
                    ]}
                  >
                    <Text
                      numberOfLines={2}
                      style={[styles.miniEvTitle, { color: theme.textPrimary }]}
                    >
                      {item.primary.title}
                    </Text>
                    <Text style={[styles.miniEvTime, { color: theme.textMuted }]}>
                      {item.primary.startLabel}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ))}
          </View>
        )}
      </ScrollView>

      {/* Docked Next-Meeting Quick Sheet */}
      {activeSheetEvent && (
        <View
          style={[
            styles.dockedSheet,
            {
              backgroundColor: theme.bgElevated,
              borderTopColor: activeSheetEvent.primary.accountColor
            }
          ]}
        >
          <View style={styles.sheetHandleRow}>
            <View style={[styles.sheetHandle, { backgroundColor: theme.textMuted }]} />
          </View>
          <View style={styles.sheetBody}>
            <View style={styles.sheetTitleRow}>
              <View
                style={[
                  styles.titleDot,
                  { backgroundColor: activeSheetEvent.primary.accountColor }
                ]}
              />
              <Text
                numberOfLines={1}
                style={[styles.sheetTitle, { color: theme.textPrimary }]}
              >
                {activeSheetEvent.primary.title}
              </Text>
            </View>
            <Text style={[styles.sheetTime, { color: theme.textSecondary }]}>
              {formatEventDate(activeSheetEvent.primary.startAt)} ·{' '}
              {activeSheetEvent.primary.allDay
                ? 'All day'
                : `${activeSheetEvent.primary.startLabel}${
                    activeSheetEvent.primary.endLabel ? ` – ${activeSheetEvent.primary.endLabel}` : ''
                  } (${activeSheetEvent.primary.durationLabel})`}
            </Text>

            <View style={styles.sheetActions}>
              {activeSheetEvent.primary.meetingUrl ? (
                <>
                  <Pressable
                    onPress={() => handleJoinMeeting(activeSheetEvent.primary.meetingUrl)}
                    style={[styles.joinBtn, { backgroundColor: theme.accentBtn }]}
                  >
                    <Video size={17} color={theme.onPrimary} strokeWidth={2.2} />
                    <Text style={[styles.joinBtnText, { color: theme.onPrimary }]}>
                      Join on {meetingHost(activeSheetEvent.primary.meetingUrl)}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => void handleCopyMeetingLink(activeSheetEvent.primary.meetingUrl)}
                    accessibilityLabel="Copy meeting link"
                    style={[styles.copyLinkBtn, { backgroundColor: theme.bgMain }]}
                  >
                    <Copy size={18} color={theme.textPrimary} />
                  </Pressable>
                </>
              ) : (
                <View style={styles.locRow}>
                  <MapPin size={15} color={theme.textMuted} />
                  <Text style={[styles.sheetMeta, { color: theme.textSecondary }]}>
                    {activeSheetEvent.primary.location || 'No location specified'}
                  </Text>
                </View>
              )}
            </View>

            <View style={styles.sheetMetaBlock}>
              <View style={styles.sheetMetaRow}>
                <View style={styles.occDots}>
                  {activeSheetEvent.occurrences.map((o, idx) => (
                    <View
                      key={`${o.accountId}-${idx}`}
                      style={[styles.occDot, { backgroundColor: o.color }]}
                    />
                  ))}
                </View>
                <Text style={[styles.sheetMeta, { color: theme.textSecondary }]}>
                  {activeSheetEvent.occurrences.length > 1
                    ? `Merged · ${activeSheetEvent.occurrences.map((o) => o.name).join(' & ')} calendars`
                    : `${activeSheetEvent.occurrences[0]?.name} calendar`}
                </Text>
              </View>
              {activeSheetEvent.primary.attendees.length > 0 && (
                <View style={styles.sheetMetaRow}>
                  <Users size={13} color={theme.textMuted} />
                  <Text numberOfLines={1} style={[styles.sheetMeta, { color: theme.textSecondary }]}>
                    {activeSheetEvent.primary.attendees.map((a) => a.name || a.email).join(', ')} (
                    {activeSheetEvent.primary.attendees.length})
                  </Text>
                </View>
              )}
            </View>
          </View>
        </View>
      )}

      {/* Full Event Detail Modal when tapped explicitly */}
      <Modal
        visible={Boolean(selectedEvent)}
        transparent
        animationType="slide"
        onRequestClose={() => setSelectedEvent(null)}
      >
        <Pressable
          style={styles.modalScrim}
          onPress={() => setSelectedEvent(null)}
        >
          <Pressable
            onPress={(e) => e.stopPropagation()}
            style={[
              styles.modalSheet,
              {
                backgroundColor: theme.bgElevated,
                borderTopColor: selectedEvent?.primary.accountColor || theme.accent,
                paddingBottom: Math.max(20, insets.bottom + 12)
              }
            ]}
          >
            <View style={styles.modalHeader}>
              <Text style={[styles.modalTitle, { color: theme.textPrimary }]}>
                {selectedEvent?.primary.title}
              </Text>
              <Pressable
                onPress={() => setSelectedEvent(null)}
                accessibilityLabel="Close event details"
                style={styles.iconBtn}
              >
                <X size={20} color={theme.textSecondary} />
              </Pressable>
            </View>
            <Text style={[styles.sheetTime, { color: theme.textSecondary, marginBottom: 14 }]}>
              {selectedEvent ? formatEventDate(selectedEvent.primary.startAt) : ''} ·{' '}
              {selectedEvent?.primary.allDay
                ? 'All day'
                : `${selectedEvent?.primary.startLabel ?? ''}${
                    selectedEvent?.primary.endLabel ? ` – ${selectedEvent.primary.endLabel}` : ''
                  } · ${selectedEvent?.primary.durationLabel ?? ''}`}
            </Text>
            {selectedEvent?.primary.description && (
              <Text style={[styles.modalDesc, { color: theme.textPrimary }]}>
                {selectedEvent.primary.description}
              </Text>
            )}
            {selectedEvent?.primary.meetingUrl && (
              <View style={[styles.sheetActions, { marginTop: 16 }]}>
                <Pressable
                  onPress={() => handleJoinMeeting(selectedEvent.primary.meetingUrl)}
                  style={[styles.joinBtn, { backgroundColor: theme.accentBtn }]}
                >
                  <Video size={17} color={theme.onPrimary} />
                  <Text style={[styles.joinBtnText, { color: theme.onPrimary }]}>
                    Join on {meetingHost(selectedEvent.primary.meetingUrl)}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => void handleCopyMeetingLink(selectedEvent.primary.meetingUrl)}
                  style={[styles.copyLinkBtn, { backgroundColor: theme.bgMain }]}
                >
                  <Copy size={18} color={theme.textPrimary} />
                </Pressable>
              </View>
            )}
            {!isDemoMode && selectedEvent && !selectedEvent.primary.readOnly && (
              <Pressable
                onPress={() => {
                  deleteCalendarEvent(selectedEvent.primary.id)
                  setSelectedEvent(null)
                }}
                style={[
                  styles.joinBtn,
                  { backgroundColor: theme.dangerSoft, marginTop: 14, flex: 0 }
                ]}
              >
                <Trash2 size={16} color={theme.danger} />
                <Text style={[styles.joinBtnText, { color: theme.danger }]}>Delete Event</Text>
              </Pressable>
            )}
          </Pressable>
        </Pressable>
      </Modal>

      {/* Create Event Modal */}
      <Modal
        visible={createOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setCreateOpen(false)}
      >
        <Pressable style={styles.modalScrim} onPress={() => setCreateOpen(false)}>
          <Pressable
            onPress={(e) => e.stopPropagation()}
            style={[
              styles.modalSheet,
              {
                backgroundColor: theme.bgElevated,
                borderTopColor: theme.accent,
                paddingBottom: Math.max(20, insets.bottom + 14),
                gap: 12
              }
            ]}
          >
            <View style={styles.modalHeader}>
              <Text style={[styles.modalTitle, { color: theme.textPrimary }]}>New Event</Text>
              <Pressable onPress={() => setCreateOpen(false)} style={styles.iconBtn}>
                <X size={20} color={theme.textSecondary} />
              </Pressable>
            </View>

            <ScrollView
              showsVerticalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ gap: 12 }}
              style={{ maxHeight: '85%' }}
            >
              <TextInput
                value={newTitle}
                onChangeText={setNewTitle}
                placeholder="Event title"
                placeholderTextColor={theme.textMuted}
                style={{
                  height: 44,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.borderStrong,
                  backgroundColor: theme.bgMain,
                  color: theme.textPrimary,
                  paddingHorizontal: 12,
                  fontSize: 15
                }}
              />

              {/* Account Selector (when multiple accounts exist) */}
              {accounts.length > 1 && (
                <View style={{ gap: 6 }}>
                  <Text style={[styles.pickerLabel, { color: theme.textSecondary }]}>Calendar</Text>
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={{ gap: 8 }}
                  >
                    {accounts.map((acc) => {
                      const active = (newAccountId || accounts[0]?.id) === acc.id
                      return (
                        <Pressable
                          key={acc.id}
                          onPress={() => {
                            void Haptics.selectionAsync()
                            setNewAccountId(acc.id)
                          }}
                          style={[
                            styles.pickerPill,
                            {
                              backgroundColor: active ? theme.accentSoft : theme.bgMain,
                              borderColor: active ? theme.accent : theme.borderSubtle,
                              borderWidth: 1,
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 6
                            }
                          ]}
                        >
                          <AccountBadge icon={acc.icon} color={acc.color} size="xs" />
                          <Text
                            style={{
                              fontSize: 12.5,
                              fontWeight: '700',
                              color: active ? theme.accentText : theme.textSecondary
                            }}
                          >
                            {acc.name}
                          </Text>
                        </Pressable>
                      )
                    })}
                  </ScrollView>
                </View>
              )}

              {/* Day Picker */}
              <View style={{ gap: 6 }}>
                <Text style={[styles.pickerLabel, { color: theme.textSecondary }]}>Day</Text>
                <View style={{ flexDirection: 'row', gap: 6 }}>
                  {DAY_OFFSET_OPTIONS.map((opt) => {
                    const active = newDayOffset === opt.offset
                    return (
                      <Pressable
                        key={opt.label}
                        onPress={() => {
                          void Haptics.selectionAsync()
                          setNewDayOffset(opt.offset)
                        }}
                        style={{
                          flex: 1,
                          paddingVertical: 9,
                          borderRadius: 10,
                          alignItems: 'center',
                          backgroundColor: active ? theme.accentSoft : theme.bgMain,
                          borderWidth: 1,
                          borderColor: active ? theme.accent : theme.borderSubtle
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: '700',
                            color: active ? theme.accentText : theme.textSecondary
                          }}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    )
                  })}
                </View>
              </View>

              {/* Start Time / All-Day Picker */}
              <View style={{ gap: 6 }}>
                <Text style={[styles.pickerLabel, { color: theme.textSecondary }]}>Time</Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={{ gap: 6 }}
                >
                  <Pressable
                    onPress={() => {
                      void Haptics.selectionAsync()
                      setNewAllDay(true)
                    }}
                    style={[
                      styles.pickerPill,
                      {
                        backgroundColor: newAllDay ? theme.accentSoft : theme.bgMain,
                        borderWidth: 1,
                        borderColor: newAllDay ? theme.accent : theme.borderSubtle
                      }
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 12.5,
                        fontWeight: '700',
                        color: newAllDay ? theme.accentText : theme.textSecondary
                      }}
                    >
                      All day
                    </Text>
                  </Pressable>
                  {START_HOUR_OPTIONS.map((hr) => {
                    const active = !newAllDay && newStartHour === hr
                    return (
                      <Pressable
                        key={hr}
                        onPress={() => {
                          void Haptics.selectionAsync()
                          setNewAllDay(false)
                          setNewStartHour(hr)
                        }}
                        style={[
                          styles.pickerPill,
                          {
                            backgroundColor: active ? theme.accentSoft : theme.bgMain,
                            borderWidth: 1,
                            borderColor: active ? theme.accent : theme.borderSubtle
                          }
                        ]}
                      >
                        <Text
                          style={{
                            fontSize: 12.5,
                            fontWeight: '700',
                            color: active ? theme.accentText : theme.textSecondary
                          }}
                        >
                          {formatHourLabel(hr)}
                        </Text>
                      </Pressable>
                    )
                  })}
                </ScrollView>
              </View>

              {!newAllDay && (
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  {([30, 60, 120] as const).map((mins) => (
                    <Pressable
                      key={mins}
                      onPress={() => {
                        void Haptics.selectionAsync()
                        setNewDurationMins(mins)
                      }}
                      style={{
                        flex: 1,
                        paddingVertical: 8,
                        borderRadius: 10,
                        alignItems: 'center',
                        backgroundColor: newDurationMins === mins ? theme.accentSoft : theme.bgMain,
                        borderWidth: 1,
                        borderColor: newDurationMins === mins ? theme.accent : theme.borderSubtle
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 12.5,
                          fontWeight: '700',
                          color: newDurationMins === mins ? theme.accentText : theme.textSecondary
                        }}
                      >
                        {mins === 30 ? '30 min' : mins === 60 ? '1 hour' : '2 hours'}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              )}

              <TextInput
                value={newLocation}
                onChangeText={setNewLocation}
                placeholder="Location or video meeting link (optional)"
                placeholderTextColor={theme.textMuted}
                style={{
                  height: 44,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.borderStrong,
                  backgroundColor: theme.bgMain,
                  color: theme.textPrimary,
                  paddingHorizontal: 12,
                  fontSize: 14
                }}
              />

              <TextInput
                value={newNotes}
                onChangeText={setNewNotes}
                placeholder="Notes (optional)"
                placeholderTextColor={theme.textMuted}
                style={{
                  height: 44,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.borderStrong,
                  backgroundColor: theme.bgMain,
                  color: theme.textPrimary,
                  paddingHorizontal: 12,
                  fontSize: 14
                }}
              />

              <Pressable
                onPress={() => void handleSaveNewEvent()}
                style={[styles.joinBtn, { backgroundColor: theme.accentBtn, flex: 0 }]}
              >
                <Text style={[styles.joinBtnText, { color: theme.onPrimary }]}>Save Event</Text>
              </Pressable>
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingBottom: 6
  },
  topLeft: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  brandBadge: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center'
  },
  screenTitle: { fontSize: 21, fontWeight: '700', letterSpacing: -0.3 },
  topRight: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  todayPill: {
    height: 34,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 4
  },
  todayText: { fontSize: 13, fontWeight: '600' },
  iconBtn: {
    width: 48,
    height: 48,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  controlsBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1
  },
  modeSeg: {
    flexDirection: 'row',
    borderRadius: 10,
    padding: 3
  },
  modeBtn: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 8
  },
  modeBtnText: { fontSize: 13, fontWeight: '600' },
  mergePill: {
    height: 36,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6
  },
  mergeText: { fontSize: 13, fontWeight: '600' },
  weekStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 4,
    paddingVertical: 8,
    borderBottomWidth: 1
  },
  weekNavBtn: {
    width: 34,
    height: 44,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  pickerLabel: {
    fontSize: 12,
    fontWeight: '600'
  },
  pickerPill: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center'
  },
  dayCol: { flex: 1, alignItems: 'center', gap: 3 },
  dayDow: { fontSize: 11.5, fontWeight: '600' },
  dayNumCircle: {
    width: 28,
    height: 28,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  dayNumText: { fontSize: 13, fontWeight: '700', fontVariant: ['tabular-nums'] },
  dotRow: { flexDirection: 'row', gap: 3, height: 5 },
  dot: { width: 5, height: 5, borderRadius: 999 },
  allDayStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1
  },
  allDayLabel: { fontSize: 11.5, fontWeight: '700' },
  allDayList: { flex: 1, flexDirection: 'row', gap: 8 },
  allDayChip: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1
  },
  allDayText: { fontSize: 12.5, fontWeight: '600', flex: 1 },
  bodyScroll: { flex: 1 },
  nowLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 10
  },
  nowDot: { width: 8, height: 8, borderRadius: 999 },
  nowRule: { flex: 1, height: 1.5, opacity: 0.7 },
  nowLabel: { fontSize: 12, fontWeight: '700', fontVariant: ['tabular-nums'] },
  emptyCal: { textAlign: 'center', marginTop: 28, fontSize: 13.5 },
  agendaRow: { flexDirection: 'row', gap: 10, marginBottom: 10 },
  timeCol: { width: 64, paddingTop: 8, alignItems: 'flex-end' },
  timeStart: { fontSize: 12.5, fontWeight: '700', fontVariant: ['tabular-nums'] },
  timeDur: { fontSize: 11.5, fontVariant: ['tabular-nums'] },
  eventBlock: {
    flex: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: 1
  },
  eventTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8
  },
  eventTitle: { fontSize: 14, fontWeight: '700', flex: 1 },
  occDots: { flexDirection: 'row', gap: 4, alignItems: 'center' },
  occDot: { width: 8, height: 8, borderRadius: 999 },
  eventSub: { fontSize: 12.5, marginTop: 3 },
  threeDayGrid: { flexDirection: 'row', gap: 8 },
  threeDayCol: { flex: 1, borderRadius: 10, padding: 8, minHeight: 200 },
  threeDayHdr: { fontSize: 12.5, fontWeight: '700', marginBottom: 8 },
  miniEv: { padding: 7, borderRadius: 8, borderWidth: 1, marginBottom: 6 },
  miniEvTitle: { fontSize: 12, fontWeight: '700' },
  miniEvTime: { fontSize: 11.5, marginTop: 2, fontVariant: ['tabular-nums'] },
  dockedSheet: { borderTopWidth: 3 },
  sheetHandleRow: { alignItems: 'center', paddingTop: 7, paddingBottom: 3 },
  sheetHandle: { width: 32, height: 4, borderRadius: 999, opacity: 0.4 },
  sheetBody: { paddingHorizontal: 16, paddingBottom: 12 },
  sheetTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  titleDot: { width: 10, height: 10, borderRadius: 999 },
  sheetTitle: { fontSize: 16, fontWeight: '700', flex: 1 },
  sheetTime: { fontSize: 12.5, marginTop: 3, fontVariant: ['tabular-nums'] },
  sheetActions: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 10 },
  joinBtn: {
    flex: 1,
    height: 48,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8
  },
  joinBtnText: { fontSize: 14, fontWeight: '700' },
  copyLinkBtn: {
    width: 48,
    height: 48,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center'
  },
  locRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  sheetMetaBlock: { marginTop: 10, gap: 5 },
  sheetMetaRow: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  sheetMeta: { fontSize: 12.5, flex: 1 },
  modalScrim: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.55)',
    justifyContent: 'flex-end'
  },
  modalSheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: 3,
    paddingHorizontal: 20,
    paddingTop: 14
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between'
  },
  modalTitle: { fontSize: 18, fontWeight: '700', flex: 1 },
  modalDesc: { fontSize: 14, lineHeight: 21 }
})
