import React, { useCallback, useMemo, useState } from 'react'
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useFocusEffect, useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Clipboard from 'expo-clipboard'
import * as Haptics from 'expo-haptics'
import { Archive, Check, Copy, Settings, Sparkles, Video } from 'lucide-react-native'
import { useAccountScope } from '../../src/store/useWorkflowStore'
import { sendingDomain } from '../../src/data/composeLogic'
import { accountInScope } from '../../src/data/workflowLogic'
import { getThemeTokens } from '@everybox/shared'
import { checkMailQuietly, syncCalendarsQuietly, useMobileStore } from '../../src/store/useMobileStore'
import { meetingState } from '../../src/data/calendarLogic'
import { FocusPillStrip } from '../../src/components/FocusPillStrip'
import { AccountBadge } from '../../src/components/AccountBadge'

const FOURTEEN_DAYS_MS = 14 * 86_400_000
const WORTH_A_LOOK_CAP = 12

function getTodayKey(): string {
  const d = new Date()
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}`
}

export default function BriefScreen() {
  const router = useRouter()
  const insets = useSafeAreaInsets()

  const themeId = useMobileStore((s) => s.themeId)
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const focusAccountId = useMobileStore((s) => s.focusAccountId)
  const accountScope = useAccountScope()
  const threads = useMobileStore((s) => s.threads)
  const calendarEvents = useMobileStore((s) => s.calendarEvents)
  const isSyncing = useMobileStore((s) => s.isSyncing)
  const triggerSync = useMobileStore((s) => s.triggerSync)
  const markThreadRead = useMobileStore((s) => s.markThreadRead)
  const archiveThread = useMobileStore((s) => s.archiveThread)
  const showToast = useMobileStore((s) => s.showToast)

  const [todayKey, setTodayKey] = useState(getTodayKey)
  const [showAllMeetings, setShowAllMeetings] = useState(false)

  useFocusEffect(
    useCallback(() => {
      setTodayKey(getTodayKey())
      void syncCalendarsQuietly()
      void checkMailQuietly({ companionOnly: true })
    }, [])
  )

  const theme = getThemeTokens(themeId)
  const hourNow = useMemo(() => new Date().getHours(), [todayKey])
  const greetingText = isDemoMode
    ? 'Good morning, Alex'
    : hourNow < 12
      ? 'Good morning'
      : hourNow < 17
        ? 'Good afternoon'
        : 'Good evening'

  const scopedThreads = useMemo(
    () =>
      threads.filter(
        (t) =>
          t.folderRole === 'inbox' &&
          accountInScope(t.accountId, focusAccountId, accountScope)
      ),
    [threads, focusAccountId, accountScope]
  )

  const signInThreads = useMemo(
    () => scopedThreads.filter((t) => Boolean(t.signInCode)),
    [scopedThreads]
  )
  const needsYou = useMemo(
    () => scopedThreads.filter((t) => !t.isRead && t.category === 'people'),
    [scopedThreads]
  )
  const aiDraftCount = useMemo(
    () => scopedThreads.filter((t) => Boolean(t.aiDrafts)).length,
    [scopedThreads]
  )
  const waitingOnYou = useMemo(() => {
    const cutoff = Date.now() - FOURTEEN_DAYS_MS
    return scopedThreads.filter((t) => {
      if (isDemoMode && t.aiDrafts) return true
      return (
        !t.isReplied &&
        t.category === 'people' &&
        t.latestFrom.email.toLowerCase() !== t.accountEmail.toLowerCase() &&
        t.lastMessageAt >= cutoff
      )
    })
  }, [scopedThreads, isDemoMode, todayKey])

  const worthALook = useMemo(
    () =>
      scopedThreads
        .filter((t) => !t.isRead && t.category === 'updates' && !t.signInCode)
        .slice(0, WORTH_A_LOOK_CAP),
    [scopedThreads]
  )

  const todayMeetings = useMemo(() => {
    if (isDemoMode) {
      return calendarEvents
        .filter(
          (ev) =>
            (ev.allDay || ev.dayKey === 'thu') &&
            accountInScope(ev.accountId, focusAccountId, accountScope)
        )
        .sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.startAt - b.startAt)
    }
    const now = new Date()
    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
    const endToday = startToday + 86_400_000
    return calendarEvents
      .filter(
        (ev) =>
          ev.startAt < endToday &&
          ev.endAt > startToday &&
          !meetingState(ev)?.off &&
          accountInScope(ev.accountId, focusAccountId, accountScope)
      )
      .sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.startAt - b.startAt)
  }, [calendarEvents, focusAccountId, accountScope, isDemoMode, todayKey])

  const visibleMeetings = showAllMeetings ? todayMeetings : todayMeetings.slice(0, 3)

  return (
    <View style={[styles.container, { backgroundColor: theme.bgMain }]}>
      <View
        style={[
          styles.topBar,
          { paddingTop: insets.top + 4, backgroundColor: theme.bgMain }
        ]}
      >
        <View style={styles.topLeft}>
          <View style={[styles.brandBadge, { backgroundColor: theme.accentSoft }]}>
            <Sparkles size={18} color={theme.accentText} strokeWidth={2.2} />
          </View>
          <Text style={[styles.screenTitle, { color: theme.textPrimary }]}>Today Brief</Text>
        </View>
        <Pressable
          onPress={() => router.push('/settings')}
          accessibilityLabel="Accounts and Settings"
          style={styles.iconBtn}
        >
          <Settings size={20} color={theme.textSecondary} strokeWidth={2} />
        </Pressable>
      </View>

      <FocusPillStrip showUnreadCounts />

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={isSyncing}
            onRefresh={() => void triggerSync()}
            tintColor={theme.accent}
            colors={[theme.accent]}
          />
        }
      >
        <Text style={[styles.greeting, { color: theme.textPrimary }]}>{greetingText}</Text>
        <Text style={[styles.summaryText, { color: theme.textSecondary }]}>
          {needsYou.length} conversation{needsYou.length === 1 ? '' : 's'} from people need you,{' '}
          {aiDraftCount > 0
            ? `${aiDraftCount} AI reply draft${aiDraftCount === 1 ? '' : 's'} ready.`
            : `${waitingOnYou.length} waiting on your reply.`}
        </Text>

        {/* Recent 2FA Codes */}
        {signInThreads.length > 0 && (
          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: theme.textSecondary }]}>
              Recent sign-in codes
            </Text>
            {signInThreads.map((t) => (
              <Pressable
                key={t.id}
                onPress={async () => {
                  await Clipboard.setStringAsync((t.signInCode || '').replace(/\s+/g, ''))
                  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
                  showToast(`Copied code ${t.signInCode}`, undefined, 2200)
                }}
                style={[
                  styles.codeCard,
                  { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
                ]}
              >
                <View style={styles.codeLeft}>
                  <AccountBadge icon={t.accountIcon} color={t.accountColor} size="sm" />
                  {/* Any sender can mail a code under any name, so the card says where it came from */}
                  <View style={styles.codeSender}>
                    <Text numberOfLines={1} style={[styles.cardSender, { color: theme.textPrimary }]}>
                      {t.latestFrom.name}
                    </Text>
                    <Text
                      numberOfLines={1}
                      ellipsizeMode="head"
                      style={[styles.codeDomain, { color: t.scamWarning ? theme.danger : theme.textSecondary }]}
                    >
                      from {sendingDomain(t.latestFrom.email)}
                    </Text>
                    {t.scamWarning ? (
                      <Text style={[styles.codeDomain, { color: theme.danger }]}>{t.scamWarning}</Text>
                    ) : null}
                  </View>
                </View>
                <View style={[styles.codeChip, { backgroundColor: theme.accentSoft }]}>
                  <Text style={[styles.codeMono, { color: theme.accentText }]}>
                    {t.signInCode}
                  </Text>
                  <Copy size={13} color={theme.accentText} />
                </View>
              </Pressable>
            ))}
          </View>
        )}

        {/* Needs You / Waiting on You */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: theme.textSecondary }]}>
            Needs You ({needsYou.length})
          </Text>
          {needsYou.length === 0 ? (
            <Text style={[styles.emptyLine, { color: theme.textMuted }]}>
              No unread conversations from people in this focus.
            </Text>
          ) : (
            needsYou.map((t) => (
              <Pressable
                key={t.id}
                onPress={() => router.push({ pathname: '/thread/[id]', params: { id: t.id, from: 'brief' } })}
                style={[
                  styles.briefCard,
                  { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
                ]}
              >
                <View style={styles.cardTop}>
                  <View style={styles.cardTopLeft}>
                    <AccountBadge icon={t.accountIcon} color={t.accountColor} size="xs" />
                    <Text style={[styles.cardSender, { color: theme.textPrimary }]}>
                      {t.latestFrom.name}
                    </Text>
                  </View>
                  {t.aiDrafts && (
                    <View style={[styles.badgePill, { backgroundColor: theme.amberSoft }]}>
                      <Sparkles size={11} color={theme.amber} />
                      <Text style={[styles.badgeText, { color: theme.amber }]}>Draft Ready</Text>
                    </View>
                  )}
                </View>
                <Text numberOfLines={1} style={[styles.cardSubject, { color: theme.textPrimary }]}>
                  {t.subject}
                </Text>
                <Text numberOfLines={2} style={[styles.cardSnippet, { color: theme.textMuted }]}>
                  {t.snippet}
                </Text>
              </Pressable>
            ))
          )}
        </View>

        {/* Waiting on You */}
        {waitingOnYou.length > 0 && (
          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: theme.textSecondary }]}>
              Waiting on You ({waitingOnYou.length})
            </Text>
            {waitingOnYou.slice(0, 8).map((t) => (
              <Pressable
                key={`wait-${t.id}`}
                onPress={() => router.push({ pathname: '/thread/[id]', params: { id: t.id, from: 'brief' } })}
                style={[
                  styles.briefCard,
                  { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
                ]}
              >
                <View style={styles.cardTop}>
                  <View style={styles.cardTopLeft}>
                    <AccountBadge icon={t.accountIcon} color={t.accountColor} size="xs" />
                    <Text style={[styles.cardSender, { color: theme.textPrimary }]}>
                      {t.latestFrom.name}
                    </Text>
                  </View>
                  <Text style={[styles.timeText, { color: theme.textMuted }]}>{t.timeLabel}</Text>
                </View>
                <Text numberOfLines={1} style={[styles.cardSubject, { color: theme.textPrimary }]}>
                  {t.subject}
                </Text>
                <Text numberOfLines={2} style={[styles.cardSnippet, { color: theme.textMuted }]}>
                  {t.snippet}
                </Text>
              </Pressable>
            ))}
          </View>
        )}

        {/* Next Up Today */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: theme.textSecondary }]}>
            Today&apos;s Schedule ({todayMeetings.length})
          </Text>
          {todayMeetings.length === 0 ? (
            <Text style={[styles.emptyLine, { color: theme.textMuted }]}>
              No meetings left today
            </Text>
          ) : (
            <>
              {visibleMeetings.map((ev) => (
                <Pressable
                  key={ev.id}
                  onPress={() => router.push('/(tabs)/calendar')}
                  style={[
                    styles.briefCard,
                    { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
                  ]}
                >
                  <View style={styles.cardTop}>
                    <View style={styles.cardTopLeft}>
                      <AccountBadge icon={ev.accountIcon} color={ev.accountColor} size="xs" />
                      <Text numberOfLines={1} style={[styles.cardSender, { color: theme.textPrimary, flex: 1 }]}>
                        {ev.title}
                      </Text>
                    </View>
                    {ev.meetingUrl && <Video size={15} color={theme.accentText} />}
                  </View>
                  <Text style={[styles.cardSnippet, { color: theme.textMuted, marginTop: 4 }]}>
                    {ev.allDay
                      ? 'All day'
                      : `${ev.startLabel}${ev.endLabel ? ` – ${ev.endLabel}` : ''}`}{' '}
                    · {ev.location || ev.calendarName}
                  </Text>
                </Pressable>
              ))}
              {todayMeetings.length > 3 && (
                <Pressable
                  onPress={() => {
                    void Haptics.selectionAsync()
                    setShowAllMeetings((v) => !v)
                  }}
                  style={[
                    styles.toggleMoreBtn,
                    { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
                  ]}
                >
                  <Text style={[styles.toggleMoreText, { color: theme.accentText }]}>
                    {showAllMeetings ? 'Show fewer' : `Show all (${todayMeetings.length})`}
                  </Text>
                </Pressable>
              )}
            </>
          )}
        </View>

        {/* Worth a Look */}
        {worthALook.length > 0 && (
          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: theme.textSecondary }]}>
              Worth a Look ({worthALook.length})
            </Text>
            {worthALook.map((t) => (
              <Pressable
                key={t.id}
                onPress={() => router.push({ pathname: '/thread/[id]', params: { id: t.id, from: 'brief' } })}
                style={[
                  styles.briefCard,
                  { backgroundColor: theme.bgElevated, borderColor: theme.borderSubtle }
                ]}
              >
                <View style={styles.cardTop}>
                  <View style={styles.cardTopLeft}>
                    <AccountBadge icon={t.accountIcon} color={t.accountColor} size="xs" />
                    <Text numberOfLines={1} style={[styles.cardSender, { color: theme.textPrimary, flex: 1 }]}>
                      {t.latestFrom.name}
                    </Text>
                  </View>
                  <View style={styles.quickActions}>
                    <Pressable
                      onPress={(e) => {
                        e.stopPropagation()
                        void Haptics.selectionAsync()
                        markThreadRead(t.id, true)
                      }}
                      accessibilityLabel={`Mark ${t.subject} read`}
                      style={[
                        styles.quickActionBtn,
                        { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }
                      ]}
                    >
                      <Check size={13} color={theme.textSecondary} />
                      <Text style={[styles.quickActionText, { color: theme.textSecondary }]}>
                        Read
                      </Text>
                    </Pressable>
                    <Pressable
                      onPress={(e) => {
                        e.stopPropagation()
                        void Haptics.selectionAsync()
                        archiveThread(t.id)
                      }}
                      accessibilityLabel={`Archive ${t.subject}`}
                      style={[
                        styles.quickActionBtn,
                        { backgroundColor: theme.bgMain, borderColor: theme.borderSubtle }
                      ]}
                    >
                      <Archive size={13} color={theme.textSecondary} />
                      <Text style={[styles.quickActionText, { color: theme.textSecondary }]}>
                        Archive
                      </Text>
                    </Pressable>
                  </View>
                </View>
                <Text numberOfLines={1} style={[styles.cardSubject, { color: theme.textPrimary }]}>
                  {t.subject}
                </Text>
              </Pressable>
            ))}
          </View>
        )}
      </ScrollView>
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
  iconBtn: {
    width: 48,
    height: 48,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center'
  },
  scrollContent: { padding: 16, paddingBottom: 100 },
  greeting: { fontSize: 24, fontWeight: '700', letterSpacing: -0.4 },
  summaryText: { fontSize: 14, marginTop: 4, lineHeight: 20 },
  section: { marginTop: 22, gap: 8 },
  sectionTitle: { fontSize: 13, fontWeight: '700', marginBottom: 2 },
  emptyLine: { fontSize: 13.5 },
  codeCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    minHeight: 54
  },
  codeLeft: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, marginRight: 10 },
  codeSender: { flex: 1, gap: 1 },
  codeDomain: { fontSize: 12, lineHeight: 16 },
  codeChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8
  },
  codeMono: { fontFamily: 'monospace', fontSize: 13.5, fontWeight: '700' },
  briefCard: {
    padding: 14,
    borderRadius: 12,
    borderWidth: 1
  },
  cardTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8
  },
  cardTopLeft: { flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 },
  cardSender: { fontSize: 14, fontWeight: '700' },
  badgePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6
  },
  badgeText: { fontSize: 11.5, fontWeight: '700' },
  cardSubject: { fontSize: 14, fontWeight: '600', marginTop: 6 },
  cardSnippet: { fontSize: 13, marginTop: 3, lineHeight: 18 },
  timeText: { fontSize: 12, fontVariant: ['tabular-nums'] },
  toggleMoreBtn: {
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1
  },
  toggleMoreText: { fontSize: 12.5, fontWeight: '700' },
  quickActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  quickActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: 1
  },
  quickActionText: { fontSize: 11.5, fontWeight: '600' }
})
