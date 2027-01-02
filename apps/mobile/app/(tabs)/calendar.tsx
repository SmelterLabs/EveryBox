import React, { useCallback, useMemo, useState } from 'react'
import { Alert, Linking, Modal, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useFocusEffect, useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Clipboard from 'expo-clipboard'
import * as Haptics from 'expo-haptics'
import {
  Calendar as CalendarIcon,
  CalendarPlus,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Layers,
  Lock,
  Mail,
  MapPin,
  Paperclip,
  Pencil,
  Plus,
  Settings,
  Sparkles,
  Trash2,
  Users,
  Video,
  X
} from 'lucide-react-native'
import { useAccountScope } from '../../src/store/useWorkflowStore'
import { accountInScope } from '../../src/data/workflowLogic'
import { offerCompose } from '../../src/data/composeHandoff'
import {
  buildEmailAttendeesDraft,
  buildMeetingPrepDossier,
  getThemeTokens,
  hexToRgba,
  type MeetingPrepAttachment
} from '@everybox/shared'
import { checkMailQuietly, syncCalendarsQuietly, useFirstDayOfWeek, useMobileStore } from '../../src/store/useMobileStore'
import type { MobileCalendarItem } from '../../src/data/demoData'
import {
  addDays,
  addMonths,
  formatTimeRange,
  isOnDay,
  meetingLink,
  meetingState,
  startOfDay,
  weekDays,
  type CalendarViewMode
} from '../../src/data/calendarLogic'
import { FocusPillStrip } from '../../src/components/FocusPillStrip'
import { AccountBadge } from '../../src/components/AccountBadge'
import { useLayoutMode } from '../../src/components/useLayoutMode'
import { EventFormSheet, type EventFormInitial, type EventFormValues } from '../../src/components/calendar/EventFormSheet'
import { MonthGrid } from '../../src/components/calendar/MonthGrid'
import { WeekGrid, type GridEvent } from '../../src/components/calendar/WeekGrid'

interface MergedEvent {
  primary: MobileCalendarItem
  occurrences: Array<{ accountId: string; color: string; name: string; email: string }>
}

interface MergedGridEvent extends GridEvent {
  merged: MergedEvent
}

const VIEW_MODES: Array<{ key: CalendarViewMode; label: string }> = [
  { key: 'agenda', label: 'Agenda' },
  { key: '3day', label: '3-Day' },
  { key: 'week', label: 'Week' },
  { key: 'month', label: 'Month' }
]

function getTodayDateKey(): string {
  const d = new Date()
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

function dayHeading(dayStart: number, today: number): string {
  const text = new Date(dayStart).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })
  if (dayStart === today) return `Today · ${text}`
  if (dayStart === addDays(today, 1)) return `Tomorrow · ${text}`
  return text
}

export default function CombinedCalendarScreen() {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const { mode: layout } = useLayoutMode()
  const wide = layout !== 'compact'

  const themeId = useMobileStore((s) => s.themeId)
  const accounts = useMobileStore((s) => s.accounts)
  const focusAccountId = useMobileStore((s) => s.focusAccountId)
  const accountScope = useAccountScope()
  const calendarEvents = useMobileStore((s) => s.calendarEvents)
  const threads = useMobileStore((s) => s.threads)
  const isCalendarSyncing = useMobileStore((s) => s.isCalendarSyncing)
  const createCalendarEvent = useMobileStore((s) => s.createCalendarEvent)
  const updateCalendarEvent = useMobileStore((s) => s.updateCalendarEvent)
  const deleteCalendarEvent = useMobileStore((s) => s.deleteCalendarEvent)
  const addImplicitEvent = useMobileStore((s) => s.addImplicitEvent)
  const triggerCalendarSync = useMobileStore((s) => s.triggerCalendarSync)
  const showToast = useMobileStore((s) => s.showToast)

  const firstDay = useFirstDayOfWeek()

  const [mode, setMode] = useState<CalendarViewMode>('agenda')
  const [merged, setMerged] = useState(true)
  const [selectedEvent, setSelectedEvent] = useState<MergedEvent | null>(null)
  const [todayKey, setTodayKey] = useState(getTodayDateKey)
  const [selectedDay, setSelectedDay] = useState(() => startOfDay(Date.now()))
  const [form, setForm] = useState<{
    mode: 'create' | 'edit'
    initial: EventFormInitial
    event?: MobileCalendarItem
  } | null>(null)
  const [addingFoundId, setAddingFoundId] = useState<string | null>(null)

  useFocusEffect(
    useCallback(() => {
      setTodayKey(getTodayDateKey())
      void syncCalendarsQuietly()
      void checkMailQuietly({ companionOnly: true })
    }, [])
  )

  const theme = getThemeTokens(themeId)

  const selectedMeetingPrep = useMemo(() => {
    if (!selectedEvent) return null
    const scopedThreads = threads.filter((t) => accountInScope(t.accountId, focusAccountId, accountScope))
    const scopedPastEvents = calendarEvents.filter((ev) =>
      accountInScope(ev.accountId, focusAccountId, accountScope)
    )
    const candidateAttachments: MeetingPrepAttachment[] = []
    for (const t of scopedThreads) {
      for (const m of t.messages) {
        if (!m.attachments || m.attachments.length === 0) continue
        for (let idx = 0; idx < m.attachments.length; idx++) {
          const att = m.attachments[idx]
          candidateAttachments.push({
            id: att.id || `${m.id}-att-${idx}`,
            messageId: m.id,
            threadId: t.id,
            accountId: t.accountId,
            accountColor: t.accountColor,
            filename: att.filename,
            mimeType: att.mimeType || 'application/octet-stream',
            size: att.size || 0,
            date: t.lastMessageAt,
            senderEmail: m.fromEmail || t.latestFrom.email,
            senderName: m.fromName || t.latestFrom.name,
            threadSubject: t.subject
          })
        }
      }
    }
    return buildMeetingPrepDossier({
      event: selectedEvent.primary,
      ownAccountEmails: accounts.map((a) => a.email),
      candidateThreads: scopedThreads.map((t) => ({
        id: t.id,
        accountId: t.accountId,
        accountColor: t.accountColor,
        accountIcon: t.accountIcon,
        accountEmail: t.accountEmail,
        subject: t.subject,
        snippet: t.snippet,
        participants: [
          t.latestFrom,
          ...t.messages.flatMap((m) => [
            { name: m.fromName, email: m.fromEmail },
            ...(m.toAddresses || []).map((a) => ({ name: a.name || '', email: a.email })),
            ...(m.ccAddresses || []).map((a) => ({ name: a.name || '', email: a.email }))
          ])
        ],
        latestFrom: t.latestFrom,
        lastMessageAt: t.lastMessageAt,
        messageCount: t.messageCount,
        isRead: t.isRead,
        hasAttachments: t.hasAttachments,
        folderRole: t.folderRole
      })),
      candidateAttachments,
      candidatePastEvents: scopedPastEvents,
      maxThreads: 4,
      maxAttachments: 4,
      maxPastMeetings: 2
    })
  }, [selectedEvent, accounts, threads, calendarEvents, focusAccountId, accountScope])

  const selectedEmailDraft = useMemo(() => {
    if (!selectedEvent) return null
    return buildEmailAttendeesDraft(
      selectedEvent.primary,
      accounts.map((a) => a.email)
    )
  }, [selectedEvent, accounts])
  // Recomputed when the screen is shown on a new day
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const today = useMemo(() => startOfDay(Date.now()), [todayKey])
  const selectedIsToday = selectedDay === today

  const priorityRank = useMemo(() => new Map(accounts.map((a, idx) => [a.id, idx])), [accounts])

  const scopedEvents = useMemo(
    () => calendarEvents.filter((ev) => accountInScope(ev.accountId, focusAccountId, accountScope)),
    [calendarEvents, focusAccountId, accountScope]
  )

  const combinedEvents = useMemo<MergedEvent[]>(() => {
    if (!merged) {
      return scopedEvents.map((ev) => ({
        primary: ev,
        occurrences: [{ accountId: ev.accountId, color: ev.accountColor, name: ev.calendarName, email: ev.accountEmail }]
      }))
    }
    const map = new Map<string, MergedEvent>()
    for (const ev of scopedEvents) {
      const key = `${ev.title.toLowerCase()}|${ev.startAt}|${ev.endAt}|${ev.allDay}`
      const occ = { accountId: ev.accountId, color: ev.accountColor, name: ev.calendarName, email: ev.accountEmail }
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

  const gridEvents = useMemo<MergedGridEvent[]>(
    () =>
      combinedEvents.map((m) => ({
        id: `${m.primary.id}|${m.primary.accountId}`,
        title: m.primary.title,
        startAt: m.primary.startAt,
        endAt: m.primary.endAt,
        allDay: m.primary.allDay,
        color: m.primary.accountColor,
        startLabel: m.primary.startLabel,
        off: meetingState(m.primary)?.off,
        merged: m
      })),
    [combinedEvents]
  )

  const eventsOn = useCallback(
    (dayStart: number, kind: 'timed' | 'allDay'): MergedEvent[] =>
      combinedEvents
        .filter((e) => (kind === 'allDay') === e.primary.allDay && isOnDay(e.primary, dayStart))
        .sort((a, b) => a.primary.startAt - b.primary.startAt),
    [combinedEvents]
  )

  const stripDays = useMemo(() => weekDays(selectedDay, firstDay), [selectedDay, firstDay])
  const stripDots = useMemo(
    () =>
      stripDays.map((day) =>
        Array.from(new Set(scopedEvents.filter((ev) => isOnDay(ev, day)).map((ev) => ev.accountColor))).slice(0, 3)
      ),
    [stripDays, scopedEvents]
  )

  const allDayEvents = eventsOn(selectedDay, 'allDay')
  const dayTimed = eventsOn(selectedDay, 'timed')
  const threeDayCols = [0, 1, 2].map((delta) => {
    const day = addDays(selectedDay, delta)
    return {
      day,
      label: new Date(day).toLocaleDateString([], { weekday: 'short', day: 'numeric' }),
      highlight: day === today,
      items: eventsOn(day, 'timed')
    }
  })

  // Meetings the desktop found in email text that are not on the calendar yet
  const foundEvents = useMemo(
    () =>
      threads
        .filter(
          (t) =>
            t.implicitEvent &&
            !t.implicitEvent.addedEventId &&
            t.folderRole !== 'trash' &&
            t.folderRole !== 'junk' &&
            accountInScope(t.accountId, focusAccountId, accountScope) &&
            Date.parse(t.implicitEvent.startIso) >= today
        )
        .sort((a, b) => Date.parse(a.implicitEvent!.startIso) - Date.parse(b.implicitEvent!.startIso))
        .slice(0, 5),
    [threads, focusAccountId, accountScope, today]
  )

  const headerTitle = useMemo(() => {
    if (mode === 'week') {
      const first = new Date(stripDays[0])
      const last = new Date(stripDays[6])
      const a = first.toLocaleDateString([], { month: 'short', day: 'numeric' })
      const b = last.toLocaleDateString(
        [],
        first.getMonth() === last.getMonth() ? { day: 'numeric' } : { month: 'short', day: 'numeric' }
      )
      return `${a} – ${b}`
    }
    return new Date(selectedDay).toLocaleDateString([], { month: mode === 'month' ? 'long' : 'short', year: 'numeric' })
  }, [mode, selectedDay, stripDays])

  const step = (direction: 1 | -1): void => {
    void Haptics.selectionAsync()
    setSelectedDay((day) => (mode === 'month' ? addMonths(day, direction) : addDays(day, 7 * direction)))
  }
  const stepLabel = mode === 'month' ? 'month' : 'week'

  const openCreate = (): void => {
    void Haptics.selectionAsync()
    // The next whole hour today; nine in the morning on any other day
    const hour = selectedIsToday ? Math.min(22, new Date().getHours() + 1) : 9
    const d = new Date(selectedDay)
    const startAt = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour).getTime()
    setForm({
      mode: 'create',
      initial: {
        startAt,
        endAt: startAt + 3_600_000,
        accountId: focusAccountId !== 'all' ? focusAccountId : accounts[0]?.id
      }
    })
  }

  const openEdit = (ev: MobileCalendarItem): void => {
    setSelectedEvent(null)
    setForm({
      mode: 'edit',
      event: ev,
      initial: {
        title: ev.title,
        startAt: ev.startAt,
        endAt: ev.endAt,
        allDay: ev.allDay,
        location: ev.location || '',
        description: ev.description || ''
      }
    })
  }

  const submitForm = async (values: EventFormValues): Promise<boolean> => {
    if (!form) return false
    if (form.mode === 'edit' && form.event) {
      const saved = await updateCalendarEvent(form.event.id, {
        title: values.title,
        startAt: values.startAt,
        endAt: values.endAt,
        allDay: values.allDay,
        location: values.location,
        description: values.description
      })
      if (saved) setSelectedDay(startOfDay(values.startAt))
      return saved
    }
    const created = await createCalendarEvent({
      accountId: values.accountId || (focusAccountId !== 'all' ? focusAccountId : accounts[0]?.id),
      title: values.title,
      startAt: values.startAt,
      endAt: values.endAt,
      allDay: values.allDay,
      location: values.location || undefined,
      description: values.description || undefined,
      recurrence: values.recurrence
    })
    if (created) setSelectedDay(startOfDay(values.startAt))
    return created
  }

  const confirmDelete = (ev: MobileCalendarItem): void => {
    const looksRecurring =
      Boolean(ev.remoteId) &&
      calendarEvents.filter((e) => e.accountId === ev.accountId && e.remoteId === ev.remoteId).length > 1
    Alert.alert(
      looksRecurring ? 'Delete this occurrence?' : 'Delete this event?',
      looksRecurring
        ? `Only this date of "${ev.title}" will be removed from the ${ev.calendarName} calendar.`
        : `"${ev.title}" will be removed from the ${ev.calendarName} calendar.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => {
            setSelectedEvent(null)
            void deleteCalendarEvent(ev.id).then((outcome) => {
              if (outcome === 'series_confirm_required') {
                Alert.alert(
                  'Delete entire series?',
                  `"${ev.title}" repeats and cannot be removed one date at a time. Deleting it will remove all dates in the series from the ${ev.calendarName} calendar.`,
                  [
                    { text: 'Cancel', style: 'cancel' },
                    {
                      text: 'Delete series',
                      style: 'destructive',
                      onPress: () => {
                        void deleteCalendarEvent(ev.id, { allowSeriesDelete: true })
                      }
                    }
                  ]
                )
              }
            })
          }
        }
      ]
    )
  }

  const addFound = async (threadId: string): Promise<void> => {
    setAddingFoundId(threadId)
    const res = await addImplicitEvent(threadId)
    setAddingFoundId(null)
    if (!res.ok) showToast(`Could not add the event: ${res.error ?? 'unknown error'}`, undefined, 4000)
  }

  const openEvent = (item: MergedEvent): void => {
    void Haptics.selectionAsync()
    setSelectedEvent(item)
  }

  // The docked card shows the selected day's next meeting that takes place
  const meetings = dayTimed.filter((e) => !meetingState(e.primary)?.off)
  const dockedEvent =
    mode === 'agenda' || mode === '3day'
      ? meetings.find((e) => e.primary.endAt > Date.now()) ?? meetings[0] ?? null
      : null

  // The button names the host it opens, so a lookalike meeting address is visible before the tap. When a
  // host is too long to show, its end stays: the part that says whose it is
  const dockedMeeting = meetingLink(dockedEvent?.primary.meetingUrl)
  const selectedMeeting = meetingLink(selectedEvent?.primary.meetingUrl)
  const selectedState = selectedEvent && meetingState(selectedEvent.primary)

  const handleJoinMeeting = (url: string) => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    void Linking.openURL(url).catch(() => {
      showToast('Could not open meeting link')
    })
  }

  const handleCopyMeetingLink = async (url: string) => {
    await Clipboard.setStringAsync(url)
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    showToast('Copied meeting link', undefined, 2400)
  }

  const refreshControl = (
    <RefreshControl
      refreshing={isCalendarSyncing}
      onRefresh={() => void triggerCalendarSync()}
      tintColor={theme.accent}
      colors={[theme.accent]}
    />
  )

  const agendaRows = (items: MergedEvent[], emptyText: string): React.ReactNode =>
    items.length === 0 ? (
      <Text style={[styles.emptyCal, { color: theme.textMuted }]}>{emptyText}</Text>
    ) : (
      items.map((item) => {
        const ev = item.primary
        const state = meetingState(ev)
        return (
          <Pressable
            key={`${ev.id}-${ev.accountId}`}
            onPress={() => openEvent(item)}
            accessibilityRole="button"
            accessibilityLabel={`${ev.title}, ${ev.allDay ? 'all day' : ev.startLabel}${state ? `, ${state.label}` : ''}`}
            style={[styles.agendaRow, state?.off && styles.offEvent]}
          >
            <View style={styles.timeCol}>
              <Text style={[styles.timeStart, { color: theme.textPrimary }]}>{ev.startLabel}</Text>
              {!ev.allDay && <Text style={[styles.timeDur, { color: theme.textMuted }]}>{ev.durationLabel}</Text>}
            </View>
            <View
              style={[
                styles.eventBlock,
                { backgroundColor: hexToRgba(ev.accountColor, 0.14), borderColor: hexToRgba(ev.accountColor, 0.32) }
              ]}
            >
              <View style={styles.eventTop}>
                <Text numberOfLines={1} style={[styles.eventTitle, { color: theme.textPrimary }, state?.off && styles.offTitle]}>
                  {ev.title}
                </Text>
                <View style={styles.occDots}>
                  {item.occurrences.map((o, i) => (
                    <View key={`${o.accountId}-${i}`} style={[styles.occDot, { backgroundColor: o.color }]} />
                  ))}
                </View>
              </View>
              <Text numberOfLines={1} style={[styles.eventSub, { color: theme.textSecondary }]}>
                {state ? `${state.label} · ` : ''}
                {ev.location || ev.calendarName}
                {!merged && ev.location ? ` · ${ev.calendarName}` : ''}
              </Text>
            </View>
          </Pressable>
        )
      })
    )

  const selectedDayAgenda = (
    <View style={wide ? styles.monthSide : styles.monthBelow}>
      <Text style={[styles.sideHeading, { color: theme.textPrimary }]}>{dayHeading(selectedDay, today)}</Text>
      {agendaRows(
        [...eventsOn(selectedDay, 'allDay'), ...eventsOn(selectedDay, 'timed')],
        'Nothing scheduled for this day.'
      )}
    </View>
  )

  return (
    <View style={[styles.container, { backgroundColor: theme.bgMain }]}>
      {/* Top App Bar */}
      <View style={[styles.topBar, { paddingTop: insets.top + 4, backgroundColor: theme.bgMain }]}>
        <View style={styles.topLeft}>
          <View style={[styles.brandBadge, { backgroundColor: theme.accentSoft }]}>
            <CalendarIcon size={18} color={theme.accentText} strokeWidth={2.2} />
          </View>
          <Text numberOfLines={1} style={[styles.screenTitle, { color: theme.textPrimary }]}>
            {headerTitle}
          </Text>
        </View>

        <View style={styles.topRight}>
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync()
              setSelectedDay(today)
            }}
            accessibilityRole="button"
            accessibilityLabel="Go to today"
            style={[styles.todayPill, { borderColor: theme.borderStrong }]}
          >
            <Text style={[styles.todayText, { color: theme.textPrimary }]}>Today</Text>
          </Pressable>
          <Pressable
            onPress={openCreate}
            accessibilityRole="button"
            accessibilityLabel="Create calendar event"
            style={styles.iconBtn}
          >
            <Plus size={20} color={theme.textSecondary} strokeWidth={2.2} />
          </Pressable>
          <Pressable
            onPress={() => router.push('/settings')}
            accessibilityRole="button"
            accessibilityLabel="Accounts and Settings"
            style={styles.iconBtn}
          >
            <Settings size={20} color={theme.textSecondary} strokeWidth={2} />
          </Pressable>
        </View>
      </View>

      {/* Coupled Multi-Account Focus Pill Strip */}
      <FocusPillStrip showUnreadCounts={false} />

      {/* View switcher + Merged vs. Raw toggle */}
      <View style={[styles.controlsBar, { backgroundColor: theme.bgList, borderBottomColor: theme.borderSubtle }]}>
        <View style={[styles.modeSeg, { backgroundColor: theme.bgElevated }]} accessibilityRole="tablist">
          {VIEW_MODES.map((m) => {
            const active = mode === m.key
            return (
              <Pressable
                key={m.key}
                onPress={() => {
                  void Haptics.selectionAsync()
                  setMode(m.key)
                }}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                style={[
                  styles.modeBtn,
                  wide && styles.modeBtnWide,
                  { backgroundColor: active ? theme.bgMain : 'transparent' }
                ]}
              >
                <Text style={[styles.modeBtnText, { color: active ? theme.textPrimary : theme.textMuted }]}>
                  {m.label}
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
          accessibilityLabel="Show a meeting once when it is on several accounts"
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
          {wide && (
            <Text style={[styles.mergeText, { color: merged ? theme.accentText : theme.textSecondary }]}>
              {merged ? 'Merged' : 'Raw'}
            </Text>
          )}
        </Pressable>
      </View>

      {/* Day strip (Agenda, 3-Day) or period stepper (Week, Month) */}
      {mode === 'agenda' || mode === '3day' ? (
        <View style={[styles.weekStrip, { backgroundColor: theme.bgList, borderBottomColor: theme.borderSubtle }]}>
          <Pressable
            onPress={() => step(-1)}
            accessibilityRole="button"
            accessibilityLabel="Previous week"
            style={styles.weekNavBtn}
          >
            <ChevronLeft size={18} color={theme.textSecondary} />
          </Pressable>
          {stripDays.map((day, i) => {
            const d = new Date(day)
            const isSelected = day === selectedDay
            const isToday = day === today
            return (
              <Pressable
                key={day}
                onPress={() => {
                  void Haptics.selectionAsync()
                  setSelectedDay(day)
                }}
                accessibilityRole="button"
                accessibilityState={{ selected: isSelected }}
                accessibilityLabel={d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })}
                style={styles.dayCol}
              >
                <Text style={[styles.dayDow, { color: isSelected || isToday ? theme.accentText : theme.textMuted }]}>
                  {d.toLocaleDateString([], { weekday: wide ? 'short' : 'narrow' })}
                </Text>
                <View
                  style={[
                    styles.dayNumCircle,
                    { backgroundColor: isSelected ? theme.accentBtn : isToday ? theme.accentSoft : 'transparent' }
                  ]}
                >
                  <Text style={[styles.dayNumText, { color: isSelected ? theme.onPrimary : theme.textPrimary }]}>
                    {d.getDate()}
                  </Text>
                </View>
                <View style={styles.dotRow}>
                  {stripDots[i].map((dot) => (
                    <View key={dot} style={[styles.dot, { backgroundColor: dot }]} />
                  ))}
                </View>
              </Pressable>
            )
          })}
          <Pressable
            onPress={() => step(1)}
            accessibilityRole="button"
            accessibilityLabel="Next week"
            style={styles.weekNavBtn}
          >
            <ChevronRight size={18} color={theme.textSecondary} />
          </Pressable>
        </View>
      ) : (
        <View style={[styles.periodNav, { backgroundColor: theme.bgList, borderBottomColor: theme.borderSubtle }]}>
          <Pressable
            onPress={() => step(-1)}
            accessibilityRole="button"
            accessibilityLabel={`Previous ${stepLabel}`}
            style={styles.periodBtn}
          >
            <ChevronLeft size={20} color={theme.textSecondary} />
          </Pressable>
          <Text style={[styles.periodText, { color: theme.textPrimary }]}>{headerTitle}</Text>
          <Pressable
            onPress={() => step(1)}
            accessibilityRole="button"
            accessibilityLabel={`Next ${stepLabel}`}
            style={styles.periodBtn}
          >
            <ChevronRight size={20} color={theme.textSecondary} />
          </Pressable>
        </View>
      )}

      {/* Meetings found in email that are not on the calendar yet */}
      {foundEvents.length > 0 && (
        <View style={[styles.foundStrip, { borderBottomColor: theme.borderSubtle }]}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.foundList}>
            {foundEvents.map((t) => {
              const found = t.implicitEvent!
              const startAt = Date.parse(found.startIso)
              const busy = addingFoundId === t.id
              return (
                <View
                  key={t.id}
                  style={[styles.foundCard, { backgroundColor: theme.amberSoft, borderColor: hexToRgba(theme.amber, 0.4) }]}
                >
                  <Pressable
                    onPress={() => router.push(`/thread/${encodeURIComponent(t.id)}`)}
                    accessibilityRole="button"
                    accessibilityLabel={`Found in email: ${found.title}. Open the conversation.`}
                    style={styles.foundBody}
                  >
                    <Sparkles size={15} color={theme.amber} />
                    <View style={styles.foundTextWrap}>
                      <Text numberOfLines={1} style={[styles.foundTitle, { color: theme.textPrimary }]}>
                        {found.title}
                      </Text>
                      <Text numberOfLines={1} style={[styles.foundSub, { color: theme.textSecondary }]}>
                        Found in email ·{' '}
                        {new Date(startAt).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })},{' '}
                        {new Date(startAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                      </Text>
                    </View>
                  </Pressable>
                  <Pressable
                    onPress={() => void addFound(t.id)}
                    disabled={busy}
                    accessibilityRole="button"
                    accessibilityLabel={`Add ${found.title} to calendar`}
                    style={[styles.foundAdd, { backgroundColor: theme.accentBtn, opacity: busy ? 0.6 : 1 }]}
                  >
                    <CalendarPlus size={15} color={theme.onPrimary} />
                    <Text style={[styles.foundAddText, { color: theme.onPrimary }]}>{busy ? 'Adding…' : 'Add'}</Text>
                  </Pressable>
                </View>
              )
            })}
          </ScrollView>
        </View>
      )}

      {/* Pinned All-Day Strip */}
      {(mode === 'agenda' || mode === '3day') && allDayEvents.length > 0 && (
        <View style={[styles.allDayStrip, { borderBottomColor: theme.borderSubtle }]}>
          <Text style={[styles.allDayLabel, { color: theme.textMuted }]}>ALL DAY</Text>
          <View style={styles.allDayList}>
            {allDayEvents.map((item) => (
              <Pressable
                key={`${item.primary.id}-${item.primary.accountId}`}
                onPress={() => openEvent(item)}
                accessibilityRole="button"
                style={[
                  styles.allDayChip,
                  meetingState(item.primary)?.off && styles.offEvent,
                  {
                    backgroundColor: hexToRgba(item.primary.accountColor, 0.14),
                    borderColor: hexToRgba(item.primary.accountColor, 0.34)
                  }
                ]}
              >
                <AccountBadge icon={item.primary.accountIcon} color={item.primary.accountColor} size="xs" />
                <Text
                  numberOfLines={1}
                  style={[styles.allDayText, { color: theme.textPrimary }, meetingState(item.primary)?.off && styles.offTitle]}
                >
                  {item.primary.title}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>
      )}

      {/* Schedule Content */}
      {mode === 'week' ? (
        <WeekGrid
          days={stripDays}
          events={gridEvents}
          theme={theme}
          wide={wide}
          selectedDay={selectedDay}
          refreshControl={refreshControl}
          onSelectDay={(day) => {
            void Haptics.selectionAsync()
            setSelectedDay(day)
            setMode('agenda')
          }}
          onOpenEvent={(ev) => openEvent(ev.merged)}
        />
      ) : mode === 'month' ? (
        <ScrollView style={styles.bodyScroll} contentContainerStyle={styles.monthContent} refreshControl={refreshControl}>
          <View style={wide ? styles.monthRow : undefined}>
            <View style={wide ? styles.monthMain : undefined}>
              <MonthGrid
                monthStart={selectedDay}
                events={gridEvents}
                theme={theme}
                wide={wide}
                selectedDay={selectedDay}
                firstDay={firstDay}
                onSelectDay={(day) => {
                  void Haptics.selectionAsync()
                  setSelectedDay(day)
                }}
              />
            </View>
            {selectedDayAgenda}
          </View>
        </ScrollView>
      ) : (
        <ScrollView
          style={styles.bodyScroll}
          contentContainerStyle={{ padding: 12, paddingBottom: 24 }}
          refreshControl={refreshControl}
        >
          {mode === 'agenda' ? (
            <>
              {selectedIsToday ? (
                <View style={styles.nowLine}>
                  <View style={[styles.nowDot, { backgroundColor: theme.accent }]} />
                  <View style={[styles.nowRule, { backgroundColor: theme.accent }]} />
                  <Text style={[styles.nowLabel, { color: theme.accentText }]}>
                    {new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                  </Text>
                </View>
              ) : (
                <Text style={[styles.sideHeading, { color: theme.textPrimary }]}>{dayHeading(selectedDay, today)}</Text>
              )}
              {agendaRows(dayTimed, selectedIsToday ? 'Nothing scheduled today.' : 'Nothing scheduled for this day.')}
            </>
          ) : (
            <View style={styles.threeDayGrid}>
              {threeDayCols.map((col) => (
                <View key={col.day} style={[styles.threeDayCol, { backgroundColor: theme.bgList }]}>
                  <Text style={[styles.threeDayHdr, { color: col.highlight ? theme.accentText : theme.textSecondary }]}>
                    {col.label}
                  </Text>
                  {col.items.length === 0 && (
                    <Text style={[styles.miniEvTime, { color: theme.textMuted }]}>No events</Text>
                  )}
                  {col.items.map((item) => (
                    <Pressable
                      key={`${item.primary.id}-${item.primary.accountId}`}
                      onPress={() => openEvent(item)}
                      accessibilityRole="button"
                      style={[
                        styles.miniEv,
                        meetingState(item.primary)?.off && styles.offEvent,
                        {
                          backgroundColor: hexToRgba(item.primary.accountColor, 0.16),
                          borderColor: hexToRgba(item.primary.accountColor, 0.34)
                        }
                      ]}
                    >
                      <Text
                        numberOfLines={2}
                        style={[styles.miniEvTitle, { color: theme.textPrimary }, meetingState(item.primary)?.off && styles.offTitle]}
                      >
                        {item.primary.title}
                      </Text>
                      <Text style={[styles.miniEvTime, { color: theme.textMuted }]}>{item.primary.startLabel}</Text>
                    </Pressable>
                  ))}
                </View>
              ))}
            </View>
          )}
        </ScrollView>
      )}

      {/* Docked Next-Meeting Quick Sheet */}
      {dockedEvent && (
        <View
          style={[styles.dockedSheet, { backgroundColor: theme.bgElevated, borderTopColor: dockedEvent.primary.accountColor }]}
        >
          <Pressable
            onPress={() => openEvent(dockedEvent)}
            accessibilityRole="button"
            accessibilityLabel={`${dockedEvent.primary.title}. Open details.`}
            style={styles.sheetBody}
          >
            <View style={styles.sheetHandleRow}>
              <View style={[styles.sheetHandle, { backgroundColor: theme.textMuted }]} />
            </View>
            <View style={styles.sheetTitleRow}>
              <View style={[styles.titleDot, { backgroundColor: dockedEvent.primary.accountColor }]} />
              <Text numberOfLines={1} style={[styles.sheetTitle, { color: theme.textPrimary }]}>
                {dockedEvent.primary.title}
              </Text>
            </View>
            <Text style={[styles.sheetTime, { color: theme.textSecondary }]}>
              {formatTimeRange(dockedEvent.primary.startAt, dockedEvent.primary.endAt, dockedEvent.primary.allDay)} (
              {dockedEvent.primary.durationLabel})
            </Text>
          </Pressable>
          <View style={[styles.sheetActions, styles.dockedActions]}>
            {dockedMeeting ? (
              <>
                <Pressable
                  onPress={() => handleJoinMeeting(dockedMeeting.url)}
                  accessibilityRole="button"
                  style={[styles.joinBtn, { backgroundColor: theme.accentBtn }]}
                >
                  <Video size={17} color={theme.onPrimary} strokeWidth={2.2} />
                  <Text numberOfLines={1} ellipsizeMode="head" style={[styles.joinBtnText, { color: theme.onPrimary }]}>
                    Join on {dockedMeeting.host}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => void handleCopyMeetingLink(dockedMeeting.url)}
                  accessibilityRole="button"
                  accessibilityLabel="Copy meeting link"
                  style={[styles.copyLinkBtn, { backgroundColor: theme.bgMain }]}
                >
                  <Copy size={18} color={theme.textPrimary} />
                </Pressable>
              </>
            ) : (
              <View style={styles.locRow}>
                <MapPin size={15} color={theme.textMuted} />
                <Text numberOfLines={1} style={[styles.sheetMeta, { color: theme.textSecondary }]}>
                  {dockedEvent.primary.location || 'No location specified'}
                </Text>
              </View>
            )}
          </View>
        </View>
      )}

      {/* Event details */}
      <Modal
        visible={Boolean(selectedEvent)}
        transparent
        animationType={wide ? 'fade' : 'slide'}
        onRequestClose={() => setSelectedEvent(null)}
      >
        <View style={[styles.modalScrim, wide && styles.modalScrimWide]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => setSelectedEvent(null)}
            importantForAccessibility="no"
          />
          {selectedEvent && (
            <View
              style={[
                wide ? styles.modalCard : styles.modalSheet,
                {
                  backgroundColor: theme.bgElevated,
                  borderColor: theme.borderStrong,
                  borderTopColor: selectedEvent.primary.accountColor || theme.accent,
                  paddingBottom: wide ? 20 : Math.max(20, insets.bottom + 12)
                }
              ]}
            >
              <View style={styles.modalHeader}>
                <Text style={[styles.modalTitle, { color: theme.textPrimary }]}>{selectedEvent.primary.title}</Text>
                <Pressable
                  onPress={() => setSelectedEvent(null)}
                  accessibilityRole="button"
                  accessibilityLabel="Close event details"
                  style={styles.iconBtn}
                >
                  <X size={20} color={theme.textSecondary} />
                </Pressable>
              </View>
              <Text style={[styles.sheetTime, { color: theme.textSecondary, marginBottom: 4 }]}>
                {formatTimeRange(selectedEvent.primary.startAt, selectedEvent.primary.endAt, selectedEvent.primary.allDay)}
                {selectedEvent.primary.allDay ? '' : ` · ${selectedEvent.primary.durationLabel}`}
              </Text>
              {selectedState && (
                <Text style={[styles.sheetMeta, { color: selectedState.off ? theme.danger : theme.accentText, fontWeight: '700' }]}>
                  {selectedState.label}
                </Text>
              )}

              <View style={styles.sheetMetaBlock}>
                {Boolean(selectedEvent.primary.location) && (
                  <View style={styles.sheetMetaRow}>
                    <MapPin size={14} color={theme.textMuted} />
                    <Text style={[styles.sheetMeta, { color: theme.textSecondary }]}>
                      {selectedEvent.primary.location}
                    </Text>
                  </View>
                )}
                <View style={styles.sheetMetaRow}>
                  <View style={styles.occDots}>
                    {selectedEvent.occurrences.map((o, idx) => (
                      <View key={`${o.accountId}-${idx}`} style={[styles.occDot, { backgroundColor: o.color }]} />
                    ))}
                  </View>
                  <Text style={[styles.sheetMeta, { color: theme.textSecondary }]}>
                    {selectedEvent.occurrences.length > 1
                      ? `On the ${selectedEvent.occurrences.map((o) => o.name).join(' and ')} calendars`
                      : `${selectedEvent.occurrences[0]?.name} calendar`}
                  </Text>
                </View>
                {selectedEvent.primary.attendees.length > 0 && (
                  <View style={styles.sheetMetaRow}>
                    <Users size={14} color={theme.textMuted} />
                    <Text numberOfLines={2} style={[styles.sheetMeta, { color: theme.textSecondary }]}>
                      {selectedEvent.primary.attendees.map((a) => a.name || a.email).join(', ')}
                    </Text>
                  </View>
                )}
              </View>

              {Boolean(selectedEvent.primary.description) && (
                <ScrollView style={styles.modalDescScroll}>
                  <Text style={[styles.modalDesc, { color: theme.textPrimary }]}>
                    {selectedEvent.primary.description}
                  </Text>
                </ScrollView>
              )}

              {selectedMeetingPrep &&
                (selectedMeetingPrep.recentThreads.length > 0 ||
                  selectedMeetingPrep.attachments.length > 0 ||
                  selectedMeetingPrep.pastMeetings.length > 0 ||
                  Boolean(selectedEmailDraft)) && (
                  <View
                    style={[
                      styles.prepCard,
                      { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }
                    ]}
                  >
                    <View style={styles.prepHeaderRow}>
                      <Text numberOfLines={1} style={[styles.prepHeading, { color: theme.textMuted }]}>
                        MEETING PREP · {selectedMeetingPrep.summaryLine}
                      </Text>
                      {selectedEmailDraft && (
                        <Pressable
                          onPress={() => {
                            const draft = selectedEmailDraft
                            const evAccountId = selectedEvent.primary.accountId
                            setSelectedEvent(null)
                            offerCompose({ accountId: evAccountId, body: draft.body })
                            router.push({
                              pathname: '/compose',
                              params: { to: draft.to, subject: draft.subject }
                            })
                          }}
                          accessibilityRole="button"
                          style={[
                            styles.prepEmailBtn,
                            { borderColor: theme.borderStrong, backgroundColor: theme.bgElevated }
                          ]}
                        >
                          <Mail size={12} color={theme.accent} />
                          <Text style={[styles.prepEmailBtnText, { color: theme.textPrimary }]}>
                            Email attendees
                          </Text>
                        </Pressable>
                      )}
                    </View>
                    {selectedMeetingPrep.recentThreads.map((t) => (
                      <Pressable
                        key={t.id}
                        onPress={() => {
                          setSelectedEvent(null)
                          router.push({ pathname: '/thread/[id]', params: { id: t.id } })
                        }}
                        accessibilityRole="button"
                        style={[styles.prepThreadRow, { borderColor: theme.borderSubtle }]}
                      >
                        <View style={[styles.occDot, { backgroundColor: t.accountColor }]} />
                        <View style={{ flex: 1 }}>
                          <View style={styles.prepTitleRow}>
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.prepThreadSubject,
                                { color: theme.textPrimary, fontWeight: t.isRead ? '500' : '700', flex: 1 }
                              ]}
                            >
                              {t.subject}
                            </Text>
                            {t.waitingOnYou && (
                              <Text
                                style={[
                                  styles.prepWaitingBadge,
                                  { backgroundColor: theme.amberSoft, color: theme.amber }
                                ]}
                              >
                                Awaiting reply
                              </Text>
                            )}
                          </View>
                          {Boolean(t.snippet) && (
                            <Text numberOfLines={1} style={[styles.prepThreadSnippet, { color: theme.textSecondary }]}>
                              {t.snippet}
                            </Text>
                          )}
                        </View>
                      </Pressable>
                    ))}
                    {selectedMeetingPrep.attachments.length > 0 && (
                      <View style={[styles.prepSubSection, { borderColor: theme.borderSubtle }]}>
                        <View style={styles.prepSubLabelRow}>
                          <Paperclip size={11} color={theme.textMuted} />
                          <Text style={[styles.prepSubLabel, { color: theme.textMuted }]}>
                            Shared files ({selectedMeetingPrep.attachments.length})
                          </Text>
                        </View>
                        <View style={styles.prepChipWrap}>
                          {selectedMeetingPrep.attachments.map((att) => (
                            <Pressable
                              key={att.id}
                              onPress={() => {
                                setSelectedEvent(null)
                                router.push({ pathname: '/thread/[id]', params: { id: att.threadId } })
                              }}
                              accessibilityRole="button"
                              style={[
                                styles.prepFileChip,
                                { backgroundColor: theme.bgElevated, borderColor: theme.borderStrong }
                              ]}
                            >
                              <Paperclip size={11} color={theme.accent} />
                              <Text numberOfLines={1} style={[styles.prepFileText, { color: theme.textPrimary }]}>
                                {att.filename}
                              </Text>
                            </Pressable>
                          ))}
                        </View>
                      </View>
                    )}
                    {selectedMeetingPrep.pastMeetings.length > 0 && (
                      <View style={[styles.prepPastRow, { borderColor: theme.borderSubtle }]}>
                        <Clock size={11} color={theme.textMuted} />
                        <Text numberOfLines={1} style={[styles.prepPastText, { color: theme.textSecondary }]}>
                          Last met:{' '}
                          {selectedMeetingPrep.pastMeetings
                            .map(
                              (pm) =>
                                `${new Date(pm.startAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} (${pm.title})`
                            )
                            .join(' · ')}
                        </Text>
                      </View>
                    )}
                  </View>
                )}

              {selectedMeeting && (
                <View style={[styles.sheetActions, { marginTop: 14 }]}>
                  <Pressable
                    onPress={() => handleJoinMeeting(selectedMeeting.url)}
                    accessibilityRole="button"
                    style={[styles.joinBtn, { backgroundColor: theme.accentBtn }]}
                  >
                    <Video size={17} color={theme.onPrimary} />
                    <Text numberOfLines={1} ellipsizeMode="head" style={[styles.joinBtnText, { color: theme.onPrimary }]}>
                      Join on {selectedMeeting.host}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => void handleCopyMeetingLink(selectedMeeting.url)}
                    accessibilityRole="button"
                    accessibilityLabel="Copy meeting link"
                    style={[styles.copyLinkBtn, { backgroundColor: theme.bgMain }]}
                  >
                    <Copy size={18} color={theme.textPrimary} />
                  </Pressable>
                </View>
              )}

              {selectedEvent.primary.readOnly ? (
                <View style={[styles.sheetMetaRow, { marginTop: 14 }]}>
                  <Lock size={14} color={theme.textMuted} />
                  <Text style={[styles.sheetMeta, { color: theme.textMuted }]}>
                    This event comes from a subscribed calendar, so it can't be changed here.
                  </Text>
                </View>
              ) : (
                <View style={[styles.sheetActions, { marginTop: 14 }]}>
                  <Pressable
                    onPress={() => openEdit(selectedEvent.primary)}
                    accessibilityRole="button"
                    style={[
                      styles.joinBtn,
                      { backgroundColor: theme.bgMain, borderWidth: 1, borderColor: theme.borderStrong }
                    ]}
                  >
                    <Pencil size={16} color={theme.textPrimary} />
                    <Text style={[styles.joinBtnText, { color: theme.textPrimary }]}>Edit</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => confirmDelete(selectedEvent.primary)}
                    accessibilityRole="button"
                    style={[styles.joinBtn, { backgroundColor: theme.dangerSoft }]}
                  >
                    <Trash2 size={16} color={theme.danger} />
                    <Text style={[styles.joinBtnText, { color: theme.danger }]}>Delete</Text>
                  </Pressable>
                </View>
              )}
            </View>
          )}
        </View>
      </Modal>

      {/* New event / edit event */}
      <EventFormSheet
        visible={Boolean(form)}
        mode={form?.mode ?? 'create'}
        theme={theme}
        initial={form?.initial ?? { startAt: selectedDay, endAt: selectedDay + 3_600_000 }}
        accounts={accounts}
        calendarName={form?.event?.calendarName}
        accentColor={form?.event?.accountColor}
        onClose={() => setForm(null)}
        onSubmit={submitForm}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  offEvent: { opacity: 0.55 },
  offTitle: { textDecorationLine: 'line-through' },
  modeBtnWide: { paddingHorizontal: 18 },
  periodNav: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 4,
    borderBottomWidth: 1
  },
  periodBtn: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  periodText: { fontSize: 14.5, fontWeight: '700' },
  foundStrip: { borderBottomWidth: 1, paddingVertical: 8 },
  foundList: { gap: 8, paddingHorizontal: 12 },
  foundCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: 12,
    borderWidth: 1,
    paddingLeft: 10,
    paddingRight: 6,
    paddingVertical: 6,
    maxWidth: 360
  },
  foundBody: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1, minHeight: 44 },
  foundTextWrap: { flexShrink: 1 },
  foundTitle: { fontSize: 13.5, fontWeight: '700' },
  foundSub: { fontSize: 12 },
  foundAdd: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    height: 40,
    paddingHorizontal: 12,
    borderRadius: 10
  },
  foundAddText: { fontSize: 13, fontWeight: '700' },
  monthContent: { paddingBottom: 24 },
  monthRow: { flexDirection: 'row', alignItems: 'flex-start' },
  monthMain: { flex: 1 },
  monthSide: { width: 320, padding: 14 },
  monthBelow: { padding: 12 },
  sideHeading: { fontSize: 14.5, fontWeight: '700', marginBottom: 10 },
  dockedActions: { paddingHorizontal: 16, paddingBottom: 12, marginTop: 0 },
  modalScrimWide: { justifyContent: 'center', alignItems: 'center', padding: 24 },
  modalCard: {
    width: '100%',
    maxWidth: 560,
    borderRadius: 20,
    borderWidth: 1,
    borderTopWidth: 3,
    paddingHorizontal: 22,
    paddingTop: 14
  },
  modalDescScroll: { maxHeight: 160, marginTop: 12 },
  container: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingBottom: 6
  },
  topLeft: { flexDirection: 'row', alignItems: 'center', gap: 10, flexShrink: 1 },
  brandBadge: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center'
  },
  screenTitle: { fontSize: 21, fontWeight: '700', letterSpacing: -0.3, flexShrink: 1 },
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
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8
  },
  modeBtnText: { fontSize: 13, fontWeight: '600' },
  mergePill: {
    height: 40,
    minWidth: 44,
    justifyContent: 'center',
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
  sheetBody: { paddingHorizontal: 16, paddingBottom: 10 },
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
  joinBtnText: { fontSize: 14, fontWeight: '700', flexShrink: 1 },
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
  modalDesc: { fontSize: 14, lineHeight: 21 },
  prepCard: {
    marginTop: 12,
    borderRadius: 12,
    borderWidth: 1,
    padding: 10,
    gap: 8
  },
  prepHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8
  },
  prepHeading: { fontSize: 11, fontWeight: '700', letterSpacing: 0.4, flex: 1 },
  prepEmailBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 4
  },
  prepEmailBtnText: { fontSize: 11, fontWeight: '600' },
  prepThreadRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 6,
    borderTopWidth: StyleSheet.hairlineWidth
  },
  prepTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  prepThreadSubject: { fontSize: 13 },
  prepWaitingBadge: {
    fontSize: 10,
    fontWeight: '700',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
    overflow: 'hidden'
  },
  prepThreadSnippet: { fontSize: 12, marginTop: 1 },
  prepSubSection: {
    paddingTop: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 6
  },
  prepSubLabelRow: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  prepSubLabel: { fontSize: 11, fontWeight: '600' },
  prepChipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  prepFileChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 4,
    maxWidth: 200
  },
  prepFileText: { fontSize: 11.5, fontWeight: '500' },
  prepPastRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingTop: 6,
    borderTopWidth: StyleSheet.hairlineWidth
  },
  prepPastText: { fontSize: 11.5, flex: 1 }
})
