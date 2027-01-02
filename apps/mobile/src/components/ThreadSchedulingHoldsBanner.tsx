import React, { useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import * as Haptics from 'expo-haptics'
import { CalendarCheck2, CalendarClock, Check, Sparkles, X } from 'lucide-react-native'
import {
  buildConfirmedHoldTitle,
  collectHoldConfirmAttendees,
  detectMentionedHoldSlots,
  formatSlotDateLabel,
  formatSlotRangeLabel,
  getLocalTimeZone,
  isHoldTitle,
  matchHoldBatchesForThread,
  shortTimeZoneName,
  type EveryBoxThemeTokens,
  type HoldReplyMatch,
  type SchedulingHoldBatch
} from '@everybox/shared'
import type { MobileThreadItem } from '../data/demoData'
import { useMobileStore } from '../store/useMobileStore'
import { useWorkflowStore } from '../store/useWorkflowStore'

interface ThreadSchedulingHoldsBannerProps {
  thread: MobileThreadItem
  messages: MobileThreadItem['messages']
  theme: EveryBoxThemeTokens
}

export const ThreadSchedulingHoldsBanner: React.FC<ThreadSchedulingHoldsBannerProps> = ({
  thread,
  messages,
  theme
}) => {
  const ensureLoaded = useWorkflowStore((s) => s.ensureLoaded)
  const schedulingHolds = useWorkflowStore((s) => s.schedulingHolds)
  const confirmSchedulingHold = useWorkflowStore((s) => s.confirmSchedulingHold)
  const releaseSchedulingHolds = useWorkflowStore((s) => s.releaseSchedulingHolds)
  const accounts = useMobileStore((s) => s.accounts)
  const calendarEvents = useMobileStore((s) => s.calendarEvents)
  const isDemoMode = useMobileStore((s) => s.isDemoMode)
  const showToast = useMobileStore((s) => s.showToast)

  const [busyKey, setBusyKey] = useState<string | null>(null)

  useEffect(() => {
    ensureLoaded()
  }, [ensureLoaded])

  const localTz = useMemo(() => getLocalTimeZone(), [])
  const ownAccountEmails = useMemo(
    () => accounts.map((a) => a.email).filter(Boolean),
    [accounts]
  )

  const participantEmails = useMemo(() => {
    const emails = new Set<string>()
    if (thread.latestFrom?.email) emails.add(thread.latestFrom.email)
    for (const m of messages) {
      if (m.fromEmail) emails.add(m.fromEmail)
      for (const p of m.toAddresses || []) if (p.email) emails.add(p.email)
      for (const p of m.ccAddresses || []) if (p.email) emails.add(p.email)
    }
    return Array.from(emails)
  }, [thread.latestFrom?.email, messages])

  const calendarEventMap = useMemo(
    () => new Map(calendarEvents.map((e) => [e.id, e])),
    [calendarEvents]
  )

  const outboundMessageDates = useMemo(() => {
    const ownSet = new Set(ownAccountEmails.map((e) => e.trim().toLowerCase()))
    const dates: number[] = []
    for (const m of messages) {
      if (m.folderRole === 'drafts') continue
      if (m.fromEmail && ownSet.has(m.fromEmail.trim().toLowerCase())) {
        const ts = m.sentAt ?? thread.lastMessageAt
        if (Number.isFinite(ts)) dates.push(ts)
      }
    }
    return dates
  }, [messages, ownAccountEmails, thread.lastMessageAt])

  const liveBatches = useMemo(() => {
    const matched = matchHoldBatchesForThread(schedulingHolds, {
      threadId: thread.id,
      accountId: thread.accountId,
      subject: thread.subject || '',
      participantEmails,
      lastMessageAt: thread.lastMessageAt,
      outboundMessageDates
    })
    const out: Array<SchedulingHoldBatch & { isCleanupOnly: boolean }> = []
    for (const batch of matched) {
      const isCleanupOnly = Boolean(
        batch.confirmedEventId || batch.slots.some((s) => s.status === 'confirmed')
      )
      const liveSlots = batch.slots.filter((slot) => {
        if (slot.status !== 'held') return false
        const ev = calendarEventMap.get(slot.eventId)
        if (!ev) {
          // Desktop-origin holds are already reconciled against desktop's calendar; keep them visible
          // while mobile's calendar cache catches up, as long as the slot has not already ended.
          return batch.origin === 'desktop' && slot.endAt > Date.now()
        }
        if (ev.status === 'cancelled') return false
        if (ev.title !== batch.title && !isHoldTitle(ev.title)) return false
        return true
      })
      if (liveSlots.length > 0) {
        out.push({ ...batch, slots: liveSlots, isCleanupOnly })
      }
    }
    return out
  }, [
    schedulingHolds,
    thread.id,
    thread.accountId,
    thread.subject,
    thread.lastMessageAt,
    participantEmails,
    outboundMessageDates,
    calendarEventMap
  ])

  const messageInputs = useMemo(
    () =>
      messages.map((m) => ({
        id: m.id,
        fromEmail: m.fromEmail,
        date: m.sentAt ?? thread.lastMessageAt,
        isDraft: m.folderRole === 'drafts',
        bodyText: m.body,
        snippet: m.snippet
      })),
    [messages, thread.lastMessageAt]
  )

  const batchMatches = useMemo(() => {
    const map = new Map<string, HoldReplyMatch | null>()
    for (const batch of liveBatches) {
      map.set(
        batch.id,
        batch.isCleanupOnly ? null : detectMentionedHoldSlots(batch, messageInputs, ownAccountEmails, localTz)
      )
    }
    return map
  }, [liveBatches, messageInputs, ownAccountEmails, localTz])

  if (liveBatches.length === 0) return null

  const handleConfirm = async (batch: SchedulingHoldBatch, eventId: string) => {
    const key = `confirm:${batch.id}:${eventId}`
    if (busyKey) return
    setBusyKey(key)
    try {
      const attendees = collectHoldConfirmAttendees(batch, participantEmails, ownAccountEmails)
      const title = buildConfirmedHoldTitle(batch, thread.subject)
      const account = accounts.find((a) => a.id === batch.accountId)
      const isLocalOnly = Boolean(
        isDemoMode || (account && (account.isDemo || account.provider === 'imap'))
      )
      const res = await confirmSchedulingHold({
        batchId: batch.id,
        eventId,
        title,
        attendees,
        sendUpdates: isLocalOnly ? 'none' : 'all'
      })
      if (!res.ok) {
        showToast(res.error || 'Could not confirm this calendar hold', undefined, 4000)
        return
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      const slot = batch.slots.find((s) => s.eventId === eventId)
      const tz = batch.timeZone || localTz
      const when = slot
        ? `${formatSlotDateLabel(slot.startAt, tz)} · ${formatSlotRangeLabel(slot, tz)}`
        : title
      const released = res.releasedCount ?? 0
      const failedRelease = res.failedReleaseCount ?? 0
      const suffix =
        released > 0 && failedRelease > 0
          ? ` · released ${released}, ${failedRelease} left`
          : released > 0
            ? ` & released ${released} unused ${released === 1 ? 'hold' : 'holds'}`
            : failedRelease > 0
              ? ` · ${failedRelease} unused ${failedRelease === 1 ? 'hold' : 'holds'} left`
              : ''
      showToast(`Booked ${when}${suffix}`, undefined, 4200)
    } catch {
      showToast('Could not confirm this calendar hold', undefined, 4000)
    } finally {
      setBusyKey(null)
    }
  }

  const handleReleaseAll = async (batch: SchedulingHoldBatch) => {
    const key = `release:${batch.id}`
    if (busyKey) return
    setBusyKey(key)
    try {
      const res = await releaseSchedulingHolds(batch.id)
      if (res.ok) {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
        showToast(
          `Released ${res.releasedCount} tentative ${res.releasedCount === 1 ? 'hold' : 'holds'}`,
          undefined,
          3000
        )
      } else {
        showToast(res.error || 'Some holds could not be released', undefined, 4000)
      }
    } catch {
      showToast('Could not release holds', undefined, 4000)
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <View style={styles.wrap}>
      {liveBatches.map((batch) => {
        const activeSlots = batch.slots.filter((s) => s.status === 'held')
        if (activeSlots.length === 0) return null
        const isCleanupOnly = batch.isCleanupOnly
        const replyMatch = isCleanupOnly ? null : (batchMatches.get(batch.id) ?? null)
        const tz = batch.timeZone || localTz
        const tzLabel = shortTimeZoneName(activeSlots[0].startAt, tz)
        const secondaryTzLabel =
          batch.secondaryTimeZone && batch.secondaryTimeZone !== tz
            ? shortTimeZoneName(activeSlots[0].startAt, batch.secondaryTimeZone)
            : null
        const orderedSlots = replyMatch
          ? [...activeSlots].sort((a, b) =>
              a.eventId === replyMatch.eventId ? -1 : b.eventId === replyMatch.eventId ? 1 : a.startAt - b.startAt
            )
          : [...activeSlots].sort((a, b) => a.startAt - b.startAt)
        const releaseBusy = busyKey === `release:${batch.id}`

        return (
          <View
            key={batch.id}
            style={[
              styles.card,
              { backgroundColor: theme.bgElevated, borderColor: theme.borderStrong }
            ]}
          >
            <View style={styles.headerRow}>
              <View style={[styles.iconBox, { backgroundColor: theme.accentSoft }]}>
                <CalendarClock size={15} color={theme.accentText} strokeWidth={2.2} />
              </View>
              <View style={{ flex: 1 }}>
                <View style={styles.titleRow}>
                  <Text style={[styles.title, { color: theme.textPrimary }]}>
                    {isCleanupOnly
                      ? `${activeSlots.length} leftover ${activeSlots.length === 1 ? 'hold' : 'holds'} to release`
                      : `${activeSlots.length} tentative ${activeSlots.length === 1 ? 'hold' : 'holds'}`}
                  </Text>
                  <View style={[styles.tzBadge, { backgroundColor: theme.bgMain }]}>
                    <Text style={[styles.tzText, { color: theme.textMuted }]}>
                      {secondaryTzLabel ? `${tzLabel} · ${secondaryTzLabel}` : tzLabel}
                    </Text>
                  </View>
                </View>
                <Text style={[styles.subtitle, { color: theme.textMuted }]}>
                  {isCleanupOnly
                    ? 'Meeting booked — tap Retry release to remove remaining unused holds.'
                    : replyMatch
                      ? 'Reply mentioned a proposed time — tap to book and release the rest.'
                      : 'Tap the confirmed time to book and clear unused holds.'}
                </Text>
              </View>
              <Pressable
                onPress={() => void handleReleaseAll(batch)}
                disabled={Boolean(busyKey)}
                accessibilityRole="button"
                accessibilityLabel={isCleanupOnly ? 'Retry releasing leftover holds' : 'Release all tentative holds'}
                style={[
                  styles.releaseBtn,
                  {
                    borderColor: theme.borderSubtle,
                    backgroundColor: theme.bgMain,
                    opacity: busyKey ? 0.45 : 1
                  }
                ]}
              >
                {releaseBusy ? (
                  <ActivityIndicator size="small" color={theme.textSecondary} />
                ) : (
                  <X size={12} color={theme.textSecondary} />
                )}
                <Text style={[styles.releaseText, { color: theme.textSecondary }]}>
                  {isCleanupOnly ? 'Retry release' : 'Release all'}
                </Text>
              </Pressable>
            </View>

            <View style={styles.slotsList}>
              {orderedSlots.map((slot) => {
                const isSuggested = replyMatch?.eventId === slot.eventId
                const confirmBusy = busyKey === `confirm:${batch.id}:${slot.eventId}`
                const otherCount = activeSlots.length - 1
                const dateLabel = formatSlotDateLabel(slot.startAt, tz)
                const rangeLabel = formatSlotRangeLabel(slot, tz)
                return (
                  <View
                    key={slot.eventId}
                    style={[
                      styles.slotRow,
                      {
                        backgroundColor: isSuggested ? theme.accentSoft : theme.bgMain,
                        borderColor: isSuggested ? theme.accent : theme.borderSubtle
                      }
                    ]}
                  >
                    <View style={styles.slotInfo}>
                      {isSuggested && (
                        <View style={[styles.mentionedPill, { backgroundColor: theme.bgElevated }]}>
                          <Sparkles size={10} color={theme.accentText} />
                          <Text style={[styles.mentionedText, { color: theme.accentText }]}>Mentioned</Text>
                        </View>
                      )}
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.slotTime,
                          { color: isSuggested ? theme.accentText : theme.textPrimary }
                        ]}
                      >
                        {dateLabel} · {rangeLabel}
                      </Text>
                    </View>
                    {!isCleanupOnly && (
                      <Pressable
                        onPress={() => void handleConfirm(batch, slot.eventId)}
                        disabled={Boolean(busyKey)}
                        accessibilityRole="button"
                        style={[
                          styles.bookBtn,
                          isSuggested
                            ? { backgroundColor: theme.accentBtn }
                            : {
                                backgroundColor: theme.bgElevated,
                                borderColor: theme.borderStrong,
                                borderWidth: 1
                              },
                          { opacity: busyKey ? 0.45 : 1 }
                        ]}
                      >
                        {confirmBusy ? (
                          <ActivityIndicator
                            size="small"
                            color={isSuggested ? theme.onPrimary : theme.textPrimary}
                          />
                        ) : isSuggested ? (
                          <CalendarCheck2 size={12} color={theme.onPrimary} />
                        ) : (
                          <Check size={12} color={theme.textPrimary} />
                        )}
                        <Text
                          style={[
                            styles.bookBtnText,
                            { color: isSuggested ? theme.onPrimary : theme.textPrimary }
                          ]}
                        >
                          {isSuggested && otherCount > 0 ? `Book & clear ${otherCount}` : 'Book'}
                        </Text>
                      </Pressable>
                    )}
                  </View>
                )
              })}
            </View>
          </View>
        )
      })}
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { marginTop: 12, gap: 10 },
  card: { borderRadius: 14, borderWidth: 1, padding: 12, gap: 10 },
  headerRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  iconBox: {
    width: 32,
    height: 32,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center'
  },
  titleRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  title: { fontSize: 13.5, fontWeight: '700' },
  tzBadge: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 999 },
  tzText: { fontSize: 10.5, fontWeight: '600' },
  subtitle: { fontSize: 12, lineHeight: 16, marginTop: 2 },
  releaseBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 30,
    paddingHorizontal: 9,
    borderRadius: 999,
    borderWidth: 1
  },
  releaseText: { fontSize: 11.5, fontWeight: '600' },
  slotsList: { gap: 7 },
  slotRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1
  },
  slotInfo: { flex: 1, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  mentionedPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999
  },
  mentionedText: { fontSize: 10.5, fontWeight: '700' },
  slotTime: { fontSize: 12.5, fontWeight: '600', fontVariant: ['tabular-nums'] },
  bookBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 32,
    paddingHorizontal: 10,
    borderRadius: 999
  },
  bookBtnText: { fontSize: 12, fontWeight: '700' }
})
